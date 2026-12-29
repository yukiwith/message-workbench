param(
    [ValidateSet('Workbench', 'Gateway', 'Deploy')]
    [string]$Mode = 'Workbench',
    [switch]$AllowUndatedWeComLive,
    [switch]$WeComOnly,
    [string]$DeploymentConfig
)

$ErrorActionPreference = 'Stop'
$workbenchData = if ($Mode -eq 'Deploy') {
    $deployment = Get-Content -LiteralPath $DeploymentConfig -Raw -Encoding UTF8 | ConvertFrom-Json
    $deployment.dataDir
} elseif ($env:MESSAGE_WORKBENCH_DATA_DIR) {
    $env:MESSAGE_WORKBENCH_DATA_DIR
} else {
    Join-Path $env:LOCALAPPDATA 'MessageWorkbench'
}
$configDirectory = Join-Path $workbenchData 'config'
$bridgeConfig = Join-Path $configDirectory 'bridge.json'
$bridge = if ($Mode -ne 'Deploy' -or (Test-Path -LiteralPath $bridgeConfig -PathType Leaf)) {
    Get-Content -LiteralPath $bridgeConfig -Raw | ConvertFrom-Json
}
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

    if ($Mode -eq 'Deploy') {
        $previousEnvironment['NODE_TLS_REJECT_UNAUTHORIZED'] = $env:NODE_TLS_REJECT_UNAUTHORIZED
        $env:NODE_TLS_REJECT_UNAUTHORIZED = '1'
        $previousEnvironment['WORKBENCH_DEPLOY_TASK_PIPE'] = $env:WORKBENCH_DEPLOY_TASK_PIPE
        $env:WORKBENCH_DEPLOY_TASK_PIPE = '1'
        $startInfo = [Diagnostics.ProcessStartInfo]::new()
        $startInfo.FileName = $deployment.nodePath
        $startInfo.Arguments = '--use-system-ca "{0}" "{1}"' -f (Join-Path $PSScriptRoot 'local-deploy.mjs'), $DeploymentConfig
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        # The worker receives EOF when Task Scheduler stops this launcher.
        $startInfo.RedirectStandardInput = $true
        $worker = [Diagnostics.Process]::Start($startInfo)
        try {
            $worker.WaitForExit()
            $runExitCode = $worker.ExitCode
        } finally {
            $worker.Dispose()
        }
    } elseif ($Mode -eq 'Gateway') {
        $previousEnvironment['WB_WECOM_ALLOW_LIVE_WITHOUT_SOURCE_TIME'] = $env:WB_WECOM_ALLOW_LIVE_WITHOUT_SOURCE_TIME
        $env:WB_WECOM_ALLOW_LIVE_WITHOUT_SOURCE_TIME = if ($AllowUndatedWeComLive) { '1' } else { '0' }
        $previousEnvironment['NODE_TLS_REJECT_UNAUTHORIZED'] = $env:NODE_TLS_REJECT_UNAUTHORIZED
        $env:NODE_TLS_REJECT_UNAUTHORIZED = '1'
        $bridgeArguments = @('--use-system-ca', 'scripts/run-live-direct-bridge.mjs')
        if ($WeComOnly) { $bridgeArguments += '--wecom-only' }
        node @bridgeArguments
        $runExitCode = $LASTEXITCODE
    } else {
        node server/start.mjs
        $runExitCode = $LASTEXITCODE
    }
    if ($runExitCode -ne 0) { throw "本机进程退出，退出码为 $runExitCode。" }
} finally {
    foreach ($name in $previousEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], 'Process')
    }
    Pop-Location
}
