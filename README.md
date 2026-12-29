# 消息工作台

通过企业微信或个人微信把消息交给工作台，整理成可追溯的待办、通知和日程。首批场景覆盖开发发布跟进、团队协作和个人事项整理。

[产品开发全流程总文档](docs/产品开发全流程总文档.md)记录产品范围、技术决策和验收口径。[P5 实施任务与排期](docs/04-任务清单与排期.md)记录各工作包进度。

## 自动构建与交付

每次推送到包含流水线的分支时，[GitHub Actions](https://github.com/yukiwith/message-workbench/actions/workflows/ci-cd.yml) 在 Windows 上用 Node.js 24 安装锁定依赖、构建网页并运行回归测试。测试通过后，可从对应运行记录的 Artifacts 下载带提交 SHA 的 Windows x64 ZIP，产物保留 14 天。

ZIP 内含工作台和已安装的依赖。解压到新目录，在安装了 Node.js 24 x64 的 Windows PowerShell 中运行 `npm start`。需要本机 Chrome 的页面验收可按下方「数据库和本机回归」一节执行。

### Windows 本机自动部署

本机部署任务跟随配置的一个分支，默认是 `feature/develop`。当前 Windows 用户登录期间，任务每分钟检查该分支最新提交的推送流水线。构建、测试和上传全部通过后，任务校验部署 ZIP，按锁文件安装依赖，并在临时库中试启动。确认提交仍是分支最新版本后，任务重启工作台并检查原端口的健康接口。业务数据沿用原目录。

初次安装前，先用正常启动流程初始化原数据目录，并确保当前用户的 Git Credential Manager 已登录 GitHub。运行以下命令准备计划任务，用 `-DataDir`、`-Port` 或 `-Branch` 指定实际配置。

```powershell
.\scripts\install-local-deploy.ps1 -PrepareOnly
$deployDirectory = Join-Path $env:LOCALAPPDATA 'MessageWorkbench-Deploy'
& (Join-Path $deployDirectory 'agent\start-local-live.ps1') -Mode Deploy -DeploymentConfig (Join-Path $deployDirectory 'deployment.json') -StageOnly
```

试启动通过后，退出手动启动的工作台，再用 `Start-ScheduledTask -TaskName MessageWorkbench-Deploy` 接管。后续登录时任务会自动启动。`deploy.log` 记录上线提交、Actions 运行号和实例 PID。新版在线检查失败时，任务尝试启动上一版。若数据库已迁移且上一版不兼容，按日志和本机迁移快照处理。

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

「配置」集中显示本地配置、渠道连接和会话查询。「设置」提供工作区留存、导出、清除、时区和系统备份。拥有实例创建权限的账号可从顶栏工作区菜单直接新建工作区。 [正式交互说明](docs/03-交互说明.md#配置设置与工作区管理确认版)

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

仅验证企微时，先确认 OpenClaw 原企微收发已暂停，再使用 `-Mode Gateway -WeComOnly -AllowUndatedWeComLive` 启动签名桥接。

#### 个人微信 ClawBot 安装与连接

本机已核验组合为 OpenClaw `2026.12.12` 和腾讯官方插件 `@tencent-weixin/openclaw-weixin@2.4.10`。首次安装在 Gateway 主机的 PowerShell 7 执行以下命令，由账号持有人扫码绑定唯一获准测试账号。已按此版本完成绑定时，从查询状态开始。 [腾讯微信插件说明](https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/README.zh_CN.md) · [OpenClaw 单账号运行控制](https://docs.openclaw.ai/cli/channels#per-account-recovery-non-destructive)

```powershell
openclaw --version
openclaw plugins install '@tencent-weixin/openclaw-weixin@2.4.10'
openclaw config set plugins.entries.openclaw-weixin.enabled true
openclaw channels login --channel openclaw-weixin
openclaw gateway restart
openclaw gateway call channels.status --json
```

如果插件已启用，保留当前配置并跳过启用命令。持有人在手机微信扫描本机终端显示的二维码并确认绑定。登录后从状态输出的 `channelAccounts['openclaw-weixin']` 确认只有一个账号，记录其 `accountId` 并确认 `running` 为 `true`。

先用官方插件收取一条持有人本人发来的合成私聊消息，并确认同一私聊收到回复。此消息用于核对本人发送者并生成该账号的轮询游标和私聊证明。切换到工作台前，按同一账号停止原轮询并复查状态。

```powershell
$wechatAccountId = Read-Host '填入 status 输出中的 accountId'
$wechatStopParams = @{
  channel = 'openclaw-weixin'
  accountId = $wechatAccountId
} | ConvertTo-Json -Compress

openclaw gateway call channels.stop --params $wechatStopParams
openclaw gateway call channels.status --json
```

`channels.stop` 保留扫码绑定。启动工作台轮询前，从 `channelAccounts['openclaw-weixin']` 确认同一 `accountId` 的 `running` 为 `false`。

首次建立工作台连接时，启动本机网页并登录，在「渠道连接」创建个人微信连接。记录该连接 ID。工作台桥接配置按此 ID 限定密钥范围。首次工作台尚无桥接配置时，可先用 `npm start` 启动网页完成登记。连接 ID 建立后再准备密钥和 `bridge.json`。

以下 PowerShell 7 示例为当前 Windows 用户首次创建 32 字节随机桥接密钥，并用 Windows DPAPI 保存到工作台数据目录。若密钥文件已存在，沿用原文件和 `bridge.json` 条目。以同一 Windows 用户启动 Workbench 和 Gateway。

```powershell
$bridgeDataDirectory = if ($env:MESSAGE_WORKBENCH_DATA_DIR) {
  $env:MESSAGE_WORKBENCH_DATA_DIR
} else {
  Join-Path $env:LOCALAPPDATA 'MessageWorkbench'
}
$bridgeConfigDirectory = Join-Path $bridgeDataDirectory 'config'
New-Item -ItemType Directory -Path $bridgeConfigDirectory -Force | Out-Null
$protectedSecretPath = Join-Path $bridgeConfigDirectory 'wechat-bridge-key.dpapi'
if (Test-Path -LiteralPath $protectedSecretPath) {
  throw '微信桥接密钥文件已存在，请沿用现有密钥。'
}

$bridgeKeyBytes = [System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
$bridgeSecret = [Convert]::ToBase64String($bridgeKeyBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
$bridgeSecureSecret = ConvertTo-SecureString -String $bridgeSecret -AsPlainText -Force
$protectedBridgeSecret = ConvertFrom-SecureString -SecureString $bridgeSecureSecret
[System.IO.File]::WriteAllText($protectedSecretPath, $protectedBridgeSecret)
$bridgeSecureSecret.Dispose()
[Array]::Clear($bridgeKeyBytes, 0, $bridgeKeyBytes.Length)
Remove-Variable bridgeSecret, bridgeSecureSecret, protectedBridgeSecret, bridgeKeyBytes
```

在工作台数据目录的 `config/bridge.json` 中新增微信密钥条目。将示例连接 ID 替换为刚登记连接的实际 ID。已有企微密钥时保留原条目，再添加微信条目。每个条目使用独立密钥，并只列出该密钥获准访问的连接 ID。配置字段只保存 `secretRef`，实际密钥由启动脚本从同用户 DPAPI 文件导入进程环境。

```json
{
  "keys": [
    {
      "keyId": "wechat-local",
      "secretRef": "WB_BRIDGE_WECHAT_SECRET",
      "connectionIds": ["00000000-0000-4000-8000-000000000001"]
    }
  ]
}
```

结束用于登记连接的工作台进程后，从仓库根目录启动工作台和实时桥接。

```powershell
.\scripts\start-local-live.ps1 -Mode Workbench
```

```powershell
.\scripts\start-local-live.ps1 -Mode Gateway
```

`-Mode Gateway` 在只登记个人微信连接时即可启动。已有双路连接时，普通 Gateway 模式会复用同一桥接进程和运行锁。若当前进程以 `-WeComOnly` 启动，先在该终端按 Ctrl+C 结束，再以普通 `-Mode Gateway` 运行以包含微信。企微确需使用无原发时间实时口径时，可在普通 Gateway 命令上保留已获准的 `-AllowUndatedWeComLive`。

Gateway 上报微信本人私聊和本人发送者后，管理员在现有工作台渠道连接流程中读取会话和发送者。通过 `PUT {W}/connections/{id}/conversations/{conversationId}` 显式允许收件、查询和回复，再通过 `PUT {W}/connections/{id}/senders/{senderRef}` 将发送者映射到当前工作区的活跃成员。两次请求分别使用各自当前 `version` 作为 `expectedVersion`。最后在工作台连接卡片确认启用。个人微信只允许私聊。 [连接管理接口](docs/04-接口文档.md#渠道连接和会话访问)

工作台先保存原文，再在收到该条消息后的 `10` 秒回复窗口内消费一次发送许可。回复上下文过期后须由本人发起新私聊消息，才能取得新的回复上下文。

联调时核对入箱回执和平台 `accepted` 回执，再由持有人确认同一私聊的手机端实收。记录合成样例的时间、状态和错误码，截图遮蔽账号标识、二维码和会话内容中的敏感信息。

#### 个人微信停用、撤回与恢复

在工作台连接卡片选择「停用连接」会保留扫码绑定和连接授权。确认 Gateway 在线后，可在工作台显式重新启用。选择「撤回鉴权」并确认后，工作台立即拒绝该连接的新收件和待发回复。保持 `-Mode Gateway` 运行，直到「接入记录」显示「授权已撤销」。桥接先停止自己的轮询，核实 OpenClaw 原轮询也已停止，再清理该账号的扫码凭据、游标、上下文、索引项和配对白名单，签名报告完成。若原轮询仍在运行，操作者用上述 `channels.stop` 停止同一账号。进程中断后，以原连接和密钥配置启动已停止的进程，撤回会继续处理。

若还要撤销手机端绑定，由账号持有人在手机微信确认。凭据过期后若继续使用同一账号，先结束正在处理微信的工作台实时桥接。持有人在同一 Gateway 主机重新执行 `openclaw channels login --channel openclaw-weixin` 并扫码。若原插件仍停用，用同一账号参数执行 `openclaw gateway call channels.start --params $wechatStopParams`。用原插件收取一条新的本人私聊，确认回复并生成游标，再依上文停止同一账号原轮询。复用原工作台连接，启动实时桥接并核对在线后显式重新启用。

平台报告旧 token 已过期时，不用旧 token 继续轮询或重试。撤回完成后，或切换到另一微信账号时，在工作台登记新连接，更新 `bridge.json` 中该密钥的连接范围并重启 Workbench 与 Gateway。新连接仍须显式授权会话、映射发送者并启用。 [签名状态和发送许可](docs/04-接口文档.md#状态上报与入站) · [插件账号清理实现](https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/auth/accounts.ts)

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

### P5-06 数据状态与 M0 导入

M0 导入接受由 `openWorkbench({ databasePath })` 保存的旧版 SQLite 文件，其中 `raw_messages` 保存原文，`extractions` 保存已有整理结果。先用本机独立数据目录运行 `npm start`，完成当前版本初始化或升级。状态检查和默认预演可在工作台运行时执行。导入获准使用的真实数据时，源库、目标数据目录和系统临时目录均放在已解锁的加密卷。

```powershell
$env:MESSAGE_WORKBENCH_DATA_DIR = Join-Path $env:LOCALAPPDATA 'MessageWorkbench-Sandbox'
npm start
```

准备映射 JSON 时，逐条核实旧工作区、渠道、连接和发送者，并映射到同一目标工作区内、渠道一致且已停用的连接，以及该工作区中的活跃成员。 [接口文档及映射示例](docs/04-接口文档.md#8-本机启动与数据维护)

```powershell
$m0Source = Read-Host '受控目录中的 M0 SQLite 文件路径'
$m0Mapping = Read-Host '映射 JSON 文件路径'
npm run workbench -- db status
npm run workbench -- db import-m0 --source $m0Source --mapping $m0Mapping
```

预演输出预计新增数 `insertedCount`、重复数 `duplicateCount` 及跳过清单 `skipped`。重复记录中需要为既有消息补记旧来源键的数量由 `linkedCount` 给出。每个跳过项包括旧记录引用 `m0:<raw_messages.id>` 和原因代码 `MAPPING_MISSING`、`SOURCE_CONFLICT` 或 `SOURCE_CLEARED`。同键冲突保留目标首条。命中已清除来源的导入不会恢复相应原文。核对预演结果后再应用。

确认映射和预演结果后，保持同一 `MESSAGE_WORKBENCH_DATA_DIR`，确保工作台已停止，再应用导入。

```powershell
npm run workbench -- db import-m0 --source $m0Source --mapping $m0Mapping --apply
```

应用需要新增原文或记录旧来源键时，命令会先在数据目录的 `backups/m0-import-v<版本>-*` 保存目标快照和带 SHA-256 摘要的只读源副本。成功结果通过 `snapshotPath` 和 `sourceSnapshotPath` 返回快照位置。

导入后，映射成员可在自己的待复核列表核对原文及旧整理草案。来源键和原发送时间保留，旧版缺失的入箱时间以本次导入时间记录。

### P5-07 留存、导出与清除

工作台启动时检查待清理数据，正常运行期间每小时清理业务与审计的到期记录。原文及其派生记录默认保留 90 天。待办和日程可延至完成或结束后 30 天，最长至收件后 365 天。审计元数据保留 180 天。清除来源的防重放摘要保留 30 天，适用于网页提交、渠道事件与 M0 重导。

从「设置 → 工作区设置」查看留存期限和本人可查看的临期事项。有 `data:manage` 权限的成员复验登录口令后，可导出本人在当前工作区可读取的业务记录。暂存 JSON 在 15 分钟内可供发起者下载。清除还需输入当前工作区全名，结果展示清除数量、审计编号及备份核对状态。 [页面交互](docs/03-交互说明.md#p5-07-临期优先确认版) · [接口与操作结果](docs/04-接口文档.md#5-群披露数据管理与操作状态)

工作库中的清除与审计在同一事务提交。已领取的导出和外部平台的已收消息按各自副本管理。本机受管备份的保留策略为 14 天，旧快照应在核对并重放清除记录后再恢复使用。 [备份与隔离恢复范围](docs/04-技术设计.md#8-本机数据迁移备份和恢复)

### P5-08 本机备份与隔离恢复

在「设置 → 系统设置」创建命名备份。双击快照名称可原地改名，触屏可连续轻点两次。备份可下载为 .mwbackup 文件，也可导入同格式的副本。选择「隔离恢复」后，系统校验快照、生成独立副本并打开只读收件箱。点击页首「返回正式工作台」回到系统设置。正式实例继续使用原数据库。网页操作沿用当前登录会话的系统维护权限。

工作台运行时可执行 SQLite 在线备份。默认在数据目录的 `backups/snapshot-<ID>` 生成 `snapshot.sqlite` 和 `manifest.json`。`db status` 可核对最近的受管备份。自选目的地使用工作数据目录之外的新目录，并由操作者管理保留期限。真实数据的备份和恢复目录使用已解锁的加密卷，限制为获准的本机系统用户访问。

```powershell
npm run workbench -- db backup
npm run workbench -- db status

$snapshotDir = Read-Host '备份命令返回的 directory'
$recoveryDir = Join-Path $env:LOCALAPPDATA ('MessageWorkbench-Recovery-' + [guid]::NewGuid().ToString('N'))
npm run workbench -- db restore --from $snapshotDir --into $recoveryDir
npm run workbench -- db restore --from $snapshotDir --into $recoveryDir --apply
```

先核对预演返回的实例标识、结构版本、原文和事项计数。需要辅助比对时，可追加 `--current-db <已停止的当前库文件>` 查看同实例的计数和快照之后现存的审计条数。应用后，新目录中的 `workbench.sqlite` 处于恢复隔离，旧会话已撤销，渠道与旧投递已暂停。启用恢复库前的清除、撤销和业务差量核对列入 P5-09。 [命令参数与返回值](docs/04-接口文档.md#8-本机启动与数据维护) · [隔离验收](docs/05-验收记录.md#7-p5-08-本机备份与隔离恢复)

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
