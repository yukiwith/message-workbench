import React, { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

// React Bits PillNav (JS/CSS), active indicator adapted to existing buttons.
// https://reactbits.dev/components/pill-nav
export function PillNav({ bar }) {
  const indicator = useRef(null)

  useLayoutEffect(() => {
    const dot = indicator.current
    const vertical = bar.id === 'navigation'

    function measure() {
      const active = bar.querySelector('button[aria-current="page"], button[aria-pressed="true"]')
      if (!active?.offsetWidth) {
        delete bar.dataset.motionTrack
        return
      }
      const container = bar.getBoundingClientRect()
      const target = active.getBoundingClientRect()
      const left = target.left - container.left - bar.clientLeft
      const top = target.top - container.top - bar.clientTop
      const x = vertical ? left + 2 : left + target.width / 2 - 12
      const y = vertical ? top + target.height / 2 - 9 : top + target.height - 3

      dot.style.setProperty('--track-x', `${x}px`)
      dot.style.setProperty('--track-y', `${y}px`)
      bar.dataset.motionTrack = vertical ? 'vertical' : 'horizontal'
    }

    const mutations = new MutationObserver(measure)
    mutations.observe(bar, { subtree: true, attributes: true, attributeFilter: ['aria-current', 'aria-pressed'] })
    const resizing = new ResizeObserver(measure)
    resizing.observe(bar)
    measure()
    return () => {
      mutations.disconnect()
      resizing.disconnect()
      delete bar.dataset.motionTrack
    }
  }, [bar])

  return createPortal(<span className="motion-indicator" ref={indicator} aria-hidden="true" />, bar)
}

const spotlightTargets = '.board-card, button.stat-card, .login-story'

// React Bits SpotlightCard (JS/CSS), circular falloff on existing surfaces.
// https://reactbits.dev/components/spotlight-card
export function SpotlightCard({ workbench }) {
  useLayoutEffect(() => {
    let frame = 0
    let target = null
    let pointer = { x: 0, y: 0 }
    let light = { x: 0, y: 0 }
    let last = 0

    function stop() {
      cancelAnimationFrame(frame)
      frame = 0
      if (!target) return
      delete target.dataset.motionSpotlight
      target.style.removeProperty('--spotlight-x')
      target.style.removeProperty('--spotlight-y')
      target = null
    }

    function paint(now) {
      frame = 0
      if (!target?.isConnected) {
        stop()
        return
      }
      const rect = target.getBoundingClientRect()
      const x = pointer.x - rect.left
      const y = pointer.y - rect.top
      const elapsed = Math.min((now - last) / 1000, 0.05)
      const step = 1 - Math.exp(-elapsed / 0.038)
      last = now
      light.x += (x - light.x) * step
      light.y += (y - light.y) * step
      const moving = Math.hypot(light.x - x, light.y - y) > 0.5
      target.style.setProperty('--spotlight-x', `${moving ? light.x : x}px`)
      target.style.setProperty('--spotlight-y', `${moving ? light.y : y}px`)
      target.dataset.motionSpotlight = ''
      if (moving) frame = requestAnimationFrame(paint)
    }

    function move(event) {
      const card = event.target.closest(spotlightTargets)
      if (!card || event.pointerType === 'touch' || event.buttons) {
        stop()
        return
      }
      pointer = { x: event.clientX, y: event.clientY }
      if (card !== target) {
        stop()
        target = card
        const rect = card.getBoundingClientRect()
        light = { x: pointer.x - rect.left, y: pointer.y - rect.top }
      }
      if (!frame) {
        last = performance.now()
        frame = requestAnimationFrame(paint)
      }
    }

    function leave(event) {
      if (target && (!(event.relatedTarget instanceof Node) || !target.contains(event.relatedTarget))) stop()
    }

    workbench.addEventListener('pointermove', move)
    workbench.addEventListener('pointerout', leave)
    workbench.addEventListener('dragstart', stop)
    window.addEventListener('blur', stop)
    return () => {
      stop()
      workbench.removeEventListener('pointermove', move)
      workbench.removeEventListener('pointerout', leave)
      workbench.removeEventListener('dragstart', stop)
      window.removeEventListener('blur', stop)
    }
  }, [workbench])
  return null
}
