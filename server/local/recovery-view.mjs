import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { ApiError, notFound } from '../access/problem.mjs'
import { createAccessStore } from '../access/store.mjs'
import { createWorkspaceService } from '../access/workspaces.mjs'
import { createItemService } from '../core/items.mjs'
import { createMessageService } from '../core/messages.mjs'
import { readRestoreIsolation } from '../storage/restore-isolation.mjs'
import { openReadOnlySQLite } from '../storage/sqlite.mjs'

const capacity = 256

export function createRecoveryViews() {
  const views = new Map()

  return {
    remember(restored, session) {
      const { recoveryId, recoveryPath, snapshotId, snapshotName, restore } = restored
      views.delete(recoveryId)
      if (views.size >= capacity) views.delete(views.keys().next().value)
      views.set(recoveryId, {
        snapshotId, directory: recoveryPath, name: snapshotName,
        createdAt: restore.manifest.createdAt, session: session.tokenHash,
      })
    },

    read(request, liveWorkspaces, readData) {
      const view = views.get(request.params.recoveryId)
      if (!view || view.session !== request.systemSession.tokenHash) throw notFound()
      const userId = request.systemSession.user.id
      const path = join(view.directory, 'workbench.sqlite')
      let db
      try {
        if (!lstatSync(view.directory, { throwIfNoEntry: false })?.isDirectory()
          || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw notFound()
        db = openReadOnlySQLite(path, { immutable: true })
        const stamp = readRestoreIsolation(db)
        if (stamp?.snapshotId !== view.snapshotId) throw notFound()

        const now = () => Date.parse(view.createdAt)
        const store = createAccessStore(db, now)
        const workspaces = createWorkspaceService(db, { ...store, now })
        const dependencies = { ...store, now, requireMember(memberId, workspaceId, options) {
          liveWorkspaces.requireMember(memberId, workspaceId)
          return workspaces.requireMember(memberId, workspaceId, options)
        } }
        const messages = createMessageService(db, dependencies)
        const items = createItemService(db, { ...dependencies, messages })

        function listWorkspaces(query) {
          const page = workspaces.list(userId, query)
          return { ...page, items: page.items.filter(workspace => {
            try {
              liveWorkspaces.requireMember(userId, workspace.id)
              return true
            } catch (error) {
              if (error instanceof ApiError && error.statusCode === 404) return false
              throw error
            }
          }) }
        }

        return readData({ view, listWorkspaces, messages, items, stamp, userId })
      } catch (error) {
        if (error instanceof ApiError) throw error
        throw new ApiError(503, 'RECOVERY_UNAVAILABLE', '无法读取隔离副本，请返回系统设置重试。', { retryable: true })
      } finally {
        db?.close()
      }
    },
  }
}
