/**
 * The full run's side of the research routine (docs/research-routine.md):
 * per token, decide between a committed report, waiting for one, sending the
 * token to the routine, and the API fallback.
 */
import { hoursBetween, type RoutineConfig, type RoutineStats, type RunRecord } from '@provenance/core';
import type { RoutineLoad, RoutineToken } from '@provenance/research';

export const ROUTINE_SOURCE = 'routine';

export interface DispatchRecord {
  at: string;
  ok: boolean;
}

/**
 * `use` the file · `skip`: the routine judged it not worth a report · `wait`
 * for the file · `dispatch` it · `api`: research inline (the fallback in
 * `routine-then-api`, the first choice in `api-then-routine`).
 */
export type RoutineAction = 'use' | 'skip' | 'wait' | 'dispatch' | 'api';

/**
 * What both lanes share for one run: the stats being recorded, the tokens
 * waiting for the single trigger, and what earlier runs already sent. The full
 * lane and the launch lane push into the same list so a run fires once.
 */
export interface RoutineBatch {
  stats: RoutineStats;
  toDispatch: RoutineToken[];
  dispatches: ReadonlyMap<string, DispatchRecord>;
}

export function emptyRoutineStats(): RoutineStats {
  return { loaded: 0, skipped: 0, waiting: 0, fellBack: 0, invalid: 0, dispatched: [] };
}

/** The latest dispatch of each token across earlier runs, read from their stats. */
export function lastDispatches(runs: readonly RunRecord[], excludeId: string): Map<string, DispatchRecord> {
  const latest = new Map<string, DispatchRecord>();
  for (const run of runs) {
    const routine = run.stats.routine;
    if (run.id === excludeId || !routine || routine.dispatched.length === 0) continue;
    const record = { at: run.startedAt, ok: routine.dispatchOk === true };
    for (const tokenId of routine.dispatched) {
      const seen = latest.get(tokenId);
      if (!seen || Date.parse(seen.at) < Date.parse(record.at)) latest.set(tokenId, record);
    }
  }
  return latest;
}

export function routineAction(
  load: RoutineLoad,
  last: DispatchRecord | undefined,
  config: Pick<RoutineConfig, 'mode' | 'graceHours'>,
  now: Date = new Date(),
): RoutineAction {
  if (load.kind === 'report') return 'use';
  if (load.kind === 'skip') return 'skip';
  // A stale file answered the dispatch before it; that dispatch is spent.
  const pending =
    last && !(load.kind === 'stale' && Date.parse(last.at) <= Date.parse(load.generatedAt)) ? last : undefined;
  if (pending?.ok && hoursBetween(pending.at, now) < config.graceHours) return 'wait';
  // The API is the first choice here: no file and nothing in flight means
  // research it inline. If the API cannot (see `overflowToRoutine`) the token
  // is sent to the routine instead of scoring market-only.
  if (config.mode === 'api-then-routine') return 'api';
  // Sent before and nothing usable came back: the trigger failed, or the
  // grace window passed. Only then is the API worth paying for.
  if (pending && config.mode === 'routine-then-api') return 'api';
  return 'dispatch';
}

/** Why the API could not research a token that `routineAction` sent to it. */
export type OverflowReason = 'budget' | 'researcher' | 'failed';

/**
 * `api-then-routine` only: the token the API could not research (the cost
 * ceiling is spent, the provider refused or has no key, or this call failed)
 * joins the run's dispatch list instead of scoring market-only. Returns true
 * when it was queued. Other modes, and a run with no batch (routine off), do
 * nothing, so `routine-then-api` and `routine` keep their semantics exactly.
 * `token` is built lazily; a token already in the list is not added twice.
 */
export function overflowToRoutine(
  batch: RoutineBatch | undefined,
  config: Pick<RoutineConfig, 'mode'>,
  token: () => RoutineToken | undefined,
): boolean {
  if (!batch || config.mode !== 'api-then-routine') return false;
  const built = token();
  if (!built) return false;
  if (!batch.toDispatch.some((queued) => queued.tokenId === built.tokenId)) {
    batch.toDispatch.push(built);
    batch.stats.overflow = (batch.stats.overflow ?? 0) + 1;
  }
  return true;
}
