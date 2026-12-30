import React, { Component, lazy, Suspense, useEffect, useRef, useState } from 'react'
import { normalizeAppearance } from '../../shared/appearance.mjs'
import './background-art.css'

const renderers = {
  flux: lazy(() => import('./effects/FluxLines.jsx')),
  aero: lazy(() => import('./effects/AeroShards.jsx')),
  waves: lazy(() => import('./effects/GradientWaves.jsx')),
}

const flowAngles = { right: '90deg', left: '270deg', up: '0deg', down: '180deg' }
const flowOrigins = { right: ['72%', '42%'], left: ['28%', '42%'], up: ['62%', '68%'], down: ['62%', '26%'] }
const shardOrigins = { full: '65%', left: '24%', right: '76%', center: '50%' }

function effectProps(preset, values, scene, mouseInteraction, onError, onFirstFrame) {
  const isPreview = scene === 'preview'
  const base = {
    lightMode: true,
    paused: !values.animated,
    intro: false,
    mouseInteraction,
    dpr: isPreview ? 0.75 : 0.65,
  }
  if (preset === 'flux') return {
    ...base,
    colors: [values.primary, values.secondary, values.tertiary],
    speed: values.speed, scale: values.scale, turbulence: values.turbulence,
    lineWidth: values.lineWidth, flowDirection: values.direction,
    glow: 1.15, shimmer: 0.65, mouseStrength: isPreview ? 1.4 : 1.15, mouseRadius: 0.4,
    clickSwirl: false, transparent: true,
  }
  if (preset === 'aero') return {
    ...base,
    shardColor: values.primary, accentColor: values.secondary,
    speed: values.speed, shardSize: values.size, count: values.count, spread: values.spread,
    placement: values.placement, grain: 0, vignette: 0, depthOfField: 0.42,
    mouseStrength: isPreview ? 0.85 : 0.72, parallax: isPreview ? 0.65 : 0.52,
    markers: 'none', pulseOnClick: false, holdToGather: false, onError, onFirstFrame,
  }
  return {
    ...base,
    horizonColor: values.primary, waveColor: values.secondary, crestColor: values.tertiary,
    speed: values.speed, waveScale: values.scale, amplitude: values.amplitude, tilt: values.tilt,
    quality: isPreview ? 'medium' : 'low', swellOnClick: false, grain: 0,
    mouseStrength: isPreview ? 0.85 : 0.7, parallaxStrength: isPreview ? 0.8 : 0.65,
    relief: 0.88, sheen: 0.16, brightness: 1.65, fogDepth: 23, zoom: 1.12,
  }
}

class ArtworkBoundary extends Component {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch() {
    this.props.onError()
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

function useArtworkVisibility(ref, active) {
  const [canRender, setCanRender] = useState(false)

  useEffect(() => {
    if (!active || !ref.current) return undefined
    const preference = matchMedia('(prefers-reduced-motion: reduce)')
    let inView = !('IntersectionObserver' in window)
    const sync = () => setCanRender(
      inView && !document.hidden && !preference.matches && document.documentElement.dataset.workbenchMotion !== 'off',
    )
    const watcher = inView ? null : new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting
      sync()
    })
    watcher?.observe(ref.current)
    const mode = new MutationObserver(sync)
    mode.observe(document.documentElement, { attributes: true, attributeFilter: ['data-workbench-motion'] })
    preference.addEventListener('change', sync)
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => {
      watcher?.disconnect()
      mode.disconnect()
      preference.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [active, ref])

  return active && canRender
}

const pointerQuery = '(any-hover: hover) and (any-pointer: fine)'

function useHoverPointer() {
  const [hasPointer, setHasPointer] = useState(() => matchMedia(pointerQuery).matches)
  useEffect(() => {
    const capability = matchMedia(pointerQuery)
    const sync = () => setHasPointer(capability.matches)
    capability.addEventListener('change', sync)
    sync()
    return () => capability.removeEventListener('change', sync)
  }, [])
  return hasPointer
}

function LiveArtwork({ preset, values, scene, onReady }) {
  const layer = useRef(null)
  const [failed, setFailed] = useState(false)
  const hasHoverPointer = useHoverPointer()
  const Effect = renderers[preset]

  useEffect(() => {
    if (preset === 'aero') return () => onReady(false)
    const container = layer.current
    if (!container) return undefined
    const checkCanvas = () => {
      const canvas = container.querySelector('canvas')
      onReady(Boolean(canvas?.hasAttribute('width') && canvas.width > 1 && canvas.height > 1))
    }
    const rendering = new MutationObserver(checkCanvas)
    rendering.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['width', 'height'] })
    const fail = () => setFailed(true)
    container.addEventListener('webglcontextlost', fail, true)
    checkCanvas()
    return () => {
      rendering.disconnect()
      container.removeEventListener('webglcontextlost', fail, true)
      onReady(false)
    }
  }, [onReady, preset])

  const handleError = () => {
    setFailed(true)
    onReady(false)
  }
  return <div className="appearance-art__effect" ref={layer}>
    {failed ? null : <ArtworkBoundary onError={handleError}>
      <Suspense fallback={null}>
        <Effect {...effectProps(preset, values, scene, hasHoverPointer && values.interactive, handleError, () => onReady(true))} />
      </Suspense>
    </ArtworkBoundary>}
  </div>
}

export function BackgroundArt({ preset, values, scene = 'shell', still = false }) {
  const artwork = useRef(null)
  const [ready, setReady] = useState(false)
  const active = !still && preset !== 'plain' && scene !== 'swatch' && values.animated && values.speed > 0
  const canRender = useArtworkVisibility(artwork, active)
  const origin = preset === 'flux' ? flowOrigins[values.direction] : [shardOrigins[values.placement] || '65%', '42%']
  const style = {
    '--art-paper': values.paper,
    '--art-primary': values.primary,
    '--art-secondary': values.secondary,
    '--art-tertiary': values.tertiary || '#f2ebff',
    '--art-strength': (values.strength ?? 100) / 100,
    '--art-scale': values.scale || values.size || 1,
    '--art-density': (values.count || 700) / 700,
    '--art-angle': preset === 'flux' ? flowAngles[values.direction] : preset === 'aero' ? '-17deg' : (values.tilt || 60) + 'deg',
    '--art-origin-x': origin[0],
    '--art-origin-y': origin[1],
    '--art-line-width': (values.lineWidth || 1) + 'px',
    '--art-wave-height': (70 + (values.amplitude || 2) * 6) + '%',
  }

  return <div ref={artwork} className="appearance-art" style={style} data-preset={preset}
    data-appearance-scene={scene} data-render-state={canRender && ready ? 'live' : 'fallback'} aria-hidden="true">
    {canRender && <LiveArtwork key={preset} preset={preset} values={values} scene={scene} onReady={setReady} />}
  </div>
}

export function WorkbenchBackdrop({ appearance, section }) {
  const { preset, parameters } = normalizeAppearance(appearance)
  const values = parameters[preset]
  return <div className="workbench-background-canvas" data-preset={preset}
    style={{ '--workbench-art-paper': values.paper }} aria-hidden="true">
    <div className="workbench-background-stage">
      <BackgroundArt key={preset} preset={preset} values={values} scene="shell" still={section === 'appearance'} />
    </div>
  </div>
}
