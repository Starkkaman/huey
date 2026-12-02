#!/usr/bin/with-contenv sh
# Huey add-on start script (no bashio). with-contenv: the base image runs s6 (/init), which hides the container's
# environment (SUPERVISOR_TOKEN) from services unless they ask for it. Options come from /data/options.json (written by the Supervisor).
set -e

OPTIONS=/data/options.json
LOG_LEVEL=info
if [ -f "$OPTIONS" ]; then
  LOG_LEVEL=$(jq -r '.log_level // "info"' "$OPTIONS" 2>/dev/null || echo info)
fi

export HUEY_LOG_LEVEL="$LOG_LEVEL"
export HUEY_DATA=/data
export HUEY_PORT=8099
export HUEY_WEB_DIR=/app/web/dist
# User drivers: the add-on config folder (addon_config map) is /config inside the container.
export HUEY_DRIVERS=/config/drivers
# SUPERVISOR_TOKEN is provided by the Supervisor (homeassistant_api: true).

exec node /app/server/dist/index.js
