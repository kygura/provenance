# cron-trigger

A Cloudflare Worker that starts the hourly full run on time. GitHub's
`schedule` trigger is best-effort: over the week to 29 Oct 2026 the
then 30-minute launch cron ran about 41 times instead of 336, and full runs landed
hours off their slots. A `repository_dispatch` from outside starts a run
within seconds.

| Cron (UTC) | Event | Workflow |
|---|---|---|
| `0 * * * *` | `full-run` | `provenance.yml`, through the cadence gate (`docs/cadence.md`) |

The tick is hourly; the cadence gate (hourly by default) decides whether the
hour is due. Launches have no tick of their own any more: every full run judges
them first (the launch lane).

**Changing the crons does nothing until the Worker is redeployed.** A deployed
Worker keeps firing its old schedule (including the retired `launches` tick,
which no workflow listens to any more) until you run, from this directory,
`npx wrangler@4 deploy`.

The GitHub cron in `provenance.yml` stays as a fallback. A duplicate tick costs
one queued job: the full run's gate skips a slot that already ran in the last
30 minutes, and a launch already judged is never re-judged.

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

Cloudflare's free plan covers this: one cron trigger, about 24 requests a
day.

To stop it, `npx wrangler@4 delete`; the GitHub crons carry on alone.
