# 消息工作台

通过企业微信或个人微信把消息交给工作台，整理成可追溯的待办、通知和日程。首批场景覆盖开发发布跟进、团队协作和个人事项整理。

[产品开发全流程总文档](docs/产品开发全流程总文档.md)记录产品范围、技术决策和验收口径。[P5 实施任务与排期](docs/04-任务清单与排期.md)记录各工作包进度。

## Windows 本机启动

在安装 Node.js 24 的 Windows PowerShell 中进入项目根目录，执行以下命令。

```powershell
npm ci
npm start
```

空库首次启动会自动创建账号 `admin` 和 `默认工作区`。迁移、初始化和数据库自检均在开始监听前完成。在终端看到「工作台就绪」后即可打开 [本机工作台](http://127.0.0.1:8787)。[健康检查](http://127.0.0.1:8787/api/v1/health)在业务库不可用时返回 `503 MAINTENANCE`。

初始口令随机生成，在首次启动的交互终端显示一次。SQLite 保存加盐的 scrypt 哈希。若错过口令，可先停止工作台，再运行 `npm run workbench -- user reset-password --username admin` 设置新口令，然后重新启动。如使用 `MESSAGE_WORKBENCH_DATA_DIR` 指定数据目录，重置命令也须使用同一目录。

服务仅监听 `127.0.0.1`。默认数据库是 `%LOCALAPPDATA%\MessageWorkbench\workbench.sqlite`。按 `Ctrl+C` 停止服务，重新执行 `npm start` 会沿用同一数据库中的管理员、工作区和业务数据。首次安装后，启动、网页状态检查和本机数据库操作均可离线执行。

端口被占用时，可设置 `MESSAGE_WORKBENCH_PORT` 为 `1024` 至 `65535` 之间的可用整数。如需另起一个测试实例，通过 `MESSAGE_WORKBENCH_DATA_DIR` 指定独立的本机绝对路径。同一目录的第二次启动会被拒绝，即使使用不同端口。

```powershell
$env:MESSAGE_WORKBENCH_PORT = '8788'
$env:MESSAGE_WORKBENCH_DATA_DIR = Join-Path $env:LOCALAPPDATA 'MessageWorkbench-Sandbox'
npm start
```

## 网页文本流程

打开本机工作台，用本机账号和口令登录，进入「事项看板」。可从顶部切换工作区，或从侧栏打开收件箱、待复核、待办、通知和日历。登录页的「管理员口令恢复」可查看重置步骤。点「粘贴消息」保存一条原文，可选填原消息时间。收到回执后，可从收件箱打开原文，查看来源、入箱时间及处理状态。

「本地配置」和「工作区设置」可查看并保存获准设置的工作区信息。顶部「场景演示」打开已确认的离线原型，其中的模型样例、会话试用和演示记录使用合成数据。 [P3 交互说明](docs/03-交互说明.md)

模型关闭时，原文入箱后进入「待复核」。可以人工确认待办、通知或日程，在原文详情中修订字段、完成或重开待办、更新自己的通知阅读状态。原文默认仅提交者可见，提交者可在详情中共享给当前工作区。

「今日待办」按工作区当前时区查找当天到期且尚未完成的事项。通知的已读筛选、摘要计数和阅读历史各自按登录成员计算。跨日日程在覆盖的日期均可打开原文。相对日期缺少原消息时间时进入时间复核，可人工填写明确时刻。工作区时区调整后，网页按新时区显示，详情接口继续返回已确认的 UTC 时刻和入箱时的原文解析时区。

「整理字段与依据」可查看字段的原文定位或人工修订标记。「处理记录」保留字段前后值。已核验的整理结果可在同一原文中作为候选等待确认，期间继续使用当前事项及其处理状态。

接口明确拒绝写入时显示「未收件」。网络中断等情况如无法确认结果，保留本次提交并提供「重试同次提交」，重试继续使用原提交 ID。确认收件后，页面会分别显示入箱回执和整理状态。

## 本机账号和 API

首启 `admin` 具备创建工作区的实例权限，并自动加入 `默认工作区`，取得管理员角色和五项初始权限。新工作区的创建者取得该工作区的管理员角色和五项初始权限。新增的本机账号由工作区管理员另行授予成员关系。

停止同一数据目录的工作台后，可用终端开通账号或重置口令。命令在终端读取并确认口令，开通成功会输出用户 ID。若首启随机口令未显示或未保存，可按账号名 `admin` 或用户 ID 重置。自定义数据目录还须为命令设置相同的 `MESSAGE_WORKBENCH_DATA_DIR`。重置会撤销现有会话。

```powershell
npm run workbench -- user add --username demo-member
npm run workbench -- user reset-password --username admin
$wbUserId = Read-Host '待重置账号的用户 ID'
npm run workbench -- user reset-password --user $wbUserId
```

以下 PowerShell 7 示例登录、读取获准工作区，然后退出。使用非默认端口时，以启动终端显示的地址为准。

```powershell
$wbBase = 'http://127.0.0.1:8787'
$wbLogin = @{
  username = Read-Host '本机账号'
  password = Read-Host '口令' -MaskInput
}
try {
  $wbIdentity = Invoke-RestMethod "$wbBase/api/v1/session" -Method Post `
    -SessionVariable wbSession -Headers @{ Origin = $wbBase } `
    -ContentType 'application/json; charset=utf-8' -Body ($wbLogin | ConvertTo-Json -Compress)
} finally {
  Remove-Variable wbLogin
}
Invoke-RestMethod "$wbBase/api/v1/workspaces" -WebSession $wbSession
Invoke-RestMethod "$wbBase/api/v1/session" -Method Delete -WebSession $wbSession `
  -Headers @{ Origin = $wbBase; 'X-Workbench-CSRF' = $wbIdentity.csrfToken }
```

连接由具备 `connections:manage` 权限的成员在当前工作区创建，新连接进入待绑定状态。Gateway 的身份核验和实际启用分别由 BRIDGE-01 与渠道验证任务交付。[接口契约](docs/04-接口文档.md#2-登录工作区与成员)

会话查询按已核验的连接、会话和发送者映射读取当前成员有权查看的事项。企微群还需主动 @ 和本群的有效审批，群回复只包含获批摘要。签名入站、回复许可和实际渠道联调见排期中的 BRIDGE-01 及渠道专项任务。[任务清单与排期](docs/04-任务清单与排期.md)

## 数据库和本机回归

SQLite 使用 WAL、外键、`synchronous=FULL` 及 1 秒写入等待。迁移版本与 SHA-256 校验值记录在 `schema_migrations`。已有版本需要升级时，启动会先在数据目录的 `backups` 中保留一致性快照，再逐版本提交。发现不兼容版本或迁移失败时，启动终止并在终端显示原因。

```powershell
npm test
npm run demo
```

回归测试使用临时数据目录，覆盖本机启动与登录、跨工作区读写拒绝、网页收件重试、人工复核、重启读回，以及原文和任务事务、租约重领与失败迁移。演示使用内存 SQLite 中的双渠道合成样本。

已安装 Chrome 的 Windows 环境可以额外复跑无窗口的浏览器验收。自定义 Chrome 安装路径时，通过 `CHROME_PATH` 指定 `chrome.exe`。

```powershell
$env:MESSAGE_WORKBENCH_CHROME_E2E = '1'
node --test test/messages.test.mjs
Remove-Item Env:MESSAGE_WORKBENCH_CHROME_E2E
```

## 代码入口

- [`server/start.mjs`](server/start.mjs) 启动回环服务并初始化本机数据目录。
- [`server/storage/`](server/storage/) 管理 SQLite 迁移、首启数据和任务租约。
- [`server/access/`](server/access/) 管理会话、工作区角色权限和渠道连接绑定。
- [`server/core/messages.mjs`](server/core/messages.mjs) 保存网页原文及对应回执，并按成员和可见范围读取。
- [`server/core/items.mjs`](server/core/items.mjs) 处理候选确认、字段修订、待办状态和个人阅读状态。
- [`server/core/conversation-queries.mjs`](server/core/conversation-queries.mjs) 按当前会话授权查询今天待办和后续日程。
- [`server/core/workbench.mjs`](server/core/workbench.mjs) 复用渠道注册、原文来源键和证据校验。
