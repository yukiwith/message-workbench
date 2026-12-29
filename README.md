# 消息工作台

通过企业微信或个人微信把消息交给工作台，整理成可追溯的待办、通知和日程。首批场景覆盖开发发布跟进、团队协作和个人事项整理。

[产品开发全流程总文档](docs/产品开发全流程总文档.md)记录产品范围、技术决策和验收口径。[P5 实施任务与排期](docs/04-任务清单与排期.md)记录各工作包进度。

## 自动构建与交付

每次推送到包含流水线的分支时，[GitHub Actions](https://github.com/yukiwith/message-workbench/actions/workflows/ci-cd.yml) 在 Windows 上用 Node.js 24 安装锁定依赖、构建网页并运行回归测试。测试通过后，可从对应运行记录的 Artifacts 下载带提交 SHA 的 Windows x64 ZIP，产物保留 14 天。

ZIP 内含工作台和已安装的依赖。解压到新目录，在安装了 Node.js 24 x64 的 Windows PowerShell 中运行 `npm start`。需要本机 Chrome 的页面验收可按下方「数据库和本机回归」一节执行。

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

连接由具备 `connections:manage` 权限的成员在当前工作区创建。企微在「登记连接」后打开绑定核验，待本机配置、Gateway 在线与本人私聊均核验通过后，一次确认即可授予该私聊权限并启用。其他已绑定连接可在 Gateway 确认在线后通过「渠道连接」启用。 [连接管理接口](docs/04-接口文档.md#渠道连接和会话访问)

## 本机 Gateway 桥接

Gateway 调用工作台回环端口上的 `/bridge/v1`。在工作台**数据目录**下建立 `config/bridge.json`，默认位于 `%LOCALAPPDATA%\MessageWorkbench\config\bridge.json`。按已登记的连接 ID 设置密钥范围。下面的 ID 是示例值，实际配置使用创建连接接口返回的 `id`。

```json
{
  "keys": [
    {
      "keyId": "wecom-local",
      "secretRef": "WB_BRIDGE_WECOM_SECRET",
      "connectionIds": ["00000000-0000-4000-8000-000000000001"]
    }
  ]
}
```

每个 `keyId` 使用独立的 32 字节随机密钥，由本机受控环境分别向工作台和对应适配进程传入同一份 Base64URL 值。配置文件只填写环境变量名。启动时读取配置，修改后重启工作台。文件缺失、密钥列表为空或配置校验失败时，桥接关闭，网页仍可启动。配置校验失败时，终端会提示检查配置文件和环境变量。 [签名与重放契约](docs/04-接口文档.md#签名重放和连接范围)

### 从「待绑定」验收连接状态

以下步骤用隔离数据目录和合成会话。`{W}` 表示 `/api/v1/workspaces/{workspaceId}`。管理员写请求沿用上面的登录会话，携带同源 `Origin` 和登录返回的 `X-Workbench-CSRF`。Gateway 请求使用桥接密钥签名。

1. 在「渠道连接」选择「登记连接」并确认。页面显示「待绑定」。已有待绑定记录时，可直接从 `GET {W}/connections` 取得对应的连接 `id` 和授权版本。
2. 将连接 ID 加入本机桥接配置并重启工作台。签名客户端使用当前 `authorizationVersion` 向 `PUT /bridge/v1/connections/{id}/state` 上报 `observedState=online`、已核验的会话和发送者，以及当前能力。接口返回 `200 disabled`，刷新页面后显示「已停用」。
3. 管理员读取该连接的会话和发送者。通过 `PUT {W}/connections/{id}/conversations/{conversationId}` 允许收件、查询和回复，再通过 `PUT {W}/connections/{id}/senders/{senderRef}` 将测试发送者映射到当前工作区的活跃成员。两次调用分别使用会话和发送者映射自身的 `version` 作为 `expectedVersion`。
4. 重新打开「渠道连接」，在已停用的连接卡片点击「启用连接」。同渠道有多条连接时，也可在其他已停用连接行的「管理」菜单启用。页面用当前连接版本调用 `PATCH {W}/connections/{id}`，请求体包含 `action: "enable"` 与 `expectedVersion`。成功返回 `200 enabled` 后，页面自动更新状态。收件和查询能力均为 `available` 时显示「可用」「可收件」「可查询」。授权条件未满足时，页面显示服务端返回的原因。
5. 对这条已绑定连接点击「管理 → 撤销授权 → 确认撤销」。页面进入「撤销中」，管理接口返回 `202 revoking`。Gateway 停止发送、解绑并清理凭据后，使用当前 `authorizationVersion` 签名上报 `revocation_confirmed`。接口返回 `200 revoked`，刷新页面后同一连接行显示「已撤销」。

如果还要验证收件和回复，使用启用后的当前授权版本签名提交事件。工作台返回持久化回执后，Gateway 在实际发送前即时消费许可，并按原尝试 ID 回传结果。真实账号的字段与原会话回复按各路 M1 验证。 [连接管理接口](docs/04-接口文档.md#渠道连接和会话访问) · [桥接接口](docs/04-接口文档.md#6-本机-gateway-桥接) · [接入范围评估](docs/04-任务清单与排期.md#3-验收节点与放行)

可在隔离目录运行签名桥接回归，测试使用临时密钥和合成消息。

```powershell
node --test test/bridge.test.mjs
```

### Windows 真实渠道联调

`scripts/start-local-live.ps1` 可加载当前 Windows 用户保护的两路桥接凭据。先用 `-Mode Workbench` 启动工作台。OpenClaw 保持在线，使用 `channels.stop` 暂停两个测试账号的原收发进程，再用 `-Mode Gateway -AllowUndatedWeComLive` 启动实时桥接。默认接收已核验的两路本人私聊，企微授权群可按下节登记。通过管理员接口授权对应的收件、查询、回复及发送者映射后，在「渠道连接」启用两路连接。用各自客户端发送一条合成文本和「今天待办」，核对工作台原文、查询登记、平台回执与客户端回复。 [OpenClaw 单账号运行控制](https://docs.openclaw.ai/cli/channels#per-account-recovery-non-destructive) · [签名入站约束](docs/04-接口文档.md#状态上报与入站)

需要把两个账号交回 OpenClaw 原有的处理流程时，先停止实时桥接，再对同一账号执行 `channels.start`。实时桥接允许已经明确获准的企微单聊留空原发时间。个人微信原发时间取自平台回调。

#### 安装企微插件并配置机器人

首装时在本机 Gateway 安装已验证的官方企微插件版本。本轮现场组合为 OpenClaw `2026.12.12`、企微插件 `2026.7.2` 和企微 Node SDK `1.0.7`。 [企微官方插件配置](https://github.com/WecomTeam/wecom-openclaw-plugin/blob/main/README.zh.md#手动安装)

```powershell
openclaw plugins install '@wecom/wecom-openclaw-plugin@2026.7.2'
```

在企业微信创建获准的测试智能机器人，选择 API 模式和长连接。通过 `openclaw channels add` 的交互入口录入 Bot ID 和 Secret，或在本机受控 OpenClaw 配置中设置单账号 `channels.wecom.botId`、`channels.wecom.secret`、`channels.wecom.enabled=true` 和 `channels.wecom.connectionMode="websocket"`。由账号操作者在本机录入 Secret。 [腾讯企微长连接操作说明](https://cloud.tencent.com/document/product/1831/137051)

配置生效后核对机器人认证和获准本人私聊，按前文登记工作台连接、发送者和权限。切换到工作台实时桥接前先停止测试账号的 OpenClaw 原收发进程。双路启动脚本复用已登记的企微和个人微信连接。

#### 企微单聊和授权群共用一条长连接

企业微信的本人单聊和已登记群使用同一个机器人、同一个桥接进程和同一条长连接。保留现有启动命令，在工作台数据目录的 `config/wecom-groups.json` 登记已核验的群及发送者。平台标识从获准联调中取得，配置保存在本机数据目录。

```json
{
  "providerAccountId": "verified-bot-id",
  "botDisplayName": "已登记的机器人名称",
  "groups": [
    {
      "providerConversationId": "verified-group-chat-id",
      "displayName": "授权测试群",
      "verifiedAt": "2026-12-17T03:05:19.182Z",
      "allowedSenderIds": ["verified-sender-id"]
    }
  ]
}
```

企微桥接启动后会自动上报已核验的群会话。管理员继续使用现有连接管理接口，给该群显式授权收件、查询和回复，按需将发送者映射到工作区活跃成员。收件与查询仍需通过当前授权版本，群查询只展示当前成员有权查看、在本群获批且内容版本有效的摘要。 [连接管理接口](docs/04-接口文档.md#渠道连接和会话访问)

群 @ 依据已认证的企微 Bot API 所路由的消息和登记的机器人、群及发送者。群消息按 `chatid` 分流，并使用当前回调的原始请求头回复。平台回调没有可信原发时间时，群默认拒绝收件。获准的合成文本现场联调可以在该群配置 `undatedProbe`，填写带时区的 `startsAt`、`expiresAt` 和精确匹配的 `texts` 数组。只有在此时段收到的指定文本可将原发时间留空，桥接仍检查认证会话、当前授权状态和消息 ID。 [企微长连接与群聊接入说明](https://cloud.tencent.com/document/product/1831/137051)

启用群配置后，私聊与群各有独立的收件和查询预算，每个会话有自己的有界队列。同一群的排队和回复超时不会阻塞私聊，也不会复用其他会话的回复上下文。

#### 企微断线与撤回鉴权

断开时工作台使原授权版本和旧回复帧失效。停用保留机器人凭据和已有会话授权。打开「启用连接」时，页面自动读取当前授权版本的在线、会话和映射状态。Gateway 在线确认通过后，可点击「确认启用」并用新发的获准合成消息核对收发。 [签名状态和发送许可](docs/04-接口文档.md#状态上报与入站)

管理员在工作台提交「撤回鉴权」后，企微桥接停止原连接的接收和回复，关闭该企微长连接，并使旧授权版本失效。选择「保留本机配置供重新登记」时，桥接在长连接关闭后确认工作台授权撤回。选择默认的「同时清除本机机器人凭据」时，桥接还会使用 OpenClaw 配置修订校验清理已登记单账号的 `botId` 和 `secret`，核对清理生效后再回报 `revocation_confirmed`。操作中断时，连接保持「撤销中」，桥接恢复后按已登记的方式继续处理。接入记录保留历史。 [OpenClaw 配置修订接口](https://docs.openclaw.ai/gateway/configuration/config-rpc)

点击「登记连接」后，当前工作区的企微桥接签名范围会切换至新连接。保留本机配置后，桥接重新认证同一机器人，工作台匹配同一工作区、同一账号此前通过真实私聊核验的发送者。

完整清除后重新登记同一机器人时，发起登记的本机初始管理员可以在「企微绑定核验」窗口填写 Bot ID 和 Secret。点击「保存配置」后，工作台将凭据写入本机 OpenClaw 的企微单账号配置，保持 OpenClaw 原企微收发停用，由工作台桥接继续核验。Secret 仅存入本机 OpenClaw 配置。首次登记需要在本机 OpenClaw 配置获准机器人的凭据并暂停原收发。首次登记、完整清除后登记，以及机器人或账号不匹配时，使用窗口给出的本轮核验码完成本人私聊核验。窗口各项通过后，点击「确认授权」，为新连接的本人私聊开启收件、查询和回复。 [完整清除凭据后在工作台配置](docs/03-交互说明.md#完整清除凭据后在工作台配置确认版)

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
node --test test/bridge.test.mjs test/messages.test.mjs
Remove-Item Env:MESSAGE_WORKBENCH_CHROME_E2E
```

## 代码入口

- [`server/start.mjs`](server/start.mjs) 启动回环服务并初始化本机数据目录。
- [`server/storage/`](server/storage/) 管理 SQLite 迁移、首启数据和任务租约。
- [`server/access/`](server/access/) 管理会话、工作区角色权限和渠道连接绑定。
- [`server/core/messages.mjs`](server/core/messages.mjs) 保存网页和渠道原文，并按成员和可见范围读取。
- [`server/bridge/`](server/bridge/) 验证 Gateway 签名，登记渠道收件、投递许可和平台回执。
- [`server/core/items.mjs`](server/core/items.mjs) 处理候选确认、字段修订、待办状态和个人阅读状态。
- [`server/core/conversation-queries.mjs`](server/core/conversation-queries.mjs) 按当前会话授权查询今天待办和后续日程。
- [`server/core/workbench.mjs`](server/core/workbench.mjs) 复用渠道注册、原文来源键和证据校验。
