import React, { useEffect, useRef, useState } from 'react'

const invalidCredentialCharacters = /[\p{Cc}\p{Cs}]/u

function VerificationChecks({ label, checks }) {
  return <div className="channel-enable-check-list" aria-label={label} aria-live="polite">
    {checks.map(([name, ready, waiting, confirmed = '✓ 已核验']) => <div className="channel-enable-check-row" data-ready={Boolean(ready)} key={name}>
      <strong>{name}</strong><span className="muted small">{ready ? confirmed : waiting}</span>
    </div>)}
  </div>
}

export function WeComBindingDetails({ connection, progress, user, error, onConfigureCredentials }) {
  const { phase, challenge, verifiedSender } = progress ?? {}
  const { configured, gatewayOnline, directVerified } = progress?.checks ?? {}
  const privateIdentityReused = progress?.privateIdentityReused === true
  const privateIdentityVerified = Boolean(directVerified)
  const identityMatches = Boolean(connection?.id && progress?.connection?.id === connection.id)
  const canConfigureCredentials = identityMatches && phase === 'awaiting_credentials'
    && progress?.canConfigureCredentials === true && typeof onConfigureCredentials === 'function'
  const currentUser = user?.displayName || user?.username
  const configurationStatus = phase === 'awaiting_credentials' ? '等待配置机器人凭据'
    : phase === 'provider_conflict' ? '等待暂停 OpenClaw 原企微收发'
      : phase === 'awaiting_bridge' ? '等待本机实时桥接' : '正在核验获准机器人配置与原收发交接'
  const [botId, setBotId] = useState('')
  const [secret, setSecret] = useState('')
  const [credentialError, setCredentialError] = useState('')
  const [savingCredentials, setSavingCredentials] = useState(false)
  const botIdInput = useRef(null)
  const secretInput = useRef(null)

  function clearCredentialInputs() {
    setBotId('')
    setSecret('')
    setCredentialError('')
    if (botIdInput.current) botIdInput.current.value = ''
    if (secretInput.current) secretInput.current.value = ''
  }

  useEffect(() => {
    if (canConfigureCredentials) return
    setBotId('')
    setSecret('')
    setCredentialError('')
    if (botIdInput.current) botIdInput.current.value = ''
    if (secretInput.current) secretInput.current.value = ''
  }, [canConfigureCredentials])

  function submitCredentials(event) {
    event.preventDefault()
    if (!canConfigureCredentials || savingCredentials) return

    const submittedBotId = botId
    const submittedSecret = secret
    const botIdLength = [...submittedBotId].length
    if (!submittedBotId
        || submittedBotId !== submittedBotId.trim() || submittedBotId.includes('\0')
        || invalidCredentialCharacters.test(submittedBotId) || botIdLength > 256) {
      setCredentialError('请输入有效的 Bot ID（不超过 256 个字符）。')
      return
    }
    if (!submittedSecret.trim() || submittedSecret !== submittedSecret.trim()
        || invalidCredentialCharacters.test(submittedSecret)
        || [...submittedSecret].length > 4096) {
      setCredentialError('请输入有效的 Secret。')
      return
    }

    setSavingCredentials(true)
    let request
    try {
      request = onConfigureCredentials({
        connectionId: connection.id,
        expectedVersion: progress.connection.version,
        botId: submittedBotId,
        secret: submittedSecret,
      })
    } catch {
      clearCredentialInputs()
      setCredentialError('无法提交本机配置，请稍后重试。')
      setSavingCredentials(false)
      return
    }
    clearCredentialInputs()
    void Promise.resolve(request).catch(() => false).finally(() => {
      clearCredentialInputs()
      setSavingCredentials(false)
    })
  }

  const formHelp = phase === 'provider_conflict'
    ? '请先暂停 OpenClaw 原企微收发，再等待本机实时桥接继续核验。'
    : phase === 'awaiting_bridge'
      ? ''
      : phase === 'awaiting_credentials' && !canConfigureCredentials
        ? '当前连接尚未取得本机凭据录入权限，请由本机 OpenClaw 操作者完成配置。' : ''

  return <div className="stack">
    {connection && <p>新连接标识 · <strong>{connection.id}</strong></p>}
    {formHelp && !configured && <p>{formHelp}</p>}
    <VerificationChecks label="企微绑定核验" checks={[
      ['本机企微配置', configured, connection ? configurationStatus : '正在登记连接'],
      ['新连接签名范围与 Gateway 在线', gatewayOnline, '等待新连接在线'],
      ['本人私聊', privateIdentityVerified, '等待本人私聊核验', privateIdentityReused
        ? `✓ 已匹配此前核验的本人私聊${verifiedSender ? `「${verifiedSender}」` : ''}`
        : '✓ 已核验'],
    ]} />
    {canConfigureCredentials && <form className="wecom-credentials stack" aria-labelledby="wecom-credentials-title"
      autoComplete="off" noValidate onSubmit={submitCredentials}>
      <div>
        <h3 id="wecom-credentials-title">配置本机企微机器人</h3>
        <p className="small muted">填入获准机器人的凭据。保存到本机 OpenClaw 后，核验自动继续。</p>
      </div>
      <label className="field" htmlFor="wecom-bot-id">Bot ID
        <input ref={botIdInput} id="wecom-bot-id" className="input" type="text" required maxLength={256}
          spellCheck={false} autoCapitalize="none" autoComplete="off" placeholder="填入机器人的 Bot ID"
          value={botId} disabled={savingCredentials} onChange={event => {
            setBotId(event.target.value)
            setCredentialError('')
          }} />
      </label>
      <label className="field" htmlFor="wecom-bot-secret">Secret
        <input ref={secretInput} id="wecom-bot-secret" className="input" type="password" required
          autoComplete="off" placeholder="填入机器人的 Secret" value={secret} disabled={savingCredentials}
          onChange={event => {
            setSecret(event.target.value)
            setCredentialError('')
          }} />
      </label>
      {credentialError && <p className="banner" data-tone="warning" role="alert">{credentialError}</p>}
      <div><button type="submit" className="button primary" disabled={savingCredentials || !botId.trim() || !secret.trim()}>
        {savingCredentials ? '正在保存…' : '保存配置'}
      </button></div>
    </form>}
    {challenge && !privateIdentityVerified && <div className="highlight-box stack">
      <p className="small muted">本人私聊核验码</p>
      <p><code id="wecom-binding-challenge" aria-label="本人私聊核验码">{challenge.code}</code></p>
      <p className="small muted">在企业微信向该机器人单独发送核验码，收到匹配消息后会自动继续。</p>
    </div>}
    {phase === 'ready' && <div className="banner" data-tone="info">
      <strong>授权内容</strong>
      <p>将已核验的企微发送者{verifiedSender ? `「${verifiedSender}」` : ''}映射到当前账号{currentUser ? `「${currentUser}」` : ''}，并允许该本人私聊收件、查询和回复。</p>
    </div>}
    {error && <p className="banner" data-tone="warning" role="alert">{error}</p>}
  </div>
}

export function EnableConnectionDetails({ connection, readiness, error }) {
  const { gatewayOnline, intakeAuthorized, senderMapped, canEnable } = readiness ?? {}
  return <div className="stack">
    <p>连接标识 · <strong>{connection.id}</strong></p>
    <VerificationChecks label="启用前置条件" checks={[
      ['Gateway 在线', gatewayOnline, '等待 Gateway 按当前授权版本重新确认在线'],
      ['收件会话已授权', intakeAuthorized, '等待授权收件会话'],
      ['发送者映射已核验', senderMapped, '等待映射到活跃成员'],
    ]} />
    {error ? <p className="banner" data-tone="warning" role="alert">{error}</p>
      : !canEnable && <p className="banner" data-tone="warning" role="status">
        {gatewayOnline ? '所有启用条件通过后即可确认启用。' : 'Gateway 确认在线后即可确认启用。'}
      </p>}
  </div>
}
