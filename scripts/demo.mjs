import { fixtureAdapters, fixtureConnections, wecomEvent, wechatEvent } from '../server/channels/fixtures.mjs'
import { openWorkbench } from '../server/core/workbench.mjs'

const workbench = openWorkbench({ adapters: fixtureAdapters, connections: fixtureConnections })

try {
  const release = workbench.receive('wecom-demo', wecomEvent)
  workbench.applyExtraction(release.workspaceId, release.rawId, {
    kind: 'todo',
    title: '修复发布构建',
    action: '补上配置文件并重跑构建',
    dueAt: '2026-12-15T10:00:00.000Z',
    quote: '请在今天 18:00 前补上配置文件并重跑构建。',
  })

  const reading = workbench.receive('wechat-demo', wechatEvent)
  workbench.applyExtraction(reading.workspaceId, reading.rawId, {
    kind: 'schedule',
    title: '图书馆读书分享',
    startAt: '2026-12-19T02:00:00.000Z',
    endAt: '2026-12-19T03:00:00.000Z',
    quote: '12 月 19 日 10:00 到 11:00 在图书馆参加读书分享。',
  })

  const replay = workbench.receive('wecom-demo', wecomEvent)
  console.log(JSON.stringify({
    mode: 'fixture',
    replayInserted: replay.inserted,
    inbox: workbench.listInbox('demo'),
  }, null, 2))
} finally {
  workbench.close()
}
