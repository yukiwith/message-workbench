const ease = 'cubic-bezier(0.18, 0.86, 0.26, 1)'
const feedbackSelector = [
  '.toast', '.banner[role="alert"]', '.banner[data-tone="success"]', '.study-status[data-tone]',
  '.receipt-panel', '.channel-enable-check-row[data-ready="true"]', '.system-snapshot-row',
].join(', ')

export function watchWorkbench(workbench) {
  const narrow = window.matchMedia('(max-width: 680px)')
  const playing = new Map()
  const knownFeedback = new WeakMap()
  let previous = {}
  let pending = 0

  function play(target, id, frames, duration) {
    if (!target?.getClientRects().length || typeof target.animate !== 'function') return
    playing.get(target)?.cancel()
    const animation = target.animate(frames, { duration, easing: ease })
    animation.id = `workbench-${id}`
    playing.set(target, animation)
    const clean = () => {
      if (playing.get(target) === animation) playing.delete(target)
    }
    animation.onfinish = clean
    animation.oncancel = clean
  }

  function enter(target, id, { distance = 5, duration = 210, opacity = 0.78, axis = 'Y' } = {}) {
    play(target, id, [{ opacity, transform: `translate${axis}(${distance}px)` },
      { opacity: 1, transform: `translate${axis}(0px)` }], duration)
  }

  function emphasize(target, id, color = '#7286e9') {
    play(target, id, [{ outline: `1px solid ${color}`, outlineOffset: '1px' },
      { outline: '1px solid transparent', outlineOffset: '2px' }], 360)
  }

  function readPage() {
    const content = workbench.querySelector('#page-content')
    const settings = content?.querySelector('[data-settings-section]')
    const section = settings?.dataset.settingsSection
      || workbench.querySelector('#navigation [aria-current="page"]')?.dataset.page
    const workspace = workbench.querySelector('.workspace-menu-name')?.textContent
    const group = window.location.hash.match(/^#config\/channels\/groups\/[^/]+/u)?.[0] || ''
    const recovery = workbench.querySelector('.recovery-context')
    const route = content ? [section, workspace, group, Boolean(recovery)].join('|') : 'login'
    return { content, route, recovery }
  }

  function sample(animate = true) {
    const { content, route, recovery } = readPage()
    const board = content?.querySelector('.board-view')
    const boardMode = board?.querySelector('.board-modes [aria-pressed="true"]')?.dataset.value
    const lane = board?.querySelector('.board-columns')?.dataset.lane
    const drawer = board?.querySelector('.board-drawer')
    const inspector = content?.querySelector('.split.is-inspecting .inspector')
    const record = content?.querySelector('.inspector[data-record]')?.dataset.record
    const evidence = content?.querySelector('mark[data-source-evidence]')
    const month = content?.querySelector('.month-heading h2')?.textContent
    const day = content?.querySelector('.day-list h2')?.textContent
    const channel = content?.querySelector('.channel-section-button[aria-pressed="true"]')?.dataset.section
    const queue = content?.querySelector('.queue-list')
    const firstResult = queue?.firstElementChild
    const cards = new Map()
    const samePage = route === previous.route

    if (animate && !samePage) {
      enter(content?.querySelector('.page-heading h1') || workbench.querySelector('.login-card'), 'page')
      enter(content?.querySelector('.interface-section-title'), 'section')
      if (recovery && recovery !== previous.recovery) enter(recovery, 'recovery')
    }

    if (animate && samePage) {
      if (firstResult !== previous.firstResult) enter(queue, 'queue-results', { distance: 3, duration: 165 })
      if (boardMode !== previous.boardMode || lane !== previous.lane) {
        enter(board?.querySelector('.board-collection'), 'board-view', { distance: 3, duration: 180 })
      }
      if (channel !== previous.channel) {
        enter(content?.querySelector('.channel-section-content'), 'channel-view', { distance: 4 })
      }
      if (month !== previous.month) enter(content?.querySelector('.calendar-grid'), 'month', { distance: 3, duration: 180 })
      if (day !== previous.day) enter(content?.querySelector('.day-list'), 'day', { distance: 4, duration: 180 })
    }

    if (animate && drawer && drawer !== previous.drawer) {
      const offset = narrow.matches ? '0, 8px' : '26px, 0'
      play(drawer, 'drawer', [{ transform: `translate(${offset})` }, { transform: 'none' }], 260)
    } else if (animate && inspector && !previous.inspector) {
      enter(inspector, 'inspector', { axis: narrow.matches ? 'Y' : 'X', distance: 8, duration: 230 })
    }
    if (animate && record && record !== previous.record) {
      enter(content?.querySelector('.inspector-title'), 'record', { distance: 4, opacity: 1 })
    }
    if (animate && evidence && evidence !== previous.evidence) emphasize(evidence, 'evidence', '#b68930')

    board?.querySelectorAll('.board-card[data-id]').forEach(card => {
      const id = card.dataset.id
      const stage = card.closest('.board-lane')?.dataset.stage
      if (!stage) return
      const oldStage = previous.cards?.get(id)
      cards.set(id, stage)
      if (animate && samePage && oldStage && oldStage !== stage) {
        emphasize(card.querySelector('.board-card-copy strong'), 'card-state', stage === 'done' ? '#329978' : '#7286e9')
      }
    })

    workbench.querySelectorAll(feedbackSelector).forEach(node => {
      const outcome = node.textContent.trim()
      if (!outcome || knownFeedback.get(node) === outcome) return
      knownFeedback.set(node, outcome)
      if (animate) enter(node, 'feedback', { distance: 4, duration: 190, opacity: 0.84 })
    })

    previous = { route, recovery, boardMode, lane, drawer, inspector, record, evidence, month, day, channel, firstResult, cards }
  }

  const observer = new MutationObserver(() => {
    if (!pending) pending = requestAnimationFrame(() => { pending = 0; sample() })
  })
  sample(false)
  observer.observe(workbench, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['aria-current', 'aria-pressed', 'class', 'data-settings-section', 'data-ready', 'data-tone', 'data-record', 'data-lane'],
  })

  return () => {
    observer.disconnect()
    cancelAnimationFrame(pending)
    playing.forEach(animation => animation.cancel())
    playing.clear()
  }
}
