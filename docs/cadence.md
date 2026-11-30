# Full-run cadence

The full run's cron in `provenance.yml` ticks every hour, and the first step of
each scheduled job asks `cli.ts cadence` whether this hour is due. By default
(`CADENCE_MODE` unset or `peak`) every hour is due. Set `CADENCE_MODE=auto` to
let the stored runs decide instead: hourly at most, every four hours at the
slowest. The dashboard's settings panel changes the variable without leaving
it. A skipped hour writes no run row and costs only the job's
install step.

| Level | Slots (UTC) | Runs/day |
|---|---|---|
| `base` | every 4 h: 02, 06, 10, 14, 18, 22 | 6 |
| `elevated` | every 2 h, on the even hours | 12 |
| `peak` | every hour | 24 |

Slots are anchored on 06:00, which every level contains, so the brief
(`brief.yml`, 06:40 and 18:40) always has a fresh run to read.

## The signals

All three come from `runs.stats_json` over the trailing seven days
(`apps/worker/src/cadence.ts`):

| Signal | Elevated | Peak |
|---|---|---|
| Trending tokens clearing the filters, mean per full run (`afterFilter`) | ≥ 10 | ≥ 20 |
| Anchored launches catalogued per day (launch lane) | ≥ 6 | ≥ 15 |
| Alerts fired per day (both lanes) | ≥ 6 | ≥ 15 |

- A level needs two of the three, so one noisy source can't move it.
- **Hysteresis.** Moving up happens as soon as the quorum is met. Stepping
  down waits until the signals fall below 70% of the current level's
  thresholds. The current level comes from the gap between the last two full
  runs (≤ 1.5 h peak, ≤ 3 h elevated), so no extra state is stored.
- Counts are divided by the whole week, so a new database reads low and stays
  at base until it has a week of history.

## Triggers

GitHub's `schedule` trigger is best-effort. In the week to 29 Oct 2026 the
then 30-minute launch cron ran about 41 times instead of 336, and full runs landed
hours off their slots, kept going only by the overdue rule below.
`ops/cron-trigger` is a Cloudflare Worker that sends a `repository_dispatch`
on time: `full-run` every hour. (Launches used to have their own 30-minute
tick; they are now judged inside every full run.) A
`full-run` tick asks the gate exactly like the schedule does. The GitHub crons
stay as the fallback. After changing the Worker's crons it has to be redeployed
(`npx wrangler@4 deploy` in `ops/cron-trigger`); see its README.

## Timing rules

- **Due:** the hour is one of the level's slots and no full run started in
  the last 30 minutes. The 30-minute check stops a late cron and a manual
  dispatch from both running the same slot.
- **Overdue:** the last full run is at least one step plus an hour old (5 h at
  base, 3 h elevated, 2 h at peak), for example because GitHub fired so late
  that the slot hour passed. The gate then runs off-slot.
- **Failed runs count for timing.** A pipeline that keeps failing is retried
  at the next slot, not every hour.
- **Database unreadable:** the gate falls back to the base slots.
- **Manual dispatch** skips the gate and always runs.

## Settings (repository variables)

| Variable | Default | Effect |
|---|---|---|
| `LLM_MAX_COST_USD_PER_DAY` | `0` (off) | Caps spend over the trailing 24 h across both lanes. Each run gets the smaller of this and `LLM_MAX_COST_USD_PER_RUN`. Optional: the cadence no longer depends on it. Without it, an hourly cadence can spend up to 24× `LLM_MAX_COST_USD_PER_RUN` a day. With the routine set up (`RESEARCH_MODE` `api-then-routine`, the default) a spent daily ceiling no longer leaves tokens market-only: the rest of the day's research goes to the routine, so the ceiling bounds API spend and not coverage. |
| `CADENCE_MODE` | `peak` | `peak` (hourly), `elevated`, `base` pin the level; `auto` follows the signals above. Editable from the dashboard (settings panel). |

The research reuse window (`REANALYSE_AFTER_HOURS`, 72 h) means most hourly
runs only re-snapshot and re-score tokens that already have reports. LLM spend
tracks new tokens, not the number of runs.

## The brief

At a faster cadence, the brief's `PREV` run is the latest full run at least
11 h before `CUR`, not the one just before it (`SQL_A_FULL_RUNS` in
`apps/worker/src/brief/queries.ts`, query A in `CLAUDE.md`). Score and tier
deltas therefore still compare across about half a day, not one hour.

## Actions minutes

Each skipped tick still checks out, installs (cached) and runs the gate, and
GitHub bills every job at least a minute. The full-run tick is hourly so the
adaptive levels can all be reached, which on a private repository is about 720
minutes a month whatever the level (previously 4-hourly ticks, about 180),
plus ingest and one-off research runs. The separate 30-minute launch lane
(about 1,440 a month) is gone: launches are judged inside each full run. Two ways to take the
cost down: pin `CADENCE_MODE=base` and revert the Worker and `provenance.yml` to
the 4-hour cron (`0 2,6,10,14,18,22 * * *`), or keep the repository public,
where Actions minutes aren't billed. Running the GitHub cron alongside the Worker
doubles the ticks but not the runs: a second tick inside 30 minutes of the first
is skipped by the gate (still one billed minute).
