# Running the Proclaim Service on Windows

The Windows counterpart of [PROCLAIM_SERVICE_SETUP.md](PROCLAIM_SERVICE_SETUP.md). The
service itself is the same Python program; what differs is how it gets started and kept
running. Read the Mac guide for the parts that don't change: the write key, the release
branch, and what each update failure falls back to.

| Mac | Windows |
|---|---|
| `install_proclaim_service.sh` | [install_proclaim_service.ps1](../install_proclaim_service.ps1) |
| LaunchAgent plist in `~/Library/LaunchAgents/` | Task Scheduler task `org.kenarnold.proclaim-service`, trigger: at logon |
| `proclaim_service_launch.sh` | [proclaim_service_launch.ps1](../proclaim_service_launch.ps1) |
| plist `EnvironmentVariables` | `%LOCALAPPDATA%\proclaim-service\service.env` |
| `KeepAlive` | the wrapper's own restart loop |
| `~/Library/Logs/proclaim-service/` | `%LOCALAPPDATA%\proclaim-service\logs\` |

## Installation

Install [uv](https://docs.astral.sh/uv/) and git, clone the repo, then from the checkout run:

```powershell
powershell -ExecutionPolicy Bypass -File .\install_proclaim_service.ps1 -WriteKey THEKEY
```

You need `-ExecutionPolicy Bypass` because Windows refuses to run scripts by default. The
installed task bypasses it the same way. Admin rights aren't needed. If registering the
task says access is denied, run the command again from an elevated PowerShell.

Parameters (`Get-Help .\install_proclaim_service.ps1 -Detailed` has the full text):

| Parameter | Meaning |
|---|---|
| `-ServerUrl <url>` | The app server snapshots are POSTed to (not Y-Sweet) |
| `-Branch <branch>` | Release branch to track |
| `-WriteKey <key>` | This machine's write key. Leave it out on a reinstall to keep the installed key |
| `-NoAutoUpdate` | Run whatever is checked out; never pull |
| `-Uninstall` | Stop and remove the task and the settings file (keeps the logs) |

The installer writes the settings file, registers the task, and starts it.

## Why it is built this way

**A scheduled task at logon, not a Windows Service.** A service runs before anyone logs on,
as a system account. Proclaim is a desktop app: its local API answers only while it's open in
someone's session, and its database is under that user's `%LOCALAPPDATA%`. The task runs as
the installing user, in their session, unelevated. It starts when that user logs on, so the
Proclaim PC should log on automatically or someone has to log on before the service.

**The wrapper restarts the service itself.** Task Scheduler's "restart on failure" only
reacts to a failed exit, at most once a minute, a limited number of times. So
`proclaim_service_launch.ps1` loops: update, run the service, wait a few seconds after it
exits, and go round again. Like a launchd restart, each pass is also an update. The task's
restart settings are only a backstop in case the wrapper itself dies.

**Stopping the task stops everything.** Task Scheduler kills only the process it started.
Without help, `uv` and `python` would keep running, and the next start would add a second
sender. The wrapper puts itself in a kill-on-close job object, so every process it started
dies with it. A named mutex per checkout also makes a second copy of the wrapper (say, run
by hand while the task is up) exit instead of starting another service.

**No console window.** If the task started PowerShell directly, Windows 11 would open a
Windows Terminal window that `-WindowStyle Hidden` can't hide, and anyone who closed it
would stop the service. The task runs PowerShell inside `conhost.exe --headless`, which
gives it a console with no window.

**The installed task stores an absolute path** to `proclaim_service_launch.ps1`, and the
settings file stores one to `proclaim_service.py`. Auto-update never rewrites either. Moving
or renaming those files breaks every installed machine until it is reinstalled, the same
rule as on the Mac.

## Management

```powershell
Get-ScheduledTask -TaskName org.kenarnold.proclaim-service      # State: Running / Ready
Stop-ScheduledTask -TaskName org.kenarnold.proclaim-service     # stops the service too
Start-ScheduledTask -TaskName org.kenarnold.proclaim-service
Get-Content -Wait "$env:LOCALAPPDATA\proclaim-service\logs\stdout.log"
```

**Applying an update** means restarting: stop, then start. The wrapper pulls on the way up.
You can also end the `python.exe` process, and the restart loop starts it again, updating
first.

**Changing a setting:** rerun the installer with the new parameters. Or edit `service.env`
and restart the task, but a reinstall regenerates that file and loses hand edits. An empty
value means "use the service's default".

**Logs:** `stdout.log` has the service's output and the launcher's own lines (tagged
`proclaim-launcher`, the same messages as on the Mac). `stderr.log` has error output,
including git's explanation when an update step fails.

```powershell
Select-String -Path "$env:LOCALAPPDATA\proclaim-service\logs\stdout.log" -Pattern 'proclaim-launcher' | Select-Object -Last 10
```

## Testing the wrapper

```powershell
uv run pytest -m slow tests/test_proclaim_launcher_windows.py
```

These tests run only on Windows. They need no Proclaim, network, or real `uv`. They cover the
same failure cases as the Mac launcher tests, and also the settings file, log capture, the
restart loop, the service dying with its launcher, and the single-launcher guard.
`PROCLAIM_LAUNCH_ONCE=1` makes the wrapper run the service once and exit with its code, which
is also handy for running it by hand.
