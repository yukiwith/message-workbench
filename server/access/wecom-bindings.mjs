import { randomBytes, timingSafeEqual } from 'node:crypto'
import { normalizeCapabilities } from './connections.mjs'
import { ApiError, checkVersion, forbidden, notFound } from './problem.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'
import { isProviderId } from '../core/validation.mjs'
import { resolveBridgeConnectionIds } from '../bridge/wecom-scope.mjs'

const challengeLifetimeMs = 5 * 60 * 1000
const gatewayLeaseMs = 12 * 1000
const capabilityNames = ['intake', 'query', 'reply', 'group', 'media', 'proactive']
const unverifiedCapabilities = Object.fromEntries(capabilityNames.map(name => [name, 'unverified']))
const wecomCapabilities = new Set(['intake', 'query', 'reply'])

const connectionColumns = `
  SELECT id, workspace_id, channel, label, status, provider_account_id,
    capabilities_json, version, authorization_version, gateway_state, gateway_version,
    gateway_plugin_version, gateway_observed_at, gateway_reported_authorization_version,
    intake_authorized_at, retain_local_configuration, updated_at
  FROM connections
`

function invalidInput(detail) {
  throw new ApiError(422, 'INVALID_INPUT', detail)
}

function requirePositiveVersion(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) invalidInput(`${field} 须为正整数。`)
}

function connectionView(row, bindingRequired = false) {
  return {
    id: row.id,
    channel: row.channel,
    label: row.label,
    status: row.status,
    version: row.version,
    authorizationVersion: row.authorization_version,
    capabilities: JSON.parse(row.capabilities_json),
    bindingRequired,
    updatedAt: new Date(row.updated_at).toISOString(),
  }
}

function requireConnection(db, workspaceId, connectionId) {
  const row = db.prepare(`${connectionColumns} WHERE workspace_id = ? AND id = ?`)
    .get(workspaceId, connectionId)
  if (!row) throw notFound()
  if (row.channel !== 'wecom') throw new ApiError(409, 'BINDING_CONFLICT', '此核验流程仅适用于企业微信连接。')
  return row
}

function sameBytes(left, right) {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function isOnlineLease(connection, binding, timestamp) {
  if (binding.phase === 'authorized') {
    return connection.gateway_state === 'online'
      && Number.isSafeInteger(connection.gateway_observed_at)
      && timestamp >= connection.gateway_observed_at
      && timestamp - connection.gateway_observed_at <= gatewayLeaseMs
      && Number.isSafeInteger(connection.gateway_reported_authorization_version)
      && connection.gateway_reported_authorization_version <= connection.authorization_version
  }
  return connection.gateway_state === 'online'
    && Number.isSafeInteger(binding.online_at)
    && timestamp >= binding.online_at
    && timestamp - binding.online_at <= gatewayLeaseMs
    && binding.online_authorization_version === connection.authorization_version
    && connection.gateway_reported_authorization_version === connection.authorization_version
    && connection.gateway_observed_at === binding.online_at
    && binding.gateway_version === connection.gateway_version
    && binding.plugin_version === connection.gateway_plugin_version
}

function requiredCapabilitiesReady(connection) {
  const capabilities = JSON.parse(connection.capabilities_json)
  return [...wecomCapabilities].every(name => capabilities[name] === 'available')
}

function hasPrivateChallengeProof(binding) {
  return Boolean(binding.verified_sender_id
    && binding.verified_conversation_id === binding.verified_sender_id
    && binding.proof_message_digest && binding.proof_verified_at)
}

function canAuthorize(connection, binding, timestamp, reusedIdentity = null) {
  return connection.status === 'disabled'
    && Boolean(connection.provider_account_id)
    && binding.phase === 'ready'
    && binding.provider_account_id === connection.provider_account_id
    && (hasPrivateChallengeProof(binding) || Boolean(reusedIdentity))
    && isOnlineLease(connection, binding, timestamp)
    && requiredCapabilitiesReady(connection)
}

function bindingCode(bridgeDigest, row) {
  return `WB-${bridgeDigest('wecom-binding-challenge', [
    row.workspace_id,
    row.anchor_connection_id,
    row.connection_id,
    row.revision,
    row.online_authorization_version,
    row.challenge_seed,
  ]).slice(0, 12)}`
}

function activePhase(binding, connection, timestamp, reusedIdentity = null) {
  if (binding.phase === 'authorized') return 'authorized'
  if (binding.phase === 'awaiting_credentials' || binding.phase === 'provider_conflict') return binding.phase
  if ((hasPrivateChallengeProof(binding) || reusedIdentity)
      && isOnlineLease(connection, binding, timestamp)
      && requiredCapabilitiesReady(connection)) return 'ready'
  if (isOnlineLease(connection, binding, timestamp)
      && requiredCapabilitiesReady(connection)) return 'awaiting_challenge'
  if (binding.phase === 'awaiting_bridge') return 'awaiting_bridge'
  return 'connecting'
}

export function createWecomBindingService(db, {
  requireMember,
  recordAudit,
  recordVerifiedReferences,
  bridgeDigest,
  bridgeKeys = new Map(),
  writeWeComCredentials,
  now = Date.now,
}) {
  if (!db || typeof db.prepare !== 'function'
      || typeof requireMember !== 'function'
      || typeof recordAudit !== 'function'
      || typeof recordVerifiedReferences !== 'function'
      || typeof bridgeDigest !== 'function'
      || !(bridgeKeys instanceof Map)
      || (writeWeComCredentials !== undefined && typeof writeWeComCredentials !== 'function')
      || typeof now !== 'function') {
    throw new TypeError('企微连接核验依赖项不完整。')
  }

  const getConnection = db.prepare(`${connectionColumns} WHERE id = ?`)
  const getBinding = db.prepare('SELECT * FROM wecom_bindings WHERE connection_id = ?')
  const latestForAnchor = db.prepare(`
    SELECT * FROM wecom_bindings WHERE anchor_connection_id = ?
    ORDER BY revision DESC LIMIT 1
  `)
  const latestRevision = db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM wecom_bindings WHERE anchor_connection_id = ?')
  const latestPriorBound = db.prepare(`
    SELECT b.*, c.status AS prior_status, c.gateway_state AS prior_gateway_state,
      c.retain_local_configuration AS prior_retain_local_configuration,
      c.provider_account_id AS prior_connection_provider_account_id
    FROM wecom_bindings b
    JOIN connections c ON c.workspace_id = b.workspace_id AND c.id = b.connection_id
    WHERE b.anchor_connection_id = ? AND b.revision < ? AND b.provider_account_id IS NOT NULL
    ORDER BY b.revision DESC LIMIT 1
  `)
  const getIdentityRoot = db.prepare(`
    SELECT b.*, c.channel AS root_channel, c.provider_account_id AS root_connection_provider_account_id
    FROM wecom_bindings b
    JOIN connections c ON c.workspace_id = b.workspace_id AND c.id = b.connection_id
    WHERE b.connection_id = ?
  `)
  const currentMembership = db.prepare(`
    SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'active' AND u.status = 'active'
  `)
  const localCredentialAdmin = db.prepare(`
    SELECT 1 FROM users WHERE id = ? AND status = 'active' AND can_configure_local_wecom = 1
  `)
  const otherLiveBot = db.prepare(`
    SELECT 1 FROM connections
    WHERE channel = 'wecom' AND provider_account_id = ? AND status <> 'revoked' AND id <> ?
  `)
  let savingCredentialsFor = null
  const priorAuthorizedDirect = db.prepare(`
    SELECT provider_conversation_id
    FROM conversation_access
    WHERE workspace_id = ? AND connection_id = ? AND type = 'direct'
      AND allow_intake = 1 AND allow_query = 1 AND allow_reply = 1
  `)
  const priorAuthorizedSender = db.prepare(`
    SELECT member_user_id FROM sender_mappings
    WHERE workspace_id = ? AND connection_id = ? AND provider_sender_id = ?
  `)
  const candidateDirectReferences = db.prepare(`
    SELECT provider_conversation_id, allow_intake, allow_query, allow_reply
    FROM conversation_access
    WHERE workspace_id = ? AND connection_id = ? AND type = 'direct'
  `)
  const candidateAllConversations = db.prepare(`
    SELECT provider_conversation_id, type FROM conversation_access
    WHERE workspace_id = ? AND connection_id = ?
  `)
  const candidateSenderReferences = db.prepare(`
    SELECT provider_sender_id, member_user_id FROM sender_mappings
    WHERE workspace_id = ? AND connection_id = ?
  `)

  function reusableIdentitySource(connection, binding, providerAccountId) {
    if (connection.channel !== 'wecom' || binding.workspace_id !== connection.workspace_id
        || binding.anchor_connection_id === connection.id || !providerAccountId
        || binding.requested_by === null || !currentMembership.get(connection.workspace_id, binding.requested_by)) {
      return null
    }
    const prior = latestPriorBound.get(binding.anchor_connection_id, binding.revision)
    if (!prior || prior.workspace_id !== connection.workspace_id
        || prior.phase !== 'authorized' || prior.prior_status !== 'revoked'
        || prior.prior_gateway_state !== 'revocation_confirmed'
        || prior.prior_retain_local_configuration !== 1
        || prior.provider_account_id !== providerAccountId
        || prior.prior_connection_provider_account_id !== providerAccountId
        || prior.requested_by !== binding.requested_by || prior.confirmed_by !== binding.requested_by
        || !prior.confirmed_at || !currentMembership.get(connection.workspace_id, prior.requested_by)) {
      return null
    }

    const identitySourceConnectionId = prior.identity_source_connection_id ?? prior.connection_id
    const root = getIdentityRoot.get(identitySourceConnectionId)
    if (!root || root.workspace_id !== connection.workspace_id
        || root.anchor_connection_id !== binding.anchor_connection_id || root.root_channel !== 'wecom'
        || root.phase !== 'authorized' || root.requested_by !== binding.requested_by
        || root.confirmed_by !== binding.requested_by || !root.confirmed_at
        || root.provider_account_id !== providerAccountId
        || root.root_connection_provider_account_id !== providerAccountId
        || !root.proof_message_digest || root.proof_message_digest.length !== 43
        || !Number.isSafeInteger(root.proof_verified_at)
        || !root.verified_sender_id || root.verified_conversation_id !== root.verified_sender_id) {
      return null
    }

    const direct = priorAuthorizedDirect.all(connection.workspace_id, prior.connection_id)
    if (direct.length !== 1 || direct[0].provider_conversation_id !== root.verified_conversation_id) return null
    const sender = priorAuthorizedSender.get(connection.workspace_id, prior.connection_id, root.verified_sender_id)
    if (!sender || sender.member_user_id !== binding.requested_by) return null

    return {
      connectionId: identitySourceConnectionId,
      providerAccountId,
      providerSenderId: root.verified_sender_id,
      providerConversationId: root.verified_conversation_id,
      priorConnectionId: prior.connection_id,
    }
  }

  function persistedReusedIdentity(connection, binding) {
    if (!binding.identity_source_connection_id || binding.proof_message_digest) return null
    const source = reusableIdentitySource(connection, binding, binding.provider_account_id)
    if (!source || source.connectionId !== binding.identity_source_connection_id
        || connection.provider_account_id !== source.providerAccountId) return null
    const conversations = candidateDirectReferences.all(connection.workspace_id, connection.id)
    const senders = candidateSenderReferences.all(connection.workspace_id, connection.id)
    if (conversations.length !== 1
        || conversations[0].provider_conversation_id !== source.providerConversationId
        || conversations[0].allow_intake !== 0 || conversations[0].allow_query !== 0
        || conversations[0].allow_reply !== 0
        || senders.length !== 1 || senders[0].provider_sender_id !== source.providerSenderId
        || senders[0].member_user_id !== null) return null
    return source
  }

  function authorizedReusedIdentity(connection, binding) {
    if (binding.phase !== 'authorized' || !binding.identity_source_connection_id
        || binding.proof_message_digest) return null
    const source = reusableIdentitySource(connection, binding, binding.provider_account_id)
    if (!source || source.connectionId !== binding.identity_source_connection_id
        || connection.provider_account_id !== source.providerAccountId) return null
    const conversations = candidateDirectReferences.all(connection.workspace_id, connection.id)
    const senders = candidateSenderReferences.all(connection.workspace_id, connection.id)
    if (conversations.length !== 1
        || conversations[0].provider_conversation_id !== source.providerConversationId
        || conversations[0].allow_intake !== 1 || conversations[0].allow_query !== 1
        || conversations[0].allow_reply !== 1
        || senders.length !== 1 || senders[0].provider_sender_id !== source.providerSenderId
        || senders[0].member_user_id !== binding.confirmed_by) return null
    return source
  }

  function phaseFor(binding, connection, timestamp) {
    return activePhase(binding, connection, timestamp, persistedReusedIdentity(connection, binding))
  }

  function ensureCandidateIdentityReferences(connection, source, timestamp) {
    resetCandidateReferences(connection.id, connection.workspace_id)
    const currentConversations = candidateAllConversations.all(connection.workspace_id, connection.id)
    const currentSenders = candidateSenderReferences.all(connection.workspace_id, connection.id)
    if (currentConversations.length === 1 && currentConversations[0].type === 'direct'
        && currentConversations[0].provider_conversation_id === source.providerConversationId
        && currentSenders.length === 1 && currentSenders[0].provider_sender_id === source.providerSenderId
        && currentSenders[0].member_user_id === null) {
      return true
    }
    if (currentConversations.length || currentSenders.length) return false

    const verifiedAt = new Date(timestamp).toISOString()
    recordVerifiedReferences(connection.id, {
      authorizationVersion: connection.authorization_version,
      providerAccountId: source.providerAccountId,
      conversations: [{ providerConversationId: source.providerConversationId, type: 'direct',
        displayName: '本人私聊', verifiedAt }],
      senders: [{ providerSenderId: source.providerSenderId, displayName: '已核验本人', verifiedAt }],
    })
    const preparedConversations = candidateAllConversations.all(connection.workspace_id, connection.id)
    const preparedSenders = candidateSenderReferences.all(connection.workspace_id, connection.id)
    return preparedConversations.length === 1 && preparedConversations[0].type === 'direct'
      && preparedConversations[0].provider_conversation_id === source.providerConversationId
      && preparedSenders.length === 1 && preparedSenders[0].provider_sender_id === source.providerSenderId
      && preparedSenders[0].member_user_id === null
  }

  function clearIdentityReuse(connection, binding) {
    if (!binding.identity_source_connection_id) return
    resetCandidateReferences(connection.id, connection.workspace_id)
    db.prepare(`UPDATE wecom_bindings SET identity_source_connection_id = NULL
      WHERE connection_id = ? AND revision = ? AND identity_source_connection_id = ?`)
      .run(connection.id, binding.revision, binding.identity_source_connection_id)
  }

  function staticWecomAnchors(workspaceId, connectionIds) {
    const result = []
    for (const id of connectionIds) {
      const row = db.prepare(`${connectionColumns} WHERE id = ?`).get(id)
      if (row?.channel === 'wecom' && (!workspaceId || row.workspace_id === workspaceId)) result.push(row)
    }
    return result
  }

  function findWebAnchor(workspaceId) {
    const configured = []
    for (const key of bridgeKeys.values()) {
      const anchors = staticWecomAnchors(workspaceId, key.connectionIds)
      if (anchors.length) {
        if (key.connectionIds.size !== 1 || anchors.length !== 1) {
          throw new ApiError(409, 'BINDING_CONFLICT', '企微签名 key 须仅配置一个静态绑定锚点。')
        }
        configured.push({ key, row: anchors[0] })
      }
    }
    if (configured.length === 0) throw new ApiError(409, 'BINDING_CONFLICT', '当前工作区没有配置企业微信桥接目标。')
    if (configured.length !== 1) throw new ApiError(409, 'BINDING_CONFLICT', '当前工作区的企业微信桥接锚点或签名 key 不唯一，无法安全登记。')
    return configured[0].row
  }

  function findBridgeAnchor(credential, connectionId) {
    const configuredKey = bridgeKeys.get(credential?.keyId)
    if (!configuredKey || !(configuredKey.connectionIds instanceof Set)) throw notFound()
    if (configuredKey.connectionIds.size !== 1) throw notFound()
    if (!resolveBridgeConnectionIds(db, configuredKey.connectionIds).has(connectionId)) throw notFound()
    const anchors = staticWecomAnchors(null, configuredKey.connectionIds)
    const matches = anchors.filter(anchor => resolveBridgeConnectionIds(db, new Set([anchor.id])).has(connectionId))
    if (matches.length !== 1) throw notFound()
    return matches[0]
  }

  function requireCurrentBinding(credential, connectionId) {
    const anchor = findBridgeAnchor(credential, connectionId)
    const binding = getBinding.get(connectionId)
    const latest = latestForAnchor.get(anchor.id)
    if (!binding || binding.anchor_connection_id !== anchor.id || latest?.connection_id !== connectionId) throw notFound()
    const connection = getConnection.get(connectionId)
    if (!connection || connection.workspace_id !== anchor.workspace_id) throw notFound()
    return { anchor, binding, connection }
  }

  function credentialTarget(connection, binding, userId) {
    if (!writeWeComCredentials || binding.phase !== 'awaiting_credentials' || binding.requested_by !== userId
        || !['binding_pending', 'disabled'].includes(connection.status)
        || binding.anchor_connection_id === connection.id || binding.proof_message_digest
        || binding.identity_source_connection_id || !localCredentialAdmin.get(userId)) return null

    try {
      if (findWebAnchor(connection.workspace_id).id !== binding.anchor_connection_id) return null
    } catch (error) {
      if (error instanceof ApiError && error.code === 'BINDING_CONFLICT') return null
      throw error
    }

    const prior = latestPriorBound.get(binding.anchor_connection_id, binding.revision)
    const previous = prior ? getConnection.get(prior.connection_id) : getConnection.get(binding.anchor_connection_id)
    const botId = previous?.provider_account_id
    if (!previous || previous.workspace_id !== connection.workspace_id
        || previous.status !== 'revoked' || previous.gateway_state !== 'revocation_confirmed'
        || previous.retain_local_configuration !== 0 || !botId
        || (prior && prior.provider_account_id !== botId)
        || (connection.provider_account_id && connection.provider_account_id !== botId)
        || otherLiveBot.get(botId, connection.id)) return null
    return botId
  }

  function webBindingView(userId, workspaceId, connectionId) {
    const row = requireConnection(db, workspaceId, connectionId)
    const binding = getBinding.get(connectionId)
    if (!binding) throw new ApiError(409, 'BINDING_REQUIRED', '请先登记连接并开始绑定核验。')
    const anchor = db.prepare(`${connectionColumns} WHERE id = ?`).get(binding.anchor_connection_id)
    if (!anchor || anchor.workspace_id !== workspaceId
        || latestForAnchor.get(binding.anchor_connection_id)?.connection_id !== connectionId) throw notFound()
    const timestamp = now()
    const currentBinding = binding
    const reusedIdentity = currentBinding.phase === 'authorized'
      ? authorizedReusedIdentity(row, currentBinding)
      : persistedReusedIdentity(row, currentBinding)
    const phase = activePhase(currentBinding, row, timestamp, reusedIdentity)
    let challenge = null
    if (binding.challenge_seed && binding.challenge_expires_at > timestamp
        && !binding.proof_message_digest && phase === 'awaiting_challenge') {
      challenge = { code: bindingCode(bridgeDigest, binding), expiresAt: new Date(binding.challenge_expires_at).toISOString() }
    }
    return {
      connection: connectionView(row, phase !== 'authorized'),
      phase,
      checks: {
        configured: !['awaiting_bridge', 'awaiting_credentials', 'provider_conflict'].includes(phase),
        gatewayOnline: isOnlineLease(row, currentBinding, timestamp),
        directVerified: Boolean(hasPrivateChallengeProof(currentBinding) || reusedIdentity),
      },
      challenge,
      privateIdentityReused: Boolean(reusedIdentity),
      verifiedSender: currentBinding.verified_sender_id ?? reusedIdentity?.providerSenderId ?? null,
      ...(credentialTarget(row, binding, userId) ? { canConfigureCredentials: true } : {}),
    }
  }

  function resetCandidateReferences(connectionId, workspaceId) {
    db.prepare(`UPDATE conversation_access
      SET allow_intake = 0, allow_query = 0, allow_reply = 0,
          version = version + CASE WHEN allow_intake <> 0 OR allow_query <> 0 OR allow_reply <> 0 THEN 1 ELSE 0 END
      WHERE workspace_id = ? AND connection_id = ?`).run(workspaceId, connectionId)
    db.prepare(`UPDATE sender_mappings
      SET member_user_id = NULL, version = version + CASE WHEN member_user_id IS NOT NULL THEN 1 ELSE 0 END
      WHERE workspace_id = ? AND connection_id = ?`).run(workspaceId, connectionId)
  }

  function isStaged(connectionId) {
    const binding = getBinding.get(connectionId)
    return Boolean(binding && binding.phase !== 'authorized')
  }

  return {
    isStaged,
    isCredentialSavePending: connectionId => savingCredentialsFor === connectionId,

    start(userId, workspaceId, connectionId, { expectedVersion } = {}) {
      requirePositiveVersion(expectedVersion, 'expectedVersion')
      return inWriteTransaction(db, () => {
        requireMember(userId, workspaceId, { permission: 'connections:manage' })
        const candidate = requireConnection(db, workspaceId, connectionId)
        checkVersion(expectedVersion, candidate.version)
        if (!['binding_pending', 'disabled'].includes(candidate.status)) {
          throw new ApiError(409, 'BINDING_CONFLICT', '只有待核验或停用的未绑定企微连接可登记。')
        }

        const anchor = findWebAnchor(workspaceId)
        const latest = latestForAnchor.get(anchor.id)
        const previousTargetId = latest?.connection_id ?? anchor.id
        const existing = getBinding.get(connectionId)
        if (existing) {
          if (existing.anchor_connection_id !== anchor.id || latest?.connection_id !== connectionId
              || existing.phase === 'authorized') {
            throw new ApiError(409, 'BINDING_CONFLICT', '此连接已用于其他绑定轮次，请创建新的企微连接记录。')
          }
          return webBindingView(userId, workspaceId, connectionId)
        }
        if (candidate.provider_account_id !== null) {
          throw new ApiError(409, 'BINDING_CONFLICT', '连接仍保留已有企微授权，请先撤回该授权后再登记新连接。')
        }

        const prior = getConnection.get(previousTargetId)
        if (!prior || prior.workspace_id !== workspaceId || prior.channel !== 'wecom') {
          throw new ApiError(409, 'BINDING_CONFLICT', '当前企微桥接目标与工作区不匹配。')
        }
        if (connectionId === previousTargetId) {
          if (latest || prior.provider_account_id !== null || !['binding_pending', 'disabled'].includes(prior.status)) {
            throw new ApiError(409, 'BINDING_CONFLICT', '当前企微目标不是首次登记的未绑定连接。')
          }
        } else if (prior.status !== 'revoked'
            || (prior.provider_account_id !== null && prior.gateway_state !== 'revocation_confirmed')) {
          throw new ApiError(409, 'BINDING_CONFLICT', '请先完成当前企微目标的撤回确认，再登记新连接。')
        }

        if (getBinding.get(connectionId)) throw new ApiError(409, 'BINDING_CONFLICT', '此连接已有绑定历史，请登记新的连接记录。')

        const timestamp = now()
        const updated = db.prepare(`
          UPDATE connections
          SET provider_account_id = NULL, capabilities_json = ?, gateway_state = NULL,
              gateway_version = NULL, gateway_plugin_version = NULL, gateway_observed_at = NULL,
              gateway_reported_authorization_version = NULL, intake_authorized_at = NULL,
              authorization_version = authorization_version + 1, version = version + 1, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND version = ? AND provider_account_id IS NULL
        `).run(JSON.stringify(unverifiedCapabilities), timestamp, connectionId, workspaceId, expectedVersion)
        if (updated.changes !== 1) {
          const current = requireConnection(db, workspaceId, connectionId)
          throw new ApiError(409, 'VERSION_CONFLICT', '连接已更新，请重新读取。', { currentVersion: current.version })
        }
        resetCandidateReferences(connectionId, workspaceId)
        const revision = latestRevision.get(anchor.id).revision + 1
        db.prepare(`
          INSERT INTO wecom_bindings (
            connection_id, workspace_id, anchor_connection_id, revision, requested_by, phase,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'awaiting_bridge', ?, ?)
        `).run(connectionId, workspaceId, anchor.id, revision, userId, timestamp, timestamp)
        recordAudit({ workspaceId, actorUserId: userId, action: 'wecom.binding_started', subjectId: connectionId,
          details: { anchorConnectionId: anchor.id, revision } })
        return webBindingView(userId, workspaceId, connectionId)
      })
    },

    get(userId, workspaceId, connectionId) {
      requireMember(userId, workspaceId, { permission: 'connections:manage' })
      return webBindingView(userId, workspaceId, connectionId)
    },

    enrollmentReadiness(userId, workspaceId, current) {
      const { id: connectionId } = current.connection
      const binding = getBinding.get(connectionId)
      if (!binding || binding.phase === 'authorized'
          || latestForAnchor.get(binding.anchor_connection_id)?.connection_id !== connectionId) {
        return current
      }
      const view = webBindingView(userId, workspaceId, connectionId)
      return {
        ...current,
        connection: view.connection,
        gatewayOnline: view.checks.gatewayOnline,
        canEnable: false,
      }
    },

    async saveCredentials(userId, workspaceId, connectionId, { expectedVersion, botId, secret } = {}) {
      requirePositiveVersion(expectedVersion, 'expectedVersion')
      if (!isProviderId(botId) || botId !== botId.trim() || /\p{Cc}/u.test(botId)
          || typeof secret !== 'string' || !secret.trim() || secret !== secret.trim()
          || !secret.isWellFormed() || [...secret].length > 4096 || /\p{Cc}/u.test(secret)) {
        invalidInput('请输入有效的 Bot ID 和 Secret。')
      }

      const attempt = inWriteTransaction(db, () => {
        requireMember(userId, workspaceId, { permission: 'connections:manage' })
        const connection = requireConnection(db, workspaceId, connectionId)
        const binding = getBinding.get(connectionId)
        if (!binding || latestForAnchor.get(binding.anchor_connection_id)?.connection_id !== connectionId) throw notFound()
        if (binding.requested_by !== userId || !localCredentialAdmin.get(userId)) throw forbidden()
        if (savingCredentialsFor !== null) {
          throw new ApiError(409, 'WECOM_CREDENTIAL_SAVE_PENDING', '本机企微凭据正在保存，请稍后操作。')
        }
        checkVersion(expectedVersion, connection.version)
        if (credentialTarget(connection, binding, userId) !== botId) {
          throw new ApiError(409, 'BINDING_CONFLICT', '当前核验只允许填写已完整撤回的同一机器人的凭据。')
        }

        // Keep the cleanup target recoverable if the process stops during the local write.
        if (!connection.provider_account_id) {
          db.prepare(`UPDATE connections SET provider_account_id = ?, version = version + 1, updated_at = ?
            WHERE id = ?`).run(botId, now(), connectionId)
        }
        return binding
      })

      savingCredentialsFor = connectionId
      try {
        await writeWeComCredentials({ botId, secret })
      } catch (error) {
        if (error?.code === 'WECOM_LOCAL_CONFIG_CONFLICT') {
          throw new ApiError(409, 'WECOM_LOCAL_CONFIG_CONFLICT', '本机企微配置已变化。请重新核对配置和连接状态再试。')
        }
        throw new ApiError(503, 'WECOM_LOCAL_CONFIG_UNAVAILABLE', '暂时无法保存本机企微配置，请稍后重试。', { retryable: true })
      } finally {
        savingCredentialsFor = null
      }
      inWriteTransaction(db, () => {
        // Let a newer report from the bridge take precedence over the saved state.
        db.prepare(`UPDATE wecom_bindings SET phase = 'connecting', updated_at = ?
          WHERE connection_id = ? AND revision = ? AND phase = 'awaiting_credentials' AND updated_at = ?`)
          .run(now(), connectionId, attempt.revision, attempt.updated_at)
        recordAudit({ workspaceId, actorUserId: userId, action: 'wecom.local_credentials_saved', subjectId: connectionId,
          details: { revision: attempt.revision } })
      })
      return { saved: true }
    },

    authorize(userId, workspaceId, connectionId, { expectedVersion } = {}) {
      requirePositiveVersion(expectedVersion, 'expectedVersion')
      return inWriteTransaction(db, () => {
        requireMember(userId, workspaceId, { permission: 'connections:manage' })
        const connection = requireConnection(db, workspaceId, connectionId)
        if (savingCredentialsFor === connectionId) {
          throw new ApiError(409, 'WECOM_CREDENTIAL_SAVE_PENDING', '本机企微凭据正在保存，请稍后确认。')
        }
        checkVersion(expectedVersion, connection.version)
        const binding = getBinding.get(connectionId)
        if (!binding || latestForAnchor.get(binding.anchor_connection_id)?.connection_id !== connectionId) throw notFound()
        if (binding.requested_by !== userId) throw forbidden()
        const timestamp = now()
        const reusedIdentity = persistedReusedIdentity(connection, binding)
        const phase = activePhase(binding, connection, timestamp, reusedIdentity)
        if (phase !== 'ready' || !canAuthorize(connection, { ...binding, phase }, timestamp, reusedIdentity)) {
          throw new ApiError(409, 'CAPABILITY_UNAVAILABLE', '请等待新 Gateway 在线、能力齐备和本人单聊核验完成。')
        }
        if (binding.online_authorization_version !== connection.authorization_version
            || binding.confirmed_by || binding.phase === 'authorized') {
          throw new ApiError(409, 'AUTHORIZATION_CHANGED', '企微绑定状态已变化，请重新读取。')
        }

        const conversation = db.prepare(`
          SELECT id, type FROM conversation_access
          WHERE workspace_id = ? AND connection_id = ? AND provider_conversation_id = ?
        `).get(workspaceId, connectionId,
          reusedIdentity?.providerConversationId ?? binding.verified_conversation_id)
        const sender = db.prepare(`
          SELECT sender_ref FROM sender_mappings
          WHERE workspace_id = ? AND connection_id = ? AND provider_sender_id = ?
        `).get(workspaceId, connectionId,
          reusedIdentity?.providerSenderId ?? binding.verified_sender_id)
        if (!conversation || conversation.type !== 'direct' || !sender) {
          throw new ApiError(409, 'AUTHORIZATION_CHANGED', '本人会话或发送者映射证据已失效，请重新核验。')
        }
        const member = db.prepare(`
          SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'active' AND u.status = 'active'
        `).get(workspaceId, userId)
        if (!member) throw forbidden()

        db.prepare(`UPDATE conversation_access SET allow_intake = 0, allow_query = 0, allow_reply = 0,
          version = version + 1 WHERE workspace_id = ? AND connection_id = ?`)
          .run(workspaceId, connectionId)
        const granted = db.prepare(`UPDATE conversation_access
          SET allow_intake = 1, allow_query = 1, allow_reply = 1, version = version + 1
          WHERE workspace_id = ? AND connection_id = ? AND id = ? AND type = 'direct'`)
          .run(workspaceId, connectionId, conversation.id)
        if (granted.changes !== 1) throw new ApiError(409, 'AUTHORIZATION_CHANGED', '本人私聊会话已变化，请重新核验。')
        db.prepare('UPDATE sender_mappings SET member_user_id = NULL, version = version + 1 WHERE workspace_id = ? AND connection_id = ?')
          .run(workspaceId, connectionId)
        const mapped = db.prepare(`UPDATE sender_mappings SET member_user_id = ?, version = version + 1
          WHERE workspace_id = ? AND connection_id = ? AND sender_ref = ?`)
          .run(userId, workspaceId, connectionId, sender.sender_ref)
        if (mapped.changes !== 1) throw new ApiError(409, 'AUTHORIZATION_CHANGED', '本人发送者映射已变化，请重新核验。')

        const nextAuthorizationVersion = connection.authorization_version + 1
        const updated = db.prepare(`UPDATE connections
          SET status = 'enabled', intake_authorized_at = ?, authorization_version = ?,
              gateway_state = 'online', version = version + 1, updated_at = ?
          WHERE workspace_id = ? AND id = ? AND status = 'disabled'
            AND version = ? AND authorization_version = ? AND gateway_state = 'online'`)
          .run(timestamp, nextAuthorizationVersion, timestamp, workspaceId, connectionId,
            expectedVersion, connection.authorization_version)
        if (updated.changes !== 1) throw new ApiError(409, 'AUTHORIZATION_CHANGED', 'Gateway 或连接授权已变化，请重新核验。')

        const confirmed = db.prepare(`UPDATE wecom_bindings SET phase = 'authorized', confirmed_by = ?, confirmed_at = ?,
          confirmed_authorization_version = ?, confirmed_connection_version = ?, updated_at = ?
          WHERE connection_id = ? AND phase = 'ready' AND online_authorization_version = ?`)
          .run(userId, timestamp, nextAuthorizationVersion, expectedVersion + 1, timestamp,
            connectionId, connection.authorization_version)
        if (confirmed.changes !== 1) throw new ApiError(409, 'AUTHORIZATION_CHANGED', '企微绑定轮次已变化，请重新读取。')
        recordAudit({ workspaceId, actorUserId: userId, action: 'wecom.binding_authorized', subjectId: connectionId,
          details: { revision: binding.revision, authorizationVersion: nextAuthorizationVersion,
            conversationId: conversation.id, senderRef: sender.sender_ref } })
        return webBindingView(userId, workspaceId, connectionId)
      })
    },

    bridgeGet(credential, connectionId) {
      const { binding, connection } = requireCurrentBinding(credential, connectionId)
      let challenge = null
      if (!binding.proof_message_digest && binding.challenge_seed
          && binding.challenge_expires_at > now()
          && phaseFor(binding, connection, now()) === 'awaiting_challenge') {
        challenge = { code: bindingCode(bridgeDigest, binding), expiresAt: new Date(binding.challenge_expires_at).toISOString() }
      }
      return { phase: phaseFor(binding, connection, now()), authorizationVersion: connection.authorization_version, challenge }
    },

    bridgeReport(credential, connectionId, input) {
      const { binding: initialBinding } = requireCurrentBinding(credential, connectionId)
      const { authorizationVersion, state } = input ?? {}
      requirePositiveVersion(authorizationVersion, 'authorizationVersion')
      if (!['awaiting_credentials', 'provider_conflict', 'connecting', 'online', 'offline'].includes(state)) {
        invalidInput('state 无效。')
      }

      return inWriteTransaction(db, () => {
        const { binding, connection } = requireCurrentBinding(credential, connectionId)
        if (binding.phase === 'authorized' || ['revoked', 'revoking'].includes(connection.status)
            || connection.status === 'enabled') {
          throw new ApiError(409, 'AUTHORIZATION_CHANGED', '绑定核验已完成或连接正在撤回，请使用普通状态报告。')
        }
        if (connection.authorization_version !== authorizationVersion) {
          throw new ApiError(409, 'AUTHORIZATION_CHANGED', '连接授权已变更，请重新读取。')
        }
        if (binding.revision !== initialBinding.revision) throw new ApiError(409, 'AUTHORIZATION_CHANGED', '企微绑定轮次已变化。')
        const timestamp = now()
        if (state === 'online') {
          if (!isProviderId(input.providerAccountId)
              || typeof input.gatewayVersion !== 'string' || !input.gatewayVersion.trim()
              || typeof input.pluginVersion !== 'string' || !input.pluginVersion.trim()) {
            invalidInput('online 状态须提供有效的机器人账号和 Gateway/插件版本。')
          }
          const capabilities = normalizeCapabilities(input.capabilities)
          if (connection.provider_account_id !== null && connection.provider_account_id !== input.providerAccountId) {
            if (binding.identity_source_connection_id) {
              clearIdentityReuse(connection, binding)
              db.prepare(`UPDATE connections SET gateway_state = 'offline', gateway_observed_at = NULL,
                gateway_reported_authorization_version = NULL WHERE id = ? AND authorization_version = ?`)
                .run(connectionId, authorizationVersion)
              db.prepare(`UPDATE wecom_bindings SET phase = 'provider_conflict', online_at = NULL,
                online_authorization_version = NULL, gateway_version = NULL, plugin_version = NULL,
                identity_source_connection_id = NULL, challenge_seed = NULL, challenge_expires_at = NULL,
                updated_at = ? WHERE connection_id = ? AND revision = ?`)
                .run(timestamp, connectionId, binding.revision)
              return { phase: 'provider_conflict', authorizationVersion, challenge: null }
            }
            throw new ApiError(409, 'BINDING_CONFLICT', '新连接报告了不同的企微机器人账号。')
          }
          const conflict = db.prepare(`SELECT id FROM connections
            WHERE channel = 'wecom' AND provider_account_id = ? AND status <> 'revoked' AND id <> ? LIMIT 1`)
            .get(input.providerAccountId, connectionId)
          if (conflict) throw new ApiError(409, 'BINDING_CONFLICT', '此企微机器人账号仍绑定在其他未撤回连接上。')
          const capabilitiesJson = JSON.stringify(capabilities)
          const capabilitiesReady = requiredCapabilitiesReady({ capabilities_json: capabilitiesJson })
          const evidenceChanged = binding.online_authorization_version !== authorizationVersion
            || binding.provider_account_id !== input.providerAccountId
            || binding.gateway_version !== input.gatewayVersion.trim()
            || binding.plugin_version !== input.pluginVersion.trim()
          const candidateIdentity = !binding.proof_message_digest && capabilitiesReady
            ? reusableIdentitySource(connection, binding, input.providerAccountId)
            : null
          if (binding.identity_source_connection_id
              && (!candidateIdentity || candidateIdentity.connectionId !== binding.identity_source_connection_id)) {
            clearIdentityReuse(connection, binding)
          }

          db.prepare(`UPDATE connections SET provider_account_id = ?, capabilities_json = ?, gateway_state = 'online',
            gateway_version = ?, gateway_plugin_version = ?, gateway_observed_at = ?,
            gateway_reported_authorization_version = ? WHERE id = ? AND authorization_version = ?`)
            .run(input.providerAccountId, capabilitiesJson, input.gatewayVersion.trim(), input.pluginVersion.trim(),
              timestamp, authorizationVersion, connectionId, authorizationVersion)

          let reusedIdentity = null
          if (candidateIdentity && ensureCandidateIdentityReferences(connection, candidateIdentity, timestamp)) {
            reusedIdentity = candidateIdentity
            if (connection.status === 'binding_pending') {
              db.prepare(`UPDATE connections SET status = 'disabled', version = version + 1, updated_at = ?
                WHERE id = ? AND status = 'binding_pending' AND authorization_version = ?`)
                .run(timestamp, connectionId, authorizationVersion)
            }
          } else if (binding.identity_source_connection_id) {
            clearIdentityReuse(connection, binding)
          }

          const phase = reusedIdentity || (hasPrivateChallengeProof(binding) && capabilitiesReady) ? 'ready'
            : capabilitiesReady ? 'awaiting_challenge' : 'connecting'
          const challengeExpired = !binding.challenge_expires_at || binding.challenge_expires_at <= timestamp
          const rotateChallenge = phase === 'awaiting_challenge'
            && (!binding.challenge_seed || challengeExpired || evidenceChanged)
          const seed = phase === 'awaiting_challenge'
            ? (rotateChallenge ? randomBytes(32).toString('base64url') : binding.challenge_seed)
            : null
          const expiresAt = phase === 'awaiting_challenge'
            ? (rotateChallenge ? timestamp + challengeLifetimeMs : binding.challenge_expires_at)
            : null
          db.prepare(`UPDATE wecom_bindings SET phase = ?, online_at = ?, online_authorization_version = ?,
            gateway_version = ?, plugin_version = ?, provider_account_id = ?, challenge_seed = ?,
            challenge_expires_at = ?, identity_source_connection_id = ?, updated_at = ?
            WHERE connection_id = ? AND revision = ?`)
            .run(phase, timestamp, authorizationVersion, input.gatewayVersion.trim(), input.pluginVersion.trim(),
              input.providerAccountId, seed, expiresAt, reusedIdentity?.connectionId ?? null,
              timestamp, connectionId, binding.revision)
        } else {
          const phase = state === 'offline' || state === 'connecting' ? 'connecting' : state
          clearIdentityReuse(connection, binding)
          db.prepare(`UPDATE connections SET gateway_state = 'offline', gateway_observed_at = NULL,
            gateway_reported_authorization_version = NULL WHERE id = ? AND authorization_version = ?`)
            .run(connectionId, authorizationVersion)
          db.prepare(`UPDATE wecom_bindings SET phase = ?, online_at = NULL, online_authorization_version = NULL,
            gateway_version = NULL, plugin_version = NULL, challenge_seed = NULL, challenge_expires_at = NULL,
            identity_source_connection_id = NULL, updated_at = ? WHERE connection_id = ? AND revision = ?`)
            .run(phase, timestamp, connectionId, binding.revision)
        }
        const latest = getBinding.get(connectionId)
        const current = getConnection.get(connectionId)
        let challenge = null
        if (state === 'online' && latest.phase === 'awaiting_challenge' && latest.challenge_expires_at > timestamp) {
          challenge = { code: bindingCode(bridgeDigest, latest), expiresAt: new Date(latest.challenge_expires_at).toISOString() }
        }
        return { phase: phaseFor(latest, current, timestamp), authorizationVersion: current.authorization_version, challenge }
      })
    },

    bridgeProof(credential, connectionId, input) {
      const { binding: initialBinding } = requireCurrentBinding(credential, connectionId)
      const required = ['authorizationVersion', 'providerAccountId', 'providerSenderId', 'providerConversationId',
        'providerMessageId', 'challengeCode']
      if (!input || required.some(name => !Object.hasOwn(input, name))
          || !Number.isSafeInteger(input.authorizationVersion) || input.authorizationVersion < 1
          || ![input.providerAccountId, input.providerSenderId, input.providerConversationId, input.providerMessageId]
            .every(isProviderId)
          || input.providerSenderId !== input.providerConversationId
          || typeof input.challengeCode !== 'string' || !input.challengeCode.trim()) {
        invalidInput('本人单聊核验回执格式无效。')
      }

      return inWriteTransaction(db, () => {
        const { binding, connection } = requireCurrentBinding(credential, connectionId)
        if (binding.revision !== initialBinding.revision) throw new ApiError(409, 'AUTHORIZATION_CHANGED', '企微绑定轮次已变化。')
        if (binding.phase === 'authorized' || ['revoked', 'revoking'].includes(connection.status)
            || connection.status === 'enabled') {
          throw new ApiError(409, 'AUTHORIZATION_CHANGED', '此连接已授权或正在撤回，不能再接受绑定证明。')
        }
        const digest = bridgeDigest('wecom-binding-proof', [
          connection.workspace_id, input.providerAccountId, input.providerMessageId,
        ])
        if (binding.proof_message_digest === digest
            && binding.verified_sender_id === input.providerSenderId
            && binding.verified_conversation_id === input.providerConversationId) {
          return {
            phase: phaseFor(binding, connection, now()),
            authorizationVersion: connection.authorization_version,
            challenge: null,
          }
        }
        if (connection.authorization_version !== input.authorizationVersion
            || binding.online_authorization_version !== input.authorizationVersion
            || !isOnlineLease(connection, binding, now())
            || binding.phase !== 'awaiting_challenge'
            || binding.provider_account_id !== input.providerAccountId
            || connection.provider_account_id !== input.providerAccountId
            || !requiredCapabilitiesReady(connection)
            || !binding.challenge_seed || binding.challenge_expires_at <= now()) {
          throw new ApiError(409, 'AUTHORIZATION_CHANGED', 'Gateway、能力或核验码已失效，请重新开始核验。')
        }
        const expectedCode = bindingCode(bridgeDigest, binding)
        if (!sameBytes(input.challengeCode, expectedCode)) {
          throw new ApiError(422, 'BINDING_PROOF_INVALID', '本人私聊中的核验码不匹配。')
        }

        const duplicate = db.prepare('SELECT 1 FROM wecom_bindings WHERE proof_message_digest = ?').get(digest)
        if (duplicate) throw new ApiError(409, 'BINDING_PROOF_REPLAYED', '此核验消息已使用，请发送新核验码。')

        const verifiedAt = new Date(now()).toISOString()
        recordVerifiedReferences(connectionId, {
          authorizationVersion: input.authorizationVersion,
          providerAccountId: input.providerAccountId,
          conversations: [{ providerConversationId: input.providerConversationId, type: 'direct',
            displayName: '本人私聊', verifiedAt }],
          senders: [{ providerSenderId: input.providerSenderId, displayName: '已核验本人', verifiedAt }],
        })
        const connectionUpdated = db.prepare(`UPDATE connections SET status = 'disabled', version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND authorization_version = ? AND status IN ('binding_pending', 'disabled')`)
          .run(now(), connectionId, connection.version, input.authorizationVersion)
        if (connectionUpdated.changes !== 1) {
          throw new ApiError(409, 'AUTHORIZATION_CHANGED', '连接状态已变化，无法保存本人核验。')
        }
        const proofUpdated = db.prepare(`UPDATE wecom_bindings SET phase = 'ready', challenge_seed = NULL, challenge_expires_at = NULL,
          verified_sender_id = ?, verified_conversation_id = ?, proof_message_digest = ?, proof_verified_at = ?,
          updated_at = ? WHERE connection_id = ? AND revision = ? AND phase = 'awaiting_challenge'`)
          .run(input.providerSenderId, input.providerConversationId, digest, now(), now(), connectionId, binding.revision)
        if (proofUpdated.changes !== 1) throw new ApiError(409, 'AUTHORIZATION_CHANGED', '绑定核验状态已变化，请重新读取。')
        const latest = getBinding.get(connectionId)
        const current = getConnection.get(connectionId)
        return {
          phase: phaseFor(latest, current, now()),
          authorizationVersion: current.authorization_version,
          challenge: null,
        }
      })
    },

    isCurrentBridgeTarget(credential, connectionId) {
      try {
        requireCurrentBinding(credential, connectionId)
        return true
      } catch {
        return false
      }
    },
  }
}
