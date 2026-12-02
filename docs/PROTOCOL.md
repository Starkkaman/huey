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
  "* Color Gradient" palette (2 stops get their midpoint as the middle colour); 4–5 = a custom palette, uploaded at
  most every 1.5 s (in between the strip previews the first 3 stops). 4–5 stops on older firmware are cut to 3
  with an info toast "This strip supports up to 3 colours". `set` colour/white/brightness and `power` go through HA.
  `stops` are read back from the strip (every 5 s while a browser is connected, and after Huey's own writes) and
  arrive as `lights` patches when they differ from the stored ones (only for solid colour, the Color Gradient
  palette or Huey's custom palette; other effects/palettes leave the stored stops alone).
- `icon` is `settings.lightIcons[id]` or a guess from the name: lamp, floor, ceiling, sconce, bedside, spot, strip,
  bulb. Hidden lights are still in the snapshot; clients filter with `settings.hiddenLights`.
- `Scene.colours` are computed when a snapshot is built (not patched live). `sources` is `[]` until the engine task.
- `set` needs at least one of `hs` / `kelvin` / `brightness`; `hs` wins over `kelvin`. Any unknown light id rejects
  the whole message (`ok: false`, nothing sent). Values are clamped (sat 0..1, brightness 0..1, kelvin to the
  light's range).
- `stops` on a light that is not a strip is stored and answered `ok: false`,
  `error: "stored; gradients are not supported yet for this light"`. Stops in `setMany` items are stored the same way.
- Leaving effect runs: `set`, `setMany`, `stops`, `power` with `on: false`, and `scene` (for the scene's lights) take
  the lights out of their runs; `effectStart` moves lights out of any other run. A run left without lights stops.
  Effects are kept and broadcast but do not animate yet (engine task).
- `test`: on at full brightness (transition 0) for 0.4 s, then the previous state is restored; the `result` comes
  after the restore is queued.
- `sceneSave`: `scene.create` with `scene_id` = slug of the name and `snapshot_entities` = `lightIds` (default: all
  lights except groups).
- `settings` `{ patch }`: scalars and lists replace; maps (`lightIcons`, `stripStops`, `rateLimits.drivers`,
  `rateLimits.lights`) merge per key and a `null` value removes a key. Unknown keys or bad values → `ok: false`,
  nothing changes. Settings shape: `theme`, `glow`, `icons`, `lightIcons`, `hiddenLights`, `roomOrder`,
  `hiddenRooms`, `rateLimits { drivers, lights }` (ms, clamped 50..10000), `wizardDone`, `stripStops` (1..5),
  `palettes` (`{ name, colours: "#rrggbb"[] }[]`). `wizardDone {}` sets `settings.wizardDone`; both answer with a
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

## Driver notes
- User drivers (docs/DRIVERS.md) load from `$HUEY_DRIVERS` (default `/config/drivers`, the add-on config folder)
  at start and on `driversReload`; they match before the built-ins, first match wins in filename order, and a
  light's `driver` is the user driver id. `drivers` lists only user drivers (`[]` when there are none).
  `driversReload` without a drivers folder configured (tests only) answers `ok: false`. Load errors and
  `match`/`caps` errors also come as an error `toast` (`Driver <file>: <error>`); `apply` errors come as the
  usual command-failed toast.
