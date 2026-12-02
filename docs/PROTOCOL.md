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
- WLED strips (`driver: "wled"`): `caps.maxStops` is 5 on firmware with custom palettes (≥ 0.14), else 3;
  `caps.effects` / `caps.palettes` are the device's `/json/eff` / `/json/pal` names (reserved effect slots left out);
  `caps.white` only when the strip has a white channel or CCT. A segment light is a strip on its own segment; the
  main light is the strip only while the device has one segment (with several it is a brightness-only bulb).
  Until the device has answered, and while it is unreachable, the light has no `maxStops` (a bulb); unreachable
  gives one error `toast` "<name>: WLED is not reachable" per outage. Stops: 1 = solid colour; 2–3 = the
  "* Color Gradient" palette (2 stops get their midpoint as the middle colour); 4–5 = a custom palette, uploaded
  once the stops settle (0.4 s without a newer write) and at most every 1.5 s. Until then every write is previewed
  live with WLED's per-LED API (WLED ≥ 0.10, from `info.ver`): `{"tt":0,"seg":[{"id":S,"i":[…]}]}`, one hex
  colour "RRGGBB" per LED of the segment (stop − start from the state, else `info.leds.count`), runs of 3+ equal
  LEDs as `start, stop, "RRGGBB"`, at most 256 LEDs per post (longer segments: several posts, each naming its
  first LED). The colours interpolate the stops as WLED renders the palette (stops evenly over 0..255, LEDs
  evenly over 0..255, linear RGB), so the preview matches the final look. "i" freezes the segment: the palette
  select sends `frz: false` with `pal` and the still Palette effect (as does a later 1–3 stop or native effect
  write to a segment Huey froze). No flash to black (WLED blends an `fx` change, crossfades over the transition
  time and fills a segment black when "i" first freezes it): previews never send `fx` (a segment not on the
  Palette effect gets `{"tt":0,"seg":[{"id":S,"fx":…,` still params`}]}` in a post before the first "i" post), the
  "i" colours come in the same post as the freeze (several posts: LED 0 first, the rest at once), and the select is
  one post `{"tt":0,"seg":[{"id":S,"col":…,"pal":…,` still params, `"frz":false}],"v":true}` with `fx` only when
  the segment isn't on the Palette effect. `tt` 0 is on every preview and on the select. Previews, uploads and selects to one host are queued in order, so no preview
  lands after the select that follows it. Firmware without "i" previews the first 3 stops in Color Gradient
  between uploads (at most every 1.5 s, the first at once). While a segment is frozen on a preview (or an upload
  is due) the read-back reports the previewed stops, not the frozen solid colour. 4–5 stops on firmware without
  custom palettes are cut to 3 with an info toast "This strip supports up to 3 colours". The custom palette (`palette0.json`) is selected by
  the id `/json/palx` lists for it (pages from the built-ins' end to the last page `m`, ids ≥ the built-in count:
  the one whose stops match ours, else 255, else the lowest; WLED 16 uses 200 + N), looked up when the host
  loads (also after a reconnect) and after every upload, cached per host; 255 (0.14/0.15: 255 − N) when palx lists
  none. The select is posted with `v: true`; a state answering another `pal` is logged as a warning with the host.
  Gradients use the "Palette" effect still: `sx` 0, `c1` 0, `o1`–`o3` off and `ix` (Size) from the effect's
  `/json/fxdata` defaults (112 when unknown), one spread over the strip (older firmware ignores `c1`/`o1`–`o3`).
  `set` colour/white/brightness and `power` go through HA.
  `stops` are read back from the strip (every 5 s while a browser is connected, and after Huey's own writes) and
  arrive as `lights` patches when they differ from the stored ones (only for solid colour, the Color Gradient
  palette or Huey's custom palette; other effects/palettes leave the stored stops alone).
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
  id, 0.1..1, default 0.85; see Engine notes), `wizardDone`, `stripStops` (1..5),
  `palettes` (`{ name, colours: "#rrggbb"[] }[]`), `sources` (map entity id → `{ name?, pinned?, hidden?, player? }`,
  merged per key, `null` removes; see Engine notes), `effectMaxHours` (0..48, default 6, 0 = never). `wizardDone {}` sets `settings.wizardDone`; both answer with a
  `settings` broadcast.
- Rate limits: one command in flight per light, coalesced to the latest wanted state, min interval per light =
  `rateLimits.lights[id]` ?? `rateLimits.drivers[driver]` ?? driver default (400 ms). Commands without a transition
  get one of about the interval. Failed calls become an error `toast` (same text at most once per 5 s).
- In the add-on, HTTP and `/api/ws` only accept the Supervisor ingress proxy (and loopback); others get 403.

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
  transition as long as the gap runs into the next command, which makes some (Zigbee) bulbs stutter.
  Gaps are never shorter than the light's rate-limit interval, and at least: drift / breathe / ocean / rainbow /
  sunset / sunrise 2 s, aurora 3 s, candle / fireplace 1.5 s (with jitter), party 1 s.
- Global cap: engine commands to non-WLED lights pass a gate of at most 8 per second (any 1 s window). Each light
  has at most one waiting command (newer steps replace it) and lights are served round-robin. Direct commands from
  browsers do not pass the gate; everything still goes through the per-light rate limiter.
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
  driven (count = the stored stops, else `settings.stripStops`, else 3, up to `caps.maxStops`). `native` runs only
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
