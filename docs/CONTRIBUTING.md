# Contributing to Huey

Thanks for helping. Huey is a public repository: please read the privacy rules below before your first commit.

## Setup

Requirements: Node 22 and npm. Everything runs against a **fake Home Assistant** (`test/fake-ha/`) that serves an
invented *Demo House* (Living Room, Kitchen, Bedroom, Studio, Porch, a WLED "TV Strip", scenes and `sun.sun`).
Never point development or tests at a real Home Assistant.

```sh
npm ci
npm run dev
```

`npm run dev` (tools/dev.mjs) starts the fake HA (port 8124) with a fake WLED (8125), the Huey server with
`tsx watch` (8099) and Vite (http://localhost:5173). Override ports with `FAKE_HA_PORT`, `FAKE_WLED_PORT`,
`HUEY_PORT`, `HUEY_VITE_PORT`. `FAKE_HA_SOURCES=1` adds colour sources (a palette sensor and a media player with
artwork) for colour sync. Dev data goes to `.dev-data/` (git-ignored).

Layout: `server/` (Node + TypeScript, only `ws`, `yaml` and image decoders), `web/` (Vite + TypeScript, no UI
framework), `huey/` (the add-on: config, Dockerfile, docs), `examples/drivers/`. See [filemap.md](../filemap.md)
for every file, [SPEC.md](SPEC.md) for behaviour, [PROTOCOL.md](PROTOCOL.md) for the browser ⇄ server messages and
[DRIVERS.md](DRIVERS.md) for user drivers.

## Checks

```sh
npm run lint     # eslint + TypeScript type-check (server, server tests, web, fake HA)
npm test         # vitest: server units + end to end against the fake HA and fake WLED
npm run build    # server/dist + web/dist
```

**UI tests** use Playwright with Chromium against the dev stack (fake HA + server + Vite on spare ports):

```sh
npm install --no-save playwright && npx playwright install chromium   # once, if you don't have Playwright
node --test --test-concurrency=1 test/ui/
```

`node test/ui/stack.mjs` keeps that stack running for poking at by hand.

**Screenshots** for the README: `node tools/screenshots.mjs` (needs Playwright too) starts the stack and rewrites
`docs/screenshots/*.png`. Check them by eye and keep each under 300 KB. The icon and logo come from
`node tools/make-icons.mjs`.

**Add-on image:** `docker build -f huey/Dockerfile .` from the repository root (amd64 by default; see the comment at
the top of the Dockerfile). Releases are built by `.github/workflows/release.yml` from a `v*` tag.

CI (`.github/workflows/ci.yml`) runs lint, type-check, unit tests, build, UI tests, the privacy check and an image
build on every push and pull request.

## Privacy check

No personal data in the repository, ever: no real names, room names, entity ids, IP addresses, hostnames, MAC
addresses, tokens, emails or screenshots of a real home. Fixtures, examples and screenshots use the Demo House only.

```sh
tools/privacy-check.sh
```

It scans the working tree and the **full git history** for generic patterns (private IPv4 addresses, email
addresses, `access_token` / `password` literals, JWT-like tokens) and, if present, a private denylist kept outside
the repository (`~/.config/huey-privacy/denylist.txt`, one word per line, or set `HUEY_DENYLIST`). Run it before
every commit; CI runs the generic part. A history finding means the commit has to be rewritten before it is pushed.

## Pull requests

- Keep changes focused; update `filemap.md` when you add or move files.
- Match the existing look: theme tokens only (day/night via `data-mode`), text ≥ 12 px, touch targets ≥ 44 px.
- The browser never talks to Home Assistant directly; everything goes through the server and its rate limiter.
- Add or update tests for behaviour changes.
