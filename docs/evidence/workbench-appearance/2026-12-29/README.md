# 正式页面验收

在 Windows 上用 Chrome 无头浏览器检查本机正式应用。宽屏为 1920 × 1080，窄屏为 390 × 844。正式查看实例使用隔离的 SQLite 演示数据。

以确认版原型为基准逐页比较。两种视口的面板宽度、内边距、背景边距、圆角、底色和阴影一致，横向溢出均为 0。长页面滚动到底仍有背景。外观设置的宽屏面板为 1160 像素，实时预览为 1054 × 423 像素。

| 页面 | 宽屏 | 窄屏 |
| --- | --- | --- |
| 工作台登录 | [截图](desktop/login.png) | [截图](mobile/login.png) |
| 事项看板 | [截图](desktop/board.png) | [截图](mobile/board.png) |
| 收件箱 | [截图](desktop/inbox.png) | [截图](mobile/inbox.png) |
| 待复核 | [截图](desktop/review.png) | [截图](mobile/review.png) |
| 待办 | [截图](desktop/todos.png) | [截图](mobile/todos.png) |
| 通知 | [截图](desktop/notices.png) | [截图](mobile/notices.png) |
| 日历 | [截图](desktop/calendar.png) | [截图](mobile/calendar.png) |
| 本地配置 | [截图](desktop/config-local.png) | [截图](mobile/config-local.png) |
| 渠道连接 | [截图](desktop/config-channels.png) | [截图](mobile/config-channels.png) |
| 会话查询 | [截图](desktop/config-query.png) | [截图](mobile/config-query.png) |
| 工作区设置 | [截图](desktop/settings-workspace.png) | [截图](mobile/settings-workspace.png) |
| 外观设置 | [实时预览](desktop/settings-appearance-live.png) | [实时预览](mobile/settings-appearance-live.png) |
| 系统设置 | [截图](desktop/settings-system.png) | [截图](mobile/settings-system.png) |

## 补充页面和交互

- [宽屏群聊权限](desktop/config-groups.png) · [窄屏群聊权限](mobile/config-groups.png) · [宽屏消息详情](desktop/inbox-detail.png) · [窄屏消息详情](mobile/inbox-detail.png)
- [宽屏收件箱底部](desktop/inbox-bottom.png) · [窄屏收件箱底部](mobile/inbox-bottom.png)
- 灰度和轻模糊下，个人工作区看板标题、时间卡和状态列仍有清晰层次。[灰度](desktop/board-grayscale.png) · [轻模糊](desktop/board-squint.png)
- 通过界面创建演示备份并打开隔离恢复。两种视口分别走查收件箱、待复核、待办、通知和日历。隔离副本读取本人保存的背景，背景从只读提示下方开始，详情不提供写操作。[宽屏只读详情](desktop/read-only-inbox.png) · [窄屏只读详情](mobile/read-only-inbox.png) · [宽屏只读日历](desktop/read-only-calendar.png) · [窄屏只读日历](mobile/read-only-calendar.png)
- 核对三个动态背景的实时渲染、鼠标交互、偏好保存、取消修改和减少动效时的静态回退。宽屏和窄屏外观设置均只有一个实时渲染画布。
- 验证看板的鼠标、键盘和触摸拖动。键盘拖动结束后焦点返回卡片手柄。验证统一下拉的方向键、确认、Escape 和工作区时区保存。
- 在宽屏和窄屏分别通过正式界面删除演示记录，两次接口均返回 HTTP 204，记录移除并更新成功提示。验证取消时的焦点和非所有者的按钮可见性。
- 浏览器走查期间未发现未经处理的 JavaScript 异常。初次打开登录页时的会话探测返回 401，浏览器默认请求的 favicon 返回 404。

## 构建与回归

- `npm run build` 通过。Vite 提示主包为约 502 kB，三个 React Bits 文件含有 `use client` 指令。
- 开启 Chromium 门禁后，`npm test` 通过 180 项，包含本机正式工作区设置、渠道连接、群聊权限、消息流程和新删除接口场景。
- 工作区设置的桌面、窄屏和成员权限场景通过 axe 检查。

[逐页测量数据](route-matrix.json)
