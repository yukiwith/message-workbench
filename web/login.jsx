import React, { useState } from 'react'

export function LoginPage({ busy, error, onSubmit, onRetry }) {
  const [username, setUsername] = useState('admin')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)

  const submit = async event => {
    event.preventDefault()
    setLoading(true)
    try {
      await onSubmit({ username, password })
      setPassword('')
    } catch {
      // The parent owns and renders the authentication error.
    } finally {
      setLoading(false)
    }
  }

  const story = (
    <section className="login-story" aria-labelledby="login-story-title">
      <div className="login-brand">
        <span className="brand-mark" aria-hidden="true"><i /></span>
        <span className="brand-name">消息工作台</span>
      </div>

      <div className="login-story-copy">
        <h2 id="login-story-title">企微连接管理</h2>
        <p className="login-story-description">查看当前账号有权访问的事项、群聊与连接状态。</p>
      </div>

      <p className="login-story-footer">消息工作台 <span aria-hidden="true">·</span> 本机数据保存在当前电脑</p>
    </section>
  )

  if (busy) {
    return (
      <main className="login" aria-label="消息工作台">
        <div className="login-card">
          {story}
          <section className="login-panel">
            <p className="login-status" role="status">正在连接本机工作台…</p>
          </section>
        </div>
      </main>
    )
  }

  return (
    <main className="login">
      <div className="login-card">
        {story}
        <section className="login-panel" aria-labelledby="login-title">
          <header className="login-heading">
            <h1 id="login-title">工作台登录</h1>
          </header>

          <form className="login-form" data-testid="login-form" onSubmit={submit}>
            <label className="login-label" htmlFor="login-username">本机账号</label>
            <input
              className="input login-input"
              id="login-username"
              data-testid="login-username"
              name="username"
              autoComplete="username"
              value={username}
              onChange={event => setUsername(event.target.value)}
              minLength={3}
              maxLength={64}
              required
            />
            <label className="login-label" htmlFor="login-password">口令</label>
            <input
              className="input login-input"
              id="login-password"
              data-testid="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={event => setPassword(event.target.value)}
              required
            />
            {error && (
              <div className="banner login-status" data-tone="danger" role="alert">
                <span>{error}</span>
                {onRetry && <button className="quiet-link login-retry" type="button" onClick={onRetry}>重新连接</button>}
              </div>
            )}
            <button
              className="button primary login-submit auth-submit"
              data-testid="login-submit"
              type="submit"
              disabled={loading || !username || !password}
            >
              {loading ? '正在登录…' : '登录'}
            </button>
          </form>

          <div className="login-demo">
            <details className="auth-password-help">
              <summary>管理员口令恢复</summary>
              <p>空数据目录首次初始化时，随机口令在交互终端显示一次。若没有保存，在启动终端按 <kbd>Ctrl+C</kbd> 停止服务，再运行下面的命令。</p>
              <code>npm run workbench -- user reset-password --username admin</code>
              <p>按提示输入两遍新口令，然后运行 <code>npm start</code>，用 <code>admin</code> 和新口令登录。</p>
            </details>
          </div>
        </section>
      </div>
    </main>
  )
}
