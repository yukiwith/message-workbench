# CH-WECOM TLC 验证

| 配置 | TLC 结果 | 生成状态 / 不同状态 |
| --- | --- | --- |
| `Correct.cfg` | 通过。覆盖保留或清除凭据后的重新登记，以及停用后重新启用。已应用的本机停用配置可证明被 Gateway 省略的同一机器人收发端已暂停。 | 245 / 92 |
| `CorrectStoppedRow.cfg` | 通过。Gateway 明确返回原收发端已暂停时，两条链路均可继续。 | 287 / 92 |
| `SafetyWithTransientReads.cfg` | 通过。状态读取不完整或暂不可用时，继续阻止未获核验的连接授权。 | 757 / 248 |
| `ExactStoppedRowOnly.cfg` | 旧逻辑反例。完整清除并重新保存凭据后，Gateway 省略已暂停的账号。桥接始终等不到一行明确的 `running:false`。 | 146 / 56 |
| `ReenableFrameFreshEpoch.cfg` | 通过。确认启用后，心跳更新缓存前收到的消息可通过签名状态获得当前授权版本并产生回执。 | 19 / 12 |
| `ReenableFrameCachedOnly.cfg` | 旧逻辑反例。启用后的首条消息到达时，旧缓存仍指向停用时的授权版本，消息被丢弃。 | 19 / 12 |

`WeComLifecycle.tla` 将同一机器人的收发交接建模为串行状态转换。活性检查假设 Gateway 最终返回完整状态、SDK 认证成功且用户完成本人私聊核验与授权。`ReenableFrame.tla` 覆盖一条消息恰好在启用确认和下次心跳之间到达的情形，同时检查启用前到达的消息没有回执。JavaScript 实现由 Node 和隔离浏览器回归检查，真实企微收件以后台入站和回执记录为准。

## 复现

检查使用 Java 17 和 TLC 1.8.0。将官方 `tla2tools.jar` 保存到 `%TEMP%\tla2tools-1.8.0.jar`，官方 SHA-1 为 `1c51072ec63f25eeb1fc23c2b069f960c8f5b225`。 [TLA+ 1.8.0 发布页](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0)

```powershell
$jar = Join-Path $env:TEMP 'tla2tools-1.8.0.jar'
Push-Location verification/ch-wecom
java -XX:+UseParallelGC -jar $jar -workers 1 -metadir (Join-Path $env:TEMP 'wecom-lifecycle') -noGenerateSpecTE WeComLifecycle.tla -config Correct.cfg
java -XX:+UseParallelGC -jar $jar -workers 1 -metadir (Join-Path $env:TEMP 'wecom-stopped-row') -noGenerateSpecTE WeComLifecycle.tla -config CorrectStoppedRow.cfg
java -XX:+UseParallelGC -jar $jar -workers 1 -metadir (Join-Path $env:TEMP 'wecom-transient-reads') -noGenerateSpecTE WeComLifecycle.tla -config SafetyWithTransientReads.cfg
java -XX:+UseParallelGC -jar $jar -workers 1 -metadir (Join-Path $env:TEMP 'wecom-old-ownership-guard') -noGenerateSpecTE WeComLifecycle.tla -config ExactStoppedRowOnly.cfg
java -XX:+UseParallelGC -jar $jar -workers 1 -metadir (Join-Path $env:TEMP 'wecom-fresh-frame') -noGenerateSpecTE ReenableFrame.tla -config ReenableFrameFreshEpoch.cfg
java -XX:+UseParallelGC -jar $jar -workers 1 -metadir (Join-Path $env:TEMP 'wecom-cache-frame') -noGenerateSpecTE ReenableFrame.tla -config ReenableFrameCachedOnly.cfg
Pop-Location
```

四份修正或安全性配置应正常退出。两份旧逻辑配置应返回退出码 `13` 和活性反例。运行元数据保存在临时目录。
