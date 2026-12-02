# Huey
Home Assistant add-on: colour wheel for every light (ingress app). Node 22 + TypeScript server (`server/`), Vite + TS
web app without a UI framework (`web/`), fake HA for tests (`test/fake-ha/`). Spec: docs/SPEC.md. Plan: docs/PLAN.md.
Map: filemap.md. Approved design: docs/design/prototype-r7.html (+ screenshots) — LOCAL ONLY, git-ignored (real house data); match its look/behaviour but never copy its names/data into the repo.

Commands: `npm run dev` · `npm test` · `npm run lint` · `npm run build` · `tools/privacy-check.sh` (must pass).

Rules
- PUBLIC repo. No personal data ever: no real names, rooms, entity ids, IPs, hostnames, tokens, emails, real-house
  screenshots. Fixtures use the invented "Demo House". Run tools/privacy-check.sh before every commit.
- Git author is set per repo (noreply). Never change it; never push (the orchestrator pushes).
- Never call a real Home Assistant from tests; use test/fake-ha.
- Browser never talks to HA directly; all HA access goes through the server (rate-limited per light).
- Text ≥ 15/13/12 px, touch targets ≥ 44 px; theme tokens only (day/night), `data-mode` attribute (not data-theme).
- Update filemap.md when you add or move files.
- Commit trailer: only "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" (no session links: public repo).
