# @provenance/dashboard

Next.js dashboard (Vercel), every page `force-dynamic`, reading the same Turso database the worker writes.

## Live scanner and run controls

`/live` runs discovery directly against the trending and new-pool feeds (`/api/live`, Node runtime,
`maxDuration = 60`, result cached ~60 s per server instance) and shows what the worker's filter would keep,
drop or nearly keep, marked new/seen against the database. Nothing is written.

Run controls dispatch GitHub Actions from the server (`/api/actions/scan` -> `provenance.yml`,
`/api/actions/research` -> `research.yml` with input `token_id`). They require the `x-admin-token` header; the UI shows the
buttons only after the token is entered once in the "Unlock" box (kept in this browser's localStorage).

| Env | Purpose |
|---|---|
| `DASHBOARD_ADMIN_TOKEN` | Shared secret for the run controls. Unset: the action routes answer 503. |
| `GITHUB_DISPATCH_TOKEN` | Fine-grained PAT, repository permissions Actions: write and Variables: read and write (the latter for the settings panel). Server only. Unset: 503. |
| `GITHUB_REPO` | `owner/name`, default `kygura/provenance`. |
| `GITHUB_REF` | Branch to dispatch on, default `main`. |

Settings: once unlocked, `/live` shows a panel that reads and writes two GitHub Actions repository variables through
`/api/actions/settings` (GET reads, POST `{name, value}` updates, creating the variable if unset). `CADENCE_MODE`:
`peak` (hourly, default when unset), `elevated` (2 h), `base` (4 h), `auto` (adaptive). `RESEARCH_MODE`:
`api-then-routine` (default), `api`, `routine`, `routine-then-api`. Changes apply from the next run.

The live route also needs the usual discovery env (`PROVENANCE_CHAINS`, source keys) from `loadConfig()`.
