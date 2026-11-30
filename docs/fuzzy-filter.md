# Fuzzy filter and narrative triage

## Why

`MIN_LIQUIDITY_USD`, `MIN_VOLUME_24H_USD` and the market-cap hard drop (twice
`MAX_MARKET_CAP_USD`) are cliffs. A token with $22k of liquidity against a $25k
floor is discarded exactly like one with $500, whatever it is about. The owner
hunts memes with a strong narrative, and a strong narrative often shows up
slightly before the pool is deep. So a miss by a little is not a drop yet: it is
a **near-miss**, and one cheap model call looks at what the token is about.

## What counts as a near-miss

`filterSnapshots` (`packages/sources/src/merge.ts`) returns
`{kept, dropped, nearMiss}`. A token is a near-miss only when every rule it
fails is one of these, each within `FUZZY_TOLERANCE` (default 0.4):

| Rule | Near-miss when |
|---|---|
| liquidity | `liq >= MIN_LIQUIDITY_USD * (1 - tol)` |
| 24h volume | `vol >= MIN_VOLUME_24H_USD * (1 - tol)` |
| market-cap hard drop | `max(mcap, fdv) <= 2 * MAX_MARKET_CAP_USD * (1 + tol)` |

Never fuzzed: the chain filter, pool age, and unknown liquidity (an unhydrated
boost row). Missing one rule by a little and another by a lot is a plain drop.
`FUZZY_TOLERANCE=0` turns the band off and the filter behaves as before.

## Triage

`packages/research/src/triage.ts`, `triageNearMisses`: one call per run over all
near-misses that are not in cooldown, capped at `TRIAGE_MAX_TOKENS` (default
20, best candidates first by the usual triage order). It uses the triage model
(`LLM_TRIAGE_MODEL`), no web search, and a forced tool call returning
`{tokenId, keep, reason}` per token. Per token it is shown the ticker, name,
description (fenced as untrusted), which socials exist, lexicon hits, how many
sources listed it, and its liquidity, volume and size. It is a "worth a look",
not a verdict: a kept token still goes through chain analysis, research and
scoring, and is judged there.

It fails closed. Unknown ids in the reply are ignored, a token the model did not
answer for is not kept, and a failed call keeps nothing. With `--no-llm`, an
exhausted budget, no key for the triage model, or fixtures, there is no call
and every near-miss stays dropped.

## In the pipeline

Kept near-misses join the candidate list before `triageOrder`, the soft-cap
deferral and per-chain selection, so they compete for slots like any other
token. (A near-miss over the soft market-cap ceiling goes behind every smaller
token, as usual.) The call's cost goes through the same `spend()` as research,
counts toward `LLM_MAX_COST_USD_PER_RUN` and the daily ceiling, and is added to
`stats.llmCostUsd`. A failed call is recorded as a `triage` source error.

`stats.fuzzy` on the run row records `nearMiss`, `triaged`, `kept`, `costUsd`,
`rejected` (token ids the model said no to) and `selected` (kept tokens that won
a slot).

## Dedupe

A rejected near-miss is not shown to the model again for
`TRIAGE_COOLDOWN_HOURS` (default 2): the pipeline reads `stats.fuzzy.rejected`
from recent runs (`store.listRuns`, the way research-routine dispatches are
read) and filters them out before the call. Only an explicit `keep: false` is
recorded; a token the model skipped, or a failed call, is asked again next run.
A kept token is not cached: if it did not win a slot it is triaged again next
run. Tokens with a fresh provenance report already skip research
(`REANALYSE_AFTER_HOURS`); that is unchanged.
