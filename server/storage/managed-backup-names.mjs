import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { backupManifestName, isBackupId } from './backup-manifest.mjs'
import { inWriteTransaction } from './sqlite.mjs'

export function saveManagedBackupName(db, { snapshotId, sha256 }, name) {
  db.prepare(`
    INSERT INTO managed_backup_names (snapshot_id, sha256, name) VALUES (?, ?, ?)
    ON CONFLICT(snapshot_id) DO UPDATE SET sha256 = excluded.sha256, name = excluded.name
  `).run(snapshotId, sha256, name)
  return name
}

export function readManagedBackupName(db, manifest, initialName) {
  const saved = db.prepare(`
    SELECT name FROM managed_backup_names WHERE snapshot_id = ? AND sha256 = ?
  `).get(manifest.snapshotId, manifest.sha256)
  // Verified snapshots from older releases carry their name in the manifest.
  return saved?.name ?? saveManagedBackupName(db, manifest, initialName)
}

export function pruneManagedBackupNames(db, directory) {
  return inWriteTransaction(db, () => {
    const records = db.prepare('SELECT snapshot_id FROM managed_backup_names').all()
    const remove = db.prepare('DELETE FROM managed_backup_names WHERE snapshot_id = ?')
    for (const { snapshot_id: id } of records) {
      const snapshot = isBackupId(id) ? lstatSync(join(directory, id), { throwIfNoEntry: false }) : null
      const manifest = snapshot?.isDirectory() ? lstatSync(join(directory, id, backupManifestName), { throwIfNoEntry: false }) : null
      if (!manifest?.isFile()) remove.run(id)
    }
  })
}
