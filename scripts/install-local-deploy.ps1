param(
    [ValidateNotNullOrEmpty()]
    [string[]]$Branch = @('main', 'feature/develop'),
    [string]$DataDir = $(if ($env:MESSAGE_WORKBENCH_DATA_DIR) { $env:MESSAGE_WORKBENCH_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'MessageWorkbench' }),
    [ValidateRange(1024, 65535)]
    [int]$Port = 8787,
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'MessageWorkbench-Deploy'),
    [ValidatePattern('^[A-Za-z0-9-]+$')]
    [string]$TaskName = 'MessageWorkbench-Deploy',
    [switch]$PrepareOnly
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Local deployment requires Windows.' }

$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$nodePlatform = & $nodePath -p "process.arch + ':' + process.versions.node.split('.')[0]"
if ($LASTEXITCODE -ne 0 -or $nodePlatform -ne 'x64:24') { throw 'Install Node.js 24 x64 before setting up local deployment.' }
$nodePath = & $nodePath -p "require('node:fs').realpathSync.native(process.execPath)"
if ($LASTEXITCODE -ne 0) { throw 'Unable to resolve the Node.js executable.' }

foreach ($deploymentBranch in $Branch) {
    git check-ref-format "refs/heads/$deploymentBranch"
    if ($LASTEXITCODE -ne 0) { throw "Invalid deployment branch '$deploymentBranch'." }
}

$DataDir = (Resolve-Path -LiteralPath $DataDir).Path
if (-not (Test-Path -LiteralPath (Join-Path $DataDir 'workbench.sqlite') -PathType Leaf)) {
    throw 'Start and initialize the workbench in this data directory before configuring deployment.'
}
$InstallDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
if ($DataDir -eq $InstallDir -or $DataDir.StartsWith($InstallDir + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $InstallDir.StartsWith($DataDir.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use separate installation and workbench data directories.'
}
$eventConfigPath = Join-Path $InstallDir 'events.json'
if (-not (Test-Path -LiteralPath $eventConfigPath -PathType Leaf)) {
    throw 'Configure the deployment event topic and signing key in events.json first.'
}

$description = 'Message Workbench local deployment from GitHub Actions'
$existing = Get-ScheduledTask -TaskPath '\' -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing -and ($existing.Description -ne $description -or $existing.State -eq 'Running')) {
    throw "Task '$TaskName' is in use. Stop this deployment task before updating it or select a new task name."
}

$agentDir = Join-Path $InstallDir 'agent'
$null = New-Item -ItemType Directory -Path $agentDir -Force
foreach ($filename in 'local-deploy.mjs', 'local-deploy-events.mjs', 'local-deploy-github.mjs') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $filename) -Destination $agentDir -Force
}
$launcher = Join-Path $agentDir 'start-local-live.ps1'
$launcherSource = Join-Path $PSScriptRoot 'start-local-live.ps1'
[IO.File]::WriteAllText($launcher, [IO.File]::ReadAllText($launcherSource), [Text.UTF8Encoding]::new($true))
$configPath = Join-Path $InstallDir 'deployment.json'
$settings = @{
    repository = 'yukiwith/message-workbench'
    branches = @($Branch | Select-Object -Unique)
    port = $Port
    dataDir = $DataDir
    nodePath = $nodePath
}
[IO.File]::WriteAllText($configPath, ($settings | ConvertTo-Json), [Text.UTF8Encoding]::new($false))

$arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "{0}" -Mode Deploy -DeploymentConfig "{1}"' -f $launcher, $configPath
$powerShell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments -WorkingDirectory $InstallDir
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$taskSettings = New-ScheduledTaskSettingsSet -Hidden -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskPath '\' -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal `
    -Settings $taskSettings -Description $description -Force | Out-Null

if (-not $PrepareOnly) { Start-ScheduledTask -TaskPath '\' -TaskName $TaskName }
Write-Output "Task: $TaskName"
Write-Output "Configuration: $configPath"
Write-Output "Deployment log: $(Join-Path $InstallDir 'deploy.log')"
