# Changelog

## 0.2.3

- New: a saved scene gets a name that describes its colours, such as "Gold + Teal", "Warm white" or "Deep blue", instead of "Evening 21:30". You can still change the name before saving. If a scene already has that name, the new one gets " 2", " 3" and so on, so saving never replaces an existing scene.
- New: on tablets and computers each room row says how many of its lights are on ("3 of 5 on", "All on", "All off", or "Offline" when none of them can be reached), and keeps it up to date.

## 0.2.2

- Fix: picking a room with a light group no longer sends every change twice (to the group and to its lights). Each light gets one command: the group when they all match, the single lights when their colours differ.
- Fix: when Home Assistant (or the add-on) can't be reached, one banner says "Can't reach Home Assistant — retrying" and goes away by itself. The I/O switch no longer pretends to switch lights it can't reach.
- Fix: when lights don't respond you get one message naming them and what to check, not one per light.
- Fix: tapping a dot on the wheel with nothing picked now picks the room of the dot nearest your finger.
- Fix: a white-only light's dot stays in the white centre while you drag it, instead of jumping back.
- New: the wheel works with a keyboard: Tab to a dot, arrow keys change its colour (Shift for bigger steps), Enter or Space on a house dot picks its room.
- Phones: the harmony buttons scroll with a fade on narrow screens and stay big enough to tap; the Effects title no longer cuts off; the setup tour keeps clear of the wheel; dots keep off the "Pick a room" hint.
- With "reduce motion" on, dots jump to place instead of springing. The app also stops redrawing while nothing moves, which saves battery.
- Wording: "Pick" everywhere, and "lights" instead of "bulbs".

## 0.2.1

- Fix: a settings change (such as a new room order) could be undone by an older update arriving late on a slow disk. Settings now reach every open screen before the save to disk.
- CI: GitHub Actions moved to Node 24 versions.

## 0.2.0

- New: live LED feed for dashboard cards. A card can open `/api/live?entity_id=<light>` through ingress and gets a
  WLED strip's real LEDs about 10 times a second (only when they change), plus "off" when the strip is off. Huey
  keeps one connection per WLED device for all viewers (WLED's live view, or polling when that isn't available)
  and closes it 5 s after the last viewer leaves.

## 0.1.6

- Fix: WLED strips now crossfade smoothly during Drift and the other effects, like the bulbs. Each step uses
  WLED's own transition over the same time the bulbs fade; dragging on the wheel still changes the strip at once.
- 4–5 colour gradients removed: they couldn't fade smoothly and could flicker. Strips take 1–3 colours; a saved 4–5
  colour gradient comes back as its first 3 colours, and a strip still frozen by one unfreezes on the next change.

## 0.1.5

- Fix: 4–5 colour WLED gradients no longer pop between dragging and letting go, and the strip no longer flashes
  white. The LED-by-LED painting Huey shows while you drag is now the final look: no custom palette is uploaded to
  the strip's flash any more. Going back to 1–3 colours, a solid colour or an effect unfreezes the strip in the
  same write.
- Known limit: WLED doesn't save LEDs painted one by one, so a restart or power cut forgets a 4–5 colour gradient
  (1–3 colours survive). Huey paints it again once when the strip comes back on.

## 0.1.4

- Fix: a WLED strip no longer flashes black when you change a 4–5 colour gradient. The live preview keeps the
  strip's effect (no effect blend), every preview and the final palette select skip WLED's crossfade, and the
  final select is a single write that changes the effect only when it has to.

## 0.1.3

- Fix: dragging a stop on a 4–5 colour WLED gradient no longer drops colours 4 and 5 while you drag. The strip now
  previews every colour live (each LED painted directly, spread as the final palette will look), and Huey saves
  the custom palette once you stop dragging (still at most once every 1.5 s), so the live look and the final look
  match. Firmware older than WLED 0.10 keeps the 3-colour preview.

## 0.1.2

- Setup tour (step 4): a sheet opened during the tour (room, scenes, effects, settings) is no longer covered by the
  highlight ring or the "Pick a room" hint; the tour panel shrinks to its tip and moves to a corner clear of the sheet.
- Setup tour: tips that need dots on the wheel first say how to get them ("Pick two rooms, then drag the empty ring…").
- The "Pick a room" hint on the wheel wraps instead of running past its space.
- Fix: 4–5 colour gradients on WLED 16 strips. Huey now asks the strip which id its custom palette has (WLED 16
  numbers them from 200; older firmware uses 255) and warns in the log when a strip refuses the palette.
- Fix: WLED 16 strips showed one colour for a gradient; the "Palette" effect is now sent still and spread once
  across the strip (no rotation, no animation, default size).
- Desktop and tablet: the room list's light dots are real buttons, like on the phone: tap a dot (or a strip's bar)
  to add or remove that one light; the checkbox still picks the whole room and › still opens the room.

## 0.1.1

- Fix: the add-on now receives its Home Assistant token (the start script runs with the container environment).
- Security: the server only accepts the Supervisor ingress proxy unless dev mode is asked for explicitly; a missing token no longer opens it up.
- Setup: a room switch tapped twice quickly no longer re-hides the room.

## 0.1.0

First release.

- Full-screen colour wheel from the sidebar (ingress): rooms from your areas, tap/hold selection with Undo, hue ring
  and white disc (colour temperature per bulb), ring spin, saturation drag, brightness arc.
- Harmonies: Same, Free, Complement, Analogous, Triad.
- LED strips: WLED gradients with 1–3 stops, 4–5 with custom palettes; native WLED effects and palettes.
- Effects run in the add-on: Drift, Breathe, Candle, Fireplace, Aurora, Ocean, Sunset, Sunrise, Party, Rainbow;
  they survive closing the browser and restarts.
- Colour sync from media player artwork or colour sensors.
- Scenes: your Home Assistant scenes and "Save the house as a scene".
- Per-light rate limiting with coalescing, so Zigbee and Wi-Fi bulbs are never flooded.
- Setup wizard and Settings (appearance, rooms, lights with Test, drivers, speed).
- User drivers: no-code YAML drivers and JS drivers in the add-on config folder.
- Phone, tablet, kiosk and desktop layouts; day and night themes.
- Prebuilt images for amd64 and aarch64.
