# Launch wrapper for the Proclaim service on Windows (auto-update on launch).
#
# The Windows twin of proclaim_service_launch.sh. A Task Scheduler task created by
# install_proclaim_service.ps1 runs this at logon. Every start - logon, crash
# restart, manual restart - is an update opportunity: fast-forward the checkout to
# the release branch (`proclaim-stable` by default), sync dependencies, then run
# the service.
#
# The invariant is the same as on the Mac: **the service always starts.** Every
# update step is best-effort and bounded by a timeout; any failure is logged and
# the previously working checkout runs instead. An update that syncs a broken
# dependency set rolls the checkout back to the SHA that was running before.
#
# What this script does that the bash one leaves to launchd:
#
# - Restart loop. Task Scheduler has no KeepAlive (its "restart on failure" fires
#   only on a failure exit, at most once a minute, a bounded number of times), so
#   this script runs the service, waits PROCLAIM_RESTART_DELAY seconds when it
#   exits, and goes round again - updating on the way, like a launchd restart.
# - Logging. Task Scheduler captures no output, so the service's stdout/stderr are
#   appended to files in PROCLAIM_LOG_DIR.
# - Configuration. A scheduled task carries no environment, so the variables the
#   Mac keeps in the plist live in a KEY=VALUE file (PROCLAIM_SERVICE_CONFIG),
#   written by the installer and applied here before anything else.
# - Process cleanup. Stopping a scheduled task kills only the process it started,
#   which would orphan uv and python - a second copy of the service would then
#   start alongside the first. This script puts itself in a kill-on-close job
#   object, so everything it started dies with it however it is stopped. And since
#   the task's process is the headless conhost around this script, not this script,
#   it also exits (taking the service with it) when its parent process goes away.
# - Single instance. A named mutex per checkout makes a second launcher (a manual
#   run while the task is running) exit instead of starting a second sender.
#
# Environment (all optional; the installer's config file sets most of them):
#   PROCLAIM_SERVICE_CONFIG    KEY=VALUE file to load first
#                              (default: %LOCALAPPDATA%\proclaim-service\service.env)
#   PROCLAIM_LOG_DIR           where stdout.log / stderr.log go
#                              (default: %LOCALAPPDATA%\proclaim-service\logs)
#   UV_BIN, GIT_BIN            paths to uv / git        (default: from PATH)
#   PROCLAIM_UPDATE_BRANCH     release branch to track  (default: proclaim-stable)
#   PROCLAIM_AUTO_UPDATE       0/false disables updating (default: enabled)
#   PROCLAIM_SERVICE_SCRIPT    service entry point      (default: .\proclaim_service.py)
#   PROCLAIM_UPDATE_TIMEOUT    seconds per git step     (default: 60)
#   PROCLAIM_SYNC_TIMEOUT      seconds for `uv sync`    (default: 300)
#   PROCLAIM_RESTART_DELAY     seconds between runs     (default: 5)
#   PROCLAIM_LAUNCH_ONCE       1/true: run the service once and exit with its code
#                              (for tests and debugging; the task never sets it)
#
# Keep this file ASCII: Windows PowerShell 5.1 reads a BOM-less script as ANSI.
#
# Deliberately not $ErrorActionPreference = 'Stop': a failing update step must
# fall through to running the service, not abort the script.

$ErrorActionPreference = 'Continue'

$RepoDir = $PSScriptRoot
Set-Location -LiteralPath $RepoDir

function Test-Truthy([string]$Value) {
    return ($Value -eq '1' -or $Value -eq 'true')
}

function Test-Falsy([string]$Value) {
    return ($Value -eq '0' -or $Value -eq 'false')
}

# --- Configuration file ---------------------------------------------------------

$ConfigPath = $env:PROCLAIM_SERVICE_CONFIG
if (-not $ConfigPath) {
    $ConfigPath = Join-Path $env:LOCALAPPDATA 'proclaim-service\service.env'
}
$ConfigLoaded = $false
if (Test-Path -LiteralPath $ConfigPath) {
    foreach ($line in [IO.File]::ReadAllLines($ConfigPath)) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
        $eq = $trimmed.IndexOf('=')
        if ($eq -lt 1) { continue }
        # An empty value unsets the variable, so the service falls back to its default.
        [Environment]::SetEnvironmentVariable(
            $trimmed.Substring(0, $eq).Trim(), $trimmed.Substring($eq + 1), 'Process')
    }
    $ConfigLoaded = $true
}

# --- Logging --------------------------------------------------------------------

$LogDir = $env:PROCLAIM_LOG_DIR
if (-not $LogDir) {
    $LogDir = Join-Path $env:LOCALAPPDATA 'proclaim-service\logs'
}
$null = New-Item -ItemType Directory -Force -Path $LogDir
$StdoutLog = Join-Path $LogDir 'stdout.log'
$StderrLog = Join-Path $LogDir 'stderr.log'
$LauncherLog = Join-Path $LogDir 'launcher.log'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# Launcher lines go in stdout.log, between the service's own output - except while
# some process (this launcher's service, or another launcher's) holds that file open
# for its redirect, when cmd.exe's lock refuses a second writer. Then they go to
# launcher.log, so "another launcher is already running" is never silently lost.
function Write-LaunchLog([string]$Message) {
    $line = '{0} - proclaim-launcher - {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    try {
        [IO.File]::AppendAllText($StdoutLog, $line + "`r`n", $Utf8NoBom)
    } catch {
        try { [IO.File]::AppendAllText($LauncherLog, $line + "`r`n", $Utf8NoBom) } catch { }
    }
    # Console last: once the task is stopped the console host is gone, and writing to
    # it can take this process down before the file write above would have happened.
    try { [Console]::Out.WriteLine($line) } catch { }
}

if ($ConfigLoaded) {
    Write-LaunchLog "loaded config from $ConfigPath"
} else {
    Write-LaunchLog "no config file at $ConfigPath; using the environment as-is"
}

# --- Settings -------------------------------------------------------------------

function Get-Setting([string]$Name, [string]$Default) {
    $value = [Environment]::GetEnvironmentVariable($Name, 'Process')
    if ($value) { return $value }
    return $Default
}

function Find-Tool([string]$Name) {
    $cmd = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    return ''
}

$UpdateBranch = Get-Setting 'PROCLAIM_UPDATE_BRANCH' 'proclaim-stable'
$AutoUpdate = Get-Setting 'PROCLAIM_AUTO_UPDATE' '1'
$GitBin = Get-Setting 'GIT_BIN' (Find-Tool 'git')
$UvBin = Get-Setting 'UV_BIN' (Find-Tool 'uv')
$ServiceScript = Get-Setting 'PROCLAIM_SERVICE_SCRIPT' (Join-Path $RepoDir 'proclaim_service.py')
$GitTimeout = [int](Get-Setting 'PROCLAIM_UPDATE_TIMEOUT' '60')
$SyncTimeout = [int](Get-Setting 'PROCLAIM_SYNC_TIMEOUT' '300')
$RestartDelay = [int](Get-Setting 'PROCLAIM_RESTART_DELAY' '5')
$LaunchOnce = Test-Truthy (Get-Setting 'PROCLAIM_LAUNCH_ONCE' '0')
$ServiceArgs = $args

# Never let git block on credentials or a host-key prompt on an unattended machine,
# and give ssh remotes a connect timeout of their own.
$env:GIT_TERMINAL_PROMPT = '0'
if (-not $env:GIT_SSH_COMMAND) {
    $env:GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=10'
}

# The service's log lines carry slide text in any language. Redirected to a file,
# Python would encode them in the ANSI code page (and fail on anything outside it),
# and would buffer them until exit.
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUNBUFFERED = '1'

# --- Single instance + process cleanup -------------------------------------------

# One launcher per checkout: a second sender is exactly what ADR-001's source
# selection exists to cope with, and nobody should create one by accident.
$sha1 = [System.Security.Cryptography.SHA1]::Create()
$repoHash = [BitConverter]::ToString(
    $sha1.ComputeHash([Text.Encoding]::UTF8.GetBytes($RepoDir.ToLowerInvariant()))).Replace('-', '')
$Mutex = New-Object System.Threading.Mutex($false, "Local\proclaim-service-launcher-$repoHash")
$haveMutex = $false
try {
    $haveMutex = $Mutex.WaitOne(0)
} catch [System.Threading.AbandonedMutexException] {
    # The previous launcher was killed without releasing it; it is ours now.
    $haveMutex = $true
}
if (-not $haveMutex) {
    Write-LaunchLog "another launcher is already running for $RepoDir; exiting"
    exit 0
}

# Kill-on-close job object holding this process, so uv and python - which inherit
# the job - die whenever this script does, including when Task Scheduler stops it.
$jobSource = @'
using System;
using System.Runtime.InteropServices;

public static class ProclaimLauncherJob {
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    const int JobObjectExtendedLimitInformation = 9;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, uint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    // Held for the life of the process; the OS closes it on exit, which kills the job.
    static IntPtr handle;

    public static string Enter() {
        handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) return "CreateJobObject failed: " + Marshal.GetLastWin32Error();
        ExtendedLimits info = new ExtendedLimits();
        info.Basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(handle, JobObjectExtendedLimitInformation, ref info,
                (uint)Marshal.SizeOf(typeof(ExtendedLimits))))
            return "SetInformationJobObject failed: " + Marshal.GetLastWin32Error();
        if (!AssignProcessToJobObject(handle, GetCurrentProcess()))
            return "AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error();
        return "";
    }
}
'@
try {
    if (-not ('ProclaimLauncherJob' -as [type])) { Add-Type -TypeDefinition $jobSource }
    $jobError = [ProclaimLauncherJob]::Enter()
    if ($jobError) {
        Write-LaunchLog "could not create the cleanup job object ($jobError); a stopped task may leave the service running"
    }
} catch {
    Write-LaunchLog "could not create the cleanup job object ($_); a stopped task may leave the service running"
}

# The task runs this under `conhost --headless`, and stopping the task kills only
# conhost - this script would carry on, holding the mutex, with the service still
# sending. So watch the parent and shut down when it goes. (A parent we may not open,
# such as the Task Scheduler service itself when run without conhost, never goes.)
# Holding a handle keeps HasExited truthful even if the PID is reused.
$ParentProcess = $null
try {
    $parentId = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
    $ParentProcess = [System.Diagnostics.Process]::GetProcessById([int]$parentId)
    $null = $ParentProcess.Handle
} catch {
    $ParentProcess = $null
}

function Test-ParentGone {
    if (-not $ParentProcess) { return $false }
    try { return $ParentProcess.HasExited } catch { return $false }
}

function Exit-ForParent($Proc) {
    # Service first, so nothing below can leave it running.
    if ($Proc) {
        & taskkill.exe /T /F /PID $Proc.Id 2>&1 | Out-Null
        $null = $Proc.WaitForExit(5000)
    }
    Write-LaunchLog 'parent process exited (the task was stopped); stopped the service'
    exit 0
}

# --- Process runs -----------------------------------------------------------------

# Start a program with its stdout/stderr appended to the log files. cmd.exe does the
# redirection so the bytes reach the file untouched: PowerShell 5.1 would re-decode
# them and wrap every stderr line in an error record, and Start-Process's own
# redirection overwrites rather than appends and holds the files open after exit.
function Start-Logged([string]$FilePath, [string[]]$Arguments) {
    $quoted = ($Arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $cmdLine = '/d /s /c ""{0}" {1} >> "{2}" 2>> "{3}""' -f $FilePath, $quoted, $StdoutLog, $StderrLog
    $proc = Start-Process -FilePath $env:ComSpec -ArgumentList $cmdLine `
        -WorkingDirectory $RepoDir -NoNewWindow -PassThru
    # Touching Handle makes ExitCode available later (a Start-Process quirk).
    $null = $proc.Handle
    return $proc
}

# Run a program with a time limit. Returns its exit code, or 124 if it overran and
# was killed (with its whole process tree: a git fetch is several processes deep).
function Invoke-Bounded([int]$Seconds, [string]$FilePath, [string[]]$Arguments) {
    try {
        $proc = Start-Logged $FilePath $Arguments
        if (-not $proc.WaitForExit($Seconds * 1000)) {
            Write-LaunchLog ("timed out after {0}s: {1} {2}" -f $Seconds, $FilePath, ($Arguments -join ' '))
            & taskkill.exe /T /F /PID $proc.Id 2>&1 | Out-Null
            $null = $proc.WaitForExit(5000)
            return 124
        }
        $proc.WaitForExit()
        return $proc.ExitCode
    } catch {
        Write-LaunchLog "could not run ${FilePath}: $_"
        return 1
    }
}

function Invoke-GitStep([string[]]$GitArgs) {
    $all = @('-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=30') + $GitArgs
    return (Invoke-Bounded $GitTimeout $GitBin $all)
}

# Quiet, non-timed git reads (no network, so they can't hang).
function Get-GitValue([string[]]$GitArgs) {
    $output = & $GitBin @GitArgs 2>$null
    if ($LASTEXITCODE -ne 0) { return '' }
    return ("$output").Trim()
}

function Get-Short([string]$Sha) {
    if ($Sha.Length -gt 7) { return $Sha.Substring(0, 7) }
    return $Sha
}

# --- Update ---------------------------------------------------------------------

function Update-Checkout {
    $prevSha = Get-GitValue @('rev-parse', 'HEAD')
    if (-not $prevSha) {
        Write-LaunchLog "not a git checkout ($RepoDir); skipping update"
        return
    }

    if ((Invoke-GitStep @('fetch', '--quiet', 'origin', $UpdateBranch)) -ne 0) {
        Write-LaunchLog "fetch of origin/$UpdateBranch failed; running the current version"
        return
    }

    $targetSha = Get-GitValue @('rev-parse', 'FETCH_HEAD')
    if (-not $targetSha) {
        Write-LaunchLog "could not resolve origin/$UpdateBranch; running the current version"
        return
    }

    if ($prevSha -eq $targetSha -and (Get-GitValue @('rev-parse', '--abbrev-ref', 'HEAD')) -eq $UpdateBranch) {
        Write-LaunchLog "already up to date on $UpdateBranch at $(Get-Short $prevSha)"
        return
    }

    if ((Invoke-GitStep @('checkout', '-q', $UpdateBranch)) -ne 0) {
        Write-LaunchLog "checkout of $UpdateBranch failed (local changes?); running the current version"
        return
    }

    # Fast-forward only: a diverged local branch keeps running what it has rather
    # than being force-moved underneath the operator.
    if ((Invoke-GitStep @('merge', '--ff-only', '--quiet', $targetSha)) -ne 0) {
        Write-LaunchLog "fast-forward to $(Get-Short $targetSha) failed (local commits on ${UpdateBranch}?); running the current version"
        return
    }

    if ((Get-GitValue @('rev-parse', 'HEAD')) -eq $prevSha) {
        Write-LaunchLog "already up to date on $UpdateBranch at $(Get-Short $prevSha)"
        return
    }

    Write-LaunchLog "updated ${UpdateBranch}: $(Get-Short $prevSha) -> $(Get-Short $targetSha)"

    # New code can mean new dependencies. Sync them now so a failure is visible
    # here (and rollable-back) instead of taking the service down on launch.
    if ((Invoke-Bounded $SyncTimeout $UvBin @('sync')) -ne 0) {
        Write-LaunchLog "dependency sync failed for $(Get-Short $targetSha); rolling back to $(Get-Short $prevSha)"
        if ((Invoke-GitStep @('checkout', '-q', '--detach', $prevSha)) -eq 0) {
            $null = Invoke-Bounded $SyncTimeout $UvBin @('sync')
            Write-LaunchLog "rolled back to $(Get-Short $prevSha) (detached HEAD); next launch will retry the update"
        } else {
            Write-LaunchLog "rollback to $(Get-Short $prevSha) failed; starting the service anyway"
        }
    }
}

# --- Run ------------------------------------------------------------------------

# Run the service until it exits, its output appended to the log files.
function Invoke-Service {
    try {
        $proc = Start-Logged $UvBin (@('run', $ServiceScript) + @($ServiceArgs))
        while (-not $proc.WaitForExit(1000)) {
            if (Test-ParentGone) { Exit-ForParent $proc }
        }
        $proc.WaitForExit()
        return $proc.ExitCode
    } catch {
        Write-LaunchLog "could not start the service: $_"
        return 1
    }
}

if (-not $UvBin) {
    Write-LaunchLog 'uv not found (set UV_BIN); cannot start the service'
    exit 1
}

while ($true) {
    if (-not $GitBin) {
        Write-LaunchLog 'git not found (set GIT_BIN); skipping update'
    } elseif (Test-Falsy $AutoUpdate) {
        Write-LaunchLog "auto-update disabled (PROCLAIM_AUTO_UPDATE=$AutoUpdate)"
    } else {
        Update-Checkout
    }

    # Hand the running version to the service so it can report it in the status map:
    # the channel SHA is what the release branch pointed at as of this launch's fetch,
    # so a mismatch means "update pending - restart the service".
    if ($GitBin) {
        $env:PROCLAIM_SERVICE_GIT_SHA = Get-GitValue @('rev-parse', 'HEAD')
        $env:PROCLAIM_SERVICE_GIT_BRANCH = Get-GitValue @('rev-parse', '--abbrev-ref', 'HEAD')
        $env:PROCLAIM_UPDATE_CHANNEL = $UpdateBranch
        $env:PROCLAIM_UPDATE_CHANNEL_SHA = Get-GitValue @('rev-parse', "origin/$UpdateBranch")
    }

    $branchLabel = $env:PROCLAIM_SERVICE_GIT_BRANCH
    if (-not $branchLabel) { $branchLabel = 'unknown' }
    Write-LaunchLog "starting proclaim service ($(Get-Short ([string]$env:PROCLAIM_SERVICE_GIT_SHA)) on $branchLabel)"
    $exitCode = Invoke-Service

    if ($LaunchOnce) { exit $exitCode }

    Write-LaunchLog "service exited with code $exitCode; restarting in ${RestartDelay}s"
    for ($i = 0; $i -lt $RestartDelay; $i++) {
        if (Test-ParentGone) { Exit-ForParent $null }
        Start-Sleep -Seconds 1
    }
    if (Test-ParentGone) { Exit-ForParent $null }
}
