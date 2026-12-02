# Huey

Huey — work in progress.

A Home Assistant add-on with a colour wheel for every light. See `huey/DOCS.md`.

## Development

```sh
npm install
npm run dev     # fake Home Assistant + Huey server + Vite on http://localhost:5173
npm test        # unit tests (server against the fake HA)
npm run lint    # eslint + type-check
npm run build   # server/dist + web/dist
tools/privacy-check.sh
```

All development and tests run against `test/fake-ha` (an invented "Demo House"), never a real Home Assistant.
