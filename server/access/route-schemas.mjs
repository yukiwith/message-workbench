export const workspace = '/workspaces/:workspaceId'
export const id = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' }
export const positiveVersion = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
export const text = (minLength, maxLength) => ({ type: 'string', minLength, maxLength })
export const choice = (...values) => ({ type: 'string', enum: values })
export const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
export const params = (...names) => object(Object.fromEntries(names.map(name => [name, id])), names)
export const pageQuery = object({ limit: { type: 'string', pattern: '^([1-9][0-9]?|100)$' }, cursor: { type: 'string' } })
