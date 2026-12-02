# Huey — spec

Huey is a Home Assistant add-on: a full-screen colour wheel for every light in the house, opened from the HA sidebar
(ingress). Pick rooms or bulbs, drag them round a colour wheel, spread harmonies, give LED strips real gradients, and
run gentle effects. Public, MIT, installable on any Home Assistant OS / Supervised install from one repository URL.

The design is fixed by the approved prototype (round 7), kept locally in `docs/design/` (git-ignored: it shows a real
house; never copy its names or data into the repo). Behaviour and look follow the prototype unless this spec says otherwise.

## Goals
- Same look and feel as the prototype on phone (390 px), tablet / kiosk (1024x768, 961x601) and desktop.
- Works on any HA: discovers lights, areas and LED strips itself; no hard-coded entities, names or addresses.
- First-run setup that walks a new user through choosing lights and using the wheel.
- Effects run in the add-on (server side), keep running when no browser is open, and never flood Zigbee/Wi-Fi bulbs.
- A simple way to add support for lights HA's `light` domain can't drive fully (pixel strips not on WLED, etc.):
  drivers, including no-code YAML drivers.
- No personal data anywhere in the repo, its history, images or test fixtures.

## Non-goals (v1)
- Floor plans, scene editing beyond "save the house as a scene", multi-user permissions, cloud anything,
  Home Assistant Container/Core installs (no Supervisor = no add-on; documented, not supported).

## Stack
- Add-on: Supervisor add-on, `ingress: true`, `panel_icon: mdi:palette`, `homeassistant_api: true`,
  arches aarch64 + amd64 (+ armv7 if the base image allows). Base: official HA add-on base (Alpine) with Node 22.
- Server: Node 22, TypeScript, no framework beyond `ws`. Talks to HA over `ws://supervisor/core/websocket` with
  `SUPERVISOR_TOKEN` (subscribe_entities, call_service, config/area_registry/list, config/entity_registry/list,
  config/device_registry/list, config_entries/get). Serves the built web app and its own websocket at the ingress path.
- Web app: TypeScript + Vite, no UI framework (the prototype is vanilla; port it). Canvas/SVG wheel. Fonts bundled
  (Jost, IBM Plex Mono, SIL OFL; licences in the repo).
- Storage: `/data/huey.json` (settings, selections, colour counts, palettes, wizard done, driver settings).
- User drivers: `/config/drivers` inside the container = the add-on config folder (`addon_config: rw` map; `/addon_configs/<slug>/drivers` from the host side).
- Images: prebuilt multi-arch images on GHCR by GitHub Actions (`image:` in config.yaml) so installs don't compile.

## Architecture
```
Browser (ingress iframe) ⇄ /api/ws (Huey server) ⇄ HA websocket (Supervisor proxy)
Dashboard card ⇄ /api/live (live LED feed, read-only) ⇄ WLED /ws live view or /json/live
                                     ├─ Model: lights, areas, capabilities (from registries + states)
                                     ├─ Drivers: ha-light (default), wled, group, user drivers
                                     ├─ Engine: effects / drift / colour sync scheduler, per-light rate limiter
                                     └─ Store: /data/huey.json
```
- The browser never talks to HA directly; the server relays state (filtered to lights + chosen sensors) and accepts
  intents (`setColours`, `setBrightness`, `power`, `startEffect`, `stopEffect`, `setStripStops`, `saveScene`, …).
- Rate limiting: per light, at most one command in flight; coalesce to the latest wanted state; default minimum
  interval 400 ms for Zigbee/other bulbs, 100 ms for WLED (configurable per driver). Drags preview locally at 60 fps.
- Transitions: use `transition` for drift/effects so bulbs glide between sparse updates.

## Drivers (compatibility layer)
A driver claims entities and declares capabilities. Built-in:
- `ha-light`: any `light.*` — colour (hs/xy/rgb), colour temp, brightness via `light.turn_on`.
- `wled`: lights whose entity belongs to the `wled` integration. Host from the config entry. Gradients: 1–3 stops via
  `POST http://<host>/json/state` `{seg:[{col,pal}]}` (Color Gradient palette); effect steps fade with WLED's `tt`
  (since 0.1.6; 4–5 stop gradients were removed: per-LED painting could not crossfade). Native effects from `/json/eff` + `/json/fxdata`,
  palettes from `/json/pal`; speed/intensity via `sx`/`ix`.
- User drivers, two kinds:
  1. **YAML driver** (no code): `drivers/<name>.yaml` — `match:` (entity ids, integration, or name pattern) +
     `capabilities:` + templated service calls per action (`set_colour`, `set_gradient` with `{{ stops }}`,
     `set_brightness`, `effect`). Example shipped: an ESPHome addressable strip via `light.turn_on` effect + a
     `esphome.*` service, and an MQTT pixel controller via `mqtt.publish`.
  2. **JS driver**: `drivers/<name>.mjs` exporting `{ id, match(entity, ctx), capabilities(entity), async apply(cmd, ctx) }`
     with `ctx.callService`, `ctx.fetch`, `ctx.log`. Loaded at start; errors are isolated and shown in Settings.
- Settings → Lights lists every light with its driver and capabilities, and a "Test" button (blink once).
- `docs/DRIVERS.md` documents both kinds with examples; `examples/drivers/` holds them.

## Features (from the prototype)
- Rooms = HA areas (lights without an area go to "Other"); room cards with bulb dots; strips as mini LED bars.
- Selection is additive by tap; tap room card = whole room; hold = bulb sheet; Clear + tap-outside clear with Undo.
- Two fixed rows at the top: selection row (summary, Clear, I/O paddle) and options row (harmony tiles; strip
  "Colours N" compact picker). Nothing reflows when the selection changes.
- Wheel: hue ring + white disc (colour temperature across the disc, mapped to each light's supported kelvin range);
  pucks; dragging the ring spins the whole selection (incl. strip stops); radial drag = saturation.
- Harmonies: Same, Free, Complement, Analogous, Triad, applied across bulbs and strip stops.
- Brightness arc with an OKLab gradient of the selected colours in selection order.
- Strips: N stops (1–3, 1 = solid) as linked pucks; pill when not selected.
- Effects pop-up: tab Lights (Drift with lap length + spread; Colour sync; built-in Breathe, Candle, Fireplace,
  Aurora, Ocean, Sunset, Sunrise, Party, Rainbow with speed/intensity), tab Strip (native WLED effects with search,
  speed, intensity, palettes) only while a strip is selected; bulb effects map to strip twins.
- **Colour sync**: follow any colour source — a sensor/attribute holding colours, or a
  media_player's artwork (server extracts a 5-colour palette from `entity_picture`). Rooms, colour range (true /
  softened / pastel), max saturation, brightness cap, method (on change / every N s / smooth), interval, fade,
  pause when paused. Presets for known sources are just config, none hard-coded to a person's setup.
- Scenes: list HA scenes (filterable in Settings) + "Save the house as a scene" (`scene.create`, and optionally
  persisted via the scene config API when the user allows it).
- Settings (⋯): Theme (Auto / Day / Night), Glow, Light icons, Fixture icon per light, rooms shown/hidden and order,
  rate limits, drivers, re-run setup, about.
- Day/night: Auto follows `sun.sun` (night after sunset) with `prefers-color-scheme` fallback.

## First-run setup (wizard)
Shown on first open (and from Settings → Run setup again). Steps, each one screen, skippable:
1. Welcome — what Huey does, in two lines.
2. Lights — detected rooms and lights, toggle which to include; strips detected (WLED etc.) shown as strips.
3. Fixtures — optional icon per light (lamp, floor lamp, ceiling, sconce, bedside, spot, strip, bulb), auto-guessed.
4. Try it — an interactive mini-tour on the real wheel with coach marks: tap a room, drag a dot, drag into the white
   centre, drag the ring to spin, pick a harmony, open Effects. Uses a "preview only" mode (nothing sent) unless the
   user flips "Use my real lights".
5. Done — where Settings and drivers live.

## Privacy rules (hard)
- Never commit: real names, entity ids, area names, IPs, hostnames, MACs, tokens, screenshots of a real house,
  session ids, emails. Git author for every commit: `Starkkaman <171887056+Starkkaman@users.noreply.github.com>`.
- Demo/fixture data uses an invented house ("Demo House": Living Room, Kitchen, Bedroom, Studio, Porch).
- `tools/privacy-check.sh` greps the tree and the full git history for a denylist kept OUTSIDE the repo
  (`~/.config/huey-privacy/denylist.txt`) plus generic patterns (private IPv4, emails, `token`, `password`). It must
  pass before every push; a failure stops the push.

## Definition of done (v1)
- Add-on installs from the repo URL on an HA OS box, opens in the sidebar, wizard runs, all lights appear by room.
- Colour, white, brightness, harmonies, strips (gradients 1–3 stops),
  effects and colour sync work on real lights without flooding (verified on a test install).
- Phone, tablet, kiosk and desktop layouts match the prototype screenshots.
- Docs: README (install button, screenshots from the demo house), DOCS.md (add-on tab), DRIVERS.md.
- CI: lint, type-check, unit tests, UI tests against a fake HA, image build; privacy check in CI too.
