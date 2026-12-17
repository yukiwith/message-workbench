import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { build } from 'vite'
import { ApiError, notFound } from '../access/problem.mjs'
import { registerAccessRoutes } from '../access/routes.mjs'
import { registerBridgeRoutes } from '../bridge/routes.mjs'
import { isSQLiteBusy } from '../storage/sqlite.mjs'
import { LOOPBACK } from './directory.mjs'

const siteRoot = fileURLToPath(new URL('../../', import.meta.url))
const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
}

const readMethods = new Set(['GET', 'HEAD', 'OPTIONS'])

function sendProblem(error, request, reply) {
  if (error.retryAfter !== undefined) reply.header('Retry-After', error.retryAfter)
  return reply.code(error.statusCode).type('application/problem+json').send({
    type: `urn:message-workbench:problem:${error.code.toLowerCase().replaceAll('_', '-')}`,
    status: error.statusCode,
    code: error.code,
    detail: error.message,
    traceId: request.id,
    retryable: error.retryable,
    currentVersion: error.currentVersion,
  })
}

function requestProblem(error, request) {
  if (error instanceof ApiError) return error
  if (error.validation) return new ApiError(422, 'INVALID_INPUT', '请求字段或格式不符合接口约定。')
  if (error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') return new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求须使用 application/json。')
  if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return new ApiError(413, 'BODY_TOO_LARGE', '请求体超过大小限制。')
  if (error.statusCode === 400) return new ApiError(400, 'INVALID_JSON', '请求体不是有效的 JSON。')
  if (isSQLiteBusy(error)) return new ApiError(503, 'DB_BUSY', '本机数据库繁忙，请稍后重试。', { retryable: true })
  if (error.code === 'ERR_SQLITE_ERROR') {
    const primaryCode = error.errcode & 0xff
    if (primaryCode === 13) return new ApiError(503, 'DISK_FULL', '本机存储空间不足。', { retryable: true })
    if ([3, 8, 10, 11, 14, 26].includes(primaryCode)) {
      return new ApiError(503, 'MAINTENANCE', '本机数据库暂不可用，请检查启动终端。', { retryable: true })
    }
  }
  console.error(`请求处理失败 ${request.id}（${error.code ?? error.name}）`)
  return new ApiError(500, 'INTERNAL_ERROR', '工作台暂时无法完成此请求。')
}

export async function buildLocalWeb() {
  // Keep the output private to this process, including when two data directories use this checkout.
  const bundle = await build({ root: siteRoot, logLevel: 'error', build: { write: false } })
  if (!bundle.output?.some(file => file.fileName === 'index.html')) throw new Error('缺少网页构建入口 index.html')
  return bundle.output
}

export function createLocalHttp({ port, files, databaseReady, getAccess, getBridge = () => getAccess()?.bridge }) {
  const authority = `${LOOPBACK}:${port}`
  const origin = `http://${authority}`
  const app = Fastify({
    bodyLimit: 64 * 1024,
    requestTimeout: 10_000,
    genReqId: () => randomUUID(),
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  })
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
    const { host, origin: requestOrigin } = request.headers
    const isBrowserApi = request.routeOptions.url?.startsWith('/api/v1/')
    const requiresOrigin = requestOrigin !== undefined || (isBrowserApi && !readMethods.has(request.method))
    if (host !== authority || (requiresOrigin && requestOrigin !== origin)) {
      throw new ApiError(403, 'ORIGIN_DENIED', '请从工作台终端显示的本机地址访问。')
    }
  })
  app.setErrorHandler((error, request, reply) => sendProblem(requestProblem(error, request), request, reply))
  app.setNotFoundHandler((request, reply) => sendProblem(notFound(), request, reply))

  app.get('/api/v1/health', {
    schema: {
      response: {
        200: {
          type: 'object',
          required: ['state'],
          properties: { state: { type: 'string', const: 'ready' } },
        },
      },
    },
  }, async (request, reply) => {
    try {
      if (databaseReady()) return { state: 'ready' }
    } catch (error) {
      console.error(`健康检查未通过 ${request.id}（${error.code ?? 'SQLITE'}）`)
    }
    return sendProblem(new ApiError(503, 'MAINTENANCE', '请在启动终端检查本机数据库状态。', { retryable: true }), request, reply)
  })

  registerAccessRoutes(app, getAccess)
  registerBridgeRoutes(app, getBridge)

  for (const file of files) {
    const path = file.fileName === 'index.html' ? '/' : `/${file.fileName}`
    const type = contentTypes[extname(file.fileName)] ?? 'application/octet-stream'
    const source = file.type === 'chunk' ? file.code : file.source
    const body = typeof source === 'string' ? source : Buffer.from(source)
    app.get(path, async (_request, reply) => reply.type(type).send(body))
  }
  return app
}
