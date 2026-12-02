# Huey

A full-screen colour wheel for every light in your home, opened from the Home Assistant sidebar.

Work in progress: this version shows the rooms and lights Huey found. The colour wheel, effects and setup wizard
follow in later releases.

## Options

- `log_level`: how much the add-on logs (`trace`, `debug`, `info`, `notice`, `warning`, `error`, `fatal`).
  Default `info`.

## Data

Settings are stored in the add-on's private data folder.

User drivers (for lights the built-in drivers can't drive well, such as ESPHome or MQTT pixel strips) live in
the `drivers` folder of the add-on's config folder: `/addon_configs/<id>_huey/drivers/` when you open it with the
Samba share, File editor or Studio Code Server add-on (`/config/drivers` inside the add-on). See
[docs/DRIVERS.md](https://github.com/Starkkaman/huey/blob/main/docs/DRIVERS.md) and the examples in
`examples/drivers/`. JS drivers run with the add-on's permissions: only use code you trust.
