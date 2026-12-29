(() => {
  'use strict';

  const baseModel = window.P3Model;
  const baseChannels = window.P3Channels;
  const integrated = document.body.dataset.navigationDraft === 'integrated';
  const reconnectFlow = new URLSearchParams(window.location.search).get('flow') === 'wecom-reconnect';
  const storageKey = integrated ? 'message-workbench.navigation-draft.v1' : reconnectFlow
    ? 'message-workbench.p3.wecom-reconnect-draft.v2'
    : 'message-workbench.p3.wecom-admin-draft.v1';
  const groupRoute = 'registered-groups';
  const permissionFormId = 'draft-group-permissions';
  const loginTitle = reconnectFlow ? '管理员登录 · 企微连接恢复原型草案' : '管理员登录 · 消息工作台原型';
  const account = { username: 'demo-admin', password: integrated ? 'p508-demo' : 'workbench-demo' };
  const permissions = [
    { key: 'allowIntake', column: '收件', label: '允许收件', help: '接收群成员主动 @ 机器人提交的消息。' },
    { key: 'allowQuery', column: '查询', label: '允许查询', help: '允许群成员主动 @ 机器人查询待办或日程。' },
    { key: 'allowReply', column: '回复', label: '允许回复', help: '允许机器人向该群发送回复。' },
  ];
  const connectionStatuses = {
    disabled: ['已停用', 'gray'],
    connected: ['可用', 'green'],
    partial: ['部分能力', 'amber'],
    expired: ['授权过期', 'red'],
  };

  const login = document.getElementById('draft-login');
  const loginForm = document.getElementById('draft-login-form');
  const loginStatus = document.getElementById('draft-login-status');
  const username = loginForm.elements.namedItem('username');
  const password = loginForm.elements.namedItem('password');
  const workbench = document.getElementById('draft-workbench');
  const workspacePicker = document.getElementById('workspace-picker');

  function createDraft() {
    const state = baseModel.create();
    const release = state.workspaces.find((space) => space.id === 'release');
    const releaseConnection = release.connections.find((connection) => connection.id === 'wecom');
    releaseConnection.status = reconnectFlow ? 'connected' : 'disabled';
    if (reconnectFlow) {
      releaseConnection.recordId = 'DEMO-WECOM-001';
      release.connections.find((connection) => connection.id === 'wechat').status = 'connected';
      state.wecomReconnectDemo = {
        currentRecordId: releaseConnection.recordId,
        nextRecordNumber: 2,
        phase: 'active',
        authorizationVersion: 1,
        gatewayReportedVersion: 1,
        gatewayOnline: true,
        onlineReportAt: null,
        senderMappedUser: '林宁',
      };
    }
    const testGroup = releaseConnection.sessions.find((session) => session.type === 'group');
    Object.assign(testGroup, { allowIntake: true, allowQuery: false, allowReply: false });

    const personal = state.workspaces.find((space) => space.id === 'personal');
    const personalConnection = personal.connections.find((connection) => connection.id === 'wecom');
    personalConnection.sessions = personalConnection.sessions.filter((session) => session.type === 'direct');
    return state;
  }

  function loadDraft() {
    try {
      const saved = JSON.parse(window.localStorage.getItem(storageKey));
      if (integrated && Array.isArray(saved?.workspaces)) return saved;
      const hasReleaseWorkspace = Array.isArray(saved?.workspaces)
        && saved.workspaces.some((space) => space.id === 'release');
      const hasReconnectState = !reconnectFlow || Boolean(saved?.wecomReconnectDemo);
      if (hasReleaseWorkspace && hasReconnectState) {
        return saved;
      }
    } catch {
      // The offline walkthrough also works when browser storage is unavailable.
    }
    return createDraft();
  }

  function persistDraft(state) {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(state));
      return true;
    } catch {
      return false;
    }
  }

  const state = loadDraft();
  if (integrated) {
    document.body.dataset.localMaintenance = state.actorId === '林宁' ? 'granted' : 'denied';
    login.hidden = true;
    workbench.hidden = false;
  }
  window.P3Model = { ...baseModel, load: () => state, persist: persistDraft };

  function loginFeedback(message, tone) {
    loginStatus.textContent = message;
    loginStatus.hidden = !message;
    loginStatus.dataset.tone = tone;
  }

  document.getElementById('draft-fill-login').addEventListener('click', () => {
    username.value = account.username;
    password.value = account.password;
    loginFeedback('', 'info');
    loginForm.querySelector('[type="submit"]').focus();
  });

  loginForm.addEventListener('input', () => loginFeedback('', 'info'));
  loginForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (username.value.trim() !== account.username || password.value !== account.password) {
      loginFeedback('账号或口令有误，请使用演示账号后重试。', 'danger');
      password.focus();
      return;
    }

    Object.assign(state, { role: 'admin', actorId: '林宁' });
    loginForm.reset();
    login.hidden = true;
    workbench.hidden = false;
    if (workspacePicker.value !== 'release') {
      workspacePicker.value = 'release';
      workspacePicker.dispatchEvent(new Event('change', { bubbles: true }));
    }
    document.querySelector('#navigation [data-page="channels"]').click();
    workbench.querySelector('[data-section="connections"][aria-pressed="false"]')?.click();
    const heading = workbench.querySelector('main h1');
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  });

  function logout(ctx) {
    ctx.closeDialog();
    clearTimeout(ctx.view.toastTimer);
    document.getElementById('toast').hidden = true;
    workbench.hidden = true;
    login.hidden = false;
    loginFeedback('已退出管理员会话。', 'success');
    document.title = loginTitle;
    window.scrollTo({ top: 0 });
    username.focus({ preventScroll: true });
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (workbench.hidden) document.title = loginTitle;
  });

  if (reconnectFlow) {
    const storyTitle = document.getElementById('draft-login-story-title');
    const storyDescription = document.querySelector('.draft-login-story-description');
    const storyFooter = document.querySelector('.draft-login-story-footer');
    const sidebarLabel = document.querySelector('.sidebar-foot > span:last-of-type');
    if (storyTitle) storyTitle.textContent = '企微连接恢复';
    if (storyDescription) storyDescription.textContent = '离线演示重新绑定，以及停用后等待 Gateway 在线恢复。';
    if (storyFooter) storyFooter.innerHTML = '原型确认版 <span aria-hidden="true">·</span> 离线演示';
    if (sidebarLabel) sidebarLabel.innerHTML = '原型确认版 <small>企微连接恢复 · 离线演示</small>';
    document.title = loginTitle;
  }

  function registeredConnection(ctx) {
    const connection = ctx.model.workspace(ctx.state).connections.find((item) => item.id === 'wecom');
    return connection && Object.hasOwn(connectionStatuses, connection.status) ? connection : null;
  }

  function renderGroupRow(ctx, group) {
    const cells = permissions.map(({ key, column }) => {
      const allowed = Boolean(group[key]);
      return `<td role="cell" class="draft-group-permission">
        <span class="draft-permission-column" aria-hidden="true">${column}</span>
        ${ctx.chip(allowed ? '已允许' : '已关闭', allowed ? 'green' : 'gray')}
      </td>`;
    }).join('');
    return `<tr role="row">
      <th scope="row" role="rowheader"><div class="draft-group-name">
        <span class="draft-group-icon" aria-hidden="true">${ctx.icon('chat')}</span>${ctx.h(group.name)}
      </div></th>
      ${cells}
      <td role="cell" class="draft-group-action"><button class="button secondary compact" type="button"
        data-action="draft-group-edit" data-group="${ctx.h(group.id)}" aria-label="编辑权限 · ${ctx.h(group.name)}">编辑权限</button></td>
    </tr>`;
  }

  function renderGroupList(ctx) {
    const connection = registeredConnection(ctx);
    const groups = connection?.sessions.filter((session) => session.type === 'group') ?? [];
    const manageable = ctx.model.canManage(ctx.state);
    const note = connection?.status === 'disabled'
      ? '连接已停用。可先保存群聊权限，启用连接后生效。'
      : connection?.status === 'expired' ? '连接授权已过期。重新授权后可使用已保存的群聊权限。' : '';

    const table = groups.length ? `<table class="draft-groups-table" role="table" aria-label="已登记群聊权限">
      <thead role="rowgroup"><tr role="row">
        <th scope="col" role="columnheader">群聊名称</th>
        ${permissions.map(({ column }) => `<th scope="col" role="columnheader">${column}</th>`).join('')}
        <th scope="col" role="columnheader" class="draft-group-action">操作</th>
      </tr></thead>
      <tbody role="rowgroup">${groups.map((group) => renderGroupRow(ctx, group)).join('')}</tbody>
    </table>` : '<p class="draft-groups-empty">当前连接下暂无已登记群聊。</p>';

    return `<div class="channels-page draft-groups-page">
      <button class="button quiet compact draft-groups-back" type="button" data-action="draft-group-back">
        <span aria-hidden="true">←</span>返回渠道连接
      </button>
      <header class="page-heading"><div><h1 id="draft-groups-title" tabindex="-1">已登记群聊</h1>
        <p>查看该企微连接下的群聊，并管理收件、查询和回复权限。</p></div></header>
      ${!manageable ? '<p class="banner" data-tone="warning">查看已登记群聊和修改权限需要工作区管理员权限。</p>'
        : !connection ? '<p class="panel draft-groups-empty">当前工作区暂无已登记的企业微信连接。</p>'
        : `<section class="panel draft-groups-panel" aria-labelledby="draft-groups-connection">
          <header class="draft-groups-panel-head">
            <span class="channel-card-icon" aria-hidden="true">${ctx.icon('chat')}</span>
            <div><h2 id="draft-groups-connection">${ctx.h(connection.name)}</h2>
              <p class="small muted">${groups.length} 个已登记群聊</p></div>
            ${ctx.chip(...connectionStatuses[connection.status])}
          </header>
          ${note ? `<p class="banner draft-groups-note" data-tone="${connection.status === 'expired' ? 'warning' : 'info'}">${note}</p>` : ''}
          ${table}
        </section>`}
    </div>`;
  }

  function renderConnections(ctx) {
    if (ctx.view.recordId === groupRoute) return renderGroupList(ctx);
    const markup = baseChannels.renderConnections(ctx);
    if (!ctx.model.canManage(ctx.state) || !registeredConnection(ctx)) return markup;

    const page = document.createElement('template');
    page.innerHTML = markup;
    const heading = page.content.querySelector('.channel-card[data-channel="wecom"] .channel-section-head');
    if (!heading) return markup;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button secondary compact draft-groups-link';
    button.dataset.action = 'draft-group-open';
    button.textContent = '查看已登记群聊';
    heading.append(button);
    return page.innerHTML;
  }

  function editableGroup(ctx, id) {
    if (!ctx.model.canManage(ctx.state) || ctx.view.recordId !== groupRoute) return null;
    return registeredConnection(ctx)?.sessions.find((session) => session.id === id && session.type === 'group') ?? null;
  }

  function openPermissionEditor(ctx, id) {
    const group = editableGroup(ctx, id);
    if (!group) return;
    const rows = permissions.map(({ key, label, help }) => `<label class="draft-permission-option">
      <span class="draft-permission-copy"><strong id="draft-label-${key}">${label}</strong>
        <span id="draft-help-${key}">${help}</span></span>
      <input type="checkbox" name="${key}" aria-labelledby="draft-label-${key}" aria-describedby="draft-help-${key}"${group[key] ? ' checked' : ''}>
    </label>`).join('');
    ctx.openDialog({
      title: '编辑群聊权限',
      description: `${group.name} · 企业微信智能机器人`,
      body: `<form id="${permissionFormId}" class="draft-permissions-form" data-form="draft-group-permissions" data-id="${ctx.h(id)}">
        <fieldset><legend class="sr-only">群聊权限</legend>${rows}</fieldset>
        <p class="banner" data-tone="info">允许查询需要同时允许回复。群内查询只返回发起人有权查看、且已为本群审批的摘要。</p>
      </form>`,
      footer: `<button class="button secondary" type="button" data-action="close">取消</button>
        <button class="button primary" type="submit" id="draft-save-permissions" form="${permissionFormId}" disabled>保存权限</button>`,
    });
  }

  function readPermissions(form) {
    const values = new FormData(form);
    return Object.fromEntries(permissions.map(({ key }) => [key, values.has(key)]));
  }

  function updatePermissionForm(ctx, form) {
    const group = editableGroup(ctx, form.dataset.id);
    const values = readPermissions(form);
    document.getElementById('draft-save-permissions').disabled = !group
      || permissions.every(({ key }) => values[key] === Boolean(group[key]));
    if (!values.allowQuery || values.allowReply) {
      document.getElementById('dialog-feedback').hidden = true;
      form.elements.namedItem('allowReply').removeAttribute('aria-invalid');
    }
  }

  function savePermissions(ctx, form) {
    const group = editableGroup(ctx, form.dataset.id);
    if (!group) {
      ctx.flash('当前群聊权限无法保存，请返回渠道连接后重试。', 'danger');
      return;
    }
    const values = readPermissions(form);
    if (values.allowQuery && !values.allowReply) {
      const reply = form.elements.namedItem('allowReply');
      reply.setAttribute('aria-invalid', 'true');
      ctx.flash('允许查询时需要同时允许回复。', 'danger');
      reply.focus();
      return;
    }

    Object.assign(group, values);
    if (ctx.view.simulator) Object.assign(ctx.view.simulator, { receipt: null, queryResult: null });
    const persisted = ctx.save();
    ctx.closeDialog();
    ctx.render();
    ctx.view.lastFocus = document.querySelector(`[data-action="draft-group-edit"][data-group="${CSS.escape(group.id)}"]`);
    ctx.flash(persisted ? `「${group.name}」的权限已保存。` : '权限已更新至本页，浏览器保存失败。', persisted ? 'success' : 'warning');
  }

  window.P3Channels = {
    ...baseChannels,
    renderConnections,
    action(ctx, name, data) {
      switch (name) {
        case 'draft-logout': logout(ctx); return true;
        case 'draft-group-open':
          ctx.go('channels', groupRoute);
          document.getElementById('draft-groups-title')?.focus({ preventScroll: true });
          return true;
        case 'draft-group-back':
          ctx.go('channels', 'connections');
          document.querySelector('.draft-groups-link')?.focus({ preventScroll: true });
          return true;
        case 'draft-group-edit': openPermissionEditor(ctx, data.group); return true;
        default: return baseChannels.action(ctx, name, data);
      }
    },
    submit(ctx, form) {
      if (form.id !== permissionFormId) return baseChannels.submit(ctx, form);
      savePermissions(ctx, form);
      return true;
    },
    change(ctx, control) {
      if (control.form?.id !== permissionFormId) return baseChannels.change(ctx, control);
      updatePermissionForm(ctx, control.form);
      return true;
    },
  };
})();
