# To set up

- Copy `template-.env` to `.env`
- Get a Gemini API key and add it to `.env` as `GEMINI_API_KEY`.
- Get an ElevenLabs API key and add it to `.env` as `ELEVENLABS_API_KEY`.
- Run `npm install` to install packages.

## To run

Backend:

```
npm run dev:server
```

Frontend:

```
npm run dev
```

## Testing & Building

```bash
# Run tests
npm test

# Lint code
npm run lint

# Build for production
npm run build

# Start production server (serves built files)
npm start
```

## Deployment

Both compose setups run their own Y-Sweet with auth on, and refuse to start without
`Y_SWEET_AUTH` and `Y_SWEET_SERVER_TOKEN` in `.env` (generate them as a pair; see
`template-.env`). Compose builds the app's connection string from the token, so
`YSWEET_CONNECTION_STRING` in `.env` is ignored there.

### Local dev with Docker

```bash
# Auto-merges compose.yaml + compose.override.yaml (uses localhost URLs)
docker compose up -d
```

### Production

```bash
# On the server
./deploy-docker-compose.sh
```

It runs `git pull`, builds, and starts with `compose.prod.yaml` (which sets the public
y-sweet URL). `deploy-flyio.sh` is the Fly.io equivalent.

### Other commands

```bash
# View logs
docker compose logs -f

# Stop
docker compose down
```

Environment variables are loaded from `.env` automatically.

## Proclaim service (on the presentation computer)

The computer running Proclaim runs a small Python service that sends the slides on screen
to the server. Install it once, as the user who runs Proclaim, and it starts on its own at
every login, restarts if it crashes, and updates itself from the `proclaim-stable` branch
on every start. It needs [uv](https://docs.astral.sh/uv/) and git, and a clone of this
repo in a folder that will stay put (the installed service stores its path).

**macOS** (a LaunchAgent):

```bash
bash install_proclaim_service.sh --write-key=<key>
```

**Windows** (a Task Scheduler task that runs at logon; no admin needed):

```powershell
powershell -ExecutionPolicy Bypass -File .\install_proclaim_service.ps1 -WriteKey <key>
```

Each installer has a flag for the server URL, and an uninstall flag. Run
`bash install_proclaim_service.sh --help` or `Get-Help .\install_proclaim_service.ps1` to
see the flags and the default server.

Both start the service at *login*, not at boot, because Proclaim only runs inside a
logged-in session. An unattended machine should therefore log in automatically.

### The write key

The key is how the server recognizes this machine
([docs/WRITE_KEYS.md](docs/WRITE_KEYS.md)). It is optional:

- **Where it comes from:** the server's `WRITE_KEYS` setting (in the server's `.env`, or
  its Fly.io secrets), where each device has a `label:key` entry. Make a new one with
  `openssl rand -hex 24`, add it there, and give the same value to the installer.
- **When you can skip it:** if `WRITE_KEYS` is unset, or `WRITE_AUTH_MODE` is anything but
  `enforce`. Install without the flag, and add the key later by rerunning the installer
  with it.
- **On a reinstall:** leaving the flag out keeps the key already installed.

Full guides: [docs/PROCLAIM_SERVICE_SETUP.md](docs/PROCLAIM_SERVICE_SETUP.md) (macOS) and
[docs/PROCLAIM_SERVICE_WINDOWS.md](docs/PROCLAIM_SERVICE_WINDOWS.md) (Windows).

## Project Details

This is a live translation application for presentations/talks. It provides:
- AI-powered translation (Google Gemini)
- Text-to-speech output (ElevenLabs)
- Collaborative editing (Y-Sweet/Yjs)
- Multiple layout configurations, chosen by URL — see [docs/LAYOUT_URLS.md](docs/LAYOUT_URLS.md)

See [CLAUDE.md](CLAUDE.md) for detailed architecture and development information.
