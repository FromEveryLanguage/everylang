"""Tests for the Windows launch wrapper (``proclaim_service_launch.ps1``).

The twin of ``test_proclaim_launcher.py``: same throwaway remote + checkout, same
ways of breaking the update, same invariant - *the service always starts*. The fake
``uv`` here is a ``.cmd`` shim over a small Python script, since Windows won't run
a shebang file.

On top of the shared cases, this covers what the PowerShell wrapper does that
launchd does for the bash one: the config file standing in for the plist's
environment, capturing the service's output to log files, the restart loop
standing in for ``KeepAlive``, the job object that takes the service down with
the wrapper, and the one-launcher-per-checkout guard.

Windows-only (skipped elsewhere) and ``slow`` like its twin: run with
``uv run pytest -m slow tests/test_proclaim_launcher_windows.py``.
"""

import json
import os
import shutil
import subprocess
import sys
import textwrap
import time
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
LAUNCHER = REPO_ROOT / 'proclaim_service_launch.ps1'
POWERSHELL = shutil.which('powershell') or shutil.which('pwsh')

pytestmark = [
    pytest.mark.slow,
    pytest.mark.skipif(sys.platform != 'win32', reason="Windows launch wrapper"),
    pytest.mark.skipif(shutil.which('git') is None, reason="git is required"),
    pytest.mark.skipif(POWERSHELL is None, reason="PowerShell is required"),
]

# Records each call, fails `sync` on demand, and for `run` can dump the version
# environment, print non-ASCII output, sleep, or exit with a chosen code.
FAKE_UV = textwrap.dedent('''
    import json, os, subprocess, sys, time
    args = sys.argv[1:]
    sha = subprocess.run(['git', 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
    with open(os.environ['UV_CALL_LOG'], 'a', encoding='utf-8') as f:
        f.write(json.dumps({'args': ' '.join(args), 'argv': args, 'sha': sha, 'pid': os.getpid()}) + '\\n')
    if args[:1] == ['sync'] and os.path.exists(os.environ['FAIL_SYNC_MARKER']):
        sys.exit(1)
    if args[:1] == ['run']:
        dump = os.environ.get('ENV_DUMP')
        if dump:
            keys = ['PROCLAIM_SERVICE_GIT_SHA', 'PROCLAIM_SERVICE_GIT_BRANCH',
                    'PROCLAIM_UPDATE_CHANNEL', 'PROCLAIM_UPDATE_CHANNEL_SHA',
                    'SERVER_URL', 'PROCLAIM_WRITE_KEY']
            with open(dump, 'w', encoding='utf-8') as f:
                json.dump({k: os.environ.get(k) for k in keys}, f)
        print('service stdout: Bonjour, ça va? Mèsi anpil.')
        print('service stderr line', file=sys.stderr)
        if os.environ.get('FAKE_RUN_SLEEP'):
            time.sleep(float(os.environ['FAKE_RUN_SLEEP']))
        sys.exit(int(os.environ.get('FAKE_RUN_EXIT', '0')))
''')

# A git whose fetch hangs forever; everything else goes to the real git.
FAKE_GIT_HANGS = textwrap.dedent('''
    import subprocess, sys, time
    args = sys.argv[1:]
    while args[:1] == ['-c']:
        args = args[2:]
    if args[:1] == ['fetch']:
        time.sleep(60)
    sys.exit(subprocess.call(['git', *args]))
''')


def git(cwd: Path, *args: str) -> str:
    result = subprocess.run(['git', *args], cwd=cwd, capture_output=True, text=True, check=True)
    return result.stdout.strip()


def commit_file(repo: Path, name: str, content: str, message: str) -> str:
    (repo / name).write_text(content)
    git(repo, 'add', name)
    git(repo, 'commit', '-q', '-m', message)
    return git(repo, 'rev-parse', 'HEAD')


def cmd_shim(bin_dir: Path, name: str, script: str) -> Path:
    """A ``name.cmd`` that runs ``script`` with this interpreter, passing args through."""
    py = bin_dir / f'{name}.py'
    py.write_text(script, encoding='utf-8')
    shim = bin_dir / f'{name}.cmd'
    shim.write_text(f'@echo off\r\n"{sys.executable}" "{py}" %*\r\nexit /b %ERRORLEVEL%\r\n')
    return shim


@pytest.fixture
def bin_dir(tmp_path: Path) -> Path:
    d = tmp_path / 'bin'
    d.mkdir()
    return d


@pytest.fixture
def fake_uv(bin_dir: Path) -> Path:
    return cmd_shim(bin_dir, 'uv', FAKE_UV)


@pytest.fixture
def checkout(tmp_path: Path):
    """A checkout (in a path with a space) of a local origin with a proclaim-stable branch."""
    origin = tmp_path / 'origin'
    origin.mkdir()
    git(origin, 'init', '-q', '-b', 'main')
    git(origin, 'config', 'user.email', 'test@example.com')
    git(origin, 'config', 'user.name', 'Test')
    first = commit_file(origin, 'proclaim_service.py', 'print("v1")\n', 'v1')
    git(origin, 'branch', 'proclaim-stable')

    work = tmp_path / 'work dir'
    git(tmp_path, 'clone', '-q', str(origin), str(work))
    git(work, 'config', 'user.email', 'test@example.com')
    git(work, 'config', 'user.name', 'Test')
    git(work, 'checkout', '-q', 'proclaim-stable')

    # The wrapper resolves the repo from its own location, so install a copy.
    shutil.copy(LAUNCHER, work / 'proclaim_service_launch.ps1')

    return {'origin': origin, 'work': work, 'first_sha': first}


def promote(origin: Path, content: str, message: str) -> str:
    git(origin, 'checkout', '-q', 'proclaim-stable')
    sha = commit_file(origin, 'proclaim_service.py', content, message)
    git(origin, 'checkout', '-q', 'main')
    return sha


def launcher_env(tmp_path: Path, fake_uv: Path, **overrides) -> dict:
    return {
        **os.environ,
        'UV_BIN': str(fake_uv),
        'UV_CALL_LOG': str(tmp_path / 'uv-calls.jsonl'),
        'FAIL_SYNC_MARKER': str(tmp_path / 'fail-sync'),
        'PROCLAIM_SERVICE_CONFIG': str(tmp_path / 'no-such-config.env'),
        'PROCLAIM_LOG_DIR': str(tmp_path / 'logs'),
        'PROCLAIM_UPDATE_TIMEOUT': '20',
        'PROCLAIM_SYNC_TIMEOUT': '20',
        'PROCLAIM_LAUNCH_ONCE': '1',
        **overrides,
    }


def launcher_cmd(checkout) -> list:
    return [POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-File', str(checkout['work'] / 'proclaim_service_launch.ps1')]


def read_calls(tmp_path: Path) -> list:
    log = tmp_path / 'uv-calls.jsonl'
    if not log.exists():
        return []
    return [json.loads(line) for line in log.read_text(encoding='utf-8').splitlines() if line.strip()]


def run_launcher(checkout, fake_uv: Path, tmp_path: Path, **overrides):
    proc = subprocess.run(
        launcher_cmd(checkout), cwd=checkout['work'], capture_output=True, text=True,
        env=launcher_env(tmp_path, fake_uv, **overrides), timeout=180,
    )
    return proc, read_calls(tmp_path)


def service_runs(calls):
    return [c for c in calls if c['args'].startswith('run ')]


def service_run(calls):
    runs = service_runs(calls)
    return runs[0] if runs else None


def pid_alive(pid: int) -> bool:
    out = subprocess.run(['tasklist', '/FI', f'PID eq {pid}', '/NH'],
                         capture_output=True, text=True).stdout
    return str(pid) in out


def wait_for(predicate, timeout: float = 60.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.25)
    return False


def test_updates_to_release_branch_then_runs(checkout, fake_uv, tmp_path):
    new_sha = promote(checkout['origin'], 'print("v2")\n', 'v2')

    proc, calls = run_launcher(checkout, fake_uv, tmp_path)

    assert git(checkout['work'], 'rev-parse', 'HEAD') == new_sha
    assert any(c['args'] == 'sync' for c in calls)
    run = service_run(calls)
    assert run is not None and run['sha'] == new_sha
    # The script path (which has a space in it) arrives as one argument.
    assert run['argv'] == ['run', str(checkout['work'] / 'proclaim_service.py')]
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_runs_last_version_when_remote_is_unreachable(checkout, fake_uv, tmp_path):
    promote(checkout['origin'], 'print("v2")\n', 'v2')
    git(checkout['work'], 'remote', 'set-url', 'origin', str(tmp_path / 'gone'))

    proc, calls = run_launcher(checkout, fake_uv, tmp_path)

    assert git(checkout['work'], 'rev-parse', 'HEAD') == checkout['first_sha']
    assert service_run(calls) is not None
    assert 'running the current version' in proc.stdout
    # git's own explanation lands in the log, for whoever has to debug it.
    assert 'fatal' in (tmp_path / 'logs' / 'stderr.log').read_text(encoding='utf-8', errors='replace')


def test_local_changes_block_the_update_but_not_the_service(checkout, fake_uv, tmp_path):
    promote(checkout['origin'], 'print("v2")\n', 'v2')
    (checkout['work'] / 'proclaim_service.py').write_text('print("hand-edited")\n')

    proc, calls = run_launcher(checkout, fake_uv, tmp_path)

    assert git(checkout['work'], 'rev-parse', 'HEAD') == checkout['first_sha']
    assert (checkout['work'] / 'proclaim_service.py').read_text() == 'print("hand-edited")\n'
    assert service_run(calls) is not None
    assert proc.returncode == 0


def test_failed_dependency_sync_rolls_back_and_still_runs(checkout, fake_uv, tmp_path):
    promote(checkout['origin'], 'print("v2")\n', 'v2')
    (tmp_path / 'fail-sync').write_text('')

    proc, calls = run_launcher(checkout, fake_uv, tmp_path)

    assert git(checkout['work'], 'rev-parse', 'HEAD') == checkout['first_sha']
    run = service_run(calls)
    assert run is not None and run['sha'] == checkout['first_sha']
    assert 'rolling back' in proc.stdout


def test_auto_update_disabled_leaves_the_checkout_alone(checkout, fake_uv, tmp_path):
    promote(checkout['origin'], 'print("v2")\n', 'v2')

    proc, calls = run_launcher(checkout, fake_uv, tmp_path, PROCLAIM_AUTO_UPDATE='0')

    assert git(checkout['work'], 'rev-parse', 'HEAD') == checkout['first_sha']
    assert not any(c['args'] == 'sync' for c in calls)
    assert service_run(calls) is not None
    assert 'auto-update disabled' in proc.stdout


def test_exports_version_env_for_the_service(checkout, fake_uv, tmp_path):
    new_sha = promote(checkout['origin'], 'print("v2")\n', 'v2')
    dump = tmp_path / 'env.json'

    run_launcher(checkout, fake_uv, tmp_path, ENV_DUMP=str(dump))

    reported = json.loads(dump.read_text(encoding='utf-8'))
    assert reported['PROCLAIM_SERVICE_GIT_SHA'] == new_sha
    assert reported['PROCLAIM_SERVICE_GIT_BRANCH'] == 'proclaim-stable'
    assert reported['PROCLAIM_UPDATE_CHANNEL'] == 'proclaim-stable'
    assert reported['PROCLAIM_UPDATE_CHANNEL_SHA'] == new_sha


def test_a_hung_fetch_is_killed_and_the_service_still_starts(checkout, fake_uv, bin_dir, tmp_path):
    fake_git = cmd_shim(bin_dir, 'git-hangs', FAKE_GIT_HANGS)

    started = time.monotonic()
    proc, calls = run_launcher(
        checkout, fake_uv, tmp_path, GIT_BIN=str(fake_git), PROCLAIM_UPDATE_TIMEOUT='2',
    )

    assert 'timed out after 2s' in proc.stdout
    assert service_run(calls) is not None
    assert time.monotonic() - started < 50, "the hung fetch was not killed at the timeout"


def test_config_file_supplies_the_environment(checkout, fake_uv, tmp_path):
    """The installer's KEY=VALUE file stands in for the plist's EnvironmentVariables."""
    config = tmp_path / 'service.env'
    config.write_text(
        '# comment\n'
        'SERVER_URL=https://example.test\n'
        'PROCLAIM_WRITE_KEY=key=with=equals\n'
        '\n'
        'PROCLAIM_AUTO_UPDATE=0\n',
        encoding='utf-8',
    )
    dump = tmp_path / 'env.json'

    proc, calls = run_launcher(
        checkout, fake_uv, tmp_path, PROCLAIM_SERVICE_CONFIG=str(config), ENV_DUMP=str(dump),
    )

    reported = json.loads(dump.read_text(encoding='utf-8'))
    assert reported['SERVER_URL'] == 'https://example.test'
    assert reported['PROCLAIM_WRITE_KEY'] == 'key=with=equals'
    assert 'auto-update disabled' in proc.stdout
    assert 'loaded config from' in proc.stdout


def test_service_output_is_appended_to_log_files(checkout, fake_uv, tmp_path):
    run_launcher(checkout, fake_uv, tmp_path, PROCLAIM_AUTO_UPDATE='0')
    run_launcher(checkout, fake_uv, tmp_path, PROCLAIM_AUTO_UPDATE='0')

    stdout = (tmp_path / 'logs' / 'stdout.log').read_text(encoding='utf-8')
    stderr = (tmp_path / 'logs' / 'stderr.log').read_text(encoding='utf-8')
    # Appended, not overwritten, and non-ASCII text survives the trip.
    assert stdout.count('service stdout: Bonjour, ça va? Mèsi anpil.') == 2
    assert stdout.count('proclaim-launcher - starting proclaim service') == 2
    assert stderr.count('service stderr line') == 2


def test_exit_code_of_a_single_run_is_passed_through(checkout, fake_uv, tmp_path):
    proc, _ = run_launcher(checkout, fake_uv, tmp_path, PROCLAIM_AUTO_UPDATE='0', FAKE_RUN_EXIT='3')
    assert proc.returncode == 3


def test_restarts_the_service_and_takes_it_down_when_killed(checkout, fake_uv, tmp_path):
    """The KeepAlive loop, and the job object: killing the wrapper kills the service."""
    env = launcher_env(
        tmp_path, fake_uv,
        PROCLAIM_LAUNCH_ONCE='0', PROCLAIM_RESTART_DELAY='0', PROCLAIM_AUTO_UPDATE='0',
        FAKE_RUN_EXIT='1',
    )
    launcher = subprocess.Popen(launcher_cmd(checkout), cwd=checkout['work'], env=env,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        assert wait_for(lambda: len(service_runs(read_calls(tmp_path))) >= 2), \
            "the service was not restarted after it exited"
    finally:
        launcher.kill()
        launcher.wait(timeout=30)

    # Now one that stays up, to check it dies with the wrapper.
    (tmp_path / 'uv-calls.jsonl').unlink()
    env['FAKE_RUN_SLEEP'] = '120'
    launcher = subprocess.Popen(launcher_cmd(checkout), cwd=checkout['work'], env=env,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        assert wait_for(lambda: service_run(read_calls(tmp_path)) is not None)
        service_pid = service_run(read_calls(tmp_path))['pid']
        assert pid_alive(service_pid)
    finally:
        launcher.kill()
        launcher.wait(timeout=30)

    assert wait_for(lambda: not pid_alive(service_pid), timeout=15), \
        "the service outlived its launcher (it would keep sending after the task stopped)"


def test_a_second_launcher_for_the_same_checkout_exits(checkout, fake_uv, tmp_path):
    env = launcher_env(tmp_path, fake_uv, PROCLAIM_AUTO_UPDATE='0', FAKE_RUN_SLEEP='120')
    first = subprocess.Popen(launcher_cmd(checkout), cwd=checkout['work'], env=env,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        assert wait_for(lambda: service_run(read_calls(tmp_path)) is not None)

        second = subprocess.run(launcher_cmd(checkout), cwd=checkout['work'], env=env,
                                capture_output=True, text=True, timeout=60)

        assert second.returncode == 0
        assert 'another launcher is already running' in second.stdout
        assert len(service_runs(read_calls(tmp_path))) == 1
        # stdout.log is held by the running service's redirect, so the line lands in
        # launcher.log rather than being dropped (a task has no console to read).
        logs = tmp_path / 'logs'
        logged = ''.join(
            p.read_text(encoding='utf-8', errors='replace')
            for p in (logs / 'launcher.log', logs / 'stdout.log') if p.exists()
        )
        assert 'another launcher is already running' in logged
    finally:
        first.kill()
        first.wait(timeout=30)


def test_stops_the_service_when_its_parent_goes_away(checkout, fake_uv, tmp_path):
    """Stopping the task kills only the headless conhost around the wrapper.

    The wrapper has to notice and take the service down; otherwise the old service
    keeps sending and holds the mutex, and the next start of the task does nothing.
    Here a cmd.exe stands in for conhost.
    """
    env = launcher_env(tmp_path, fake_uv, PROCLAIM_AUTO_UPDATE='0', FAKE_RUN_SLEEP='120',
                       PROCLAIM_LAUNCH_ONCE='0')
    parent = subprocess.Popen(['cmd.exe', '/d', '/c', *launcher_cmd(checkout)],
                              cwd=checkout['work'], env=env,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        assert wait_for(lambda: service_run(read_calls(tmp_path)) is not None)
        service_pid = service_run(read_calls(tmp_path))['pid']
    finally:
        parent.kill()  # TerminateProcess on cmd.exe alone, as Task Scheduler does
        parent.wait(timeout=30)

    assert wait_for(lambda: not pid_alive(service_pid), timeout=20), \
        "the service outlived the wrapper's parent (a stopped task would keep sending)"
    assert wait_for(lambda: 'parent process exited' in
                    (tmp_path / 'logs' / 'stdout.log').read_text(encoding='utf-8', errors='replace'),
                    timeout=10)

    # And a fresh launcher can start, i.e. the mutex was released.
    (tmp_path / 'uv-calls.jsonl').unlink()
    proc, calls = run_launcher(checkout, fake_uv, tmp_path, PROCLAIM_AUTO_UPDATE='0')
    assert service_run(calls) is not None, proc.stdout
