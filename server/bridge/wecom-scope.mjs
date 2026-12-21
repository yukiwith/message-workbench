// The configured bridge key identifies a stable anchor. Enrollment swaps only
// that anchor for its latest exact WeCom target; prior targets are never retained.
export function resolveBridgeConnectionIds(db, connectionIds) {
  const resolved = new Set(connectionIds)
  if (resolved.size !== 1) return resolved
  const [anchor] = resolved
  const current = db.prepare(`
    SELECT connection_id FROM wecom_bindings
    WHERE anchor_connection_id = ?
    ORDER BY revision DESC LIMIT 1
  `).get(anchor)
  if (current) return new Set([current.connection_id])
  return resolved
}
