(() => {
  "use strict";

  const model = window.P3Model;
  const channels = window.P3Channels;
  const setup = window.P3Setup;
  const integration = window.P3IntegratedNavigation;
  const ui = {
    picker: document.getElementById("workspace-picker"),
    workspaceMark: document.getElementById("workspace-mark"),
    identity: document.getElementById("identity"),
    nav: document.getElementById("navigation"),
    sidebar: document.getElementById("sidebar"),
    scrim: document.querySelector(".mobile-scrim"),
    menu: document.querySelector(".menu-toggle"),
    main: integration?.content ?? document.getElementById("page-content"),
    dialog: document.getElementById("dialog"),
    toast: document.getElementById("toast"),
    toastMessage: document.getElementById("toast-message"),
  };

  const pages = {
    board: { name: "事项看板", icon: "board", copy: "复核收到的消息，跟进待办进度。" },
    inbox: { name: "收件箱", icon: "inbox", copy: "查看网页和授权会话提交的消息、来源与整理结果。" },
    review: { name: "待复核", icon: "review", copy: "核对原文，补齐有疑问的字段，或重试整理。" },
    todos: { name: "待办", icon: "check", copy: "按截止时间跟进需要处理的动作。" },
    notices: { name: "通知", icon: "bell", copy: "查看需要知悉的变更，并标记阅读状态。" },
    calendar: { name: "日历", icon: "calendar", copy: "在工作区时区查看已确认的日程。" },
    channels: { name: "渠道连接", icon: "link" },
    simulator: { name: "会话查询", icon: "chat" },
    setup: { name: "本地配置", icon: "web" },
    workspace: { name: "工作区设置", icon: "gear", copy: "设置时间显示、切换演示身份并管理浏览器记录。" },
  };
  const settingsPages = ["setup", "channels", "simulator", "workspace"];
  const navGroups = [
    { label: "消息与事项", pages: ["board", "inbox", "review", "todos", "notices", "calendar"] },
    { label: integration ? "配置与设置" : "连接与设置", pages: integration ? ["setup", "workspace"] : settingsPages },
  ];
  const previewRoles = {
    admin: { name: "林宁", label: "管理员", description: "管理渠道、时区和本地记录" },
    member: { name: "周岚", label: "成员", description: "查看自己的事项和共享事项" },
  };
  const kinds = { todo: "待办", notice: "通知", schedule: "日程", review: "待复核" };
  const origins = { web: "网页提交", wecom: "企业微信", wechat: "个人微信" };
  const fieldNames = {
    title: "标题", action: "动作", owner: "负责人", dueAt: "截止时间",
    summary: "通知内容", priority: "优先级", startAt: "开始时间", endAt: "结束时间",
  };
  const historyLabels = {
    receive: "收到原文", received: "收到原文", classify: "完成整理", retry: "重新整理", edit: "保存修订",
    "retry-pending": "待确认新结果", "retry-confirm": "确认新结果", "retry-discard": "保留当前结果",
    "disclosure-approve": "审批群内摘要", "disclosure-revoke": "撤销群内摘要",
    complete: "完成待办", reopen: "重新打开待办", read: "标记已读", unread: "恢复未读",
  };
  const fieldsByKind = {
    todo: ["action", "owner", "dueAt"], notice: ["summary", "priority"],
    schedule: ["startAt", "endAt"], review: ["action", "owner", "dueAt", "summary", "priority", "startAt", "endAt"],
  };
  const reasons = {
    manual: ["等待人工复核", "当前整理方式为人工复核。请选择类别，并对照原文填写需要的字段。"],
    ambiguous: ["整理结果需要确认", "请对照原文，确认事项类别、动作或时间。"],
    "missing-time": ["时间待确认", "请核对原消息时间，并填写可以确认的日期与时间。"],
    model: ["整理服务暂不可用", "原文已保存。可以重试整理，也可以直接人工补正。"],
    attachment: ["附件不可用", "当前文本已保存。可以把可用的内容以文字补充到复核结果。"],
  };
  const segments = {
    inbox: [["all", "全部"], ["organized", "已整理"], ["review", "待复核"]],
    todos: [["all", "全部"], ["open", "待完成"], ["today", "今天待完成"], ["done", "已完成"]],
    notices: [["all", "全部"], ["unread", "未读"], ["read", "已读"]],
  };
  const boardStages = [
    { id: "review", label: "待复核", icon: "review", empty: "暂无待复核消息" },
    { id: "open", label: "待处理", icon: "clock", empty: "暂无待处理事项" },
    { id: "done", label: "已完成", icon: "check", empty: "暂无已完成事项" },
  ];
  const tours = [
    { id: "release", workspaceId: "release", start: "channels", title: "开发发布跟进", icon: "check", text: "查看企微授权，提交发布跟进，完成待办后核对会话回复。", next: ["channels", "simulator", "todos"] },
    { id: "appointment", workspaceId: "personal", start: "channels", title: "个人预约", icon: "calendar", text: "用个人微信私聊提交预约，再到日历和会话查看时间。", next: ["channels", "simulator", "calendar"] },
    { id: "team", workspaceId: "release", start: "notices", title: "团队变更通知", icon: "bell", text: "阅读变更，比较企微群和单聊能查询到的事项。", next: ["notices", "simulator"] },
    { id: "empty", workspaceId: "empty", start: "inbox", title: "空白工作区", icon: "inbox", text: "从没有消息的收件箱开始，粘贴一条授权文本。", next: ["inbox", "review"] },
  ];
  const timeZones = model.TIME_ZONES;
  const timeFields = new Set(["dueAt", "startAt", "endAt"]);
  const trialChannels = { "wecom-dm": "wecom", "wecom-group": "wecom", "wechat-dm": "wechat" };
  const initial = currentRoute();
  const state = model.load({ initialWorkspaceId: initial?.page === "setup" ? "empty" : "release" });

  const view = {
    page: "board", recordId: null, search: "", source: "all", filters: {},
    boardMode: "cards", boardLane: "open",
    highlight: null, day: null, month: null, tour: null, paste: null,
    channels: null, simulator: null, setup: null, workspaceZone: null, lastFocus: null, toastTimer: 0, storageFailed: false,
  };

  function workspace() { return model.workspace(state); }

  function h(value) {
    const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return String(value ?? "").replace(/[&<>"']/g, (character) => entities[character]);
  }

  function icon(name) {
    return /^[a-z-]+$/.test(name ?? "") ? `<i class="ico ico-${name}" aria-hidden="true"></i>` : "";
  }

  function chip(label, tone = "gray") {
    return `<span class="chip" data-tone="${h(tone)}">${h(label)}</span>`;
  }

  function formatDate(iso, { short = false, timeZone = workspace().timeZone } = {}) {
    if (!iso || !Number.isFinite(new Date(iso).getTime())) return "未填写";
    const format = short
      ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
    return new Intl.DateTimeFormat("zh-CN", { timeZone, ...format }).format(new Date(iso));
  }

  function localTime(iso, timeZone = workspace().timeZone) {
    if (!iso || !Number.isFinite(new Date(iso).getTime())) return "";
    const formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    const parts = Object.fromEntries(formatter.formatToParts(new Date(iso)).map(({ type, value }) => [type, value]));
    return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  }

  function dayOf(iso) { return localTime(iso).slice(0, 10); }
  function today() { return dayOf(model.DEMO_NOW); }

  function asInstant(value) {
    if (!value) return "";
    const enteredAsUTC = Date.parse(`${value}Z`);
    if (!Number.isFinite(enteredAsUTC)) throw new Error("请填写有效的日期和时间。");
    let candidate = enteredAsUTC;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const asLocal = Date.parse(`${localTime(candidate)}Z`);
      candidate += enteredAsUTC - asLocal;
    }
    if (localTime(candidate) !== value) throw new Error("请核对该时间在当前工作区时区是否有效。");
    return new Date(candidate).toISOString();
  }

  function save() {
    const persisted = model.persist(state);
    view.storageFailed = !persisted;
    return persisted;
  }

  function flash(message, tone = "success") {
    clearTimeout(view.toastTimer);
    const feedback = ui.dialog.open ? document.getElementById("dialog-feedback") : ui.toast;
    feedback.dataset.tone = tone;
    feedback.hidden = false;
    if (feedback === ui.toast) {
      ui.toastMessage.textContent = message;
      view.toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 4200);
    } else feedback.textContent = message;
  }

  function tellResult(result) {
    if (result.status === "saved" && view.storageFailed) {
      flash("操作已在本页生效，浏览器本地保存失败。", "warning");
      return;
    }
    const tone = { saved: "success", duplicate: "info", conflict: "warning", unavailable: "warning", denied: "danger", invalid: "danger" }[result.status] ?? "info";
    flash(result.message, tone);
  }

  function openDialog({ title, description = "", body, footer = "" }) {
    if (!ui.dialog.open) view.lastFocus = document.activeElement;
    clearTimeout(view.toastTimer);
    ui.toast.hidden = true;
    ui.dialog.innerHTML = `
      <header class="dialog-head">
        <div><h2 id="dialog-title">${h(title)}</h2>${description ? `<p>${h(description)}</p>` : ""}</div>
        <button type="button" class="button icon-only dialog-close" data-action="close" aria-label="关闭">${icon("close")}</button>
      </header>
      <div class="dialog-body">${body}<p id="dialog-feedback" class="banner" role="status" hidden></p></div>
      ${footer ? `<footer class="dialog-footer">${footer}</footer>` : ""}`;
    if (!ui.dialog.open) ui.dialog.showModal();
    ui.dialog.scrollTop = 0;
    (ui.dialog.querySelector("[data-autofocus]") ?? ui.dialog.querySelector(".dialog-close")).focus();
  }

  function closeDialog() { if (ui.dialog.open) ui.dialog.close(); }

  function setMenu(open) {
    ui.sidebar.classList.toggle("is-open", open);
    ui.scrim.hidden = !open;
    ui.menu.setAttribute("aria-expanded", open);
    ui.menu.setAttribute("aria-label", open ? "关闭导航" : "打开导航");
  }

  function currentRoute() {
    const integratedRoute = integration?.readRoute(location.hash);
    if (integratedRoute) return integratedRoute;
    const [page, recordId] = location.hash.slice(1).split("/");
    if (!Object.hasOwn(pages, page)) return null;
    try { return { page, id: recordId ? decodeURIComponent(recordId) : null }; }
    catch { return { page, id: null }; }
  }

  function applyRoute(page, id, filter) {
    if (page !== view.page) {
      clearTimeout(view.toastTimer);
      ui.toast.hidden = true;
      view.search = "";
      view.source = "all";
      if (page === "simulator" && view.simulator) {
        view.simulator.queryResult = null;
        view.simulator.receipt = null;
      }
    }
    view.page = page;
    view.recordId = id;
    view.highlight = null;
    if (page === "channels" && ["connections", "disclosures", "incidents"].includes(id)) {
      (view.channels ??= {}).section = id;
    }
    if (page === "simulator" && Object.hasOwn(trialChannels, id)) {
      channels.selectTrialSession(context, trialChannels[id], id, { allowUnavailable: true });
    }
    if (filter) view.filters[page] = filter;
    setMenu(false);
    render();
  }

  function go(page, id = null, filter = null) {
    if (!Object.hasOwn(pages, page)) return;
    const focusPage = view.page !== page || id !== view.recordId;
    const sameBoard = page === "board" && view.page === "board";
    const hash = integration?.routeFor(page, id) ?? `#${page}${id ? `/${encodeURIComponent(id)}` : ""}`;
    if (location.hash !== hash) {
      try { history.pushState(null, "", hash); }
      catch { location.hash = hash; }
    }
    applyRoute(page, id, filter);
    if (focusPage) {
      const onPhone = matchMedia("(max-width: 680px)").matches;
      if (integration && page === "workspace") integration.focusSettings();
      else if (id && (onPhone || page === "board")) ui.main.querySelector(".inspect-back")?.focus({ preventScroll: true });
      else if (!id) ui.main.focus({ preventScroll: true });
      if (!sameBoard || onPhone) window.scrollTo({ top: 0 });
    }
  }

  function switchWorkspace(id) {
    const available = integration ? state.workspaces.filter((space) => space.members.includes(state.actorId)) : state.workspaces;
    if (!available.some((space) => space.id === id) && !(integration && id === "" && !available.length)) return false;
    if (state.workspaceId === id) return true;
    clearTimeout(view.toastTimer);
    ui.toast.hidden = true;
    state.workspaceId = id;
    Object.assign(view, { recordId: null, search: "", source: "all", filters: {}, boardLane: "open", highlight: null, day: null, month: null, tour: null, paste: null, channels: null, simulator: null, setup: null, workspaceZone: null });
    save();
    return true;
  }

  function selectIntegratedWorkspace(id) {
    const setting = view.page === "workspace" && view.recordId === "system" ? "system" : null;
    const unchanged = id === state.workspaceId;
    if (!switchWorkspace(id)) return false;
    if (unchanged) save();
    go(view.page, setting);
    return true;
  }

  function renderNav() {
    const activeWorkspace = workspace();
    const records = (activeWorkspace?.records ?? []).filter((record) => model.canReadRecord(state, record));
    const activePage = integration?.navPage(view.page) ?? view.page;
    const counts = { review: records.filter((record) => record.kind === "review").length, notices: records.filter((record) => record.kind === "notice" && !model.isRead(state, record)).length };
    ui.nav.innerHTML = navGroups.map((group) => `
      <div class="nav-group" role="group" aria-label="${group.label}">
        <p class="nav-caption" aria-hidden="true">${group.label}</p>
        ${group.pages.map((page) => `
          <button type="button" class="nav-item" data-action="goto" data-page="${page}"${page === activePage ? ' aria-current="page"' : ""}>
            ${icon(pages[page].icon)}<span>${integration?.navLabel(page) ?? pages[page].name}</span>${counts[page] ? `<span class="nav-count">${counts[page]}</span>` : ""}
          </button>`).join("")}
      </div>`).join("");
    const choices = state.workspaces.map((space) => `<option value="${h(space.id)}">${h(space.name)}</option>`).join("");
    if (ui.picker.dataset.choices !== choices) {
      ui.picker.innerHTML = choices;
      ui.picker.dataset.choices = choices;
    }
    ui.picker.value = state.workspaceId;
    if (ui.workspaceMark) ui.workspaceMark.textContent = activeWorkspace?.name.slice(0, 1) ?? "";
    const role = model.canManage(state) ? "管理员" : "成员";
    const settingsName = integration ? '<span class="sr-only">，打开设置</span>' : "";
    ui.identity.innerHTML = `<span class="avatar" aria-hidden="true">${h(state.actorId.slice(0, 1))}</span><span class="identity-label">${role} · ${h(state.actorId)}</span>${settingsName}`;
    if (!integration) ui.identity.setAttribute("aria-label", `${role} · ${state.actorId}，打开工作区设置`);
  }

  function pageHeading(page, { actions = "", showDate = false } = {}) {
    const date = new Intl.DateTimeFormat("zh-CN", { timeZone: workspace().timeZone, month: "long", day: "numeric", weekday: "long" }).format(new Date(model.DEMO_NOW));
    return `<header class="page-heading"><div>${showDate ? `<p class="heading-date">${h(date)}</p>` : ""}<h1>${pages[page].name}</h1><p>${pages[page].copy}</p></div>${actions ? `<div class="page-actions">${actions}</div>` : ""}</header>`;
  }

  function scheduledToday(record) { return record.kind === "todo" && dayOf(record.fields.dueAt) === today(); }

  function renderStats(records) {
    const cards = [
      { label: "全部消息", page: "inbox", filter: "all", number: records.length, icon: "inbox", tone: "blue" },
      { label: "待复核", page: "review", number: records.filter((record) => record.kind === "review").length, icon: "review", tone: "amber" },
      { label: "今日待办", page: "todos", filter: "today", number: records.filter((record) => !record.done && scheduledToday(record)).length, icon: "check", tone: "green" },
      { label: "未读通知", page: "notices", filter: "unread", number: records.filter((record) => record.kind === "notice" && !model.isRead(state, record)).length, icon: "bell", tone: "blue" },
    ];
    return `<div class="stat-grid" aria-label="事项概况">${cards.map((card) => `
      <button type="button" class="stat-card" data-action="stat" data-page="${card.page}" data-filter="${card.filter ?? ""}" data-tone="${card.tone}">
        <span><span class="stat-label">${card.label}</span><strong class="stat-value numbers">${card.number}</strong></span>
        <span class="stat-icon">${icon(card.icon)}</span>
      </button>`).join("")}</div>`;
  }

  function recordState(record) {
    if (record.kind === "review") return ["待复核", "amber"];
    if (record.kind === "todo") return record.done ? ["已完成", "green"] : ["待处理", "blue"];
    if (record.kind === "notice") return model.isRead(state, record) ? ["已读", "gray"] : ["未读", "blue"];
    return ["已确认", "green"];
  }

  function filtersFor(page, records, filter = view.filters[page] ?? "all") {
    const query = view.search.trim().normalize("NFKC").toLocaleLowerCase("zh-CN");
    const byPage = (record) => {
      if (page === "board") {
        if (filter === "today") return !record.done && scheduledToday(record);
        return record.kind === "review" || record.kind === "todo";
      }
      if (page === "review") return record.kind === "review";
      if (page === "todos") {
        if (record.kind !== "todo") return false;
        if (filter === "open") return !record.done;
        if (filter === "done") return record.done;
        return filter !== "today" || (!record.done && scheduledToday(record));
      }
      if (page === "notices") return record.kind === "notice" && (filter === "all" || model.isRead(state, record) === (filter === "read"));
      if (filter === "review") return record.kind === "review";
      return filter !== "organized" || record.kind !== "review";
    };
    return records.filter((record) => {
      const searchable = [record.title, record.text, record.source.sender, record.source.sessionName, origins[record.source.channel]].join(" ").normalize("NFKC").toLocaleLowerCase("zh-CN");
      return byPage(record) && (view.source === "all" || record.source.channel === view.source) && searchable.includes(query);
    }).sort((a, b) => {
      if (page === "todos") return (a.fields.dueAt || "~").localeCompare(b.fields.dueAt || "~");
      return b.source.receivedAt.localeCompare(a.source.receivedAt);
    });
  }

  function renderSearchControls(board = false) {
    return `<div class="queue-controls">
        <label class="search-field" for="record-search">${icon("search")}<span class="sr-only">${board ? "搜索事项" : "搜索当前工作区消息"}</span><input class="input" id="record-search" type="search" autocomplete="off" placeholder="${board ? "搜索事项或原文" : "搜索标题、原文、来源"}" value="${h(view.search)}"></label>
        <label class="source-filter" for="source-filter"><span class="sr-only">按来源筛选</span><select class="input" id="source-filter">
          <option value="all">全部来源</option>
          ${Object.entries(origins).map(([key, label]) => `<option value="${key}"${view.source === key ? " selected" : ""}>${label}</option>`).join("")}
        </select></label>
      </div>`;
  }

  function renderQueueControls(page) {
    const current = view.filters[page] ?? "all";
    return `<div class="queue-toolbar">
      ${segments[page] ? `<div class="filters" role="group" aria-label="按状态筛选">${segments[page].map(([key, label]) => `
        <button type="button" class="button filter-button" data-action="filter" data-value="${key}" aria-pressed="${key === current}">${label}</button>`).join("")}</div>` : ""}
      ${renderSearchControls()}
    </div>`;
  }

  function messageRow(record, active) {
    const [label, tone] = recordState(record);
    const source = record.source;
    const channelIcon = source.channel === "web" ? "web" : "chat";
    const timestamp = dayOf(source.receivedAt) === today() ? formatDate(source.receivedAt, { short: true }) : formatDate(source.receivedAt);
    return `<li><button type="button" class="message-row" data-action="inspect" data-id="${h(record.id)}" aria-pressed="${active}">
      <span class="message-icon" data-channel="${h(source.channel)}">${icon(channelIcon)}</span>
      <span class="row-copy">
        <strong class="row-title">${h(record.title)}</strong><span class="row-text">${h(record.text)}</span>
        <span class="row-source">${h(origins[source.channel])}${record.kind === "review" ? "" : ` · ${kinds[record.kind]}`}</span>
      </span>
      <span class="row-right"><span class="numbers">${h(timestamp)}</span>${chip(label, tone)}</span>
    </button></li>`;
  }

  function empty(title, text, symbol = "inbox", action = "") {
    return `<div class="empty"><span class="empty-symbol">${icon(symbol)}</span><strong>${h(title)}</strong><p>${h(text)}</p>${action}</div>`;
  }

  function emptyQueue(page, records) {
    const isFiltered = view.search || view.source !== "all" || (view.filters[page] ?? "all") !== "all";
    if (isFiltered) return empty("没有符合条件的消息", "可以调整关键词、状态或来源。", "search", '<button type="button" class="button secondary" data-action="reset-filters">清除筛选</button>');
    if (page === "inbox" && records.length === 0) return empty("收件箱暂无消息", "粘贴授权文本，或连接渠道后从会话提交。", "inbox", '<button type="button" class="button secondary" data-action="paste">粘贴消息</button>');
    const label = { review: "没有需要复核的消息", todos: "暂无待办", notices: "暂无通知" }[page];
    return empty(label ?? "暂无消息", "整理结果会显示在这里。", pages[page].icon);
  }

  function originalText(record) {
    const field = view.highlight;
    const excerpt = field ? record.evidence[field] : "";
    const start = excerpt ? record.text.indexOf(excerpt) : -1;
    if (start < 0) return h(record.text);
    const end = start + excerpt.length;
    return `${h(record.text.slice(0, start))}<mark>${h(excerpt)}</mark>${h(record.text.slice(end))}`;
  }

  function sourceInfo(record, open) {
    const source = record.source;
    const rows = [
      ["来源", origins[source.channel]], ["工作区", workspace().name],
      [source.channel === "web" ? "提交人" : "发送者", source.sender],
      [source.channel === "web" ? "网页入口" : "授权会话", source.sessionName || "网页粘贴"],
      [source.channel === "web" ? "提交标识" : "平台消息标识", source.externalId],
      ["入箱时间", formatDate(source.receivedAt)],
      ["原消息时间", source.sentAt ? formatDate(source.sentAt) : "未提供"],
      ["工作区时区", workspace().timeZone],
    ];
    if (source.timeZone && source.timeZone !== workspace().timeZone) rows.push(["原文解析时区", source.timeZone]);
    if (source.channel !== "web" && source.connectionId) {
      const connection = workspace().connections.find((item) => item.id === source.connectionId);
      rows.splice(2, 0, ["连接", connection?.name ?? source.connectionId]);
    }
    return `<details class="source-info" data-disclosure="source"${open ? " open" : ""}>
      <summary>查看来源</summary><dl>${rows.map(([key, value]) => `<div><dt>${h(key)}</dt><dd>${h(value || "未提供")}</dd></div>`).join("")}</dl>
    </details>`;
  }

  function fieldEvidence(record) {
    const manual = new Set(record.manual ?? []);
    const selectedFields = fieldsByKind[record.kind].filter((key) => record.kind !== "review" || record.fields[key] || record.evidence[key]);
    const fields = ["title", ...selectedFields];
    return `<dl class="evidence-table">${fields.map((key) => {
      const value = key === "title" ? record.title : record.fields[key];
      const evidence = record.evidence[key];
      const hint = manual.has(key) ? "原整理依据" : "查看依据";
      return `<div class="evidence-row"><dt>${fieldNames[key]}</dt><dd class="evidence-value">
        <span>${h(value ? (timeFields.has(key) ? formatDate(value) : value) : "未填写")}</span>
        ${manual.has(key) ? chip("人工修订", "gray") : ""}
        ${evidence ? `<button type="button" class="quiet-link" data-action="evidence" data-key="${key}" aria-label="${fieldNames[key]} · ${hint}" aria-pressed="${view.highlight === key}">${hint}</button>` : ""}
      </dd></div>`;
    }).join("")}</dl>`;
  }

  function historyPanel(record, open) {
    const entries = record.history.filter((entry) => !["read", "unread"].includes(entry.action) || entry.actor === state.actorId);
    return `<details class="history-panel" data-disclosure="history"${open ? " open" : ""}>
      <summary>处理记录 <span class="numbers">${entries.length}</span></summary>
      ${entries.length ? `<ol class="history-list">${[...entries].reverse().map((entry) => {
        const action = historyLabels[entry.action] ?? entry.action;
        const description = (entry.description ?? "").replace(/[a-zA-Z]+/g, (key) => fieldNames[key] ?? key);
        return `<li><strong>${h(action)}</strong>${description && description !== action ? `<p>${h(description)}</p>` : ""}<p>${h(entry.actor)} · ${h(formatDate(entry.at))}</p></li>`;
      }).join("")}</ol>` : '<p class="small muted">暂无处理记录。</p>'}
    </details>`;
  }

  function recordActions(record) {
    const id = h(record.id);
    if (!model.canManageRecord(state, record)) {
      return record.kind === "notice"
        ? `<div class="inline actions"><button type="button" class="button secondary" data-action="handle" data-id="${id}">${model.isRead(state, record) ? "标记未读" : "标记已读"}</button><span class="small muted">已读状态只记录在当前成员名下</span></div>`
        : '<p class="small muted">只读共享事项。修订、处理和披露审批由所有者完成。</p>';
    }
    const editLabel = record.kind === "review" ? "人工复核" : "修订字段";
    const processLabel = record.kind === "todo" ? (record.done ? "重新打开" : "完成待办") : (model.isRead(state, record) ? "标记未读" : "标记已读");
    const process = record.kind === "todo" || record.kind === "notice";
    const owner = record.ownerId === state.actorId;
    return `<div class="inline actions">
      ${process ? `<button type="button" class="button primary" data-action="handle" data-id="${id}">${processLabel}</button>` : ""}
      <button type="button" class="button ${record.kind === "review" ? "primary" : "secondary"}" data-action="edit" data-id="${id}">${editLabel}</button>
      <button type="button" class="button quiet" data-action="retry" data-id="${id}">${record.kind === "review" ? "重试整理" : "重新整理"}</button>
      ${owner ? `<button type="button" class="button quiet" data-action="workspace-share" data-id="${id}" data-shared="${record.sharedToWorkspace}">${record.sharedToWorkspace ? "设为仅自己可见" : "共享给工作区成员"}</button>` : ""}
    </div>`;
  }

  function inspector(record, disclosure, drawer = false) {
    const [label, tone] = recordState(record);
    const reason = reasons[record.reason];
    const open = disclosure.id === record.id ? disclosure.open : new Set();
    return `<section class="inspector" data-record="${h(record.id)}" aria-label="消息详情">
      ${drawer ? boardDetailHeader() : '<button type="button" class="button secondary inspect-back" data-action="back-to-list">' + icon("left") + '返回列表</button>'}
      <div class="inspector-top">
        <div class="inline">${chip(kinds[record.kind], record.kind === "review" ? "amber" : "gray")}${record.kind !== "review" ? chip(label, tone) : ""}</div>
        <h2 class="inspector-title" tabindex="-1">${h(record.title)}</h2>
        <p class="small muted">${h(origins[record.source.channel])} · ${h(record.source.sessionName || workspace().name)} · ${h(formatDate(record.source.receivedAt))}</p>
        ${recordActions(record)}
      </div>
      ${reason ? `<div class="banner" data-tone="${record.reason === "model" ? "danger" : "warning"}"><strong>${reason[0]}</strong><p>${reason[1]}</p></div>` : ""}
      ${record.pendingRevision ? `<section class="banner" data-tone="warning" aria-label="待确认的新整理结果">
        <strong>新整理结果待确认</strong><p>当前已确认事项仍保持生效。复核后确认才会替换当前版本。</p>
        <div class="stack small"><span>${h(kinds[record.pendingRevision.kind])} · ${h(record.pendingRevision.title)}</span>
          ${Object.entries(record.pendingRevision.fields).filter(([, value]) => value).map(([key, value]) => `<span>${h(fieldNames[key] ?? key)}：${h(timeFields.has(key) ? formatDate(value) : value)}</span>`).join("")}
        </div>
        ${model.canManageRecord(state, record) ? `<div class="inline"><button type="button" class="button primary" data-action="confirm-retry" data-id="${h(record.id)}">确认新结果</button>
          <button type="button" class="button secondary" data-action="discard-retry" data-id="${h(record.id)}">保留当前结果</button></div>` : '<p class="small muted">仅所有者可以确认或放弃候选结果。</p>'}
      </section>` : ""}
      ${record.attachmentUnavailable && record.reason !== "attachment" ? '<div class="banner" data-tone="warning">附件不可用。可继续处理已保存的文字。</div>' : ""}
      <section class="highlight-box" aria-labelledby="original-title">
        <div class="highlight-head"><h3 id="original-title">消息原文</h3>${view.highlight ? `<span class="small muted" role="status">已定位${fieldNames[view.highlight]}的原文片段</span>` : ""}</div>
        <blockquote class="original-text">${originalText(record)}</blockquote>
        ${sourceInfo(record, open.has("source"))}
      </section>
      <section aria-labelledby="evidence-title">
        <div class="evidence-head"><h3 id="evidence-title">${record.kind === "review" ? "整理草案与依据" : "整理字段与依据"}</h3></div>
        ${fieldEvidence(record)}
      </section>
      ${historyPanel(record, open.has("history"))}
    </section>`;
  }

  function renderQueue(page, disclosure) {
    const records = workspace().records.filter((record) => model.canReadRecord(state, record));
    const matches = filtersFor(page, records);
    const explicitlySelected = view.recordId ? model.getRecord(state, view.recordId) : null;
    const record = explicitlySelected ?? matches[0];
    const unauthorized = Boolean(view.recordId && !explicitlySelected);
    const visibleDetail = Boolean(view.recordId && (record || unauthorized));
    const detail = unauthorized
      ? `<section class="inspector"><button type="button" class="button secondary inspect-back" data-action="back-to-list">${icon("left")}返回列表</button>${empty("无法查看这条消息", "请在当前工作区收件箱中选择一条有权查看的消息。", "review")}</section>`
      : record ? inspector(record, disclosure) : `<section class="inspector">${empty("选择一条消息", "原文、来源和处理记录会显示在这里。", "inbox")}</section>`;
    return `${pageHeading(page, { showDate: page === "inbox" })}
      ${page === "inbox" ? renderStats(records) : ""}
      <div class="split${visibleDetail ? " is-inspecting" : ""}">
        <section class="queue" aria-label="${pages[page].name}列表">
          ${renderQueueControls(page)}
          ${matches.length ? `<ul class="queue-list">${matches.map((entry) => messageRow(entry, !unauthorized && entry.id === record?.id)).join("")}</ul>` : emptyQueue(page, records)}
          <p class="list-summary small muted" role="status">${matches.length} 条${page === "inbox" || page === "review" ? "消息" : "事项"}</p>
        </section>
        ${detail}
      </div>`;
  }

  function boardStage(record) {
    if (record.kind === "review") return "review";
    return record.done ? "done" : "open";
  }

  function showMatchingBoardLane() {
    if (view.page !== "board" || view.boardMode !== "cards") return;
    const records = workspace().records.filter((record) => model.canReadRecord(state, record));
    const matches = filtersFor("board", records);
    if (matches.length && !matches.some((record) => boardStage(record) === view.boardLane)) {
      view.boardLane = boardStage(matches[0]);
    }
  }

  function boardDate(record) {
    if (record.kind === "review") return formatDate(record.source.receivedAt);
    const due = record.fields.dueAt;
    if (!due) return "未设截止时间";
    return dayOf(due) === today() ? `今天 ${formatDate(due, { short: true })}` : formatDate(due);
  }

  function boardSource(record) {
    const channel = record.source.channel;
    return `<span class="board-source" data-channel="${h(channel)}">${icon(channel === "web" ? "web" : "chat")}${h(origins[channel])}</span>`;
  }

  function boardCard(record) {
    const draggable = record.kind === "todo" && model.canManageRecord(state, record);
    const owner = record.kind === "todo" ? record.fields.owner : "";
    const dateTone = record.kind === "todo" && !record.done && scheduledToday(record) ? ' data-today' : "";
    return `<li>
      <button type="button" class="board-card" data-action="inspect" data-id="${h(record.id)}"
        aria-pressed="${view.recordId === record.id}"${draggable ? ' draggable="true"' : ""}>
        <span class="board-card-meta">${boardSource(record)}${draggable ? icon("grip") : ""}</span>
        <span class="board-card-copy"><strong>${h(record.title)}</strong><span>${h(record.text)}</span></span>
        <span class="board-card-foot">
          <span class="board-date numbers"${dateTone}>${icon(record.kind === "review" ? "inbox" : "calendar")}${h(boardDate(record))}${record.kind === "review" ? " 入箱" : ""}</span>
          ${owner ? `<span class="board-owner" title="负责人：${h(owner)}"><span class="board-owner-mark" aria-hidden="true">${h(owner.slice(0, 1))}</span><span>${h(owner)}</span></span>` : ""}
        </span>
      </button>
    </li>`;
  }

  function renderBoardColumns(groups) {
    return `<div class="lane-switch" role="group" aria-label="选择看板列">${groups.map(({ id, label, entries }) => `
      <button type="button" class="button lane-button" data-action="board-lane" data-value="${id}" aria-pressed="${view.boardLane === id}">${label}<span class="numbers">${entries.length}</span></button>`).join("")}</div>
      <div class="board-columns" data-lane="${view.boardLane}">
        ${groups.map(({ id, label, icon: symbol, empty: emptyLabel, entries }) => `
          <section class="board-lane" data-stage="${id}"${id !== "review" ? ` data-drop-stage="${id}"` : ""} aria-labelledby="lane-${id}">
            <header class="lane-heading"><span class="lane-status">${icon(symbol)}</span><h2 id="lane-${id}">${label}</h2><span class="lane-count numbers">${entries.length}</span></header>
            ${entries.length ? `<ul class="board-cards">${entries.map(boardCard).join("")}</ul>` : `<p class="lane-empty">${emptyLabel}</p>`}
            ${id === "review" && view.filters.board !== "today" ? `<button type="button" class="button lane-add" data-action="paste">${icon("plus")}粘贴消息</button>` : ""}
          </section>`).join("")}
      </div>`;
  }

  function renderBoardList(records) {
    return `<div class="board-list">
      <table>
        <caption class="sr-only">事项列表，共 ${records.length} 条</caption>
        <thead><tr><th scope="col">事项</th><th scope="col">状态</th><th scope="col" class="list-source">消息来源</th><th scope="col" class="list-owner">负责人</th><th scope="col" class="list-date">截止时间</th></tr></thead>
        <tbody>${records.map((record) => {
          const [label, tone] = recordState(record);
          return `<tr${view.recordId === record.id ? ' class="is-selected"' : ""}>
            <td><button type="button" class="board-row-title" data-action="inspect" data-id="${h(record.id)}" aria-pressed="${view.recordId === record.id}">${h(record.title)}</button></td>
            <td>${chip(label, tone)}</td>
            <td class="list-source">${boardSource(record)}</td>
            <td class="list-owner">${h(record.kind === "todo" ? record.fields.owner || "—" : "—")}</td>
            <td class="list-date numbers">${record.kind === "todo" ? h(boardDate(record)) : "—"}</td>
          </tr>`;
        }).join("")}</tbody>
      </table>
    </div>`;
  }

  function boardDetailHeader() {
    return `<div class="drawer-heading"><span>事项详情</span>
      <button type="button" class="button icon-only inspect-back" data-action="back-to-list" aria-label="关闭事项详情">${icon("close")}</button>
    </div>`;
  }

  function renderBoard(disclosure) {
    const accessible = workspace().records.filter((record) => model.canReadRecord(state, record));
    const matches = filtersFor("board", accessible);
    const dueToday = view.filters.board === "today";
    const dueCount = dueToday ? matches.length : filtersFor("board", accessible, "today").length;
    const groups = boardStages.map((stage) => {
      const entries = matches.filter((record) => boardStage(record) === stage.id);
      if (stage.id !== "review") {
        entries.sort((a, b) => (a.fields.dueAt || "~").localeCompare(b.fields.dueAt || "~"));
      }
      return { ...stage, entries };
    });
    const hasFilters = view.search.trim() || dueToday || view.source !== "all";
    let collection;
    if (matches.length === 0 && (hasFilters || view.boardMode === "list")) {
      collection = hasFilters
        ? empty("没有符合条件的事项", "试试其他关键词，或清除筛选条件。", "search", '<button type="button" class="button secondary" data-action="reset-filters">清除筛选</button>')
        : empty("暂无事项", "粘贴消息后可在这里复核和跟进。", "board", '<button type="button" class="button secondary" data-action="paste">粘贴消息</button>');
    } else {
      collection = view.boardMode === "list"
        ? renderBoardList(groups.flatMap(({ entries }) => entries))
        : renderBoardColumns(groups);
    }
    const record = view.recordId ? model.getRecord(state, view.recordId) : null;
    const day = new Intl.DateTimeFormat("zh-CN", {
      timeZone: workspace().timeZone, month: "long", day: "numeric", weekday: "long",
    }).format(new Date(model.DEMO_NOW));
    return `<div class="board-view${view.recordId ? " is-inspecting" : ""}">
      <div class="board-content">
        ${pageHeading("board", { actions: `<time class="board-day numbers" datetime="${today()}">${icon("calendar")}${h(day)}</time>` })}
        <div class="board-toolbar">
          <div class="board-view-controls">
            <div class="board-modes" role="group" aria-label="事项视图">
              <button type="button" class="button" data-action="board-mode" data-value="cards" aria-pressed="${view.boardMode === "cards"}">${icon("board")}看板</button>
              <button type="button" class="button" data-action="board-mode" data-value="list" aria-pressed="${view.boardMode === "list"}">${icon("list")}列表</button>
            </div>
            <button type="button" class="button board-today" data-action="board-today" aria-pressed="${dueToday}">${icon("clock")}今日待办<span class="numbers">${dueCount}</span></button>
          </div>
          ${renderSearchControls(true)}
        </div>
        <div class="board-collection">${collection}</div>
      </div>
      ${view.recordId ? `<aside class="board-drawer" aria-label="事项侧栏">${record ? inspector(record, disclosure, true) : `<section class="inspector">${boardDetailHeader()}${empty("无法查看这条消息", "可以在当前工作区选择一条有权查看的事项。", "review")}</section>`}</aside>` : ""}
    </div>`;
  }

  function dateTitle(day) {
    return new Intl.DateTimeFormat("zh-CN", { timeZone: "UTC", month: "long", day: "numeric", weekday: "long" }).format(new Date(`${day}T00:00:00Z`));
  }

  function datesInMonth(month) {
    const first = new Date(`${month}-01T00:00:00Z`);
    const weekdayOffset = (first.getUTCDay() + 6) % 7;
    const last = new Date(first);
    last.setUTCMonth(last.getUTCMonth() + 1, 0);
    const slots = Math.ceil((weekdayOffset + last.getUTCDate()) / 7) * 7;
    return Array.from({ length: slots }, (_, index) => {
      const day = new Date(first);
      day.setUTCDate(index + 1 - weekdayOffset);
      return day.toISOString().slice(0, 10);
    });
  }

  function eventsOn(day, events) {
    return events.filter((record) => {
      const endExclusive = new Date(new Date(record.fields.endAt).getTime() - 1).toISOString();
      return day >= dayOf(record.fields.startAt) && day <= dayOf(endExclusive);
    });
  }

  function selectCalendarDay(day) {
    view.day = day;
    view.month = day.slice(0, 7);
  }

  function renderCalendar() {
    const currentDay = today();
    if (!view.day) selectCalendarDay(currentDay);
    const events = workspace().records.filter((record) => model.canReadRecord(state, record)
      && record.kind === "schedule" && record.fields.startAt && record.fields.endAt)
      .sort((a, b) => a.fields.startAt.localeCompare(b.fields.startAt));
    const [year, month] = view.month.split("-");
    const selected = eventsOn(view.day, events);
    return `${pageHeading("calendar", { actions: `<span class="small muted">${h(workspace().timeZone)}</span>` })}
      <div class="calendar-layout">
        <section class="panel calendar-panel" aria-label="月历">
          <div class="month-heading">
            <h2>${h(year)} 年 ${Number(month)} 月</h2>
            <div class="inline month-toolbar">
              <button type="button" class="button icon-only" data-action="month" data-offset="-1" aria-label="上个月">${icon("left")}</button>
              <button type="button" class="button secondary compact" data-action="calendar-today">今天</button>
              <button type="button" class="button icon-only" data-action="month" data-offset="1" aria-label="下个月">${icon("right")}</button>
            </div>
          </div>
          <div class="week-days" aria-hidden="true">${["一", "二", "三", "四", "五", "六", "日"].map((day) => `<span>周${day}</span>`).join("")}</div>
          <div class="calendar-grid" aria-label="选择日期">${datesInMonth(view.month).map((day) => {
            const entries = eventsOn(day, events);
            return `<button type="button" class="day${day.startsWith(view.month) ? "" : " outside"}" data-action="calendar-day" data-value="${day}"
              aria-label="${dateTitle(day)}${entries.length ? `，${entries.length} 项日程` : ""}" aria-pressed="${day === view.day}"${day === currentDay ? ' aria-current="date"' : ""}>
              <span class="day-number numbers">${Number(day.slice(-2))}</span>
              ${entries.slice(0, 2).map((record) => `<span class="event-line" aria-hidden="true">${h(record.title)}</span>`).join("")}
              ${entries.length > 2 ? `<span class="day-more" aria-hidden="true">+${entries.length - 2} 项</span>` : ""}
            </button>`;
          }).join("")}</div>
        </section>
        <section class="panel day-list" aria-label="所选日期的日程">
          <header class="section-head"><h2>${dateTitle(view.day)}</h2><span class="small muted" role="status">${selected.length} 项日程</span></header>
          ${selected.length ? selected.map((record) => `
            <article class="event-card"><h3>${h(record.title)}</h3><p class="small muted">${h(formatDate(record.fields.startAt))} 至 ${h(formatDate(record.fields.endAt))}</p>
              <button type="button" class="quiet-link" data-action="goto" data-page="inbox" data-id="${h(record.id)}">查看日程原文</button>
            </article>`).join("") : empty("当天暂无日程", "确认的预约会出现在日历中。", "calendar")}
        </section>
      </div>`;
  }

  function renderWorkspace() {
    const space = workspace();
    const manage = model.canManage(state);
    const selection = manage && view.workspaceZone ? view.workspaceZone : space.timeZone;
    const zoneChanged = selection !== space.timeZone;
    const records = space.records.filter((record) => model.canReadRecord(state, record)).length;
    return `${pageHeading("workspace", { actions: `<button type="button" class="button secondary" data-action="goto" data-page="setup">${icon("web")}本地配置</button>` })}
      <div class="workspace-settings">
        <section class="panel workspace-panel" aria-labelledby="workspace-time-title">
          <header class="workspace-panel-head">
            <span class="workspace-panel-icon">${icon("clock")}</span>
            <div><h2 id="workspace-time-title">显示时区</h2><p class="small muted">应用于日历、原文时间和会话查询。</p></div>
          </header>
          <form id="workspace-zone-form" data-form="workspace-zone" class="workspace-zone-form">
            <label class="field" for="workspace-zone">工作区时区
              <select class="input" id="workspace-zone" name="timeZone"${manage ? "" : " disabled"}>
                ${Object.entries(timeZones).map(([zone, label]) => `<option value="${h(zone)}"${selection === zone ? " selected" : ""}>${h(label)} · ${h(zone)}</option>`).join("")}
              </select>
            </label>
            <div class="workspace-zone-preview">
              <span class="small muted">演示时间预览</span>
              <time class="numbers" id="workspace-zone-preview" datetime="${h(model.DEMO_NOW)}">${h(formatDate(model.DEMO_NOW, { timeZone: selection }))}</time>
            </div>
            <div class="workspace-zone-actions">
              <span class="small muted" id="workspace-zone-status" role="status">${manage ? zoneChanged ? `当前使用 ${h(timeZones[space.timeZone])}` : "时区已应用" : "管理员可修改时区"}</span>
              ${manage ? `<button type="submit" class="button primary" id="workspace-zone-save"${zoneChanged ? "" : " disabled"}>保存时区</button>` : ""}
            </div>
          </form>
        </section>
        <section class="panel workspace-panel" aria-labelledby="preview-role-title">
          <header class="workspace-panel-head">
            <span class="workspace-panel-icon" data-tone="purple">${icon("user")}</span>
            <div><h2 id="preview-role-title">演示身份</h2><p class="small muted">选择身份后，按对应权限走查工作台。</p></div>
          </header>
          <div class="workspace-role-options" role="group" aria-label="选择演示身份">
            ${Object.entries(previewRoles).map(([key, role]) => `<button type="button" class="workspace-role-choice" data-action="workspace-role" data-value="${key}" aria-pressed="${key === state.role}">
              <span class="workspace-role-avatar" data-role="${key}" aria-hidden="true">${h(role.name.slice(0, 1))}</span>
              <span class="workspace-role-copy"><strong>${h(role.name)} <span>${h(role.label)}</span></strong><span>${h(role.description)}</span></span>
              ${key === state.role ? '<span class="workspace-role-current" aria-hidden="true">当前</span>' : ""}
            </button>`).join("")}
          </div>
        </section>
        <section class="panel workspace-panel workspace-data" aria-labelledby="data-title">
          <header class="workspace-panel-head">
            <span class="workspace-panel-icon" data-tone="green">${icon("inbox")}</span>
            <div><h2 id="data-title" tabindex="-1">演示记录</h2><p class="small muted">${h(space.name)} · <span class="numbers">${records}</span> 条可查看原文${manage ? ` · <span class="numbers">${space.incidents.length}</span> 条接入异常` : ""}</p></div>
          </header>
          ${manage ? `<div class="workspace-data-actions">
            <div class="workspace-data-row">
              <div><h3>原文与整理结果</h3><p class="small muted">导出文件为 JSON，包含可查看的原文、整理结果和接入异常。</p></div>
              <button type="button" class="button secondary" data-action="export">导出可查看记录</button>
            </div>
            <div class="workspace-data-row workspace-data-danger">
              <div><h3>清理当前工作区</h3><p class="small muted">原文、事项和接入异常将从当前浏览器删除。</p></div>
              <button type="button" class="button danger" data-action="clear-data">清空演示记录</button>
            </div>
          </div>` : '<p class="workspace-data-access small muted">导出和清空演示记录由管理员执行。</p>'}
        </section>
      </div>`;
  }

  function renderTour() {
    const tour = tours.find((item) => item.id === view.tour);
    if (!tour) return "";
    return `<aside class="banner tour-banner" data-tone="info" aria-label="当前演示场景">
      <div class="inline"><strong>${tour.title}</strong><button type="button" class="quiet-link" data-action="end-tour">结束引导</button></div>
      <p>${tour.text}</p>
      ${tour.next.length ? `<div class="inline">${tour.next.map((page) => `<button type="button" class="button secondary compact" data-action="goto" data-page="${page}">${pages[page].name}</button>`).join("")}</div>` : ""}
    </aside>`;
  }

  const context = { state, view, model, channels, h, icon, chip, formatDate, render, save, flash, openDialog, closeDialog, go, groupedSettings: Boolean(integration) };

  function render() {
    const formerDetail = ui.main.querySelector(".inspector[data-record]");
    const drawerScroll = ui.main.querySelector(".board-drawer")?.scrollTop ?? 0;
    const disclosure = {
      id: formerDetail?.dataset.record,
      open: new Set(Array.from(formerDetail?.querySelectorAll("details[open]") ?? [], (element) => element.dataset.disclosure)),
    };
    renderNav();
    if (integration?.renderShell(context)) return;
    let content;
    if (integration && !workspace()) content = integration.emptyWorkspace(context);
    else if (view.page === "board") content = renderBoard(disclosure);
    else if (view.page === "channels") content = channels.renderConnections(context);
    else if (view.page === "simulator") content = channels.renderSimulator(context);
    else if (view.page === "setup") content = setup.render(context);
    else if (view.page === "calendar") content = renderCalendar();
    else if (view.page === "workspace") content = renderWorkspace();
    else content = renderQueue(view.page, disclosure);
    const storageWarning = view.storageFailed
      ? '<aside class="banner tour-banner" role="status" data-tone="warning">浏览器本地保存失败。本次更新会保留到页面刷新前。</aside>' : "";
    ui.main.innerHTML = `${storageWarning}${renderTour()}${content}`;
    integration?.decoratePage(context);
    if (drawerScroll && disclosure.id === view.recordId) {
      const drawer = ui.main.querySelector(".board-drawer");
      if (drawer) drawer.scrollTop = drawerScroll;
    }
    const title = integration?.navLabel(integration.navPage(view.page)) ?? pages[view.page].name;
    document.title = `${title} · 消息工作台原型`;
  }

  function startPaste() {
    const manual = state.localSetup?.modelMode === "manual";
    const aiUnavailable = state.localSetup?.modelMode === "demo"
      && model.aiAvailability(state.localSetup.ai).status === "unavailable";
    const guidance = manual ? "保存原文后可在待复核中处理。"
      : aiUnavailable ? "AI 暂不可用，保存后的原文会进入待复核。" : "";
    view.paste = {
      channel: "web", workspaceId: state.workspaceId, sampleId: "",
      externalId: `WEB-${crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`,
    };
    const canned = model.SAMPLES.filter((sample) => ["release", "appointment", "notice", "ambiguous"].includes(sample.id));
    openDialog({
      title: "粘贴消息", description: `消息将提交到${workspace().name}。${guidance}`,
      body: `<form id="paste-form" data-form="paste" class="stack">
        <label class="field" for="paste-text">消息正文<textarea class="input" id="paste-text" name="text" rows="5" required maxlength="4000" placeholder="粘贴一条已获准提交的文本" data-autofocus></textarea></label>
        <div class="inline" aria-label="填入演示文本">${canned.map((sample) => `<button type="button" class="button secondary compact" data-action="paste-sample" data-id="${h(sample.id)}">${h(sample.label)}</button>`).join("")}</div>
        <label class="field" for="paste-time">原消息发送时间（选填）<input class="input" type="datetime-local" name="sentAt" id="paste-time"><small>时区 ${h(workspace().timeZone)}。缺少原始时间时，相对日期需要复核。</small></label>
      </form>`,
      footer: `<button type="button" class="button quiet" data-action="close">取消</button><button type="submit" class="button primary" form="paste-form">${manual || aiUnavailable ? "保存原文" : "提交并整理"}</button>`,
    });
  }

  function pasteReceipt(result) {
    const record = result.record;
    render();
    openDialog({
      title: result.status === "duplicate" ? "已确认同次提交" : "原文已收件",
      description: view.storageFailed ? `${result.message} 浏览器本地保存失败，刷新前请核对。` : result.message,
      body: `<section class="highlight-box stack" aria-label="入箱结果">${chip(kinds[record.kind], record.kind === "review" ? "amber" : "blue")}
        <strong>${h(record.title)}</strong><p class="small muted">${h(workspace().name)} · 网页提交</p>
        ${record.reason && reasons[record.reason] ? `<p class="small muted">${h(reasons[record.reason][0])}</p>` : ""}
      </section>`,
      footer: `<button type="button" class="button secondary" data-action="retry-paste">重试同次提交</button><button type="button" class="button primary" data-action="goto" data-page="inbox" data-id="${h(record.id)}" data-close="true">查看原文</button>`,
    });
  }

  function receivePaste() {
    const result = model.receive(state, view.paste);
    if (result.record && (result.status === "saved" || result.status === "duplicate")) {
      save();
      pasteReceipt(result);
    } else tellResult(result);
  }

  function editControl(field, value, { required = false, full = false } = {}) {
    const label = fieldNames[field];
    const id = `edit-${field}`;
    const requiredAttribute = required ? " required" : "";
    if (field === "priority") {
      return `<label class="field" for="${id}">${label}<select class="input" id="${id}" name="${field}">
        <option value="">未指定</option>${["P0", "P1", "P2", "P3"].map((priority) => `<option value="${priority}"${priority === value ? " selected" : ""}>${priority}</option>`).join("")}
      </select></label>`;
    }
    if (field === "summary") return `<label class="field field-full" for="${id}">${label}<textarea class="input" id="${id}" name="${field}" rows="3" maxlength="1000"${requiredAttribute}>${h(value)}</textarea></label>`;
    const type = timeFields.has(field) ? "datetime-local" : "text";
    const inputValue = type === "datetime-local" ? localTime(value) : value;
    return `<label class="field${full ? " field-full" : ""}" for="${id}">${label}<input class="input" type="${type}" id="${id}" name="${field}" value="${h(inputValue)}"${type === "text" ? ' maxlength="180"' : ""}${requiredAttribute}></label>`;
  }

  function showKindFields(form, kind) {
    for (const group of form.querySelectorAll("[data-kind-fields]")) {
      group.hidden = group.dataset.kindFields !== kind;
      for (const control of group.querySelectorAll("input, textarea, select")) control.disabled = group.hidden;
    }
  }

  function startEdit(record) {
    const kind = record.kind === "review" ? (record.suggestedKind || (record.fields.startAt ? "schedule" : record.fields.summary ? "notice" : "todo")) : record.kind;
    const editorKinds = ["todo", "notice", "schedule"];
    const required = new Set(["action", "summary", "startAt", "endAt"]);
    openDialog({
      title: record.kind === "review" ? "人工复核" : "修订字段",
      description: `填写能够确认的字段。时间按 ${workspace().timeZone} 展示。`,
      body: `<div class="highlight-box"><p class="small muted quote-note">消息原文</p><blockquote class="original-text">${h(record.text)}</blockquote></div>
        <form id="edit-form" data-form="edit" data-id="${h(record.id)}" class="stack">
          <div class="field-grid">
            <label class="field" for="edit-title">${fieldNames.title}<input class="input" type="text" id="edit-title" name="title" value="${h(record.title)}" maxlength="120" required data-autofocus></label>
            <label class="field" for="edit-kind">事项类别<select class="input" id="edit-kind" name="kind">${editorKinds.map((key) => `<option value="${key}"${key === kind ? " selected" : ""}>${kinds[key]}</option>`).join("")}</select></label>
          </div>
          ${editorKinds.map((key) => `<div class="field-grid" data-kind-fields="${key}">${fieldsByKind[key].map((field) => editControl(field, record.fields[field], { required: required.has(field), full: field === "action" })).join("")}</div>`).join("")}
        </form>`,
      footer: `<button type="button" class="button quiet" data-action="close">取消</button><button type="submit" class="button primary" form="edit-form">${record.kind === "review" ? "确认并整理" : "保存修订"}</button>`,
    });
    showKindFields(document.getElementById("edit-form"), kind);
  }

  function startGuide() {
    openDialog({
      title: "选择演示场景", description: "每个场景都有已准备好的合成消息，可以继续提交与处理。",
      body: `<div class="guide-grid">${tours.map((tour) => `
        <button type="button" class="guide-option" data-action="start-tour" data-id="${tour.id}">
          <span class="stat-icon">${icon(tour.icon)}</span><span><strong>${tour.title}</strong><small>${tour.text}</small></span>${icon("right")}
        </button>`).join("")}</div>`,
    });
  }

  function startTour(id) {
    const tour = tours.find((entry) => entry.id === id);
    if (!tour) return;
    switchWorkspace(tour.workspaceId);
    view.tour = id;
    view.search = "";
    view.source = "all";
    view.simulator = null;
    closeDialog();
    go(tour.start, null, "all");
  }

  function changeWorkspaceRole(role) {
    if (view.page !== "workspace" || !Object.hasOwn(previewRoles, role) || state.role === role) return;
    const { name, label } = previewRoles[role];
    state.role = role;
    state.actorId = name;
    Object.assign(view, { workspaceZone: null, setup: null, simulator: null });
    const persisted = save();
    render();
    ui.main.querySelector('[data-action="workspace-role"][aria-pressed="true"]')?.focus({ preventScroll: true });
    flash(persisted ? `已切换到${name} · ${label}。` : `已在此页切换到${name}，浏览器保存失败。`, persisted ? "success" : "warning");
  }

  function saveWorkspaceZone(zone) {
    const space = workspace();
    if (!model.canManage(state) || !Object.hasOwn(timeZones, zone) || space.timeZone === zone) return;
    const previous = space.timeZone;
    const previousStorageFailure = view.storageFailed;
    space.timeZone = zone;
    if (!save()) {
      space.timeZone = previous;
      view.storageFailed = previousStorageFailure;
      flash("浏览器保存失败，时区更改仍待保存。", "warning");
      return;
    }
    const draft = view.setup;
    if (draft?.workspaceId === space.id && draft.timeZone === previous) {
      draft.timeZone = zone;
      draft.modelCheck = null;
    }
    view.workspaceZone = null;
    view.day = null;
    view.month = null;
    if (view.simulator) Object.assign(view.simulator, { receipt: null, queryResult: null });
    render();
    document.getElementById("workspace-zone")?.focus({ preventScroll: true });
    flash("已保存工作区时区。");
  }

  function exportRecords() {
    if (!model.canManage(state)) { flash("导出本工作区留存数据需要管理员权限。", "warning"); return; }
    const { id, name, timeZone, incidents } = workspace();
    const records = workspace().records.filter((record) => model.canReadRecord(state, record));
    const blob = new Blob([JSON.stringify({ id, name, timeZone, records, incidents }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `workbench-demo-${id}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    flash(`已发起导出，包含 ${records.length} 条可查看原文。`);
  }

  function confirmClear() {
    if (!model.canManage(state)) { flash("清空本工作区留存数据需要管理员权限。", "warning"); return; }
    openDialog({
      title: `清空「${workspace().name}」的演示记录？`,
      body: '<p>将删除当前浏览器保存的原文、事项、处理记录和接入异常。</p>',
      footer: '<button type="button" class="button quiet" data-action="close">取消</button><button type="button" class="button danger" data-action="confirm-clear">确认清空</button>',
    });
  }

  function resetFilters() {
    view.filters[view.page] = "all";
    view.search = "";
    view.source = "all";
    view.highlight = null;
    go(view.page);
    ui.main.querySelector("#record-search")?.focus();
  }

  function updateRecord(action, id) {
    const result = action === "retry" ? model.retry(state, id) : model.handle(state, id);
    if (result.status === "saved") {
      if (view.page === "board" && result.record?.kind === "todo" && view.filters.board !== "today") {
        view.boardLane = boardStage(result.record);
      }
      save();
      render();
      const same = Array.from(ui.main.querySelectorAll(`[data-action="${action}"]`)).find((button) => button.dataset.id === id);
      if (same) same.focus({ preventScroll: true });
    }
    tellResult(result);
  }

  function calendarAction(action, data) {
    if (action === "calendar-today") selectCalendarDay(today());
    else if (action === "calendar-day") selectCalendarDay(data.value);
    else {
      const date = new Date(`${view.month}-01T00:00:00Z`);
      date.setUTCMonth(date.getUTCMonth() + Number(data.offset));
      selectCalendarDay(date.toISOString().slice(0, 10));
    }
    render();
    const selector = action === "calendar-day" ? `.day[data-value="${data.value}"]` : `[data-action="${action}"]${data.offset ? `[data-offset="${data.offset}"]` : ""}`;
    ui.main.querySelector(selector)?.focus({ preventScroll: true });
  }

  function closeBoardDetail() {
    const id = view.recordId;
    go("board");
    const card = Array.from(ui.main.querySelectorAll('[data-action="inspect"]')).find((item) => item.dataset.id === id);
    if (card?.offsetParent) card.focus({ preventScroll: !matchMedia("(max-width: 680px)").matches });
  }

  function onAction(action, data) {
    switch (action) {
      case "menu": setMenu(!ui.sidebar.classList.contains("is-open")); break;
      case "goto":
        if (data.close) closeDialog();
        if (data.id && data.page === "inbox") {
          view.search = "";
          view.source = "all";
          go(data.page, data.id, "all");
        } else go(data.page, data.id);
        break;
      case "stat":
        view.search = "";
        view.source = "all";
        go(data.page, null, data.filter);
        break;
      case "filter":
        view.filters[view.page] = data.value;
        go(view.page);
        ui.main.querySelector(`[data-action="filter"][data-value="${data.value}"]`)?.focus({ preventScroll: true });
        break;
      case "reset-filters": resetFilters(); break;
      case "board-mode":
      case "board-lane": {
        if (action === "board-mode") view.boardMode = data.value;
        else view.boardLane = data.value;
        render();
        ui.main.querySelector(`[data-action="${action}"][aria-pressed="true"]`)?.focus({ preventScroll: true });
        break;
      }
      case "board-today":
        view.boardLane = "open";
        go("board", null, view.filters.board === "today" ? "all" : "today");
        ui.main.querySelector('[data-action="board-today"]')?.focus({ preventScroll: true });
        break;
      case "inspect": go(view.page, data.id); break;
      case "back-to-list":
        if (view.page === "board") closeBoardDetail();
        else go(view.page);
        break;
      case "paste": startPaste(); break;
      case "paste-sample": {
        const sample = model.SAMPLES.find((item) => item.id === data.id);
        if (!sample) break;
        document.getElementById("paste-text").value = sample.text;
        document.getElementById("paste-text").focus();
        view.paste.sampleId = sample.id;
        break;
      }
      case "retry-paste": receivePaste(); break;
      case "close": closeDialog(); break;
      case "close-toast":
        clearTimeout(view.toastTimer);
        view.toastTimer = 0;
        ui.toast.hidden = true;
        break;
      case "edit": {
        const record = model.getRecord(state, data.id);
        if (record) startEdit(record);
        else flash("当前工作区无法查看该消息。", "warning");
        break;
      }
      case "handle":
      case "retry": updateRecord(action, data.id); break;
      case "confirm-retry":
      case "discard-retry": {
        const result = action === "confirm-retry" ? model.confirmRetry(state, data.id) : model.discardRetry(state, data.id);
        if (result.status === "saved") {
          save();
          showMatchingBoardLane();
          render();
          ui.main.querySelector(".inspector-title")?.focus();
        }
        tellResult(result);
        break;
      }
      case "workspace-share": {
        const result = model.setWorkspaceShare(state, data.id, data.shared !== "true");
        if (result.status === "saved") { save(); render(); }
        tellResult(result);
        break;
      }
      case "evidence": {
        view.highlight = view.highlight === data.key ? null : data.key;
        render();
        const active = ui.main.querySelector(`[data-action="evidence"][data-key="${data.key}"]`);
        active?.focus({ preventScroll: true });
        if (view.highlight) ui.main.querySelector(".original-text mark")?.scrollIntoView({ block: "nearest" });
        break;
      }
      case "calendar-today":
      case "calendar-day":
      case "month": calendarAction(action, data); break;
      case "guide": startGuide(); break;
      case "start-tour": startTour(data.id); break;
      case "end-tour": view.tour = null; render(); break;
      case "workspace-role": changeWorkspaceRole(data.value); break;
      case "export": exportRecords(); break;
      case "clear-data": confirmClear(); break;
      case "confirm-clear": {
        const result = model.clearWorkspace(state);
        if (result.status === "saved") {
          if (view.simulator) Object.assign(view.simulator, { receipt: null, queryResult: null });
          save();
          closeDialog();
          render();
          view.lastFocus = document.getElementById("data-title");
        }
        tellResult(result);
        break;
      }
      default: if (!setup.action(context, action)) channels.action(context, action, data);
    }
  }

  function handleEdit(form, values) {
    const id = form.dataset.id;
    const kind = values.get("kind");
    const originalKind = model.getRecord(state, id)?.kind;
    const fields = {};
    for (const field of fieldsByKind[kind]) {
      const value = String(values.get(field) ?? "").trim();
      fields[field] = timeFields.has(field) ? asInstant(value) : value;
    }
    const result = model.edit(state, id, { kind, title: String(values.get("title") ?? "").trim(), fields });
    if (result.status === "saved") {
      save();
      closeDialog();
      view.search = "";
      view.source = "all";
      if (view.page === "board" && kind === "todo") {
        view.boardLane = boardStage(result.record);
        go("board", id, "all");
      } else go(kind !== originalKind ? "inbox" : view.page, id, "all");
    }
    tellResult(result);
  }

  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-action]");
    if (target && !target.disabled) onAction(target.dataset.action, target.dataset);
    if (event.target === ui.dialog) closeDialog();
  });

  let boardDrag = null;

  function boardDropTarget(event) {
    const lane = event.target.closest("[data-drop-stage]");
    return boardDrag && lane && lane.dataset.dropStage !== boardDrag.stage ? lane : null;
  }

  function clearBoardDrag() {
    boardDrag = null;
    ui.main.querySelectorAll("[data-drag-stage], [data-drop-active]").forEach((element) => {
      element.removeAttribute("data-drag-stage");
      element.removeAttribute("data-drop-active");
    });
  }

  ui.main.addEventListener("dragstart", (event) => {
    const card = event.target.closest('.board-card[draggable="true"]');
    if (!card || !event.dataTransfer) return;
    const stage = card.closest("[data-drop-stage]").dataset.dropStage;
    boardDrag = { id: card.dataset.id, stage };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", boardDrag.id);
    card.closest(".board-columns").dataset.dragStage = stage;
  });

  ui.main.addEventListener("dragover", (event) => {
    if (!boardDrag) return;
    const lane = boardDropTarget(event);
    const active = ui.main.querySelector("[data-drop-active]");
    if (active !== lane) active?.removeAttribute("data-drop-active");
    if (!lane) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    lane.setAttribute("data-drop-active", "");
  });

  ui.main.addEventListener("drop", (event) => {
    const lane = boardDropTarget(event);
    if (!lane) return;
    event.preventDefault();
    const { id, stage } = boardDrag;
    clearBoardDrag();
    const record = model.getRecord(state, id);
    if (record?.kind === "todo" && boardStage(record) === stage) updateRecord("handle", id);
  });

  ui.main.addEventListener("dragend", clearBoardDrag);

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.dataset.form) return;
    event.preventDefault();
    const values = new FormData(form);
    try {
      if (form.dataset.form === "paste") {
        const text = String(values.get("text") ?? "");
        const sample = model.SAMPLES.find((item) => item.id === view.paste.sampleId && item.text === text);
        Object.assign(view.paste, { text, sentAt: asInstant(String(values.get("sentAt") ?? "")) || null, sampleId: sample?.id });
        receivePaste();
      } else if (form.dataset.form === "edit") handleEdit(form, values);
      else if (form.dataset.form === "workspace-zone") saveWorkspaceZone(values.get("timeZone"));
      else if (!setup.submit(context, form, values)) channels.submit(context, form);
    } catch (error) { flash(error.message || "请检查填写内容后重试。", "danger"); }
  });

  function filterBySearch(input) {
    if (input.id !== "record-search" || view.search === input.value) return;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    view.search = input.value;
    showMatchingBoardLane();
    render();
    const replacement = document.getElementById("record-search");
    replacement.focus({ preventScroll: true });
    replacement.setSelectionRange(start, end);
  }

  function onInput(control) {
    if (!setup.input(context, control)) filterBySearch(control);
  }

  document.addEventListener("input", (event) => {
    if (!event.isComposing) onInput(event.target);
  });
  document.addEventListener("compositionend", (event) => onInput(event.target));

  document.addEventListener("change", (event) => {
    const control = event.target;
    if (control.id === "workspace-picker") {
      if (switchWorkspace(control.value)) {
        go(view.page === "board" || settingsPages.includes(view.page) ? view.page : "inbox");
      }
    } else if (control.id === "source-filter") {
      view.source = control.value;
      showMatchingBoardLane();
      go(view.page);
      document.getElementById("source-filter").focus({ preventScroll: true });
    } else if (control.id === "edit-kind") showKindFields(control.form, control.value);
    else if (control.id === "workspace-zone") {
      if (model.canManage(state) && Object.hasOwn(timeZones, control.value)) {
        view.workspaceZone = control.value;
        render();
        document.getElementById("workspace-zone")?.focus({ preventScroll: true });
      }
    } else if (!setup.input(context, control)) channels.change(context, control);
  });

  ui.dialog.addEventListener("close", () => {
    const target = view.lastFocus;
    if (target?.isConnected && !target.disabled) target.focus({ preventScroll: true });
    else if (!ui.dialog.open) (ui.main.querySelector(".board-drawer .inspect-back") ?? ui.main).focus({ preventScroll: true });
  });

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !ui.dialog.open) {
      if (ui.sidebar.classList.contains("is-open")) {
        setMenu(false);
        ui.menu.focus({ preventScroll: true });
      } else if (view.page === "board" && view.recordId) closeBoardDetail();
    }
  });

  function restoreRoute() {
    const route = currentRoute();
    if (route && (route.page !== view.page || route.id !== view.recordId)) applyRoute(route.page, route.id);
  }

  window.addEventListener("hashchange", restoreRoute);
  window.addEventListener("popstate", restoreRoute);
  integration?.bind(context, selectIntegratedWorkspace);
  if (initial) applyRoute(initial.page, initial.id);
  else go(integration ? "setup" : "board");
  if (new URLSearchParams(location.search).get("guide") === "1") startGuide();
})();
