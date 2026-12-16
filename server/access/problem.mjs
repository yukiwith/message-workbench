export class ApiError extends Error {
  constructor(statusCode, code, detail, { retryAfter, currentVersion, retryable = false } = {}) {
    super(detail)
    this.statusCode = statusCode
    this.code = code
    this.retryAfter = retryAfter
    this.currentVersion = currentVersion
    this.retryable = retryable
  }
}

export function notFound() {
  return new ApiError(404, 'NOT_FOUND', '请求的资源不存在。')
}

export function forbidden() {
  return new ApiError(403, 'FORBIDDEN', '当前账号没有执行此操作的权限。')
}

export function checkVersion(expected, current) {
  if (expected !== current) {
    throw new ApiError(409, 'VERSION_CONFLICT', '资源版本已更新，请重新读取。', { currentVersion: current ?? undefined })
  }
}
