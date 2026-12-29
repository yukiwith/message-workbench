import React, { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import '../../../web/main.jsx'
import './motion.css'

const workbench = document.getElementById('root')

// Start each fresh demonstration on the populated release workspace.
try {
  if (localStorage.getItem('message-workbench.motion-preview-seed') !== __PREVIEW_RELEASE_WORKSPACE__) {
    localStorage.setItem('message-workbench.workspace', __PREVIEW_RELEASE_WORKSPACE__)
    localStorage.setItem('message-workbench.motion-preview-seed', __PREVIEW_RELEASE_WORKSPACE__)
  }
} catch { /* Local preferences are optional. */ }

function useLoginForm() {
  const [form, setForm] = useState(null)
  useEffect(() => {
    const update = () => setForm(workbench.querySelector('.login-form'))
    const observer = new MutationObserver(update)
    observer.observe(workbench, { subtree: true, childList: true })
    update()
    return () => observer.disconnect()
  }, [])
  return form
}

function DemoAccounts({ form }) {
  function fillAccount(username) {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    for (const [name, value] of [['username', username], ['password', 'motion-demo']]) {
      const input = form.elements.namedItem(name)
      setValue.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    requestAnimationFrame(() => form.querySelector('button[type="submit"]')?.focus())
  }

  return createPortal(
    <div className="preview-accounts" role="group" aria-label="填入演示账号">
      <button type="button" onClick={() => fillAccount('admin')}>填入管理员账号</button>
      <button type="button" onClick={() => fillAccount('member')}>填入成员账号</button>
    </div>,
    form,
  )
}

function getStoredMode() {
  try { return sessionStorage.getItem('workbench-preview-motion') !== 'off' } catch { return true }
}

function MotionPreview() {
  const [enabled, setEnabled] = useState(getStoredMode)
  const loginForm = useLoginForm()

  useEffect(() => {
    const mode = enabled ? 'on' : 'off'
    document.documentElement.dataset.workbenchMotion = mode
    try { sessionStorage.setItem('workbench-preview-motion', mode) } catch { /* Preview still works. */ }
  }, [enabled])

  return <>
    <div className="preview-bar">
      <div className="preview-name"><strong>动效原型</strong><span>演示数据</span></div>
      <div className="preview-modes" role="group" aria-label="对照显示">
        <button type="button" aria-pressed={!enabled} onClick={() => setEnabled(false)}>原样</button>
        <button type="button" aria-pressed={enabled} onClick={() => setEnabled(true)}>动效</button>
      </div>
    </div>
    {loginForm && <DemoAccounts form={loginForm} />}
  </>
}

createRoot(document.getElementById('motion-preview')).render(<MotionPreview />)
