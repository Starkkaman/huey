# Huey

A full-screen colour wheel for every light in your home, opened from the Home Assistant sidebar.

## First run

1. Start the add-on and turn on **Show in sidebar** on the add-on's Info tab, then open **Huey** from the sidebar.
2. The setup wizard walks you through five short steps (each one can be skipped):
   - **Welcome.**
   - **Your lights:** the rooms (your Home Assistant areas) and lights Huey found. Untick anything you don't want
     in Huey; Settings can bring it back later. Strips (WLED and driver-backed ones) are marked as strips.
   - **Fixtures:** an optional icon per light (lamp, floor lamp, ceiling, sconce, bedside, spot, strip, bulb).
   - **Try it:** a short tour on the real wheel. It's preview only, nothing is sent to your lights, unless you
     turn on **Use my real lights**.
   - **Done.**
3. Run it again any time from **⋯ → Run setup again**.

## Using the wheel

- **Select:** tap a room card to add the whole room; tap a bulb dot to add one light. Taps add to the selection.
  **Hold** a room card to open its bulbs. **Clear** (or a tap on the empty space round the wheel) deselects, with
  **Undo** for a few seconds.
- **Colour:** drag a puck round the ring for hue; drag it inwards for softer colours; drag it into the white centre
  for white (warm on the left, cool on the right, mapped to each bulb's own range).
- **Spin:** drag the ring itself (away from the pucks) to turn every selected colour together, strip stops included.
- **Harmonies:** with two or more rooms or lights selected, pick **Same**, **Free**, **Complement**, **Analogous**
  or **Triad** to spread colours across them.
- **Brightness:** drag along the arc round the wheel. The arc shows the mix of the selected colours.
- **On / off:** the I/O paddle at the top right switches the selection.
- **Scenes:** the **Scenes** button lists your Home Assistant scenes and can **Save the house as a scene**.
- On a tablet, kiosk or desktop the rooms and scenes sit next to the wheel instead of below it.

## LED strips

Strips show as a mini LED bar on their room card and as linked pucks on the wheel. With a strip selected,
**Colours N** in the options row sets the number of gradient stops (1 = solid). WLED strips do 1–3 stops on any
firmware and 4–5 stops on WLED 0.14 or newer; Huey finds out by itself. A 4–5 colour gradient is painted LED by
LED (the strip shows exactly what you drag, nothing is written to the strip's flash memory), which freezes the
segment in WLED until Huey sets 1–3 colours, a solid colour or an effect again. Brightness and on/off work as
usual. Strips that only Home Assistant's `light` domain knows about act as single-colour lights unless a driver
adds more (see Drivers).

## Effects

**Effects** opens the effects pop-up for the current selection:

- **Lights tab:** **Drift** (colours wander slowly round the wheel; set the lap length and spread), **Colour sync**
  (below) and the built-ins **Breathe**, **Candle**, **Fireplace**, **Aurora**, **Ocean**, **Sunset**, **Sunrise**,
  **Party** and **Rainbow**, each with speed and intensity where it makes sense.
- **Strip tab** (only while a strip is selected): the strip's own WLED effects with search, speed, intensity and
  palettes. Built-in effects use the matching native effect on WLED strips.

Effects run inside the add-on: they keep going when you close the browser and resume after a restart. Bulbs are
stepped slowly with transitions so Zigbee and Wi-Fi networks aren't flooded.

## Colour sync

Rooms can follow a colour source. Huey finds sources by itself: a **media player's artwork** (Huey picks a
five-colour palette from the cover) or a **sensor or attribute holding colours**. In the pop-up choose the source and
rooms, the colour range (true, softened or pastel), maximum saturation, a brightness cap, the method (on change,
every N seconds, or smooth), the fade time, and whether to pause when the player pauses. If the pop-up says there
are no sources, none of your entities expose colours or artwork yet.

## Settings (⋯ → Settings)

- **Appearance:** theme (Auto follows the sun, Day, Night), glow, light icons.
- **Rooms:** order and hide rooms.
- **Lights:** every light with its driver and what it can do; set its icon, hide it, or **Test** it (it blinks once).
- **Drivers:** loaded user drivers and their errors, **Reload drivers**, a link to the drivers guide.
- **Speed:** the minimum time between commands per driver (rate limits).
- **Setup:** run the wizard again. **About:** version and licence.

## Options

- `log_level`: how much the add-on logs (`trace`, `debug`, `info`, `notice`, `warning`, `error`, `fatal`).
  Default `info`.

## Drivers

User drivers add support for lights the built-in drivers can't drive well, such as ESPHome or MQTT pixel strips.
They live in the `drivers` folder of the add-on's config folder: `/addon_configs/<id>_huey/drivers/` when you open it
with the Samba share, File editor or Studio Code Server add-on (`/config/drivers` inside the add-on). Create the
folder if it isn't there, then **⋯ → Settings → Drivers → Reload drivers**. See
[docs/DRIVERS.md](https://github.com/Starkkaman/huey/blob/main/docs/DRIVERS.md) and the
[examples](https://github.com/Starkkaman/huey/tree/main/examples/drivers). JS drivers run with the add-on's
permissions: only use code you trust.

## Data and privacy

Settings, selections and effect state are stored in the add-on's private data folder (included in Home Assistant
backups). Huey only talks to your Home Assistant through the Supervisor and, for WLED strips, to the WLED devices on
your network. Nothing leaves your home.

## Troubleshooting

- **Logs:** Settings → Add-ons → Huey → **Log**. Set `log_level` to `debug` on the Configuration tab and restart the
  add-on for more detail; set it back to `info` afterwards.
- **A light is missing:** check it is a `light.*` entity, not hidden in the wizard or in Settings → Lights, and that
  its room isn't hidden in Settings → Rooms. Lights without an area are under **Other**.
- **Bulbs lag or skip steps:** Huey sends at most one command at a time per light and coalesces to the latest
  colour; drags preview on screen at full speed while the bulbs follow. Zigbee bulbs default to one command per
  400 ms, WLED to 100 ms. Raise the value in Settings → Speed if your network still struggles; lowering it rarely
  helps.
- **WLED strip shows as a plain bulb / "unreachable":** Huey talks to WLED directly at the address from the WLED
  integration. Check the strip is powered and on the same network, and that its address in Home Assistant is
  current (Settings → Devices & services → WLED). Huey retries by itself and turns the strip back into a strip when it
  answers.
- **A WLED strip lost its 4–5 colour gradient after a restart or power cut:** WLED doesn't save LEDs painted one
  by one, so a restart forgets a 4–5 colour gradient (1–3 colour gradients survive). Huey paints it again once
  when it sees the strip come back on; if it doesn't, pick the gradient again. In the WLED app a 4–5 colour
  gradient shows the segment as frozen; unfreeze it there (or set 1–3 colours in Huey) to use WLED's own effects.
- **A driver doesn't load:** Settings → Drivers shows the error; fix the file and press **Reload drivers**.
- **The page shows "Reconnecting…":** the add-on restarted or lost Home Assistant; it reconnects by itself. If it
  persists, check the add-on log.
