param(
    [ValidateSet('Workbench', 'Gateway')]
    [string]$Mode = 'Workbench',
    [switch]$AllowUndatedWeComLive,
    [switch]$WeComOnly
)

$ErrorActionPreference = 'Stop'
$workbenchData = if ($env:MESSAGE_WORKBENCH_DATA_DIR) {
    $env:MESSAGE_WORKBENCH_DATA_DIR
} else {
    Join-Path $env:LOCALAPPDATA 'MessageWorkbench'
}
$configDirectory = Join-Path $workbenchData 'config'
$bridge = Get-Content -LiteralPath (Join-Path $configDirectory 'bridge.json') -Raw | ConvertFrom-Json
$protectedKeys = @{
    WB_BRIDGE_WECOM_SECRET = 'wecom-bridge-key.dpapi'
    WB_BRIDGE_WECHAT_SECRET = 'wechat-bridge-key.dpapi'
}
$previousEnvironment = @{}

Push-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
try {
    foreach ($entry in $bridge.keys) {
        $name = [string]$entry.secretRef
        if ([Environment]::GetEnvironmentVariable($name, 'Process')) { continue }
        if (-not $protectedKeys.ContainsKey($name)) { throw "缺少桥接配置引用的受控环境变量 $name。" }
        $path = Join-Path $configDirectory $protectedKeys[$name]
        $key = ConvertTo-SecureString ((Get-Content -LiteralPath $path -Raw).Trim())
        try {
            $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
            [Environment]::SetEnvironmentVariable($name, [System.Net.NetworkCredential]::new('', $key).Password, 'Process')
        } finally {
            $key.Dispose()
        }
    }

    if ($Mode -eq 'Gateway') {
        $previousEnvironment['WB_WECOM_ALLOW_LIVE_WITHOUT_SOURCE_TIME'] = $env:WB_WECOM_ALLOW_LIVE_WITHOUT_SOURCE_TIME
        $env:WB_WECOM_ALLOW_LIVE_WITHOUT_SOURCE_TIME = if ($AllowUndatedWeComLive) { '1' } else { '0' }
        $previousEnvironment['NODE_TLS_REJECT_UNAUTHORIZED'] = $env:NODE_TLS_REJECT_UNAUTHORIZED
        $env:NODE_TLS_REJECT_UNAUTHORIZED = '1'
        $bridgeArguments = @('--use-system-ca', 'scripts/run-live-direct-bridge.mjs')
        if ($WeComOnly) { $bridgeArguments += '--wecom-only' }
        node @bridgeArguments
    } else {
        node server/start.mjs
    }
    if ($LASTEXITCODE -ne 0) { throw "本机进程退出，退出码为 $LASTEXITCODE。" }
} finally {
    foreach ($name in $previousEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], 'Process')
    }
    Pop-Location
}
