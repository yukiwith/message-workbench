import React, { forwardRef, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import './workbench-select.css'

function readLabel(children) {
  return React.Children.toArray(children).map(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child)
    return React.isValidElement(child) ? readLabel(child.props.children) : ''
  }).join('')
}

function readOptions(children) {
  const result = []
  React.Children.forEach(children, child => {
    if (!React.isValidElement(child)) return
    if (child.type === 'optgroup') {
      React.Children.forEach(child.props.children, option => {
        if (!React.isValidElement(option) || option.type !== 'option') return
        result.push({
          value: String(option.props.value ?? readLabel(option.props.children)),
          label: option.props.label || readLabel(option.props.children),
          disabled: Boolean(child.props.disabled || option.props.disabled),
          group: child.props.label || '',
        })
      })
      return
    }
    if (child.type === 'option') result.push({
      value: String(child.props.value ?? readLabel(child.props.children)),
      label: child.props.label || readLabel(child.props.children),
      disabled: Boolean(child.props.disabled),
      group: '',
    })
  })
  return result
}

const WorkbenchSelect = forwardRef(function WorkbenchSelect({
  children,
  className,
  value,
  defaultValue,
  onChange,
  disabled = false,
  name,
  form,
  required,
  autoFocus,
  ...attributes
}, forwardedRef) {
  const id = useId().replaceAll(':', '')
  const options = useMemo(() => readOptions(children), [children])
  const [uncontrolledValue, setUncontrolledValue] = useState(() => String(defaultValue ?? options[0]?.value ?? ''))
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [position, setPosition] = useState(null)
  const buttonRef = useRef(null)
  const nativeRef = useRef(null)
  const popupRef = useRef(null)
  const typeBuffer = useRef('')
  const typeTimer = useRef(0)
  const controlled = value !== undefined
  const selectedValue = String(controlled ? value : uncontrolledValue)
  const selectedIndex = Math.max(0, options.findIndex(option => option.value === selectedValue))
  const selected = options[selectedIndex]
  const displayLabel = selected?.label || attributes['aria-label'] || '请选择'
  const dialog = open ? buttonRef.current?.closest('dialog[open]') : null
  const popupId = `workbench-select-options-${id}`

  function positionMenu() {
    const trigger = buttonRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const gutter = 8
    const availableWidth = Math.max(0, window.innerWidth - gutter * 2)
    const width = Math.min(Math.max(rect.width, 220), availableWidth)
    let left = rect.left
    if (left + width > window.innerWidth - gutter) left = rect.right - width
    left = Math.max(gutter, Math.min(left, window.innerWidth - width - gutter))
    const roomBelow = Math.max(0, window.innerHeight - rect.bottom - gutter)
    const roomAbove = Math.max(0, rect.top - gutter)
    const maxHeight = Math.min(330, Math.max(roomBelow, roomAbove), Math.max(0, window.innerHeight - gutter * 2))
    const placeAbove = roomBelow < Math.min(224, maxHeight) && roomAbove > roomBelow
    setPosition({ left, width, maxHeight, side: placeAbove ? 'above' : 'below', anchor: placeAbove ? rect.top : rect.bottom })
  }

  useEffect(() => {
    if (!open) return undefined
    positionMenu()
    window.addEventListener('resize', positionMenu)
    window.addEventListener('scroll', positionMenu, true)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(positionMenu)
    if (buttonRef.current) observer?.observe(buttonRef.current)
    if (dialog) observer?.observe(dialog)
    return () => {
      window.removeEventListener('resize', positionMenu)
      window.removeEventListener('scroll', positionMenu, true)
      observer?.disconnect()
    }
  }, [open, dialog])

  useEffect(() => {
    if (!open) return undefined
    popupRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
    return undefined
  }, [open, activeIndex])

  useEffect(() => () => window.clearTimeout(typeTimer.current), [])

  useImperativeHandle(forwardedRef, () => ({
    focus(options) { buttonRef.current?.focus(options) },
    blur() { buttonRef.current?.blur() },
    get value() { return nativeRef.current?.value ?? selectedValue },
  }), [selectedValue])

  useEffect(() => {
    if (autoFocus) buttonRef.current?.focus()
  }, [autoFocus])

  function closeMenu(restoreFocus = true) {
    setOpen(false)
    setPosition(null)
    if (restoreFocus) buttonRef.current?.focus({ preventScroll: true })
  }

  function openMenu(nextIndex = selectedIndex) {
    if (disabled) return
    const safeIndex = options[nextIndex]?.disabled ? options.findIndex(option => !option.disabled) : nextIndex
    setActiveIndex(safeIndex < 0 ? 0 : safeIndex)
    setOpen(true)
  }

  function choose(option) {
    if (!option || option.disabled) return
    if (!controlled) setUncontrolledValue(option.value)
    if (nativeRef.current) nativeRef.current.value = option.value
    onChange?.({
      target: nativeRef.current,
      currentTarget: nativeRef.current,
      type: 'change',
      nativeEvent: null,
      preventDefault() {},
      stopPropagation() {},
    })
    closeMenu()
  }

  function stepActive(direction) {
    if (!options.length) return
    for (let step = 1; step <= options.length; step += 1) {
      const next = (activeIndex + direction * step + options.length) % options.length
      if (!options[next].disabled) {
        setActiveIndex(next)
        return
      }
    }
  }

  function handleTriggerKeyDown(event) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (open) stepActive(event.key === 'ArrowDown' ? 1 : -1)
      else openMenu(event.key === 'ArrowDown' ? selectedIndex : Math.max(0, selectedIndex - 1))
    } else if ((event.key === 'Enter' || event.key === ' ') && !open) {
      event.preventDefault()
      openMenu()
    } else if ((event.key === 'Enter' || event.key === ' ') && open) {
      event.preventDefault()
      choose(options[activeIndex])
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      closeMenu()
    } else if (event.key === 'Home' && open) {
      event.preventDefault()
      const first = options.findIndex(option => !option.disabled)
      if (first >= 0) setActiveIndex(first)
    } else if (event.key === 'End' && open) {
      event.preventDefault()
      const last = options.findLastIndex(option => !option.disabled)
      if (last >= 0) setActiveIndex(last)
    } else if (event.key === 'Tab' && open) {
      closeMenu(false)
    } else if (event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
      typeBuffer.current += event.key.toLocaleLowerCase('zh-CN')
      window.clearTimeout(typeTimer.current)
      typeTimer.current = window.setTimeout(() => { typeBuffer.current = '' }, 700)
      const start = open ? activeIndex + 1 : selectedIndex
      const ordered = options.map((option, index) => ({ option, index }))
      const found = [...ordered.slice(start), ...ordered.slice(0, start)]
        .find(({ option }) => !option.disabled && option.label.toLocaleLowerCase('zh-CN').startsWith(typeBuffer.current))
      if (found) {
        setActiveIndex(found.index)
        if (!open) choose(found.option)
        else event.preventDefault()
      }
    }
  }

  useEffect(() => {
    if (!open) return undefined
    function onOutside(event) {
      if (buttonRef.current?.contains(event.target) || popupRef.current?.contains(event.target)) return
      closeMenu(false)
    }
    document.addEventListener('pointerdown', onOutside)
    return () => document.removeEventListener('pointerdown', onOutside)
  }, [open])

  const popup = <div
    ref={popupRef}
    className="workbench-select-popup"
    data-side={position?.side}
    style={position ? {
      left: `${position.left}px`,
      width: `${position.width}px`,
      maxHeight: `${position.maxHeight}px`,
      top: position.side === 'below' ? `${position.anchor + 5}px` : undefined,
      bottom: position.side === 'above' ? `${window.innerHeight - position.anchor + 5}px` : undefined,
    } : undefined}
  >
    <div
      id={popupId}
      className="workbench-select-options"
      role="listbox"
      aria-label={`${displayLabel}选项`}
      aria-activedescendant={`${popupId}-${activeIndex}`}
    >
      {options.map((option, index) => <div
        id={`${popupId}-${index}`}
        className="workbench-select-option"
        key={`${option.group}-${option.value}-${index}`}
        role="option"
        aria-selected={option.value === selectedValue}
        aria-disabled={option.disabled || undefined}
        data-active={index === activeIndex || undefined}
        tabIndex={-1}
        onPointerMove={event => { if (event.pointerType !== 'touch' && !option.disabled) setActiveIndex(index) }}
        onClick={() => choose(option)}
      >
        {option.group && (index === 0 || options[index - 1]?.group !== option.group)
          && <span className="workbench-select-group">{option.group}</span>}
        <span>{option.label}</span>
        {option.value === selectedValue && <span className="workbench-select-check" aria-hidden="true">✓</span>}
      </div>)}
    </div>
  </div>

  return <>
    <select
      ref={nativeRef}
      className="workbench-select-native"
      name={name}
      form={form}
      value={selectedValue}
      disabled={disabled}
      required={required}
      tabIndex={-1}
      aria-hidden="true"
      onChange={() => {}}
    >{children}</select>
    <button
      {...attributes}
      ref={buttonRef}
      className={['input', 'workbench-select-trigger', className].filter(Boolean).join(' ')}
      type="button"
      role="combobox"
      aria-haspopup="listbox"
      data-value={selectedValue}
      aria-expanded={open}
      aria-controls={open ? popupId : undefined}
      aria-activedescendant={open ? `${popupId}-${activeIndex}` : undefined}
      aria-disabled={disabled || undefined}
      disabled={disabled}
      onClick={() => { if (open) closeMenu(false); else openMenu() }}
      onKeyDown={handleTriggerKeyDown}
    >
      <span className="workbench-select-value">{displayLabel}</span>
      <span className="workbench-select-chevron" aria-hidden="true" />
    </button>
    {open && position && createPortal(popup, dialog || document.body)}
  </>
})

WorkbenchSelect.displayName = 'WorkbenchSelect'
export { WorkbenchSelect }
