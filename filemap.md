# filemap

CLAUDE.md — agent rules (short)
README.md — what Huey is, screenshots, install button + steps, requirements, features, privacy, dev, releases (GHCR visibility), licence
LICENSE — MIT
docs/SPEC.md — what Huey is and how it works
docs/PLAN.md — task list and status
docs/design/ — LOCAL ONLY (git-ignored) approved prototype + screenshots of a real house
.gitignore — ignores build output, .dev-data/ and docs/design/
.dockerignore — Docker build context (repo root) filter
package.json — npm workspaces (server, web, test/fake-ha) + root scripts (dev, test, lint, build)
tsconfig.base.json — shared TS options
eslint.config.js — flat config (typescript-eslint)
vitest.config.ts — unit tests: server/test, test/fake-ha/test, web/test
repository.yaml — HA add-on repository manifest
.github/workflows/ci.yml — lint, type-check, unit tests, build, privacy check; UI tests (Playwright); amd64 image build (no push)
.github/workflows/release.yml — on tag v*: amd64 + aarch64 images (QEMU, build-push-action) → ghcr.io/starkkaman/huey-<arch>:<version> + :latest

huey/ — the Supervisor add-on
  config.yaml — add-on manifest (ingress 8099, panel, watchdog /api/health, options/schema, GHCR image)
  build.yaml — base image per arch
  Dockerfile — build context = repo root; stages: build (npm ci + build), deps (server prod deps), runtime (HA base + nodejs); io.hass.* labels
  run.sh — reads /data/options.json, starts node server/dist/index.js
  DOCS.md, CHANGELOG.md, translations/en.yaml — add-on store texts
  icon.png (128x128), logo.png (250x100) — hue ring + cream centre + three pucks (tools/make-icons.mjs)

server/ — Node 22 + TS (ws, yaml)
  src/index.ts — entry: env (HUEY_HA_URL/HUEY_HA_TOKEN or Supervisor), starts the app
  src/app.ts — HTTP static server for web/dist + /api/ws + /api/live; wires HA → Live → Hub and Hub → limiter → drivers
  src/hub.ts — browser protocol: hello/snapshot, batched light patches (≤ 10/s), intents, test blink, toasts
  src/protocol.ts — wire types of docs/PROTOCOL.md (type-only; web may import them)
  src/live.ts — live model: internal model → wire rooms/lights/scenes, diffs → patches, structure changes
  src/limiter.ts — per-light rate limiter (one in flight, coalescing, min interval, auto transition marked autoTransition)
  src/effects.ts — effect run registry (source of truth: runs, lights, params; restore after restart)
  src/engine/ — effects engine (docs/PROTOCOL.md → Engine notes):
    index.ts — scheduler: per-light step timers, native WLED twins, sync, progress/time limits, persist/resume
    builtins.ts — drift + built-in effect definitions (cadence floors, step maths, WLED twins)
    gate.ts — global cap for engine commands (≤ 8/s across non-WLED lights, fair round-robin)
    sources.ts — colour source discovery (generic colour detector, media_player artwork) + palettes, cache
    palette.ts — PNG/JPEG decode (pngjs, jpeg-js), sampling, k-means palette
    sync.ts — sync range/maxSat/cap transforms, colour assignment, smooth interpolation
    colour.ts — rgb/hsv/hsl/kelvin maths, colour parsing, seeded PRNG
    ha-http.ts — HA HTTP base from the websocket URL, authenticated picture fetch
  src/settings.ts — settings defaults, patch validation/merge
  src/ingress.ts — production guard: only the Supervisor ingress proxy (+ loopback); websocket upgrade routes (/api/ws, /api/live)
  src/live-feed.ts — live LED feed /api/live (docs/PROTOCOL.md → Live LED feed): one shared WLED upstream per host (/ws live view, /json/live fallback), per-client segment slices ≤ 10/s, keep-alive, off, errors
  src/colour.ts — hs/kelvin → hex helpers
  src/drivers/ — driver interface (types.ts), registry (priority order), built-ins ha-light.ts and group.ts
  src/drivers/user/ — user drivers from $HUEY_DRIVERS (default /config/drivers): index.ts loader/status/reload,
                      yaml-driver.ts (schema, match, caps, actions), template.ts ({{ var }}), vars.ts,
                      js-driver.ts (.mjs import, ctx, timeout), types.ts
  src/drivers/ — driver interface (types.ts), registry (priority order), built-ins ha-light.ts and group.ts,
                 wled.ts (WLED strips: 1–3 stop gradients with tt fades/native effects via the JSON API, read-back of stops)
  src/ha.ts — HA websocket client (auth, reconnect, commands, subscribeEvents/subscribeEntities, callService, registries)
  src/ha-types.ts — HA reply shapes (type-only, shared with web)
  src/model.ts — registries + states → internal rooms, lights, scenes (areas, capabilities, groups, WLED host)
  src/store.ts — JSON store at $HUEY_DATA/huey.json (default /data): settings + strip stops, atomic writes
  src/log.ts — levelled logger (HUEY_LOG_LEVEL)
  test/ — vitest: model + live view, drivers, rate limiter (fake-clock.ts), store/settings/ingress, HA client,
          app.test.ts end to end against the fake HA; user-drivers.test.ts (YAML/JS drivers, loading) and
          user-drivers-app.test.ts (example drivers end to end; temp files under .dev-data/test-tmp)
          app.test.ts end to end against the fake HA; wled.test.ts (WLED driver vs the fake WLED) and
          wled-app.test.ts (WLED strips end to end)
          engine.test.ts (engine on a fake clock: effects, strips, sync, interplay, cap, resume) and
          engine-app.test.ts (artwork sync, native twins, interplay and resume end to end)
          live-feed.test.ts (live LED feed vs the fake WLED: slicing, rate, keep-alive, off, errors, shared upstream,
          /json/live fallback, frame parsing) and live-feed-app.test.ts (/api/live end to end, ingress guard)

web/ — Vite + TS, no framework (base './' for ingress)
  index.html — the app shell: header, selection + options rows, wheel, rooms, sheets (scenes, bulbs, effects, save), ⋯ menu
  src/main.ts — wires the modules, handles server messages, phone vs tab (≥900×560) layout
  src/types.ts — wire types, re-exported from server/src/protocol.ts (type-only)
  src/ws.ts — /api/ws (relative URL), reconnect with backoff + banner, setMany queue (≤30/s), preview mode, send/receive taps, request() with result
  src/state.ts — store: snapshot, light patches (null = field removed), hidden lights, selection, groups, local predictions (server wins after 1.5 s idle), strip stops
  src/colour.ts — colour model (hue/sat, disc kelvin), RGB, OKLab mixing, arc gradient, names
  src/wheel.ts — SVG wheel: hue ring, white disc (kelvin), brightness arc, glow
  src/pucks.ts — pucks (keyboard sliders), labels, strip stop pucks + curve, drags (spin, saturation, stops, arc), tap-out,
                 house dots (taps go to the nearest dot), frame loop that runs only while something moves (kick())
  src/harmony.ts — Same/Free/Complement/Analogous/Triad and sending colours (setMany items)
  src/rooms.ts — room cards (bulb dots, mini LED strips), tablet/desktop room rows (same tappable dots), bulb sheet
  src/rows.ts — selection row (summary, Clear + Undo, I/O paddle), options row (harmonies, Colours N popover)
  src/sheets.ts — bottom sheets / side panels, ⋯ menu, scenes list and save
  src/scene-name.ts — default scene names from the lit colours (hue → word table, warm/cool whites), " 2"/" 3" for duplicates
  src/room-status.ts — room row on-count text ("3 of 5 on", All on/off, Offline)
  src/effects.ts — Effects pop-up: Lights tab (drift, sync, built-ins), Strip tab (native strip effects, palettes)
  src/settings.ts, src/theme.ts — ⋯ menu (theme auto/day/night via sun, glow, light icons, Settings, Run setup again) round-tripped via the server `settings` message; data-mode theming; starts the wizard
  src/settings-sheet.ts — Settings sheet / right-hand panel: appearance, rooms (order, hide), lights (driver, caps, icon, hide, Test), drivers (status, reload), speed (per-driver rate limits), setup, about
  src/settings-common.ts — shared by settings and wizard: settings patch, fixture icon keys + picker, hide lights, caps text, hello version/drivers
  src/wizard.ts — first-run setup wizard (Welcome, Your lights, Fixtures, Try it, Done); step kept in sessionStorage; sends wizardDone
  src/wizard-tour.ts — wizard step 4: coach marks on the real wheel, preview mode (nothing sent unless "Use my real lights")
  src/icons.ts, src/dom.ts — SVG icons and fixture icons; DOM helpers, toasts, long press
  src/app.css — styles and day/night tokens
  public/fonts/ — Jost + IBM Plex Mono woff2 with OFL licence files (bundled, no CDN)
  vite.config.ts — dev proxy /api → server
  test/ — vitest (pure web modules): scene-name.test.ts, room-status.test.ts

test/fake-ha/ — fake Home Assistant for dev and tests
  src/fixture.ts — invented "Demo House" (areas, devices, entities, config entries, states, scenes, sun;
                   opt-in ESPHome "Demo Pixels" strip)
  src/server.ts — fake HA websocket (auth, get_states, subscribe_events, call_service incl. scene.create,
                  recorded mqtt.publish / esphome.demo_pixels_* calls, registries; failService and dropClients hooks for tests)
  src/wled.ts — fake WLED JSON API (/json/state, /json/info, /json/eff, /json/pal)
                  registries; failService hook for tests)
  src/wled.ts — fake WLED JSON API (/json/state, /json/info, /json/eff, /json/pal, /json/fxdata; options: firmware
                version, segments, palette list, white, `gradient` start (3 colours in Color Gradient; used by
                main.ts); `leds` per segment; a segment can be frozen (`frz`, cleared by frz: false); `tts` = each
                post's tt; `render(seg)` = the LEDs a segment shows; `down` = unreachable; live view: `pixels()`
                (brightness applied, animated fx move), /json/live, /ws with state pushes and 'L' frames after
                {"lv":true}, `wsMode` live/state/off, `maxLiveLeds` downsampling)
  fixture.ts/server.ts option `sources`: a palette sensor + a media player with artwork
                (HTTP /api/media_player_proxy/<id> with the token, setPicture, media_play/pause services)
  src/picture.ts — test artwork (colour bands as PNG/JPEG) served by the fake HA's media player proxy
  src/main.ts — standalone runner for npm run dev (FAKE_HA_SOURCES=1 adds the colour sources)
  test/ — vitest: scenes, events, fake WLED

test/ui/ — Playwright UI tests vs the dev stack (run: pw-node --test test/ui/ui.test.mjs)
  stack.mjs — starts fake HA + server + Vite on spare ports (ready when Vite and the server's HA link are up) (node test/ui/stack.mjs keeps it up); exposes ports, data dir, token; TIMEOUT (HUEY_UI_TIMEOUT) and slowDown (HUEY_UI_SLOW=1: 4x CPU throttle)
  ui.test.mjs — rooms, selection/Undo, no-shift, desktop row dots, ring spin (fake-HA hues + setMany), strip stops (stored / not supported yet),
                Strip tab, OKLab arc hull, a11y/layout, fast drag vs rate limit, settings round-trip + hidden lights, effect params,
                every effect button starts without an error; audit fixes A1–A15 (group dedupe, offline paddle + banner, nearest
                house dot, white-only drag, keyboard sliders, idle loop, 360 px rows, tour vs ring, hint, reduced motion, copy); B1 room row on-counts (live), B2 colour scene names (+ duplicates)
  wizard.test.mjs — setup wizard (skip, hide lights, icons, preview sends nothing, Done, tour vs an open sheet at 1440/1024/390) and Settings (Test toast, room order), a11y/layout

tools/dev.mjs — npm run dev: fake HA + server (tsx watch) + Vite
tools/privacy-check.sh — denylist + generic pattern scan of tree and git history
tools/make-icons.mjs — draws huey/icon.png and huey/logo.png in Chromium (pw-node / Playwright)
tools/screenshots.mjs — starts the dev stack (Demo House) and captures docs/screenshots/*.png (≤ 300 KB each)
docs/PROTOCOL.md — browser⇄server websocket messages (contract for server/ and web/)
docs/CONTRIBUTING.md — dev setup with the fake HA, tests, UI tests, screenshots, privacy check
docs/screenshots/ — README screenshots of the Demo House: phone, kiosk, desktop, wizard, effects
docs/DRIVERS.md — user drivers: folder, YAML reference, templating, JS drivers, testing, troubleshooting
examples/drivers/ — example user drivers (esphome-pixels.yaml, mqtt-pixels.yaml, hyperion-or-custom.mjs) + README
