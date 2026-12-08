# AGENTS.md — rules for agents working in this repo

rules: see the bootstrap block below.

Project knowledge lives in the seer knowledge base (migrated from harness
files 2026-12-04): call MCP `seer_search` BEFORE work (goals tagged
`src:tik`), distill decisions/fixes via MCP `seer_save` after. Stub pointer:

## feat features (2026-11-26)

tik's code knows only the slot call (`mountBackendFeatures` via the raw-http featHost
shim in src/app.ts). WHICH features run is decided by env rows — loader v4 vendored at
back/features/loader.js (the ONLY vendored feat file; modules are fetched from FEAT_URL
at boot). Current rows (back/.env.example): FEAT_URL + FEAT_GET_UPDATES_SLOT=route
(+ optional FEAT_GET_UPDATES_VERSION=v2 pin), plus dormant references for
FEAT_STAT_EVENT_SLOT=init (stat v2) and FEAT_OPENAPI_SLOT=route (openapi v2). Required envs are validated against the
feat host's /catalog.json before mounting (missing rows → feature skipped, boot clean).

seer MCP transport errors (ENOTFOUND/EAI_AGAIN/timeout) are transient
*.twc1.net DNS flakiness — retry up to 3x before concluding anything.

## SEER BOOTSTRAP (know retired 2026-12-04)

rules: knowledge lives in the seer KB — remote MCP {type: http, url: https://seer.twc1.net/mcp,
headers: {Authorization: "Bearer <PRJ_MCP_TOKEN>"}}. On a new machine register that server, then
seer_search "know: agent rules" for the full cross-project rules. Hard rules if seer is unreachable:
env names UPPER_SNAKE_CASE only; never commit unless the owner asks in that message; "-d;" in a
commit message DEPLOYS (owner's decision only); features live in feat (consumers vendor only the
loader); seer transport errors are transient DNS — retry 3x before concluding anything.
