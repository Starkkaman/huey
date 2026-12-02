# Huey — plan

Tiers per crew-flow. Each task: brief, tier, depends on, verify. Status: todo / doing / done.

1. **Scaffold** (medium) — status: done
   Repo layout: `huey/` add-on folder (config.yaml, Dockerfile, run script, DOCS.md, CHANGELOG.md, icon/logo
   placeholders, translations/en.yaml), `repository.yaml`, `server/` (TS, Node 22, ws), `web/` (Vite + TS),
   `test/fake-ha/` (fake HA websocket server with a Demo House fixture: areas, ~14 lights incl. a WLED strip with a
   fake WLED JSON API, scenes, sun.sun), `tools/privacy-check.sh`, `.github/workflows/ci.yml`. npm workspaces.
   Commands: `npm run dev` (server against fake HA + Vite), `npm test`, `npm run build`, `npm run lint`.
   Verify: dev stack starts, page loads with a placeholder, privacy check passes, CI file valid.
2. **Server core** (careful) — depends 1
   HA client (auth via SUPERVISOR_TOKEN or dev env vars), registries → model (areas, lights, devices, platforms,
   capabilities), state subscription, intents over `/api/ws`, per-light rate limiter + coalescing, store in /data.
   Driver interface + `ha-light`, `group`. Verify: unit tests with fake HA (rate limiter, coalescing, model build).
3. **WLED driver** (careful) — depends 2
   Host from config entry, JSON API gradients (1–3 stops), custom palette upload for 4–5 (feature-detect), native
   effects/palettes lists, sx/ix. Fake WLED in test/fake-ha. Verify: tests for payloads and fallback.
4. **User drivers** (careful) — depends 2
   YAML driver (match, capabilities, templated service calls) + JS driver loader with isolation; examples
   (ESPHome addressable strip, MQTT pixel controller); `docs/DRIVERS.md`. Verify: tests load both examples.
5. **Web app port** (heavy → careful split if needed) — depends 1, then wires to 2
   Port prototype r7 into `web/` modules (wheel, pucks, rooms, rows, sheets, effects pop-up, settings, theme),
   data from the server instead of fake state. Layouts phone/tablet/kiosk/desktop as the prototype.
   Verify: Playwright UI tests against fake HA (selection, no-shift, ring spin, strip stops, harmonies, effects tabs),
   screenshots compared by eye with docs/design shots.
6. **Engine** (careful) — depends 2, 3
   Server-side effects (drift, built-ins, strip twins), colour sync (sensor colours + artwork palette extraction),
   scheduler using transitions, stop/resume, survives browser close. Verify: unit tests with fake clock.
7. **Setup wizard + settings** (medium) — depends 5
   Wizard per SPEC, settings screens, Lights list with driver + Test. Verify: UI tests.
8. **Packaging + CI + docs** (medium) — depends 1–7
   Multi-arch image build to GHCR, add-on config polish, README with demo-house screenshots, DOCS.md, CHANGELOG,
   icon/logo. Privacy check in CI. Verify: local docker build for amd64; CI green on push.
9. **Install on the owner's HA + real-light test** (orchestrator, owner's OK given) — depends 8
   Add repo to the add-on store (the owner may need to click if blocked), install, run wizard, low-risk checks.
   Real-light tests are limited to ONE room the owner names (kept outside the repo); never touch other lights.
