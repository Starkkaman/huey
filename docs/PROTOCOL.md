# Huey browser ⇄ server protocol (`/api/ws`, JSON messages)

Every message is `{ "type": "...", ... }`. Client → server messages may carry `id`; the server answers
`{ "type": "result", "id", "ok": true|false, "error"? }`.

## Server → client
- `hello` `{ version, settings, wizardDone }` — first message.
- `snapshot` `{ rooms: Room[], lights: Light[], scenes: Scene[], sources: ColourSource[], sun: "day"|"night", effects: EffectState[] }`
- `lights` `{ lights: LightPatch[] }` — partial updates (id + changed fields), batched ≤ 10/s.
- `effects` `{ effects: EffectState[] }` — whenever a run starts/stops/changes.
- `settings` `{ settings }` — after any change.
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

Notes: the client predicts locally during drags; server state arriving via `lights` wins after 1.5 s of no input on
that light. A light controlled by a running effect leaves the effect when the client sends a direct `set`/`setMany`
for it (server side does the removal).
