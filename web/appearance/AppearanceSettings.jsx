import React, { useRef, useState } from 'react'
import { WorkbenchSelect } from '../workbench-select.jsx'
import { BackgroundArt } from './BackgroundArt.jsx'
import { PRESETS, PRESET_ORDER, defaultsFor, normalizeAppearance } from './preferences.js'
import './AppearanceSettings.css'

function precisionOf(step) {
  const text = String(step ?? 1)
  return text.includes('.') ? text.split('.')[1].length : 0
}

function displayRangeValue(value, range) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return String(value ?? '')
  const fixed = numeric.toFixed(Math.min(4, precisionOf(range.step)))
  return range.unit ? `${fixed}${range.unit}` : fixed
}

function MotionToggle({ name, label, description, checked, disabled, onChange }) {
  const id = 'appearance-' + name
  return (
    <label className="appearance-motion-toggle" htmlFor={id}>
      <span>
        <strong id={id + '-label'}>{label}</strong>
        <small id={id + '-hint'}>{description}</small>
      </span>
      <input id={id} name={name} type="checkbox" checked={checked} disabled={disabled}
        aria-labelledby={id + '-label'} aria-describedby={id + '-hint'}
        onChange={event => onChange(name, event.target.checked)} />
      <span className="appearance-switch" aria-hidden="true"><i /></span>
    </label>
  )
}

export function AppearanceSettings({ userId, appearance, onSave }) {
  const storedAppearance = normalizeAppearance(appearance)
  const [draft, setDraft] = useState(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const [saving, setSaving] = useState(false)
  const saveRequestRef = useRef(0)

  const working = draft ?? storedAppearance
  const presetId = working.preset
  const currentPreset = PRESETS[presetId]
  const values = working.parameters[presetId]

  function updatePreset(nextPreset) {
    setDraft(previous => ({ ...(previous ?? storedAppearance), preset: nextPreset }))
    setFeedback(null)
  }

  function updateParameter(name, value) {
    setDraft(previous => {
      const current = previous ?? storedAppearance
      return {
        ...current,
        parameters: {
          ...current.parameters,
          [presetId]: { ...current.parameters[presetId], [name]: value },
        },
      }
    })
    setFeedback(null)
  }

  function resetCurrentPreset() {
    const presetDefaults = defaultsFor(presetId)
    setDraft(previous => {
      const current = previous ?? storedAppearance
      return {
        ...current,
        parameters: { ...current.parameters, [presetId]: presetDefaults },
      }
    })
    setFeedback(null)
  }

  function cancelChanges() {
    setDraft(null)
    setAdvancedOpen(false)
    setFeedback(null)
  }

  async function saveChanges(event) {
    event.preventDefault()
    if (saving) return
    const requestNumber = ++saveRequestRef.current
    setSaving(true)
    setFeedback(null)
    try {
      await onSave(working)
      if (saveRequestRef.current !== requestNumber) return
      setDraft(null)
      setFeedback({ tone: 'success', text: '背景已保存。' })
    } catch (error) {
      if (saveRequestRef.current === requestNumber) {
        setFeedback({ tone: 'danger', text: error?.message || '背景保存失败，请重试。' })
      }
    } finally {
      if (saveRequestRef.current === requestNumber) setSaving(false)
    }
  }

  return (
    <section className="appearance-settings interface-panel" aria-labelledby="appearance-title">
      <header className="appearance-heading">
        <div>
          <h2 id="appearance-title">外观设置</h2>
          <p>选择页面背景。偏好按当前账号保存在工作台中。</p>
        </div>
      </header>

      <form className="appearance-form" onSubmit={saveChanges}>
        <div className="appearance-overview">
          <section className="appearance-preview-panel" aria-labelledby="appearance-preview-title">
            <div className="appearance-section-heading">
              <h3 id="appearance-preview-title">实时预览</h3>
              <div className="appearance-preview-status">
                {values.interactive && <span className="appearance-preview-hint">移动鼠标体验互动</span>}
                <span className="appearance-preview-chip">{currentPreset.title}</span>
              </div>
            </div>
            <div className="appearance-live-preview" data-testid="appearance-live-preview">
              <BackgroundArt key={presetId} preset={presetId} values={values} scene="preview" />
              <div className="appearance-preview-content">
                <div className="appearance-preview-context">
                  <span className="appearance-preview-mark" aria-hidden="true">事</span>
                  <div>
                    <strong>事项看板</strong>
                    <span>今天待办</span>
                  </div>
                  <span className="appearance-preview-count">4 项待处理</span>
                </div>
                <article className="appearance-preview-card">
                  <div className="appearance-preview-card-meta">
                    <span className="appearance-preview-source">网页提交</span>
                    <span className="appearance-preview-state"><i aria-hidden="true" />待处理</span>
                  </div>
                  <h4>确认发布清单归档位置</h4>
                  <p>请在 45 分钟内确认归档位置，并通知值班同事。</p>
                  <div className="appearance-preview-card-footer">
                    <span>今天 15:52</span>
                    <span className="appearance-preview-owner"><i aria-hidden="true">林</i>林宁</span>
                  </div>
                </article>
              </div>
            </div>
          </section>

          <section className="appearance-presets-panel" aria-labelledby="appearance-presets-title">
            <div className="appearance-section-heading">
              <div>
                <h3 id="appearance-presets-title">默认背景</h3>
                <p>点选后立即预览，保存后用于工作台页面。</p>
              </div>
            </div>
            <div className="appearance-preset-grid" role="group" aria-label="选择页面背景">
              {PRESET_ORDER.map(id => {
                const preset = PRESETS[id]
                if (!preset) return null
                const selected = id === presetId
                return (
                  <button key={id} className="appearance-preset-option" type="button"
                    aria-pressed={selected} aria-label={preset.title}
                    onClick={() => updatePreset(id)} disabled={saving} data-testid={`appearance-preset-${id}`}>
                    <span className="appearance-preset-art" aria-hidden="true">
                      <BackgroundArt preset={id} values={defaultsFor(id)} scene="swatch" />
                      <span className="appearance-preset-check" aria-hidden="true">✓</span>
                    </span>
                    <span className="appearance-preset-name">{preset.title}</span>
                  </button>
                )
              })}
            </div>
          </section>
        </div>

        <details className="appearance-advanced" open={advancedOpen} onToggle={event => setAdvancedOpen(event.currentTarget.open)}>
          <summary>
            <span>
              <strong>高级设置</strong>
              <small>调整当前背景的颜色、参数与动效</small>
            </span>
            <span className="appearance-disclosure-icon" aria-hidden="true" />
          </summary>
          <div className="appearance-advanced-body">
            {currentPreset.colors.length > 0 && <section className="appearance-control-group" aria-labelledby="appearance-colors-title">
              <h3 id="appearance-colors-title">颜色</h3>
              <div className="appearance-color-grid">
                {currentPreset.colors.map(color => (
                  <label className="appearance-control appearance-color-control" key={color.name}>
                    <span>{color.label}</span>
                    <span className="appearance-color-input-wrap">
                      <input type="color" name={color.name} aria-label={color.label} value={values[color.name]} disabled={saving}
                        onChange={event => updateParameter(color.name, event.target.value)} />
                      <output>{values[color.name]}</output>
                    </span>
                  </label>
                ))}
              </div>
            </section>}

            {currentPreset.ranges.length > 0 && <section className="appearance-control-group" aria-labelledby="appearance-parameters-title">
              <h3 id="appearance-parameters-title">参数</h3>
              <div className="appearance-range-grid">
                {currentPreset.ranges.map(range => {
                  const value = values[range.name]
                  return (
                    <label className="appearance-control appearance-range-control" key={range.name}>
                      <span className="appearance-control-label">
                        <span>{range.label}</span>
                        <output aria-hidden="true">{displayRangeValue(value, range)}</output>
                      </span>
                      <input type="range" name={range.name} min={range.min} max={range.max} step={range.step}
                        disabled={saving}
                        value={value} aria-label={range.label} aria-valuetext={displayRangeValue(value, range)}
                        onChange={event => updateParameter(range.name, Number(event.target.value))} />
                    </label>
                  )
                })}
              </div>
            </section>}

            {currentPreset.choices.length > 0 && <section className="appearance-control-group" aria-labelledby="appearance-choices-title">
              <h3 id="appearance-choices-title">效果</h3>
              <div className="appearance-choice-grid">
                {currentPreset.choices.map(choice => (
                    <div className="appearance-control appearance-choice-control" key={choice.name}>
                      <label htmlFor={`appearance-choice-${presetId}-${choice.name}`}>{choice.label}</label>
                      <WorkbenchSelect id={`appearance-choice-${presetId}-${choice.name}`} aria-label={choice.label}
                        className="appearance-select" value={values[choice.name]} disabled={saving}
                        onChange={event => updateParameter(choice.name, event.target.value)}>
                        {choice.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                      </WorkbenchSelect>
                    </div>
                ))}
              </div>
            </section>}

            {presetId !== 'plain' && <section className="appearance-control-group appearance-motion-group" aria-labelledby="appearance-motion-title">
              <h3 id="appearance-motion-title">动效</h3>
              <div className="appearance-motion-grid">
                <MotionToggle name="animated" label="启用背景动效" description="关闭后显示静态背景。"
                  checked={values.animated} disabled={saving} onChange={updateParameter} />
                <MotionToggle name="interactive" label="跟随鼠标" description="移动鼠标时，背景会随指针变化。"
                  checked={values.interactive} disabled={saving || !values.animated || values.speed === 0} onChange={updateParameter} />
              </div>
            </section>}

            <button className="button secondary appearance-reset" type="button" onClick={resetCurrentPreset} disabled={saving}>
              恢复默认参数
            </button>
          </div>
        </details>

        <div className="appearance-save-row">
          <div className="appearance-feedback" aria-live="polite" role={feedback?.tone === 'danger' ? 'alert' : 'status'}
            data-tone={feedback?.tone || undefined}>{feedback?.text || ''}</div>
          <div className="appearance-actions">
            <button className="button quiet" type="button" onClick={cancelChanges} disabled={saving}>取消修改</button>
            <button className="button primary" type="submit" disabled={saving || userId === null || userId === undefined || String(userId).trim() === ''}>
              {saving ? '正在保存…' : '保存背景'}
            </button>
          </div>
        </div>
      </form>
    </section>
  )
}
