import { describe, expect, test } from 'bun:test';
import { silentLogger, type RoutineMode } from '@provenance/core';
import { parseRoutineReport, routinePayloadText, routineToken, type FireResult } from '@provenance/research';
import { mergeToSnapshots } from '@provenance/sources';
import { EXIT_CONFIG, EXIT_FAILED, EXIT_OK, main } from './cli';
import { isFullRun } from './cadence';
import { validateTokenId } from './args';
import { runResearchOne } from './research-one';
import { FakeStore, makeAlert, makeConfig, makeHarness, makeReport, type HarnessOptions } from './test-fakes';

const MINT = 'So11111111111111111111111111111111111111112';
const TOKEN = `solana:${MINT}`;
const RUN = 'run_manual';

function pairs(address = MINT) {
  return {
    pairs: [
      {
        chainId: 'solana',
        pairAddress: 'pair1',
        url: 'https://dexscreener.com/solana/pair1',
        baseToken: { address, symbol: 'WSOL', name: 'Wrapped SOL' },
        quoteToken: { address: 'usdc', symbol: 'USDC' },
        priceUsd: '150',
        liquidity: { usd: 250_000 },
        volume: { h24: 900_000 },
        marketCap: 1_000_000,
      },
    ],
  };
}

function failedReport() {
  return makeReport(TOKEN, {
    anchor: { verdict: 'unclear', type: 'none', subject: '', summary: '', confidence: 'low', failed: 'HTTP 529: overloaded' },
  });
}

function setup(
  mode: RoutineMode,
  extra: { harness?: HarnessOptions; maxCostUsdPerRun?: number; fire?: FireResult; payload?: unknown } = {},
) {
  const store = new FakeStore();
  const harness = makeHarness({
    store,
    createAlerts: (runId, input) => [makeAlert(runId, input.snapshot.tokenId, 'high-score')],
    ...extra.harness,
  });
  const fired: string[] = [];
  harness.deps.mergeToSnapshots = mergeToSnapshots;
  harness.deps.routineToken = routineToken;
  harness.deps.routinePayloadText = routinePayloadText;
  harness.deps.fireRoutine = async (_config, text) => {
    fired.push(text);
    return extra.fire ?? { ok: true, status: 200, sessionUrl: 'https://claude.ai/code/s1' };
  };
  const base = makeConfig();
  const app = makeConfig({
    routine: { mode, reportsDir: 'research/reports', graceHours: 6, triggerUrl: 'https://example.test/fire', triggerToken: 't' },
    ...(extra.maxCostUsdPerRun !== undefined ? { llm: { ...base.llm, maxCostUsdPerRun: extra.maxCostUsdPerRun } } : {}),
  });
  const fetchPairs = async () => extra.payload ?? pairs();
  return { store, harness, app, fired, fetchPairs };
}

describe('runResearchOne', () => {
  test('api mode: a fresh snapshot, chain, report, score and alerts under a manual run', async () => {
    const { store, harness, app, fired, fetchPairs } = setup('api');
    const result = await runResearchOne(app, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs, runId: RUN });

    expect(result.outcome).toBe('researched');
    expect(result.record).toMatchObject({ id: RUN, status: 'ok' });
    expect(result.record.stats).toMatchObject({ lane: 'manual', analysed: 1, alertsFired: 1 });
    expect(isFullRun(result.record)).toBe(false);
    expect(harness.researchCalls).toEqual([TOKEN]);
    expect(fired).toHaveLength(0);

    const [snapshot] = store.snapshots;
    expect(snapshot?.tokenId).toBe(TOKEN);
    expect(snapshot?.symbol).toBe('WSOL');
    expect(snapshot?.metrics.liquidityUsd).toBe(250_000);
    // A manual lookup is not a trending sighting.
    expect(snapshot?.appearances.map((a) => a.source)).toEqual(['manual']);
    expect(store.chainAnalyses).toHaveLength(1);
    expect(store.reports).toHaveLength(1);
    expect(store.scores).toHaveLength(1);
    expect(store.alerts.map((a) => a.alert.rule)).toEqual(['high-score']);
  });

  test('keeps the description and socials a stored snapshot already had', async () => {
    const { store, harness, app, fetchPairs } = setup('api');
    store.snapshots.push({
      ...(await import('./test-fakes')).makeSnapshot(TOKEN, { description: 'the stored copy', socials: { twitter: 'https://x.com/wsol' } }),
      capturedAt: '2020-01-01T00:00:00.000Z',
    });
    await runResearchOne(app, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs, runId: RUN });
    const saved = store.snapshots.at(-1);
    expect(saved?.description).toBe('the stored copy');
    expect(saved?.socials.twitter).toBe('https://x.com/wsol');
    expect(saved?.metrics.liquidityUsd).toBe(250_000);
  });

  test('api mode: a failed call leaves the token market-only and the run failed', async () => {
    const { store, harness, app, fired, fetchPairs } = setup('api', { harness: { research: async () => failedReport() } });
    const result = await runResearchOne(app, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs, runId: RUN });
    expect(result.outcome).toBe('failed');
    expect(result.record.status).toBe('failed');
    expect(fired).toHaveLength(0);
    expect(store.reports).toHaveLength(0);
    // Still snapshotted and scored, like a scheduled run.
    expect(store.scores).toHaveLength(1);
  });

  test('api-then-routine: researches inline while the API can', async () => {
    const { harness, app, fired, fetchPairs } = setup('api-then-routine');
    const result = await runResearchOne(app, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs, runId: RUN });
    expect(result.outcome).toBe('researched');
    expect(fired).toHaveLength(0);
    expect(result.record.stats.routine?.overflow).toBeUndefined();
  });

  test('api-then-routine: the budget spent sends this one token to the routine', async () => {
    const { store, harness, app, fired, fetchPairs } = setup('api-then-routine', { maxCostUsdPerRun: 0 });
    const result = await runResearchOne(app, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs, runId: RUN });
    expect(result.outcome).toBe('dispatched');
    expect(result.record.status).toBe('ok');
    expect(harness.researchCalls).toEqual([]);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain(TOKEN);
    expect(result.record.stats.routine).toMatchObject({ overflow: 1, dispatched: [TOKEN], dispatchOk: true });
    expect(store.reports).toHaveLength(0);
  });

  test('api-then-routine: a failed call goes to the routine', async () => {
    const { harness, app, fired, fetchPairs } = setup('api-then-routine', { harness: { research: async () => failedReport() } });
    const result = await runResearchOne(app, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs, runId: RUN });
    expect(result.outcome).toBe('dispatched');
    expect(fired).toHaveLength(1);
  });

  test('api-then-routine: when the trigger fails too the run fails and says why', async () => {
    const { harness, app, fetchPairs } = setup('api-then-routine', {
      maxCostUsdPerRun: 0,
      fire: { ok: false, status: 503, error: 'HTTP 503' },
    });
    const result = await runResearchOne(app, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs, runId: RUN });
    expect(result.outcome).toBe('failed');
    expect(result.record.stats.sourceErrors.some((e) => e.source === 'routine')).toBe(true);
  });

  test('routine: fires with this one token and never pays for the API', async () => {
    const { store, harness, app, fired, fetchPairs } = setup('routine');
    const result = await runResearchOne(app, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs, runId: RUN });
    expect(result.outcome).toBe('dispatched');
    expect(harness.researchCalls).toEqual([]);
    expect(fired).toHaveLength(1);
    expect(result.record.stats.routine?.dispatched).toEqual([TOKEN]);
    expect(store.reports).toHaveLength(0);
    // The snapshot is saved so `ingest` can score the routine's report against it.
    expect(store.snapshots).toHaveLength(1);
  });

  test('routine-then-api: the routine first, the API only when the trigger failed', async () => {
    const ok = setup('routine-then-api');
    const first = await runResearchOne(ok.app, silentLogger, ok.harness.deps, { tokenId: TOKEN, fetchPairs: ok.fetchPairs, runId: RUN });
    expect(first.outcome).toBe('dispatched');
    expect(ok.harness.researchCalls).toEqual([]);

    const down = setup('routine-then-api', { fire: { ok: false, status: 503, error: 'HTTP 503' } });
    const second = await runResearchOne(down.app, silentLogger, down.harness.deps, { tokenId: TOKEN, fetchPairs: down.fetchPairs, runId: RUN });
    expect(second.outcome).toBe('researched');
    expect(down.harness.researchCalls).toEqual([TOKEN]);
    expect(second.record.stats.routine?.dispatchOk).toBe(false);
  });

  test('--no-llm scores market-only and fires nothing', async () => {
    const { store, harness, app, fired, fetchPairs } = setup('api-then-routine', { maxCostUsdPerRun: 0 });
    const result = await runResearchOne(app, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs, skipLlm: true, runId: RUN });
    expect(result.outcome).toBe('market-only');
    expect(fired).toHaveLength(0);
    expect(harness.researchCalls).toEqual([]);
    expect(store.scores).toHaveLength(1);
  });

  test('a dry run never fires the routine', async () => {
    const { harness, app, fired, fetchPairs } = setup('routine');
    const dry = { ...app, pipeline: { ...app.pipeline, dryRun: true } };
    const result = await runResearchOne(dry, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs, runId: RUN });
    expect(fired).toHaveLength(0);
    expect(result.outcome).toBe('failed');
  });

  test('a token DexScreener has no pair for fails before any run row is written', async () => {
    const { store, harness, app } = setup('api');
    await expect(
      runResearchOne(app, silentLogger, harness.deps, { tokenId: TOKEN, fetchPairs: async () => ({ pairs: [] }), runId: RUN }),
    ).rejects.toThrow('no pair');
    expect(store.runs.size).toBe(0);
    expect(store.snapshots).toHaveLength(0);
  });

  test('ignores pairs for other tokens in the answer', async () => {
    const { harness, app } = setup('api');
    await expect(
      runResearchOne(app, silentLogger, harness.deps, {
        tokenId: TOKEN,
        fetchPairs: async () => pairs('9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E'),
      }),
    ).rejects.toThrow('no pair');
  });
});

describe('validateTokenId', () => {
  test('accepts a well-formed id and lowercases an EVM address', () => {
    expect(validateTokenId(TOKEN).tokenId).toBe(TOKEN);
    expect(validateTokenId('ethereum:0xAbCdEf0123456789aBcDeF0123456789AbCdEf01').tokenId).toBe(
      'ethereum:0xabcdef0123456789abcdef0123456789abcdef01',
    );
  });

  test('refuses the missing, the chainless, the unknown chain and the malformed address', () => {
    expect(validateTokenId(undefined).error).toContain('--token');
    expect(validateTokenId('  ').error).toContain('--token');
    expect(validateTokenId(MINT).error).toContain('chain:address');
    expect(validateTokenId('narnia:abc').error).toContain('chain:address');
    expect(validateTokenId('solana:nope').error).toContain('not a valid solana');
    expect(validateTokenId('ethereum:0x12').error).toContain('not a valid ethereum');
    expect(validateTokenId('solana:').error).toContain('chain:address');
  });
});

describe('the research and ingest commands', () => {
  const trigger = { ROUTINE_TRIGGER_URL: 'https://example.test/fire', ROUTINE_TRIGGER_TOKEN: 't' };
  const env = { NO_COLOR: '1', LOG_LEVEL: 'error', ANTHROPIC_API_KEY: 'k', ...trigger } as Record<string, string | undefined>;

  async function cli(argv: string[], overrides: Parameters<typeof main>[1] = {}) {
    const chunks: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...args: unknown[]) => chunks.push(args.join(' '));
    console.error = (...args: unknown[]) => chunks.push(args.join(' '));
    try {
      const code = await main(argv, { env, ...overrides });
      return { code, out: chunks.join('\n') };
    } finally {
      console.log = log;
      console.error = error;
    }
  }

  test('research without --token, or with a bad one, is a configuration error', async () => {
    const harness = makeHarness();
    for (const argv of [
      ['research'],
      ['research', '--token', 'nope'],
      ['research', '--token', 'solana:nope'],
      ['research', '--token', 'narnia:abc'],
    ]) {
      const { code, out } = await cli(argv, { deps: harness.deps });
      expect(code).toBe(EXIT_CONFIG);
      expect(out).toContain('error:');
    }
    expect(harness.store.calls).not.toContain('startRun');
  });

  test('--research-mode must name a mode, and a routine mode needs the trigger', async () => {
    const harness = makeHarness();
    const bad = await cli(['research', '--token', TOKEN, '--research-mode', 'turbo'], { deps: harness.deps });
    expect(bad.code).toBe(EXIT_CONFIG);
    expect(bad.out).toContain('--research-mode must be one of');

    const noTrigger = await cli(['research', '--token', TOKEN, '--research-mode', 'routine'], {
      deps: harness.deps,
      env: { NO_COLOR: '1', LOG_LEVEL: 'error', ANTHROPIC_API_KEY: 'k' },
    });
    expect(noTrigger.code).toBe(EXIT_CONFIG);
    expect(noTrigger.out).toContain('ROUTINE_TRIGGER_URL');
  });

  test('research --research-mode overrides RESEARCH_MODE and runs end to end', async () => {
    const { harness, fired } = setup('api');
    harness.deps.createPairFetcher = () => async () => pairs();
    const viaRoutine = await cli(['research', '--token', TOKEN, '--research-mode', 'routine'], {
      deps: harness.deps,
      env: { ...env, RESEARCH_MODE: 'api' },
    });
    expect(viaRoutine.code).toBe(EXIT_OK);
    expect(viaRoutine.out).toContain('mode=routine');
    expect(viaRoutine.out).toContain('dispatched');
    expect(fired).toHaveLength(1);
    expect(harness.researchCalls).toEqual([]);
  });

  test('research exits 1 when nothing could research the token', async () => {
    const { harness } = setup('api', { harness: { research: async () => failedReport() } });
    harness.deps.createPairFetcher = () => async () => pairs();
    const { code } = await cli(['research', '--token', TOKEN, '--research-mode', 'api'], { deps: harness.deps });
    expect(code).toBe(EXIT_FAILED);
  });

  test('research with a routine-only mode needs no API key', async () => {
    const { harness } = setup('routine');
    harness.deps.createPairFetcher = () => async () => pairs();
    const { code } = await cli(['research', '--token', TOKEN, '--research-mode', 'routine'], {
      deps: harness.deps,
      env: { NO_COLOR: '1', LOG_LEVEL: 'error', ...trigger },
    });
    expect(code).toBe(EXIT_OK);
  });

  test('ingest on an empty directory is a no-op that needs no key', async () => {
    const { harness } = setup('api');
    harness.deps.parseRoutineReport = parseRoutineReport;
    const { code, out } = await cli(['ingest', '--dir', '/nonexistent-reports-dir'], {
      deps: harness.deps,
      env: { NO_COLOR: '1', LOG_LEVEL: 'error' },
    });
    expect(code).toBe(EXIT_OK);
    expect(out).toContain('nothing to ingest');
    expect(harness.store.runs.size).toBe(0);
  });

  test('ingest rejects a bad --since-hours', async () => {
    const { harness } = setup('api');
    const { code, out } = await cli(['ingest', '--since-hours', 'soon'], { deps: harness.deps });
    expect(code).toBe(EXIT_CONFIG);
    expect(out).toContain('--since-hours');
  });
});
