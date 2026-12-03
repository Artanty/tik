# AGENTS.md — rules for agents working in this repo

rules: /Users/artyomantoshkin/server/know/entries/rules.md

Project knowledge lives in the seer knowledge base (migrated from harness
files 2026-12-04): call MCP `seer_search` BEFORE work (goals tagged
`src:tik`), distill decisions/fixes via MCP `seer_save` after. Stub pointer:
harness/INDEX.md.

## feat features (2026-11-26)

tik's code knows only the slot call (`mountBackendFeatures` via the raw-http featHost
shim in src/app.ts). WHICH features run is decided by env rows — loader v4 vendored at
back/features/loader.js (the ONLY vendored feat file; modules are fetched from FEAT_URL
at boot). Current rows (back/.env.example): FEAT_URL + FEAT_GET_UPDATES_SLOT=route
(+ optional FEAT_GET_UPDATES_VERSION=v2 pin). Required envs are validated against the
feat host's /catalog.json before mounting (missing rows → feature skipped, boot clean).

seer MCP transport errors (ENOTFOUND/EAI_AGAIN/timeout) are transient
*.twc1.net DNS flakiness — retry up to 3x before concluding anything.
