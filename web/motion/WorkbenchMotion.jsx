import React, { useEffect, useState, useSyncExternalStore } from 'react'
import { PillNav, SpotlightCard } from './react-bits.jsx'
import { watchWorkbench } from './transitions.js'

const reducedQuery = '(prefers-reduced-motion: reduce)'
const hoverQuery = '(hover: hover) and (pointer: fine)'
const trackedControls = '#navigation, .interface-tabs, .channel-section-nav, .board-modes, .lane-switch, .queue .filters'

function motionMode() {
  if (document.documentElement.dataset.workbenchMotion === 'off') return 'off'
  if (window.matchMedia(reducedQuery).matches) return 'still'
  return window.matchMedia(hoverQuery).matches ? 'hover' : 'animate'
}

function subscribeToMotion(update) {
  const queries = [reducedQuery, hoverQuery].map(query => window.matchMedia(query))
  for (const query of queries) query.addEventListener('change', update)
  const observer = new MutationObserver(update)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-workbench-motion'] })
  return () => {
    observer.disconnect()
    for (const query of queries) query.removeEventListener('change', update)
  }
}

export function WorkbenchMotion({ root }) {
  const mode = useSyncExternalStore(subscribeToMotion, motionMode, () => 'still')
  const enabled = mode !== 'off'
  const animated = mode === 'hover' || mode === 'animate'
  const [controls, setControls] = useState([])

  useEffect(() => {
    if (!enabled) return undefined
    function sync() {
      const next = Array.from(root.querySelectorAll(trackedControls))
      setControls(previous => previous.length === next.length && previous.every((element, index) => element === next[index])
        ? previous : next)
    }
    const observer = new MutationObserver(sync)
    observer.observe(root, { subtree: true, childList: true })
    sync()
    return () => observer.disconnect()
  }, [enabled, root])

  useEffect(() => {
    if (animated) return watchWorkbench(root)
  }, [animated, root])

  if (!enabled) return null
  return <>
    {controls.map((element, index) => <PillNav key={index} bar={element} />)}
    {mode === 'hover' && <SpotlightCard workbench={root} />}
  </>
}
