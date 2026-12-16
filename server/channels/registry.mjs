export function createChannelRegistry(adapters) {
  const registered = new Map()

  for (const adapter of adapters) {
    const { id, normalizeIncoming } = adapter
    if (typeof id !== 'string' || !id.trim() || typeof normalizeIncoming !== 'function') {
      throw new TypeError('渠道适配器必须提供 id 和 normalizeIncoming')
    }
    if (registered.has(id)) throw new Error(`渠道已注册：${id}`)
    registered.set(id, adapter)
  }

  return {
    get(id) {
      const adapter = registered.get(id)
      if (!adapter) throw new Error(`渠道未注册：${id}`)
      return adapter
    },
  }
}
