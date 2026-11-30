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

/** `use` the file · `skip`: the routine judged it not worth a report · `wait` for the file · `dispatch` it · `api` fallback. */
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
  // Sent before and nothing usable came back: the trigger failed, or the
  // grace window passed. Only then is the API worth paying for.
  if (pending && config.mode === 'routine-then-api') return 'api';
  return 'dispatch';
}
