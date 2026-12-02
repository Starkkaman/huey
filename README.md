# Huey

<img src="huey/logo.png" alt="Huey" width="250" align="right">

**A colour wheel for every light in your home.** Huey is a Home Assistant add-on that opens from the sidebar as a
full-screen colour wheel. Pick rooms or single bulbs, drag them round the wheel, spread harmonies across them, give
LED strips real gradients and run gentle effects that keep going when you close the browser.

| Phone | Kiosk (night) | Setup |
|:-:|:-:|:-:|
| <img src="docs/screenshots/phone.png" alt="Huey on a phone: Living Room, Kitchen and the TV Strip in a triad" width="260"> | <img src="docs/screenshots/kiosk.png" alt="Huey on a 1024x768 kiosk in the night theme" width="420"> | <img src="docs/screenshots/wizard.png" alt="The setup wizard listing the lights it found" width="260"> |

More: [desktop](docs/screenshots/desktop.png) · [effects](docs/screenshots/effects.png).
All screenshots show the invented *Demo House* used for development and tests.

## Install

[![Add the Huey repository to your Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/create-link/?redirect=supervisor_add_addon_repository&repository_url=https%3A%2F%2Fgithub.com%2FStarkkaman%2Fhuey)

Or by hand:

1. In Home Assistant open **Settings → Add-ons → Add-on store**.
2. **⋮ → Repositories**, add `https://github.com/Starkkaman/huey` and close the dialog.
3. Find **Huey** in the store (reload the page if it isn't there yet), open it and press **Install**.
4. Press **Start**, turn on **Show in sidebar**, then open **Huey** from the sidebar. The setup wizard runs the
   first time.

The add-on documentation (the **Documentation** tab of the add-on, also in [huey/DOCS.md](huey/DOCS.md)) explains
the wheel, strips, effects, colour sync and troubleshooting.

### Requirements

- **Home Assistant OS** or a **Supervised** install (add-ons need the Supervisor). Home Assistant Container and
  Core installs can't run add-ons and are not supported.
- A 64-bit machine: `amd64` or `aarch64` (Raspberry Pi 4/5 with the 64-bit OS, Home Assistant Green/Yellow, x86 PCs).
- Lights in Home Assistant's `light` domain. Huey finds them, their rooms (areas) and WLED strips by itself.

## Features

- **Rooms are your areas.** Room cards with a dot per bulb and a mini LED bar per strip; tap to select a room, hold for
  its bulbs. Lights without an area go to *Other*.
- **One wheel for everything.** Hue ring plus a white disc for colour temperature (mapped to each bulb's own range);
  drag pucks, spin the ring to turn the whole selection, drag inwards for softer colours.
- **Harmonies:** Same, Free, Complement, Analogous and Triad, across bulbs and strip stops.
- **Brightness arc** that shows the mix of the selected colours.
- **LED strips with real gradients:** 1–3 stops on WLED, crossfading during effects, plus native WLED effects and
  palettes.
- **Effects that run in the add-on:** Drift, Breathe, Candle, Fireplace, Aurora, Ocean, Sunset, Sunrise, Party,
  Rainbow. They keep running with no browser open and are rate-limited so Zigbee and Wi-Fi bulbs never flood.
- **Colour sync:** rooms follow a colour source, such as a media player's artwork or a sensor holding colours.
- **Scenes:** your Home Assistant scenes, plus *Save the house as a scene*.
- **Phone, tablet, kiosk and desktop** layouts, day and night themes (Auto follows the sun).
- **Live LED feed** for dashboard cards: a WLED strip's real LEDs about 10 times a second over a websocket through
  ingress (`/api/live`, see [docs/PROTOCOL.md](docs/PROTOCOL.md#live-led-feed)).
- **Drivers** for lights Home Assistant can't drive fully (pixel strips on ESPHome, MQTT controllers, …), including
  no-code YAML drivers: see [docs/DRIVERS.md](docs/DRIVERS.md) and [examples/drivers](examples/drivers).

## Privacy

Everything stays in your home. Huey talks only to your own Home Assistant (through the Supervisor) and, for WLED
strips, to the WLED devices on your network. No cloud, no accounts, no analytics, no outside requests; fonts and
icons are bundled. Settings are stored in the add-on's own data folder.

## Development

See [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md): everything runs against a fake Home Assistant (the Demo House).

```sh
npm ci
npm run dev     # fake Home Assistant + Huey server + Vite on http://localhost:5173
npm test        # unit tests
npm run lint    # eslint + type-check
npm run build   # server/dist + web/dist
tools/privacy-check.sh
```

### Releases (maintainer)

Bump `version` in `huey/config.yaml` (and `huey/CHANGELOG.md`), then push a tag `v<version>`. The
[release workflow](.github/workflows/release.yml) builds the `amd64` and `aarch64` images and pushes
`ghcr.io/starkkaman/huey-<arch>:<version>` and `:latest`.

**Once, after the first release:** GitHub creates the GHCR packages as *private*, and Home Assistant can't pull private
images. For each package (`huey-amd64`, `huey-aarch64`): open your GitHub profile → **Packages** → the package →
**Package settings** → **Danger Zone → Change visibility → Public**. While there, **Manage Actions access** can link
the package to this repository. Later releases keep the visibility.

## Licence

[MIT](LICENSE). Bundled fonts: Jost and IBM Plex Mono, under the SIL Open Font License (licence files in
`web/public/fonts/`). The icon and logo are drawn by [tools/make-icons.mjs](tools/make-icons.mjs).
