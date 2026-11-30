# cron-trigger

A Cloudflare Worker that starts the pipeline lanes on time. GitHub's
`schedule` trigger is best-effort: over the week to 29 Oct 2026 the
30-minute launch lane ran about 41 times instead of 336, and full runs landed
hours off their slots. A `repository_dispatch` from outside starts a run
within seconds.

| Cron (UTC) | Event | Workflow |
|---|---|---|
| `15,45 * * * *` | `launches` | `launches.yml` |
| `0 * * * *` | `full-run` | `provenance.yml`, through the cadence gate (`docs/cadence.md`) |

The full-run tick is hourly because the cadence is adaptive: the gate runs
every 4 hours at quiet volume, every 2 hours when the market heats up and every
hour at peak, and only the hourly tick can reach all three. Most ticks are
gate-only runs that bill a minute on a private repo (see `docs/cadence.md`,
"Actions minutes"). The launch lane ticks every 30 minutes at :15 and :45 (off
the full run's slot).

**Changing the crons does nothing until the Worker is redeployed.** The full-run
tick used to be `0 2,6,10,14,18,22 * * *`; the deployed Worker keeps firing that
schedule until you run, from this directory, `npx wrangler@4 deploy`. Until then
the hourly GitHub cron in `provenance.yml` is the only hourly tick, and it is the
best-effort one.

The GitHub crons stay in place as a fallback. A duplicate tick costs one
queued job: both workflows share the `provenance-run` concurrency group, the
full run's gate skips a slot that already ran in the last 30 minutes, and a
launch already judged is never re-judged.

## Setup

1. Create a fine-grained GitHub token limited to `kygura/provenance` with
   **Contents: read and write** (what `repository_dispatch` needs). Nothing
   else.
2. From this directory:

   ```bash
   npx wrangler@4 deploy
   ```

   ```bash
   npx wrangler@4 secret put GITHUB_TOKEN
   ```

3. Check the first ticks in the Actions tab (event `repository_dispatch`) or
   with `npx wrangler@4 tail`.

Cloudflare's free plan covers this: two cron triggers, about 72 requests a
day (48 launch ticks, 24 full-run ticks).

To stop it, `npx wrangler@4 delete`; the GitHub crons carry on alone.
