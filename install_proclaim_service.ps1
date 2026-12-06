<#
.SYNOPSIS
Install the Proclaim service on Windows as a Task Scheduler task that starts at logon.

.DESCRIPTION
The Windows twin of install_proclaim_service.sh. It:

  1. Writes the service's settings to %LOCALAPPDATA%\proclaim-service\service.env
     (server URL, write key, PostHog key fetched from the server, tool paths, update
     branch). This file plays the part of the plist's EnvironmentVariables.
  2. Registers a scheduled task that runs proclaim_service_launch.ps1 when you log on.
     The wrapper updates this checkout from the release branch, then runs the service
     and restarts it whenever it exits.
  3. Starts the task.

The task runs as you, in your logon session, without elevation - Proclaim is a
desktop app, and its local API and its database exist only in that session.

The task stores the absolute path of proclaim_service_launch.ps1. Moving or renaming
that file (or proclaim_service.py) breaks the installed task until you reinstall.

Run it with the execution policy bypassed, since Windows blocks scripts by default:

    powershell -ExecutionPolicy Bypass -File .\install_proclaim_service.ps1 -WriteKey THEKEY

See docs/PROCLAIM_SERVICE_WINDOWS.md.

.PARAMETER ServerUrl
The app server snapshots are POSTed to (not Y-Sweet).

.PARAMETER Branch
Release branch the wrapper tracks. Promotion is deliberate:
git push origin main:proclaim-stable

.PARAMETER WriteKey
Shared key authorizing this machine's writes (docs/WRITE_KEYS.md). Never fetched from
the server, since /api/config is public. Omit on a reinstall to keep the installed key.

.PARAMETER NoAutoUpdate
Install without the pull-on-launch update; runs whatever is checked out.

.PARAMETER Uninstall
Stop and remove the task and its settings file. Logs are kept.

.PARAMETER TaskName
Name of the scheduled task. Change it only to run a second, separate install.
#>
[CmdletBinding()]
param(
    [string]$ServerUrl = 'https://calvin.fromeverylanguage.com',
    [string]$Branch = 'proclaim-stable',
    [string]$WriteKey,
    [switch]$NoAutoUpdate,
    [switch]$Uninstall,
    [string]$TaskName = 'org.kenarnold.proclaim-service'
)

# Keep this file ASCII: Windows PowerShell 5.1 reads a BOM-less script as ANSI.

$ErrorActionPreference = 'Stop'

$RepoDir = $PSScriptRoot
$LaunchScript = Join-Path $RepoDir 'proclaim_service_launch.ps1'
$ServiceScript = Join-Path $RepoDir 'proclaim_service.py'
$ConfigDir = Join-Path $env:LOCALAPPDATA 'proclaim-service'
$ConfigPath = Join-Path $ConfigDir 'service.env'
$LogDir = Join-Path $ConfigDir 'logs'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Ok([string]$Message) { Write-Host "[ok]   $Message" -ForegroundColor Green }
function Write-Warn([string]$Message) { Write-Host "[warn] $Message" -ForegroundColor Yellow }
function Write-Fail([string]$Message) { Write-Host "[fail] $Message" -ForegroundColor Red }

function Get-InstalledTask {
    return Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

function Stop-InstalledTask {
    $task = Get-InstalledTask
    if ($task -and $task.State -eq 'Running') {
        Stop-ScheduledTask -TaskName $TaskName
        Write-Ok 'Stopped the running service'
    }
}

function Read-ConfigValue([string]$Name) {
    if (-not (Test-Path -LiteralPath $ConfigPath)) { return '' }
    foreach ($line in [IO.File]::ReadAllLines($ConfigPath)) {
        if ($line.StartsWith("$Name=")) { return $line.Substring($Name.Length + 1) }
    }
    return ''
}

function Find-Tool([string]$Name) {
    $cmd = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    return ''
}

if ($Uninstall) {
    Write-Host 'Uninstalling proclaim service...'
    if (Get-InstalledTask) {
        Stop-InstalledTask
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Ok "Scheduled task '$TaskName' removed"
    } else {
        Write-Warn "Scheduled task '$TaskName' not installed"
    }
    if (Test-Path -LiteralPath $ConfigPath) {
        Remove-Item -LiteralPath $ConfigPath -Force
        Write-Ok "Settings file removed ($ConfigPath)"
    }
    Write-Ok "Uninstall complete (logs kept in $LogDir)"
    exit 0
}

$ServerUrl = $ServerUrl.TrimEnd('/')
if (-not $ServerUrl) {
    Write-Fail '-ServerUrl is required'
    exit 1
}

Write-Host 'Installing proclaim service...'

foreach ($required in @($ServiceScript, $LaunchScript)) {
    if (-not (Test-Path -LiteralPath $required)) {
        Write-Fail "Not found: $required"
        exit 1
    }
}

$UvPath = Find-Tool 'uv'
if (-not $UvPath) {
    Write-Fail 'uv not found in PATH. Install uv first: https://docs.astral.sh/uv/'
    exit 1
}
$GitPath = Find-Tool 'git'

$AutoUpdate = '1'
if ($NoAutoUpdate) { $AutoUpdate = '0' }
if ($AutoUpdate -eq '1') {
    # Native commands report failure through $LASTEXITCODE; keep their stderr out of
    # the 'Stop' preference so a failed check is a warning, not a crash.
    $ErrorActionPreference = 'Continue'
    if (-not $GitPath) {
        Write-Warn 'git not found in PATH; the service will run but never auto-update'
        $AutoUpdate = '0'
    } else {
        & $GitPath -C $RepoDir rev-parse --git-dir 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Warn "$RepoDir is not a git checkout; the service will run but never auto-update"
            $AutoUpdate = '0'
        } else {
            & $GitPath -C $RepoDir ls-remote --exit-code --heads origin $Branch 2>$null | Out-Null
            if ($LASTEXITCODE -ne 0) {
                Write-Warn "Branch '$Branch' not found on origin (create it with: git push origin main:$Branch)"
                Write-Warn 'Auto-update stays on; it will start working once the branch exists'
            }
        }
    }
    $ErrorActionPreference = 'Stop'
}

# Carry the installed key forward when this run didn't supply one, so routine
# reinstalls and server-url changes don't quietly de-authorize the machine.
$WriteKeyGiven = $PSBoundParameters.ContainsKey('WriteKey')
if (-not $WriteKeyGiven) { $WriteKey = Read-ConfigValue 'PROCLAIM_WRITE_KEY' }

# PostHog config, so errors land in the same project as the server's.
$PosthogKey = ''
$PosthogHost = ''
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor
        [Net.SecurityProtocolType]::Tls12
    $config = Invoke-RestMethod -Uri "$ServerUrl/api/config" -TimeoutSec 15 -UseBasicParsing
    if ($config.posthogKey) { $PosthogKey = [string]$config.posthogKey }
    if ($config.posthogHost) { $PosthogHost = [string]$config.posthogHost }
    Write-Ok "PostHog config fetched from $ServerUrl"
} catch {
    Write-Warn "Could not fetch PostHog config from $ServerUrl (server may be down); error reporting will be disabled"
}

# Settings file: everything the plist's EnvironmentVariables carries on the Mac.
$null = New-Item -ItemType Directory -Force -Path $ConfigDir
$null = New-Item -ItemType Directory -Force -Path $LogDir
$lines = @(
    '# Proclaim service settings, read by proclaim_service_launch.ps1 on every start.',
    '# Written by install_proclaim_service.ps1, which regenerates it on reinstall.',
    '# Edit by hand if you must, then restart the task. An empty value means "use the default".',
    "SERVER_URL=$ServerUrl",
    "PROCLAIM_WRITE_KEY=$WriteKey",
    'PROCLAIM_BASE_URL=http://127.0.0.1:52195',
    "POSTHOG_API_KEY=$PosthogKey",
    "POSTHOG_HOST=$PosthogHost",
    "UV_BIN=$UvPath",
    "GIT_BIN=$GitPath",
    "PROCLAIM_SERVICE_SCRIPT=$ServiceScript",
    "PROCLAIM_UPDATE_BRANCH=$Branch",
    "PROCLAIM_AUTO_UPDATE=$AutoUpdate",
    "PROCLAIM_LOG_DIR=$LogDir"
)
[IO.File]::WriteAllText($ConfigPath, ($lines -join "`r`n") + "`r`n", $Utf8NoBom)
Write-Ok "Settings written to $ConfigPath"

# The scheduled task. Stop a running copy first so the reinstall takes effect now.
Stop-InstalledTask

$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$powershell = Join-Path $PSHOME 'powershell.exe'
$psArguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $LaunchScript

# Run PowerShell inside a headless console host. Started directly, Windows 11 hands
# its console to Windows Terminal, which opens a window that -WindowStyle Hidden
# cannot hide - and closing that window would kill the service. `conhost --headless`
# gives it a console with no window at all. Fall back to plain PowerShell (a hidden
# window that may flash or linger) on a Windows too old to have it.
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
if ((Test-Path -LiteralPath $conhost) -and [Environment]::OSVersion.Version.Build -ge 17763) {
    $action = New-ScheduledTaskAction -Execute $conhost `
        -Argument ('--headless "{0}" {1}' -f $powershell, $psArguments) -WorkingDirectory $RepoDir
} else {
    Write-Warn 'This Windows has no headless console host; the service may show a console window. Do not close it.'
    $action = New-ScheduledTaskAction -Execute $powershell -Argument $psArguments -WorkingDirectory $RepoDir
}
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
# No time limit (the default kills a task after 72 hours), keep running on battery,
# and never start a second copy. The restart settings are a backstop for the
# wrapper itself dying; restarting the service is the wrapper's job.
$settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

try {
    $null = Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force `
        -Description 'Sends what Proclaim shows to the From Every Language server. Installed by install_proclaim_service.ps1.'
} catch {
    Write-Fail "Could not register the scheduled task: $_"
    Write-Host '       If this says access is denied, run the installer from an elevated (Run as administrator) PowerShell.'
    exit 1
}
Write-Ok "Scheduled task '$TaskName' registered (runs at logon as $user)"
Write-Ok "  Repo:   $RepoDir"
Write-Ok "  Logs:   $LogDir"
Write-Ok "  uv:     $UvPath"
Write-Ok "  Server: $ServerUrl"
if ($WriteKey) {
    if ($WriteKeyGiven) { Write-Ok '  Key:    installed' } else { Write-Ok '  Key:    kept from the previous install' }
} else {
    Write-Warn '  Key:    none - pass -WriteKey <key> once the server enforces write keys'
}
if ($AutoUpdate -eq '1') {
    Write-Ok "  Update: on every launch, from origin/$Branch"
} else {
    Write-Ok '  Update: disabled (runs whatever is checked out)'
}

Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 2
$state = (Get-InstalledTask).State
if ($state -eq 'Running') {
    Write-Ok 'Service is running'
} else {
    Write-Warn "Task state is '$state' (check the logs)"
}

Write-Host ''
Write-Host 'Installation complete!'
Write-Host ''
Write-Host 'Next steps:'
Write-Host "  - View status:        Get-ScheduledTask -TaskName $TaskName"
Write-Host "  - View logs:          Get-Content -Wait `"$LogDir\stdout.log`""
Write-Host "  - Stop service:       Stop-ScheduledTask -TaskName $TaskName"
Write-Host "  - Start service:      Start-ScheduledTask -TaskName $TaskName"
Write-Host "  - Update now:         stop, then start (restart = update)"
Write-Host "  - Promote a release:  git push origin main:$Branch   (not after Thursday)"
$taskFlag = ''
if ($TaskName -ne 'org.kenarnold.proclaim-service') { $taskFlag = " -TaskName $TaskName" }
Write-Host "  - Uninstall:          powershell -ExecutionPolicy Bypass -File .\install_proclaim_service.ps1 -Uninstall$taskFlag"
Write-Host ''
Write-Host 'More info: See docs/PROCLAIM_SERVICE_WINDOWS.md'
