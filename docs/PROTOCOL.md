# Huey browser ⇄ server protocol (`/api/ws`, JSON messages)

Every message is `{ "type": "...", ... }`. Client → server messages may carry `id`; the server answers
`{ "type": "result", "id", "ok": true|false, "error"? }`.

## Server → client
- `hello` `{ version, settings, wizardDone, drivers: DriverStatus[] }` — first message.
- `snapshot` `{ rooms: Room[], lights: Light[], scenes: Scene[], sources: ColourSource[], sun: "day"|"night", effects: EffectState[] }`
- `lights` `{ lights: LightPatch[] }` — partial updates (id + changed fields), batched ≤ 10/s.
- `effects` `{ effects: EffectState[] }` — whenever a run starts/stops/changes.
- `settings` `{ settings, drivers: DriverStatus[] }` — after any change (also after `driversReload` and when a user
  driver records a new error).
- `toast` `{ text, kind: "info"|"error" }` — e.g. a driver error.
- `ha` `{ connected }` — the Home Assistant link: sent after the snapshot on connect and whenever it drops or comes
  back. While it's down the client shows one banner ("Can't reach Home Assistant — retrying") instead of a toast per
  light; failed calls while HA is down make no toast.

```ts
type Room = { id: string; name: string; order: number; hidden: boolean; lightIds: string[] };
type Light = {
  id: string;                 // HA entity_id
  name: string; roomId: string; driver: string;           // "ha-light" | "wled" | "group" | user driver id
  kind: "bulb" | "strip" | "onoff";                         // strip = supports stops
  icon: string;                                             // fixture icon key
  available: boolean; on: boolean;
  brightness: number;                                       // 0..1
  mode: "colour" | "white" | "onoff";
  hs?: [number, number];                                    // hue 0..360, sat 0..1
  kelvin?: number; minKelvin?: number; maxKelvin?: number;
  caps: { colour: boolean; white: boolean; brightness: boolean; maxStops?: number; effects?: string[]; palettes?: string[] };
  stops?: [number, number][];                               // strips: N hs stops (1..maxStops)
  members?: string[];                                       // groups
};
type Scene = { id: string; name: string; colours: string[] };
type ColourSource = { id: string; name: string; kind: "sensor" | "artwork"; entityId: string };
type EffectState = { runId: string; effect: string; lightIds: string[]; params: Record<string, number|string|boolean>; native?: boolean };
// One user driver file (docs/DRIVERS.md), in filename order. ok = loaded; error = load error or last runtime error.
type DriverStatus = { id: string; file: string; ok: boolean; error?: string; lights: string[] };
```

## Client → server
- `select` is client-only (never sent).
- `set` `{ lightIds, hs?, kelvin?, brightness?, transition? }` — absolute values per call. For a spin or harmony the
  client sends `setMany` instead.
- `setMany` `{ items: { lightId, hs?, kelvin?, brightness?, stops? }[], transition? }` — one message per drag frame
  at most 30/s; the server coalesces per light and rate-limits.
- `power` `{ lightIds, on }`
- `stops` `{ lightId, stops: [h,s][] }` — strip gradient (length = N).
- `effectStart` `{ effect, lightIds, params }` · `effectStop` `{ runId }` · `effectParams` `{ runId, params }`
- `scene` `{ sceneId }` · `sceneSave` `{ name, lightIds? }`
- `settings` `{ patch }` · `wizardDone` `{}`
- `test` `{ lightId }` — blink once (driver test).
- `driversReload` `{}` — reload the user drivers folder; answered after the reload, followed by a `settings`
  broadcast with the new `drivers` list.

Notes: the client predicts locally during drags; server state arriving via `lights` wins after 1.5 s of no input on
that light. A light controlled by a running effect leaves the effect when the client sends a direct `set`/`setMany`
for it (server side does the removal).

## Server notes
How the server (task 2) implements this contract. Wire types live in `server/src/protocol.ts` (type-only; the web
app may `import type` them).
- `result` for `effectStart` also carries `runId`. `ping` (with `id`) gets a plain `result`.
- `lights` patches: a field that went away (e.g. `hs` after the light switched to white) is sent as `null`.
- A fresh `snapshot` can arrive at any time (lights added or removed, rooms or scenes changed, day ⇄ night, room
  order or hidden rooms changed in settings). Clients replace their whole state with it.
- Off lights keep their last known `brightness`, `mode`, `hs`/`kelvin` with `on: false`. `hs` is sent in colour mode,
  `kelvin` in white mode (HA `color_mode: color_temp`); brightness-only lights are `mode: "white"` without kelvin.
- `kind: "strip"` only when the light's driver declares `caps.maxStops`; on/off-only lights are `kind: "onoff"`,
  `mode: "onoff"`, `brightness: 1`.
- WLED strips (`driver: "wled"`): `caps.maxStops` is 3 on every firmware (since 0.1.6; longer stop lists are cut
  to their first 3); `caps.effects` / `caps.palettes` are the device's `/json/eff` / `/json/pal` names
  (reserved effect slots left out); `caps.white` only when the strip has a white channel or CCT. A segment light is
  a strip on its own segment; the main light is the strip only while the device has one segment (with several it
  is a brightness-only bulb). Until the device has answered, and while it is unreachable, the light has no
  `maxStops` (a bulb); unreachable gives one error `toast` "<name>: WLED is not reachable" per outage.
  Stops: 1 = solid colour `{"seg":[{"id":S,"col":[c],"pal":0,"fx":0,"frz":false}]}`; 2–3 = the "* Color Gradient"
  palette (2 stops get their midpoint as the middle colour) on the still Palette effect, with `"frz":false`.
  Transitions (since 0.1.6): a command that asks for one (engine steps: `transition` = ratio × gap, see Engine
  notes; a `set`/`setMany` with `transition`) carries WLED's one-call transition `"tt"` = round(seconds × 10)
  (units of 100 ms, at most 65535), so the strip crossfades like HA's bulbs; a command without one (direct drags
  and picks: the rate limiter's filled-in transition, marked `autoTransition`) sends no `tt` (WLED's own default).
  The per-light rate limit (WLED 100 ms) applies; all state writes to one host are queued in call order.
  Frozen segments: every 1–3 stop, solid colour or native effect write carries `"frz":false` in the same segment
  object (a segment frozen by Huey 0.1.5's per-LED 4–5 stop painting or by someone else recovers by itself), plus
  `"tt":0` instead of the command's `tt` while the segment reads back frozen (`/json/state` at load and every
  read-back): no effect blend from the frozen frame. A frozen segment ignores `fx`/`pal`/`col` until it is
  unfrozen. `set` colour/white/brightness and `power` go through HA (with HA's `transition`) and work on a frozen
  segment. 4–5 stop gradients were removed in 0.1.6 (per-LED "i" frames could not use WLED transitions, so they
  jumped during effects and could flicker): there is no per-LED path, no palette upload and no repaint after a
  WLED restart. Stored 4–5 stop gradients (and `stripStops` 4–5) load as their first 3.
  Gradients use the "Palette" effect still: `sx` 0, `c1` 0, `o1`–`o3` off and `ix` (Size) from the effect's
  `/json/fxdata` defaults (112 when unknown), one spread over the strip (older firmware ignores `c1`/`o1`–`o3`).
  `stops` are read back from the strip (every 5 s while a browser is connected, and after Huey's own writes) and
  arrive as `lights` patches when they differ from the stored ones: a frozen segment reports the stops stored for
  the light (none stored, i.e. frozen by someone else: its first colour as one stop, nothing when that is black);
  solid colour and the Color Gradient palette report their colours; other effects/palettes (also a custom palette
  an older Huey uploaded) leave the stored stops alone.
  Stop count rule: the read-back reports the strip's real number of distinct stops (a solid strip is 1 stop; Color
  Gradient is 3, or 2 when the middle colour is the midpoint); a strip with no stops known yet (none stored, none
  read back) shows 3 in the UI. The dev/UI fake WLED starts on 3 colours in Color Gradient.
- `icon` is `settings.lightIcons[id]` or a guess from the name: lamp, floor, ceiling, sconce, bedside, spot, strip,
  bulb. Hidden lights are still in the snapshot; clients filter with `settings.hiddenLights`.
- `Scene.colours` are computed when a snapshot is built (not patched live). `sources`: see Engine notes; a change of
  the source list comes as a fresh `snapshot`.
- `set` needs at least one of `hs` / `kelvin` / `brightness`; `hs` wins over `kelvin`. Any unknown light id rejects
  the whole message (`ok: false`, nothing sent). Values are clamped (sat 0..1, brightness 0..1, kelvin to the
  light's range).
- `stops` on a light that is not a strip is stored and answered `ok: false`,
  `error: "stored; gradients are not supported yet for this light"`. Stops in `setMany` items are stored the same way.
- Leaving effect runs: `set`, `setMany`, `stops`, `power` with `on: false`, and `scene` (for the scene's lights) take
  the lights out of their runs; `effectStart` moves lights out of any other run. A run left without lights stops.
  The engine animates the runs (Engine notes).
- `test`: on at full brightness (transition 0) for 0.4 s, then the previous state is restored; the `result` comes
  after the restore is queued.
- `sceneSave`: `scene.create` with `scene_id` = slug of the name and `snapshot_entities` = `lightIds` (default: all
  lights except groups).
- `settings` `{ patch }`: scalars and lists replace; maps (`lightIcons`, `stripStops`, `rateLimits.drivers`,
  `rateLimits.lights`) merge per key and a `null` value removes a key. Unknown keys or bad values → `ok: false`,
  nothing changes. Settings shape: `theme`, `glow`, `icons`, `lightIcons`, `hiddenLights`, `roomOrder`,
  `hiddenRooms`, `rateLimits { drivers, lights }` (ms, clamped 50..10000) + `rateLimits.transitionRatio` (per driver
  id, 0.1..1, default 0.85; see Engine notes), `wizardDone`, `stripStops` (1..3),
  `palettes` (`{ name, colours: "#rrggbb"[] }[]`), `sources` (map entity id → `{ name?, pinned?, hidden?, player? }`,
  merged per key, `null` removes; see Engine notes), `effectMaxHours` (0..48, default 6, 0 = never). `wizardDone {}` sets `settings.wizardDone`; both answer with a
  `settings` broadcast.
- Rate limits: one command in flight per light, coalesced to the latest wanted state, min interval per light =
  `rateLimits.lights[id]` ?? `rateLimits.drivers[driver]` ?? driver default (400 ms). Commands without a transition
  get one of about the interval. Failed calls become one error `toast` per burst (failures within 250 ms): "<name> didn't respond (<error>). Check
  it's powered and online in Home Assistant." or "N lights didn't respond: <names>. Check they're …" (same text at
  most once per 5 s).
- One command per entity and action (`set`, `setMany`, `power`): duplicate items merge; a light group and its members
  never both get one. The group alone when its listed members want the same values; otherwise the members alone (members
  the action left out get the group's values). The client applies the same rule before sending.
- In the add-on, HTTP, `/api/ws` and `/api/live` only accept the Supervisor ingress proxy (and loopback); others get 403
  (websockets: the upgrade is refused).

## Effect params (contract for the engine)
`effectStart { effect, lightIds, params }` — `effect` and its `params`:
- `drift` `{ lapMin: number (1..120), spread: "together"|"staggered" }`
- `sync` `{ sourceId: string, range: "true"|"softened"|"pastel", maxSat: 0..1, cap: 0..1 (brightness cap),
  method: "change"|"interval"|"smooth", everyS: 2..30, transitionS: 0.5..5, pauseWhenPaused: boolean }`
- built-ins `breathe | candle | fireplace | aurora | ocean | sunset | sunrise | party | rainbow`
  `{ speed: 0..1, intensity: 0..1, durationMin?: 1..120 (sunset/sunrise only) }`
- `native` (strips only) `{ fx: string (WLED effect name), speed: 0..255, intensity: 0..255, palette?: string }`
When a bulb effect runs with strips in `lightIds`, the engine runs the strip twin natively
(candle→"Fire 2012", ocean→"Pacifica", aurora→"Aurora", rainbow→"Rainbow", party→"Colorloop", breathe→"Breathe");
fireplace/sunset/sunrise/drift/sync drive strips through `stops`.
`effectParams { runId, params }` merges into the running params.

## Engine notes
How the engine (task 6, `server/src/engine/`) runs the effect contract above.
- Runs live on the server: they keep going with no browser connected, are saved in `huey.json` (`effects`, with
  `startedAt`) and resume after a restart (same `runId`). Runs that are past their time limit, or timed runs that are
  over, are dropped on resume. Start/stop/resume is logged at info level.
- `effectStart` with an unknown `effect` answers `ok: false` (`unknown effect: <name>`). `native` runs carry
  `native: true`. The web app offers only the built-ins and, for strips, the effects/palettes every picked strip
  lists in `caps.effects` / `caps.palettes` (none when the strip lists none).
- Every light in a run steps on its own timer. Each step is sent with `transition` = 0.85 × the gap to the next step
  (per driver: `settings.rateLimits.transitionRatio[driver]`; candle and fireplace: 0.8 × the gap; at least 0.4 s,
  never longer than the gap; party: 0.2–0.8 s hops), aimed at where the effect should be at the end of the gap. A
  transition as long as the gap runs into the next command, which makes some (Zigbee) bulbs stutter. Bulbs get it as
  HA's `transition`; WLED strips (1–3 stops) as `"tt"` = round(transition × 10) in the same `/json/state` post as
  the colours (Server notes), so a drift step on a strip fades over the same time as on the bulbs.
  Gaps are never shorter than the light's rate-limit interval, and at least: drift / breathe / ocean / rainbow /
  sunset / sunrise 2 s, aurora 3 s, candle / fireplace 1.5 s (with jitter), party 1 s.
- Global cap: engine commands to non-WLED lights pass a gate of at most 8 per second (any 1 s window). Each light
  has at most one waiting command (newer steps replace it) and lights are served round-robin. Direct commands from
  browsers do not pass the gate; everything still goes through the per-light rate limiter. WLED strip steps skip the
  gate too (they go straight to the strip's JSON API, not through HA): one post per step per strip, the fade itself
  runs on the strip (`tt`), so they add no frames and do not count against the 8/s HA budget.
- Unavailable lights are skipped (checked again every few seconds); on/off-only lights are left out; white-only lights
  get a colour temperature for the effect's hue; brightness-only lights only get the brightness part.
- Time limit: effects other than `drift` and `sync` stop after `settings.effectMaxHours` (default 6).
- `drift`: hue + 360° × t / lapMin from each light's (or stop's) own colour (pale/white lights drift at saturation
  ≥ 0.35). Gap = max(lap / 360, 2 s, interval), so one step is at most a degree on slow laps. `staggered` lags each
  room by 1/N of a lap (with a single room: each light). Brightness is left alone.
- Built-ins (`speed` → cadence, `intensity` → amplitude, both default 0.5): breathe alternates the light's brightness
  and a lower one (half a breath per step, same colour); candle 24–34° warm hues with brightness flicker; fireplace
  8–28° with deeper flicker and a per-bulb swell; aurora greens/teals/violets (120–290°); ocean blues/teals
  (180–230°) in a wave across the lights; party hops ≥ 90° per step; rainbow hue walk spread across the lights.
  Lights that are off are turned on (brightness 0.8, or the light's own brightness when on).
- `sunset` (`durationMin`, default 30): from each light's colour and brightness to warm dim (22°, 4 %) with an ease,
  then off exactly at the end; lights that were off are left alone. `sunrise`: 1 % deep warm → warm dim (35 %) →
  near-neutral (38°, low saturation) at 60–100 % (`intensity`). Both put `params.progress` (0..1, steps of 0.01) in
  the run and broadcast `effects` as it moves; the run stops by itself at the end.
- Strips: a strip in a bulb effect runs the WLED twin natively (table above; `sx`/`ix` = speed/intensity × 255)
  when the strip lists that effect; otherwise, and for fireplace / sunset / sunrise / drift / sync, its stops are
  driven (count = the stored stops, else `settings.stripStops`, else 3, up to `caps.maxStops`; at most 3 since
  0.1.6). `native` runs only
  touch WLED strips (`speed`/`intensity` 0..255 as `sx`/`ix`, `palette` by name); other lights in it are ignored.
  `effectParams` re-sends the native effect. A strip leaving a native run (and not joining another) gets its stored
  stops back (or its colour as one stop), queued before the direct command that took it out; when the light is busy
  in the limiter it waits behind the command in flight and coalesces with what follows (a newer `stops` replaces it,
  a newer plain `hs` becomes its first stop).
- Leaving runs (Server notes) also drops the light's queued engine commands, so a direct command is never followed
  by a stale effect step.
- Colour sources (`sources` in the snapshot), found automatically, nothing app-specific:
  `sensor` = any entity except lights/scenes/groups/media players/… whose state holds `#rgb`/`#rrggbb` colours (one
  or several, or a JSON list) or whose attributes named `rgb_color`, `rgb`, `color(s)`, `colour(s)`, `palette`,
  `hex`, `hex_color(s)`, `dominant_color(s)`, `accent_color` hold hex strings (also without `#`), `[r, g, b]`
  lists or `{r, g, b}` (up to 8 colours); `artwork` = any `media_player` with an `entity_picture`. Ids are
  `sensor:<entity id>` / `artwork:<entity id>`. A source stays listed while its entity exists. Settings `sources`
  can rename (`name`), hide (`hidden`), pin (`pinned`: listed first, even when nothing is detected on it) and link a
  `player` (media_player) whose pause holds a sensor sync.
- Artwork: the picture is fetched from HA's HTTP API next to the websocket (add-on: `http://supervisor/core` +
  `Authorization: Bearer SUPERVISOR_TOKEN`; dev: the `HUEY_HA_URL` host over http with `HUEY_HA_TOKEN`), decoded in
  pure JS (PNG, JPEG), sampled down to 48×48 and reduced with k-means to 5 colours, most covering first; cached by
  picture URL (32 entries). A failed picture is retried after 60 s.
- `sync`: each colour goes through the range (HSL: softened = saturation × 0.75, lightness lifted 15 % towards white;
  pastel = × 0.5, lifted 35 %), then saturation ≤ `maxSat`, brightness = `cap` × the colour's value (at least 25 %
  of `cap`). Light i gets colour i (mod N); a strip's stop k gets colour i + k. `change`: sent when the palette or
  the options change, with `transitionS`; `interval`: every `everyS` (when the palette did not change, the colours
  move one light along); `smooth`: each light glides through the palette, one colour per `everyS`, steps ≥ 2 s
  with transition = 0.85 × the gap (as above). `pauseWhenPaused` (default true): nothing is sent while the source's player is
  `paused`. Without a palette (unknown source, no picture yet) the run waits.

## Driver notes
- User drivers (docs/DRIVERS.md) load from `$HUEY_DRIVERS` (default `/config/drivers`, the add-on config folder)
  at start and on `driversReload`; they match before the built-ins, first match wins in filename order, and a
  light's `driver` is the user driver id. `drivers` lists only user drivers (`[]` when there are none).
  `driversReload` without a drivers folder configured (tests only) answers `ok: false`. Load errors and
  `match`/`caps` errors also come as an error `toast` (`Driver <file>: <error>`); `apply` errors come as the
  usual command-failed toast.

## Live LED feed
A separate, read-only websocket for dashboard cards (since 0.2.0): a WLED strip's real LEDs, live.

**Endpoint:** `GET /api/live?entity_id=<light entity id>` (websocket upgrade) on the same server and port as
`/api/ws`. Through ingress it is `/api/hassio_ingress/<token>/api/live?entity_id=light.x`. The same guard as
`/api/ws` applies: in the add-on only the Supervisor ingress proxy (and loopback) may connect; dev mode allows
everyone. Any path ending in `/api/live` is the feed.

**Server → client** (text frames, JSON):
- `{"t":"hello","entity_id":"light.x","n":<LEDs>}` once, as soon as Huey knows the strip's segments. `n` is the
  LED count of the light's segment (`stop − start`; 2D: width × height).
- `{"t":"frame","leds":"RRGGBBRRGGBB…"}`: uppercase hex, 6 chars per LED, the light's own segment LEDs in strip
  order (`start..stop−1`; 2D: row by row). At most 10 frames/s per client, only when the LEDs changed, plus the
  last frame again after 5 s without one (keep-alive). If the segment is resized the frames follow the new length
  (no second `hello`): `leds.length / 6` is always the LED count.
- `{"t":"off"}` when the strip (WLED `on`) or the light's segment is off; repeated every 5 s while it stays off
  (keep-alive). The next change back on sends a frame at once.
- `{"t":"error","code":"unknown_entity"|"not_wled"|"unreachable","msg":"…"}`:
  - `unknown_entity` (no such light, or no `entity_id`) and `not_wled` (a light that is not a WLED device of
    HA's `wled` integration, or a group) are followed by a close (code 1000). Right after Huey starts, an unknown
    id waits up to 10 s for the lights to load from HA before `unknown_entity`.
  - `unreachable`: the WLED device does not answer. The socket stays open; Huey keeps retrying (every 3 s) and
    sends frames again when it is back. Sent once per outage (the keep-alive pauses meanwhile); it can come
    before `hello` when the device is down when the client connects.

**Client → server:** nothing. Closing the socket unsubscribes.

**Which LEDs:** a segment light (`unique_id` `<mac>_<seg>`) shows its segment; the main light (`<mac>`) shows the
only segment, or the whole strip (`0..leds.count`) when the device has several segments.

**Brightness:** frames are the colours WLED itself reports in its live view, with the global brightness and the
segment brightness already applied (WLED scales the live view; Huey does not scale again). The test fake does the
same (`pixels()`: colour × `bri`/255 × segment `bri`/255, black when off).

**Upstream (how Huey reads WLED):** one connection per WLED host, shared by every listener of that host (WLED
allows few websocket clients), open only while at least one client listens and closed 5 s after the last one
leaves. Huey opens WLED's websocket `ws://<host>/ws` and sends `{"lv":true}`; WLED answers with its state + info
JSON (also pushed after every change: on/off, segments) and binary live-view frames: byte 0 `'L'`, byte 1 version
(1 = 1D: RGB triples from byte 2; 2 = 2D: bytes 2–3 width and height, RGB triples from byte 4). Long strips come
downsampled (every n-th LED, n = ⌈LEDs / samples⌉; 2D scaled per axis) and are mapped back onto the segment range.
Fallback: when the websocket fails, or no live-view frame came for 2 s (older firmware, another live-view client
took it), Huey polls `GET /json/live` (`{"leds":["RRGGBB",…],"n":step}`) at 5 Hz, plus `/json/state` once a second
(and `/json/info` once) while the websocket is closed; it tries the websocket / `{"lv":true}` again every 30 s.
Slow clients: when a client's socket still has more than 16 KB unsent, frames are dropped (never queued); the next
change or the keep-alive sends the current frame.

**From an HA dashboard card** (logged in as an admin user, through HA's own websocket connection `hass`):
1. Find the add-on: `hass.callWS({ type: "supervisor/api", endpoint: "/addons/<slug>/info", method: "get" })` →
   `ingress_url` (e.g. `/api/hassio_ingress/<token>/`). `<slug>` is the installed add-on's slug,
   `<repository id>_huey` for this repository (shown in the add-on page's URL).
2. Get an ingress session: `hass.callWS({ type: "supervisor/api", endpoint: "/ingress/session", method: "post" })`
   → `{ session }`; set it as the cookie `ingress_session=<session>; path=/api/hassio_ingress/; SameSite=Strict`
   (plus `Secure` on https). Keep it alive like HA's frontend does: `POST /ingress/validate_session` with
   `{ session }` every minute or so (sessions expire).
3. Open `wss://<origin><ingress_url>api/live?entity_id=light.x` (`ws://` on plain http). The browser sends the
   cookie with the websocket handshake; the Supervisor proxies it to Huey.
