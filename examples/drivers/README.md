# Example Huey drivers

Copy a file into Huey's drivers folder, edit the `match:` part so it picks your light, and reload drivers
(Settings → Drivers → Reload, or restart the add-on). The full reference is [docs/DRIVERS.md](../../docs/DRIVERS.md).

| File | Kind | What it shows |
|------|------|---------------|
| `esphome-pixels.yaml` | YAML | ESPHome addressable strip: colours via `light.turn_on`, gradients via an ESPHome API action (`esphome.demo_pixels_set_gradient`), native effects. The matching ESPHome config is in docs/DRIVERS.md. |
| `mqtt-pixels.yaml` | YAML | A pixel controller driven by MQTT: every action is an `mqtt.publish` with a JSON payload. |
| `hyperion-or-custom.mjs` | JS | A device with its own REST/JSON API (fictional host `example.local`), called with `ctx.fetch`. |

Where the folder is: in the add-on's config folder, `drivers/` (shown as `/addon_configs/<id>_huey/drivers/`
in the Samba share, File editor or Studio Code Server). Inside the add-on container that is `/config/drivers`.

JS drivers run inside Huey with the add-on's permissions. Only use code you wrote or have read.
