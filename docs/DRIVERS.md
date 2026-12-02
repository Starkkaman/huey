# Huey drivers

A **driver** decides how Huey talks to a light. It claims lights (`match`), says what the colour wheel may offer
for them (`caps`: colour, white, brightness, gradient stops, effects) and turns Huey's commands into calls
(`apply`). Built-in drivers cover most lights:

- `ha-light`: any `light.*` entity through `light.turn_on` / `light.turn_off` (the catch-all);
- `group`: light groups (whole-group commands to the group, per-member colours to each member);
- `wled`: WLED strips with gradients and native effects.

**User drivers** add lights the built-ins can't drive well, typically addressable LED strips that take
gradients through a custom service, MQTT or their own HTTP API. There are two kinds:

1. **YAML drivers** (`*.yaml`, `*.yml`): no code. Match rules, capabilities and one templated service call per
   action.
2. **JS drivers** (`*.mjs`): a small JavaScript module, for anything YAML can't express.

Examples live in [`examples/drivers/`](../examples/drivers/).

## Where the drivers folder is

Huey reads drivers from the `drivers` folder in **the add-on's config folder**. The add-on maps that folder
with `addon_config: rw` (see `huey/config.yaml`). Following the Supervisor add-on docs ("Add-on configuration",
`map`), that folder is mounted at `/config` inside the add-on container and lives on the host at
`/addon_configs/<repository id>_huey/` (`local_huey` for a locally installed copy). So:

| Seen from | Path |
|-----------|------|
| Inside the add-on (what Huey reads) | `/config/drivers/` (override with the `HUEY_DRIVERS` environment variable) |
| Samba share add-on | the `addon_configs` share → `<id>_huey/drivers/` |
| File editor add-on | turn off "Enforce basepath" in its options, then browse to `/addon_configs/<id>_huey/drivers/` |
| Studio Code Server add-on | `/addon_configs/<id>_huey/drivers/` |

Create the `drivers` folder if it isn't there. Files whose names don't end in `.yaml`, `.yml` or `.mjs` are
ignored (handy for notes or disabled drivers: rename `pixels.yaml` to `pixels.yaml.off`).

## Loading, order and reloading

- Drivers load when the add-on starts, and again on **Reload drivers** (Settings → Drivers; the web app sends
  `driversReload`, see [PROTOCOL.md](PROTOCOL.md)). Restarting the add-on also reloads them.
- **User drivers are matched before the built-ins.** Among user drivers the first match wins, in filename order
  (plain byte order: `10-strip.yaml` before `20-other.yaml`, upper case before lower case). A light no user
  driver claims goes to the built-ins as usual.
- Every driver is isolated: a file that fails to load, or a driver whose `match`, `caps` or `apply` throws, does
  not affect the others. A `match` that fails counts as "no match", so the light falls back to the next driver.
- Each file gets a line in the **driver status list** (Settings → Drivers): `id`, `file`, `ok`, `error` and the
  `lights` the driver owns now. `ok: false` means the file did not load; `error` on a loaded driver is the last
  runtime error. Errors also show up as a toast.
- Every `id` must be unique and must not be a built-in id (`ha-light`, `group`, `wled`).
- Rate limits apply as for any driver: one command in flight per light, at most one per `min_interval_ms`
  (Settings → Rate limits can override it per driver id or per light).

## YAML drivers

```yaml
id: esphome-pixels                 # required: lowercase letters, digits, - or _
name: ESPHome pixel strip          # optional, shown in Settings
match:                             # required, any of (a light matches if ANY rule matches)
  entities: [light.demo_pixels]    #   entity ids, globs allowed: light.*_pixels
  integration: esphome             #   entity registry platform (integration domain)
  name: "*pixel*"                  #   glob on the light's name as Huey shows it
kind: strip                        # optional: bulb | strip | onoff
caps: { colour: true, white: false, brightness: true, max_stops: 3, effects: [Rainbow, Twinkle] }
min_interval_ms: 150               # optional, 50..10000, default 400
actions:
  set_colour:   { service: light.turn_on, data: { entity_id: "{{ entity_id }}", hs_color: ["{{ h }}", "{{ s100 }}"], brightness_pct: "{{ b100 }}", transition: "{{ transition }}" } }
  set_white:    { service: light.turn_on, data: { entity_id: "{{ entity_id }}", color_temp_kelvin: "{{ kelvin }}" } }
  set_gradient: { service: esphome.demo_pixels_set_gradient, data: { colors: "{{ stops_hex }}" } }
  effect:       { service: light.turn_on, data: { entity_id: "{{ entity_id }}", effect: "{{ effect }}" } }
  turn_off:     { service: light.turn_off, data: { entity_id: "{{ entity_id }}" } }
```

Unknown keys are errors (with a hint for common slips such as `set_color` or `capabilities`), and the error
message lists every problem in the file at once.

### match

Any of `entities`, `integration`, `name`; each takes one text or a list. Globs use `*` (anything) and `?` (one
character) and ignore case. `integration` compares with the entity registry `platform` (for example `esphome`,
`mqtt`, `hue`). Be specific: `integration: mqtt` alone claims every MQTT light.

### kind and caps

- `kind: strip` makes the light a strip with gradient stops; it needs a `set_gradient` action. `caps.max_stops`
  (1..3) sets how many stops the wheel offers (default 3; 4–5 from older files count as 3). Giving `max_stops` without `kind` also means strip.
- `kind: onoff` turns off colour, white and brightness on the wheel.
- `kind: bulb` (the default) is a normal light.
- `caps.colour`, `caps.white`, `caps.brightness`: true/false. Anything you leave out comes from what Home
  Assistant reports for the light (its supported colour modes). Kelvin limits always come from Home Assistant.
- `caps.effects`: native effect names the wheel's Effects list offers; needs an `effect` action.

### actions

Each action is one call or a list of calls (run in order). Which action runs for a command:

| Command | Action | If the action is missing |
|---------|--------|--------------------------|
| off | `turn_off` | `light.turn_off` on the entity |
| native effect | `effect` | error |
| gradient (strips) | `set_gradient` | (strips must define it) |
| colour | `set_colour` | `light.turn_on` with `hs_color` / `brightness_pct` / `transition` |
| white | `set_white` | `light.turn_on` with `color_temp_kelvin` |
| brightness only | `set_brightness` | `light.turn_on` with `brightness_pct` |
| just "on" | `turn_on` | `light.turn_on` |

A gradient command can also carry a colour (the first stop) and brightness; `set_gradient` wins and gets all of
them as variables.

A call is either a Home Assistant service call or an MQTT publish:

```yaml
set_colour:
  service: light.turn_on              # domain.service (may contain variables, e.g. esphome.{{ object_id }}_set)
  data: { entity_id: "{{ entity_id }}", hs_color: ["{{ h }}", "{{ s100 }}"] }
  target: { entity_id: "{{ entity_id }}" }   # optional
set_gradient:
  mqtt:                               # → mqtt.publish (needs the MQTT integration in HA)
    topic: "pixels/{{ object_id }}/set"
    payload: { state: "ON", gradient: "{{ stops_rgb }}" }   # mappings/lists are sent as JSON text
    retain: false                     # optional
    qos: 0                            # optional: 0, 1 or 2
```

### Variables

| Variable | Value | Example |
|----------|-------|---------|
| `entity_id` | the light's entity id | `light.demo_pixels` |
| `object_id` | entity id without the domain | `demo_pixels` |
| `h` | hue 0..360 | `200` |
| `s` / `s100` | saturation 0..1 / 0..100 | `0.5` / `50` |
| `b` / `b100` / `b255` | brightness 0..1 / 0..100 / 0..255 | `0.42` / `42` / `107` |
| `rgb` / `hex` | the colour at full value as `[r, g, b]` / `"#rrggbb"` | `[128, 191, 255]` |
| `kelvin` | colour temperature | `2700` |
| `transition` | seconds | `0.4` |
| `stops` | gradient stops as `[{h, s}]` (s 0..1) | `[{h: 0, s: 1}, {h: 240, s: 1}]` |
| `stops_rgb` | stops as `[[r, g, b]]` | `[[255, 0, 0], [0, 0, 255]]` |
| `stops_rgb_json` | the same as JSON text | `"[[255,0,0],[0,0,255]]"` |
| `stops_hex` | stops as `["#rrggbb"]` | `["#ff0000", "#0000ff"]` |
| `effect`, `speed`, `intensity` | native effect name and its parameters, as the effect sends them | `Rainbow`, `128` |

A variable only has a value when the command carries it: `set_white` has no `h`, a colour command without
brightness has no `b`.

### Templating rules

- `{{ name }}` inserts a variable. Only plain names from the table are allowed: no expressions, filters or
  code. Unknown names are reported when the file loads.
- A value that is **exactly one** `{{ x }}` (spaces around it are fine) keeps x's type: `"{{ h }}"` is the
  number `200`, `"{{ stops_rgb }}"` is a list.
- Anything else is text: `"pixels/{{ object_id }}/set"`, `"{{ h }},{{ s100 }}"`. Lists inside text are written
  as JSON.
- A whole-value variable without a value is **left out**: `transition: "{{ transition }}"` disappears when the
  command has no transition (inside a list it becomes `null`; inside text it is empty).
- Only values are templated, never keys.

## Example: ESPHome pixel strip

[`examples/drivers/esphome-pixels.yaml`](../examples/drivers/esphome-pixels.yaml) drives an ESPHome
addressable strip: solid colours and effects through `light.turn_on`, gradients through an ESPHome API action.
On the ESPHome side, add a `set_gradient` action that stores the colours and an `addressable_lambda` effect
that paints them (adjust the board, pin, chipset and LED count):

```yaml
esphome:
  name: demo-pixels                  # → HA service esphome.demo_pixels_set_gradient

esp32:
  board: esp32dev

globals:
  - id: gradient_colors
    type: std::vector<Color>
    restore_value: no

api:
  actions:
    - action: set_gradient
      variables:
        colors: string[]             # ["#ff0000", "#0000ff", …] from {{ stops_hex }}
      then:
        - lambda: |-
            id(gradient_colors).clear();
            for (auto &hex : colors) {
              uint32_t v = strtoul(hex.c_str() + 1, nullptr, 16);
              id(gradient_colors).push_back(Color((v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF));
            }
        - light.turn_on:
            id: demo_pixels
            effect: Gradient

light:
  - platform: esp32_rmt_led_strip
    id: demo_pixels
    name: Demo Pixels
    pin: GPIO16
    num_leds: 60
    rgb_order: GRB
    chipset: WS2812
    effects:
      - addressable_rainbow:
          name: Rainbow
      - addressable_twinkle:
          name: Twinkle
      - addressable_lambda:
          name: Gradient
          update_interval: 100ms
          lambda: |-
            auto &c = id(gradient_colors);
            if (c.empty()) return;
            const int n = it.size();
            for (int i = 0; i < n; i++) {
              if (c.size() == 1 || n == 1) { it[i] = c[0]; continue; }
              float pos = (float) i / (n - 1) * (c.size() - 1);
              int a = (int) pos;
              if (a >= (int) c.size() - 1) { it[i] = c.back(); continue; }
              it[i] = c[a].gradient(c[a + 1], (uint8_t) ((pos - a) * 255));
            }
```

ESPHome API actions take flat lists only (`string[]`, `int[]`, …), which is why the example sends
`stops_hex`. The driver's `set_colour` sends `effect: None` so a solid colour replaces the gradient.

## Example: MQTT pixel controller

[`examples/drivers/mqtt-pixels.yaml`](../examples/drivers/mqtt-pixels.yaml) publishes JSON commands such as
`{"state":"ON","rgb":[255,0,0],"brightness":128}` and `{"state":"ON","gradient":[[255,0,0],[0,0,255]]}` to
`pixels/<object_id>/set`. Change the payload keys to what your controller understands; Huey only fills in the
values.

## JS drivers

> **JS drivers run inside Huey with the add-on's permissions.** They can call any Home Assistant service Huey
> can, reach the network and read the add-on's files. Only install JS drivers you wrote or have read.

A JS driver is an ES module (`*.mjs`) whose default export is the driver:

```js
export default {
  id: 'ambient-rest',                 // required, unique
  name: 'Ambient light (REST)',       // optional
  minIntervalMs: 100,                 // optional, 50..10000, default 400
  match(light, ctx) { return light.id === 'light.tv_ambient'; },            // required, synchronous
  caps(light, ctx) { return { colour: true, white: false, brightness: true }; }, // optional, synchronous
  async apply(cmd, ctx) { /* send cmd to the device */ },                    // required
};
```

- `light` (a copy): `id`, `name`, `platform`, `areaId`, `roomId`, `deviceId`, `configEntryId`, `kind`
  (`bulb`/`group`/`onoff`), `available`, `on`, `brightness` (0..255 or null), `hs` (`[0..360, 0..100]` or
  null), `kelvin`, `colorMode`, `capabilities` (`color`, `colorTemp`, `brightness`, `minKelvin`, `maxKelvin`),
  `supportedFeatures`, `members` (groups).
- `caps()` returns `{ colour, white, brightness, maxStops?, effects?, palettes? }`; `maxStops` (1..3; larger values count as 3) makes the
  light a strip. Without `caps`, Home Assistant's capabilities are used.
- `cmd` (a copy): `lightId`, and any of `on` (false = turn off), `hs` (`[hue 0..360, saturation 0..1]`),
  `kelvin`, `brightness` (0..1), `stops` (`[[h, s], …]`), `transition` (seconds), `effect`, `speed`,
  `intensity`. Fields that are missing should be left as they are.
- `ctx`:
  - `callService(domain, service, data?, target?)`: a Home Assistant service call (returns a Promise);
  - `fetch`: the standard `fetch`;
  - `log.debug/info/warn/error(...)`: the add-on log, prefixed with the driver id;
  - `settings`: Huey's settings (read-only copy);
  - `state(entityId)`: the current Home Assistant state of any entity (`{ entity_id, state, attributes, … }`);
  - `light(entityId)`: Huey's view of another light (same shape as `light`).

Rules:

- `match` and `caps` must return right away (no Promise). They run whenever the light list is rebuilt.
- `apply` may take up to **5 seconds**; after that it fails with "apply() timed out after 5 s". Throw an
  `Error` to report a problem: it becomes a toast and the driver's `error` in the status list.
- Huey catches every error per call, but it cannot stop a loop that never ends: that would freeze Huey.
- On reload the `.mjs` file is imported again (fresh copy). Files it imports itself are not reloaded until the
  add-on restarts.
- Only Node's built-in modules are available (no `npm install` in the add-on).

See [`examples/drivers/hyperion-or-custom.mjs`](../examples/drivers/hyperion-or-custom.mjs) for a driver that
calls a REST endpoint with `ctx.fetch`.

## Testing a driver

1. Copy the driver into the drivers folder and press **Reload drivers** (Settings → Drivers).
2. Check the status list: the driver shows `ok` and the lights it owns. If a light you expected is missing,
   the match rules don't fit it, or an earlier file (by name) claimed it first.
3. In Settings → Lights, the light now shows your driver id and its capabilities (a strip shows its stop
   count). Press **Test**: Huey turns the light on at full brightness for a moment and then restores it. That
   runs your `set_brightness` (or `turn_on`) action and then `set_colour` / `set_white` / `turn_off`.
4. Back on the wheel, pick a colour, drag the white disc, and for strips change the stops: each of these runs
   `set_colour`, `set_white` and `set_gradient`. Native effects (`caps.effects`) run `effect` once the effects
   engine sends them (it is not wired up yet in this version).

## Troubleshooting

- **The status list shows `ok: false`.** The `error` text says what's wrong, with the key path for YAML
  (`actions.set_colour.data.x: unknown variable "hue"`) and the line for YAML syntax errors. Fix the file and
  reload.
- **The driver loaded but owns no lights.** Check `match`: entity ids and names are globs over the whole text
  (`*pixel*`, not `pixel`), `integration` is the registry platform. An earlier file may claim the light first.
- **Commands fail.** Each failure shows a toast with the light's name and the Home Assistant error (for example
  `Service esphome.demo_pixels_set_gradient not found`: check the ESPHome device name and action). The status
  list keeps the last runtime error per driver.
- **Logs.** Open the add-on's Log tab. Set the add-on option `log_level: debug` for more detail; JS drivers'
  `ctx.log` lines are prefixed with their id.
- **Too slow or too fast.** Raise or lower `min_interval_ms` / `minIntervalMs`, or set a rate limit per light
  in Settings.
