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

Settings: once unlocked, `/live` shows a panel that reads and writes GitHub Actions repository variables through
`/api/actions/settings` (GET reads, POST `{name, value}` updates, creating the variable if unset). `CADENCE_MODE`:
`peak` (hourly, default when unset), `elevated` (2 h), `base` (4 h), `auto` (adaptive). `RESEARCH_MODE`:
`api-then-routine` (default), `api`, `routine`, `routine-then-api`. Changes apply from the next run.

Three more variables control the trending filter, using the same panel and route (the worker already reads
`vars.MIN_LIQUIDITY_USD`, `vars.MAX_MARKET_CAP_USD` and `vars.PROVENANCE_CHAINS`, so scans follow from the next run).
The server validates each value; the panel has number inputs and chain checkboxes with a Save per field:

- `MIN_LIQUIDITY_USD`: integer 1,000 to 10,000,000, default 25,000 when unset.
- `MAX_MARKET_CAP_USD`: integer 100,000 to 10,000,000,000, default 30,000,000 when unset. A soft ceiling on the larger of
  market cap and FDV: tokens above it are deprioritised behind every smaller token, and above 2x that they are dropped
  (the fuzzy tolerance extends the cutoff for near-misses).
- `PROVENANCE_CHAINS`: any of solana, ethereum, base, bsc, arbitrum, polygon, avalanche, sui, ton, blast, hyperliquid,
  stored as canonical names joined by commas (aliases such as `eth` are accepted by the API and normalised). Unset (or
  saved empty, which deletes the variable) means every chain the feeds return, mostly Solana. The preferred value for the
  owner is `solana,ethereum,base`.

`/live` reads these three variables from GitHub when `GITHUB_DISPATCH_TOKEN` is set (cached about five minutes per server
instance, and dropped when settings are saved on the same instance) and overrides `process.env` with them, so it
filters like the worker. Without the token, or when GitHub errors (logged once), it falls back silently to the Vercel
env and then to the code defaults, so also set `PROVENANCE_CHAINS` (and, if you want, `MIN_LIQUIDITY_USD` and
`MAX_MARKET_CAP_USD`) on Vercel as the fallback. A variable that is unset on GitHub also falls through to Vercel env. The
`/live` header shows the values in effect, e.g. `chains: solana, ethereum, base · min liq $25k · mcap cap $30M`.

The live route also needs the usual discovery env (source keys) from `loadConfig()`.
