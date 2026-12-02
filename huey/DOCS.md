# Huey

A full-screen colour wheel for every light in your home, opened from the Home Assistant sidebar.

Work in progress: this version shows the rooms and lights Huey found. The colour wheel, effects and setup wizard
follow in later releases.

## Options

- `log_level`: how much the add-on logs (`trace`, `debug`, `info`, `notice`, `warning`, `error`, `fatal`).
  Default `info`.

## Data

Settings are stored in the add-on's private data folder. User drivers will live in the add-on's public config
folder (`/addon_configs/<slug>/drivers/`).
