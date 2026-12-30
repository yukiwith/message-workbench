import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number)

test('本机部署事件订阅使用配置的 HTTPS 代理', { skip: nodeMajor === 24 && nodeMinor < 5 }, async t => {
  const proxy = createServer()
  proxy.on('connect', (_request, socket) => socket.destroy())
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => proxy.close())

  const settings = {
    https_proxy: `http://127.0.0.1:${proxy.address().port}`,
    no_proxy: '127.0.0.1',
  }
  const previous = Object.entries(settings).map(([name]) => [name, process.env[name]])
  Object.assign(process.env, settings)
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  const { subscribeDeploymentEvents } = await import('../scripts/local-deploy-events.mjs')
  const connected = once(proxy, 'connect', { signal: AbortSignal.timeout(5_000) })
  const controller = new AbortController()
  const config = { topic: 't'.repeat(32), key: 'a'.repeat(64) }
  const subscription = subscribeDeploymentEvents(config, 'request', { signal: controller.signal }).next()
  try {
    const [request] = await connected
    assert.equal(request.url, 'ntfy.sh:443')
  } finally {
    controller.abort()
    await subscription
  }
})
