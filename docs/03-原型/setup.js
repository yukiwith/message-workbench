(() => {
  "use strict";

  const defaultProfile = "local-default";
  const modes = [
    ["manual", "人工复核", "保存原文后，在待复核确认类别和字段。"],
    ["demo", "启用 AI 整理（演示）", "选择一个预设演示模型，查看原文证据。"],
  ];
  const providers = [
    ["local", "本机预登记模型（演示）"], ["hosted", "获准托管模型（演示）"],
  ];
  const scenarioOptions = [
    ["available", "服务可用"], ["unreachable", "连接失败"],
    ["unauthorized", "鉴权失败"], ["invalid-output", "结果格式错误"],
  ];
  const sampleIds = ["release", "notice", "appointment", "ambiguous"];
  const previewTypes = { todo: "待办", notice: "通知", schedule: "日程", review: "待复核" };
  const previewFields = {
    todo: [["action", "动作"], ["owner", "负责人"], ["dueAt", "截止时间"]],
    notice: [["summary", "通知内容"], ["priority", "优先级"]],
    schedule: [["startAt", "开始时间"], ["endAt", "结束时间"]],
    review: [],
  };
  const timeFields = new Set(["dueAt", "startAt", "endAt"]);

  function draftFor(ctx) {
    const workspace = ctx.model.workspace(ctx.state);
    const config = ctx.state.localSetup;
    if (ctx.view.setup?.workspaceId !== workspace.id) {
      const provider = config?.modelProfile === "approved-hosted" || config?.ai?.provider === "hosted" ? "hosted" : "local";
      const ai = ctx.model.defaultAiConfig(provider);
      if (scenarioOptions.some(([value]) => value === config?.ai?.scenario)) ai.scenario = config.ai.scenario;
      ctx.view.setup = {
        workspaceId: workspace.id,
        name: workspace.name,
        timeZone: workspace.timeZone,
        timeZoneEdited: false,
        modelMode: config?.modelMode ?? "manual",
        modelProfile: provider === "hosted" ? "approved-hosted" : defaultProfile,
        ai,
        providerDrafts: new Map(),
        sampleId: "release",
        modelCheck: null,
      };
    } else if (ctx.view.setup.timeZone === workspace.timeZone) {
      ctx.view.setup.timeZoneEdited = false;
    } else if (!ctx.view.setup.timeZoneEdited) {
      ctx.view.setup.timeZone = workspace.timeZone;
      ctx.view.setup.modelCheck = null;
    }
    return ctx.view.setup;
  }

  function sectionHead(ctx, id, icon, title, copy) {
    return `<header class="setup-section-head">
      <span class="setup-section-icon">${ctx.icon(icon)}</span>
      <div><h2 id="${id}">${title}</h2><p>${copy}</p></div>
    </header>`;
  }

  function configurationUnchanged(ctx, draft) {
    const workspace = ctx.model.workspace(ctx.state);
    const config = ctx.state.localSetup;
    const enabled = draft.modelMode === "demo";
    const savedAi = config?.ai ?? ctx.model.defaultAiConfig();
    const sameAi = !enabled || Object.entries(draft.ai).every(([key, value]) =>
      savedAi[key] === (typeof value === "string" ? value.trim() : value));
    return Boolean(config
      && workspace.name === draft.name.trim() && workspace.timeZone === draft.timeZone
      && config.modelMode === draft.modelMode && sameAi
      && (!enabled || config.modelProfile === draft.modelProfile.trim()));
  }

  function summaryRows(ctx) {
    const draft = draftFor(ctx);
    const config = ctx.state.localSetup;
    const hasWorkspaceName = Boolean(draft.name.trim());
    const enabled = draft.modelMode === "demo";
    const mode = enabled ? "AI 整理（演示）" : "人工复核";
    const active = ctx.channels.connectionOverview(ctx).filter((channel) => channel.intake > 0).length;
    const unchanged = configurationUnchanged(ctx, draft);
    const savedAi = config?.ai ?? ctx.model.defaultAiConfig();
    const modelCheck = draft.modelCheck ?? (enabled && unchanged ? ctx.model.aiAvailability(savedAi) : null);
    const rows = [
      ["工作区", hasWorkspaceName ? draft.name.trim() : "待填写", hasWorkspaceName ? "gray" : "amber"],
      ["整理方式", mode, "gray"],
      ...(enabled ? [["AI 状态", modelCheck ? (modelCheck.status === "saved" ? "可用（模拟）" : "待修复") : "待测试",
        modelCheck ? (modelCheck.status === "saved" ? "green" : "amber") : "gray"]] : []),
      ["消息渠道", active ? `${active} 路可收件` : "可稍后绑定", active ? "green" : "gray"],
      ["配置保存", unchanged ? "已保存" : config ? "有未保存更改" : "尚未保存", unchanged ? "green" : "amber"],
    ];
    return rows.map(([label, value, tone]) => `
      <li class="setup-check"><span>${label}</span>${ctx.chip(value, tone)}</li>`).join("");
  }

  function runtimeSection(ctx, draft, disabled) {
    return `<section class="panel setup-section" aria-labelledby="setup-workspace-title">
      ${sectionHead(ctx, "setup-workspace-title", "web", "工作区基础信息", "设置工作区名称与显示时区。")}
      <div class="field-grid">
        <label class="field" for="setup-workspace-name">工作区名称
          <input class="input" id="setup-workspace-name" name="name" data-setup-field="name" value="${ctx.h(draft.name)}" maxlength="40" required${disabled}>
        </label>
        <label class="field" for="setup-timezone">工作区时区
          <select class="input" id="setup-timezone" name="timeZone" data-setup-field="timeZone"${disabled}>
            ${Object.entries(ctx.model.TIME_ZONES).map(([zone, label]) => `<option value="${ctx.h(zone)}"${draft.timeZone === zone ? " selected" : ""}>${ctx.h(label)} · ${ctx.h(zone)}</option>`).join("")}
          </select>
        </label>
      </div>
      <details class="setup-hints">
        <summary>本机启动与数据目录（方案参考）</summary>
        <dl class="setup-runtime">
          <div><dt>默认监听</dt><dd><code>127.0.0.1</code></dd></div>
          <div><dt>Windows 默认数据目录</dt><dd><code>%LOCALAPPDATA%\\MessageWorkbench</code></dd></div>
        </dl>
        <p>真实控制台计划使用 Windows 本机 Node.js 24 和 SQLite。第一次初始化本机管理员后，从启动终端打开显示的本机地址。端口和目录冲突按终端提示处理。</p>
        <p>当前为离线原型，配置和合成记录保存在此浏览器，不会启动控制台或操作数据库。</p>
      </details>
    </section>`;
  }

  function channelSummary(ctx) {
    return ctx.channels.connectionOverview(ctx).map(({ name, scope, status, label, tone, sessionCount, intake, query }) => {
      const presets = status === "unbound" || status === "revoked";
      let capability = "暂无会话";
      if (sessionCount) capability = presets
        ? `${sessionCount} 个预设会话`
        : `${sessionCount} 个会话 · 可收件 ${intake} · 可查询 ${query}`;
      return `<article class="setup-channel-summary-row">
        <div class="setup-channel-info"><strong>${ctx.h(name)}</strong><p>${ctx.h(scope)}</p></div>
        <div class="setup-channel-status">${ctx.chip(label, tone)}<span class="small muted">${ctx.h(capability)}</span></div>
      </article>`;
    }).join("");
  }

  function selectOptions(ctx, entries, selected) {
    return entries.map(([value, label]) => `<option value="${ctx.h(value)}"${selected === value ? " selected" : ""}>${ctx.h(label)}</option>`).join("");
  }

  function modelPreview(ctx, draft) {
    const preview = draft.modelCheck?.preview;
    if (!preview) return "";
    const fields = previewFields[preview.kind].filter(([key]) => preview.fields[key]);
    return `<div class="setup-ai-preview">
      <div class="section-head"><h3>${ctx.h(preview.title)}</h3>${ctx.chip(previewTypes[preview.kind], preview.kind === "review" ? "amber" : "blue")}</div>
      <blockquote aria-label="合成原文">${ctx.h(preview.text)}</blockquote>
      ${fields.length ? `<dl class="setup-ai-evidence">${fields.map(([key, label]) => {
        const value = timeFields.has(key) ? ctx.model.formatDateTime(preview.fields[key], draft.timeZone) : preview.fields[key];
        return `<div><dt>${label}</dt><dd>${ctx.h(value)}${preview.evidence[key] ? `<small>原文「${ctx.h(preview.evidence[key])}」</small>` : ""}</dd></div>`;
      }).join("")}</dl>` : '<p class="small muted">这条消息需要人工确认类别或关键字段。</p>'}
    </div>`;
  }

  function aiSettings(ctx, draft, disabled) {
    const { ai } = draft;
    const manual = draft.modelMode === "manual";
    const samples = ctx.model.SAMPLES.filter(({ id }) => sampleIds.includes(id));
    return `<fieldset id="setup-model-details" class="setup-ai stack"${manual ? " hidden" : ""}${manual || disabled ? " disabled" : ""}>
      <legend class="sr-only">模型服务配置</legend>
      <p class="setup-ai-note small muted">${ctx.chip("离线演示", "blue")} 样例使用合成模型预设，在浏览器内运行。</p>
      <div class="field-grid">
        <label class="field field-full" for="setup-ai-provider">预登记模型预设（模拟）
          <select id="setup-ai-provider" name="provider" class="input" data-ai-field="provider">${selectOptions(ctx, providers, ai.provider)}</select>
        </label>
      </div>
      <section class="setup-ai-test" aria-labelledby="setup-ai-test-title">
        <div class="setup-ai-test-head"><h3 id="setup-ai-test-title">离线样例</h3><p class="small muted">检查整理结果与原文证据。</p></div>
        <div class="setup-ai-test-controls">
          <label class="field" for="setup-ai-sample">样例消息
            <select id="setup-ai-sample" name="sampleId" class="input" data-setup-field="sampleId">${selectOptions(ctx, samples.map(({ id, label }) => [id, label]), draft.sampleId)}</select>
          </label>
          <label class="field" for="setup-ai-scenario">模拟服务结果
            <select id="setup-ai-scenario" name="scenario" class="input" data-ai-field="scenario">${selectOptions(ctx, scenarioOptions, ai.scenario)}</select>
          </label>
          <button type="button" class="button secondary" data-action="setup-test-model">运行离线样例</button>
        </div>
        <p id="setup-model-check" class="banner" role="status" data-tone="${draft.modelCheck?.status === "saved" ? "success" : "warning"}"${draft.modelCheck ? "" : " hidden"}>${ctx.h(draft.modelCheck?.message ?? "")}</p>
        <div id="setup-ai-result"${draft.modelCheck?.preview ? "" : " hidden"}>${modelPreview(ctx, draft)}</div>
      </section>
    </fieldset>`;
  }

  function modelSection(ctx, draft, disabled) {
    return `<section class="panel setup-section" aria-labelledby="setup-model-title">
      ${sectionHead(ctx, "setup-model-title", "review", "整理方式", "默认采用人工复核。模型暂不可用时，原文进入待复核。")}
      <div class="setup-options" role="radiogroup" aria-label="整理方式">
        ${modes.map(([value, label, copy]) => `
          <label class="setup-option">
            <input type="radio" name="modelMode" value="${value}" data-setup-field="modelMode"${value === draft.modelMode ? " checked" : ""}${disabled}>
            <span class="setup-option-copy"><strong>${label}</strong><span>${copy}</span></span>
          </label>`).join("")}
      </div>
      ${aiSettings(ctx, draft, disabled)}
    </section>`;
  }

  function saveAction(ctx, draft, manage) {
    if (!manage) {
      return '<button type="button" class="button secondary" data-action="goto" data-page="inbox">返回收件箱</button>';
    }
    if (!ctx.state.localSetup) {
      return '<button type="submit" id="setup-save" class="button primary">保存并进入收件箱</button>';
    }
    return configurationUnchanged(ctx, draft)
      ? '<button type="submit" id="setup-save" class="button secondary" disabled>已保存</button>'
      : '<button type="submit" id="setup-save" class="button primary">保存更改</button>';
  }

  function updateSaveAction(ctx, draft) {
    const button = document.getElementById("setup-save");
    if (!button) return;
    if (!ctx.state.localSetup) {
      button.textContent = "保存并进入收件箱";
      button.className = "button primary";
      button.disabled = false;
      return;
    }
    const unchanged = configurationUnchanged(ctx, draft);
    button.textContent = unchanged ? "已保存" : "保存更改";
    button.className = unchanged ? "button secondary" : "button primary";
    button.disabled = unchanged;
  }

  function render(ctx) {
    const draft = draftFor(ctx);
    const manage = ctx.model.canManage(ctx.state);
    const disabled = manage ? "" : " disabled";
    return `<div class="local-setup">
      <header class="page-heading"><div><h1>本地配置</h1><p>设置工作区与离线演示整理方式。更改保存在当前浏览器。</p></div></header>
      ${manage ? "" : '<p class="banner" data-tone="warning">当前身份可查看配置。修改由工作区管理员完成。</p>'}
      <form id="local-setup-form" class="setup-layout" data-form="local-setup">
        <div class="setup-fields">
          ${runtimeSection(ctx, draft, disabled)}
          ${modelSection(ctx, draft, disabled)}
          <section class="panel setup-section" aria-labelledby="setup-channel-title">
            <div class="setup-channel-heading">
              ${sectionHead(ctx, "setup-channel-title", "link", "消息渠道", "连接授权与会话范围在渠道连接页管理。")}
              <button type="button" class="button secondary" data-action="goto" data-page="channels">查看渠道连接</button>
            </div>
            <div class="setup-channel-summary">${channelSummary(ctx)}</div>
          </section>
        </div>
        <aside class="panel stack setup-summary" aria-labelledby="setup-summary-title">
          <h2 id="setup-summary-title">演示配置</h2>
          <ul id="setup-checks" class="setup-checks" aria-label="当前配置">${summaryRows(ctx)}</ul>
          <p class="setup-issues" id="setup-issues" role="alert" hidden></p>
          <div class="setup-summary-actions">
            ${saveAction(ctx, draft, manage)}
          </div>
        </aside>
      </form>
    </div>`;
  }

  function showIssue(message) {
    const issue = document.getElementById("setup-issues");
    issue.textContent = message;
    issue.hidden = !message;
    if (message && matchMedia("(max-width: 860px)").matches) issue.scrollIntoView({ block: "center" });
  }

  function showModelCheck(ctx, draft) {
    const feedback = document.getElementById("setup-model-check");
    feedback.textContent = draft.modelCheck?.message ?? "";
    feedback.dataset.tone = draft.modelCheck?.status === "saved" ? "success" : "warning";
    feedback.hidden = !draft.modelCheck || draft.modelMode !== "demo";
    const result = document.getElementById("setup-ai-result");
    result.innerHTML = modelPreview(ctx, draft);
    result.hidden = !draft.modelCheck?.preview || draft.modelMode !== "demo";
  }

  function changeProvider(ctx, draft, provider) {
    draft.providerDrafts.set(draft.ai.provider, draft.ai);
    draft.ai = draft.providerDrafts.get(provider) ?? ctx.model.defaultAiConfig(provider);
    draft.modelProfile = provider === "hosted" ? "approved-hosted" : "local-default";
    draft.modelCheck = null;
    ctx.render();
    document.getElementById("setup-ai-provider").focus({ preventScroll: true });
  }

  function input(ctx, control) {
    const field = control.dataset.setupField;
    const aiField = control.dataset.aiField;
    if (!field && !aiField) return false;
    const draft = draftFor(ctx);
    const target = aiField ? draft.ai : draft;
    const key = aiField ?? field;
    const value = control.value;
    if (target[key] === value) return true;
    if (field === "timeZone") {
      draft.timeZoneEdited = value !== ctx.model.workspace(ctx.state).timeZone;
    }
    if (aiField === "provider") {
      changeProvider(ctx, draft, value);
      return true;
    }
    target[key] = value;
    if (field === "modelMode") {
      const details = document.getElementById("setup-model-details");
      details.hidden = draft.modelMode === "manual";
      details.disabled = details.hidden || !ctx.model.canManage(ctx.state);
    }
    if (aiField || (field && field !== "name")) {
      draft.modelCheck = null;
      showModelCheck(ctx, draft);
    }
    document.getElementById("setup-checks").innerHTML = summaryRows(ctx);
    updateSaveAction(ctx, draft);
    showIssue("");
    return true;
  }

  function readForm(ctx, draft, values) {
    draft.name = String(values.get("name") ?? "");
    draft.timeZone = String(values.get("timeZone") ?? "");
    draft.timeZoneEdited = draft.timeZone !== ctx.model.workspace(ctx.state).timeZone;
    draft.modelMode = String(values.get("modelMode") ?? "");
    if (draft.modelMode !== "demo") return;
    draft.ai.provider = String(values.get("provider") ?? "local");
    draft.modelProfile = draft.ai.provider === "hosted" ? "approved-hosted" : "local-default";
    draft.sampleId = String(values.get("sampleId") ?? "release");
    draft.ai.scenario = String(values.get("scenario") ?? draft.ai.scenario);
  }

  function action(ctx, actionName) {
    if (actionName !== "setup-test-model") return false;
    if (!ctx.model.canManage(ctx.state)) return true;
    const draft = draftFor(ctx);
    readForm(ctx, draft, new FormData(document.getElementById("local-setup-form")));
    draft.modelCheck = ctx.model.testLocalModel(ctx.state, draft);
    showModelCheck(ctx, draft);
    document.getElementById("setup-checks").innerHTML = summaryRows(ctx);
    updateSaveAction(ctx, draft);
    showIssue("");
    return true;
  }

  function submit(ctx, form, values) {
    if (form.dataset.form !== "local-setup") return false;
    const draft = draftFor(ctx);
    readForm(ctx, draft, values);
    const workspace = ctx.model.workspace(ctx.state);
    const saved = {
      name: workspace.name,
      timeZone: workspace.timeZone,
      config: ctx.state.localSetup,
      storageFailed: ctx.view.storageFailed,
    };
    if (draft.modelMode === "demo") {
      draft.modelCheck = ctx.model.testLocalModel(ctx.state, draft);
      showModelCheck(ctx, draft);
      if (draft.modelCheck.status === "invalid") {
        showIssue(draft.modelCheck.message);
        return true;
      }
    }
    const result = ctx.model.configureLocal(ctx.state, draft);
    if (result.status !== "saved") {
      showIssue(result.message);
      return true;
    }
    if (!ctx.save()) {
      workspace.name = saved.name;
      workspace.timeZone = saved.timeZone;
      ctx.state.localSetup = saved.config;
      ctx.view.storageFailed = saved.storageFailed;
      showIssue("浏览器未能保存配置。表单仍在当前页面，恢复本地存储后可重试。");
      return true;
    }
    if (saved.timeZone !== draft.timeZone) {
      ctx.view.day = null;
      ctx.view.month = null;
    }
    draft.timeZoneEdited = false;
    showIssue("");
    if (!saved.config) {
      Object.assign(ctx.view, { setup: null, day: null, month: null, tour: null });
      ctx.go("inbox", null, "all");
    } else {
      ctx.render();
    }
    if (draft.modelMode === "demo" && ctx.model.aiAvailability(ctx.state.localSetup.ai).status === "unavailable") {
      ctx.flash(saved.config ? "演示配置已保存。AI 暂不可用，新消息将进入待复核。" : "本地配置已保存。AI 暂不可用，新消息将进入待复核。", "warning");
    } else ctx.flash(saved.config ? "演示配置已保存。" : "本地配置已保存。可以开始处理消息。");
    return true;
  }

  window.P3Setup = { render, input, action, submit };
})();
