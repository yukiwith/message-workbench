import { useCallback, useMemo, useSyncExternalStore } from 'react'

export const PRESET_ORDER = ['plain', 'flux', 'aero', 'waves']

const color = (name, label, initial) => ({ name, label, initial })
const range = (name, label, initial, min, max, step, unit) => ({ name, label, initial, min, max, step, unit })
const strength = initial => range('strength', '背景浓度', initial, 15, 100, 5, '%')

export const PRESETS = {
  plain: {
    title: '纯色',
    colors: [color('paper', '底色', '#f5f7fb')],
    ranges: [],
    choices: [],
  },
  flux: {
    title: 'Flux Lines',
    colors: [color('primary', '线条', '#334695'), color('secondary', '光晕', '#5a78d3'), color('tertiary', '高光', '#7ebbd1')],
    ranges: [range('speed', '速度', 0.34, 0, 1.5, 0.02), range('scale', '缩放', 1.6, 0.6, 3.2, 0.05),
      range('turbulence', '卷曲', 0.9, 0.2, 2.5, 0.05), range('lineWidth', '线宽', 1.2, 0.4, 2.2, 0.05), strength(80)],
    choices: [{ name: 'direction', label: '流向', initial: 'right', options: [
      { value: 'right', label: '向右' }, { value: 'left', label: '向左' },
      { value: 'up', label: '向上' }, { value: 'down', label: '向下' },
    ] }],
  },
  aero: {
    title: 'Aero Shards',
    colors: [color('primary', '碎片', '#8a6dcc'), color('secondary', '高光', '#7188e5')],
    ranges: [range('speed', '速度', 0.5, 0, 2, 0.05), range('count', '碎片数量', 700, 200, 1600, 50),
      range('size', '碎片尺寸', 1.25, 0.4, 2.5, 0.05), range('spread', '分布', 1, 0.3, 2.5, 0.05), strength(85)],
    choices: [{ name: 'placement', label: '分布位置', initial: 'full', options: [
      { value: 'full', label: '全幅' }, { value: 'left', label: '左侧' },
      { value: 'right', label: '右侧' }, { value: 'center', label: '居中' },
    ] }],
  },
  waves: {
    title: 'Gradient Waves',
    colors: [color('primary', '远景', '#445dc1'), color('secondary', '波面', '#8188d1'), color('tertiary', '波峰', '#ecf3ff')],
    ranges: [range('speed', '速度', 0.3, 0, 1.4, 0.02), range('amplitude', '起伏', 2, 0.4, 4, 0.1),
      range('scale', '波纹尺度', 0.65, 0.25, 1.5, 0.05), range('tilt', '视角', 60, 35, 80, 1, '°'), strength(75)],
    choices: [],
  },
}

export function defaultsFor(preset) {
  const definition = PRESETS[preset] || PRESETS.plain
  const { colors, ranges, choices } = definition
  const configured = Object.fromEntries([...colors, ...ranges, ...choices].map(({ name, initial }) => [name, initial]))
  return preset === 'plain' ? configured : { ...configured, animated: true, interactive: true }
}

function normalizeAppearance(input) {
  const selected = PRESET_ORDER.includes(input?.preset) ? input.preset : 'plain'
  const parameters = Object.fromEntries(PRESET_ORDER.map(preset => {
    const description = PRESETS[preset]
    const values = defaultsFor(preset)
    const overrides = input?.parameters?.[preset] || {}
    for (const { name } of description.colors) {
      if (typeof overrides[name] === 'string' && /^#[a-f\d]{6}$/iu.test(overrides[name])) {
        values[name] = overrides[name].toLowerCase()
      }
    }
    for (const { name, min, max } of description.ranges) {
      if (Number.isFinite(overrides[name])) values[name] = Math.max(min, Math.min(max, overrides[name]))
    }
    for (const { name, options } of description.choices) {
      if (options.some(option => option.value === overrides[name])) values[name] = overrides[name]
    }
    if (preset !== 'plain' && typeof overrides.animated === 'boolean') values.animated = overrides.animated
    if (preset !== 'plain' && typeof overrides.interactive === 'boolean') values.interactive = overrides.interactive
    return [preset, values]
  }))
  return { preset: selected, parameters }
}

const PREFERENCE_NAMESPACE = 'message-workbench.appearance.v1.'
const savedEvent = 'workbench-appearance-saved'

function identityPart(userId) {
  if (userId === null || userId === undefined || String(userId).trim() === '') return null
  return encodeURIComponent(String(userId))
}

function preferenceKey(userId) {
  const identity = identityPart(userId)
  return identity === null ? null : PREFERENCE_NAMESPACE + identity
}

export function useAppearance(userId) {
  const key = preferenceKey(userId)
  const subscribe = useCallback(notify => {
    if (!key || typeof window === 'undefined') return () => {}
    const onChange = event => { if (event.key === key || event.detail === key || event.key === null) notify() }
    window.addEventListener('storage', onChange)
    window.addEventListener(savedEvent, onChange)
    return () => {
      window.removeEventListener('storage', onChange)
      window.removeEventListener(savedEvent, onChange)
    }
  }, [key])
  const snapshot = useCallback(() => {
    if (!key || typeof window === 'undefined') return ''
    try { return window.localStorage.getItem(key) || '' } catch { return '' }
  }, [key])
  const text = useSyncExternalStore(subscribe, snapshot, () => '')
  return useMemo(() => {
    try { return normalizeAppearance(JSON.parse(text)) } catch { return normalizeAppearance() }
  }, [text])
}

export function saveAppearance(userId, appearance) {
  const key = preferenceKey(userId)
  if (!key) throw new Error('请先登录再保存外观设置。')
  try {
    window.localStorage.setItem(key, JSON.stringify(normalizeAppearance(appearance)))
  } catch {
    throw new Error('当前浏览器无法保存外观设置，请重试。')
  }
  window.dispatchEvent(new CustomEvent(savedEvent, { detail: key }))
}
