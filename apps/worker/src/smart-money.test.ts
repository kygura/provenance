import { describe, expect, test } from 'bun:test';
import { silentLogger, walletKey, type TrackedWallet } from '@provenance/core';
import { runPipeline } from './pipeline';
import { applySmartMoney, loadTrackedIndex, type TrackedIndex } from './smart-money';
import { FakeStore, makeChainAnalysis, makeConfig, makeHarness, makeSnapshot } from './test-fakes';

const TOKEN = 'ethereum:0xtoken';
const W = (wallet: string, extra: Partial<TrackedWallet> = {}): TrackedWallet => ({
  wallet,
  chain: 'ethereum',
  score: 2,
  winnersHit: 3,
  tokens: ['ethereum:0xa', 'ethereum:0xb', 'ethereum:0xc'],
  status: 'tracked',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});
const index = (...list: TrackedWallet[]): TrackedIndex => new Map(list.map((w) => [walletKey(w.chain, w.wallet), w] as const));

describe('applySmartMoney', () => {
  test('an empty list leaves the analysis untouched', () => {
    const analysis = { ...makeChainAnalysis(TOKEN), earlyBuyers: [{ address: '0xaaa', boughtPct: 1 }] };
    applySmartMoney(analysis, new Map());
    expect(analysis.smartMoney).toBeUndefined();
    expect(analysis.notes).toEqual([]);
  });

  test('early buyers and non-pool top holders are matched, with one note', () => {
    const analysis = {
      ...makeChainAnalysis(TOKEN),
      earlyBuyers: [{ address: '0xAAA', boughtPct: 2 }, { address: '0xzzz', boughtPct: 1 }],
      topHolders: [
        { address: '0xbbb', balance: 1, pct: 5 },
        { address: '0xpool', balance: 1, pct: 40, excludedFromConcentration: true },
      ],
    };
    applySmartMoney(analysis, index(W('0xaaa', { score: 1 }), W('0xbbb', { score: 3 }), W('0xpool', { score: 9 })));
    expect(analysis.smartMoney?.checked).toBe(3);
    expect(analysis.smartMoney?.matched.map((m) => [m.wallet, m.role])).toEqual([
      ['0xbbb', 'top-holder'],
      ['0xAAA', 'early-buyer'],
    ]);
    expect(analysis.notes).toHaveLength(1);
    expect(analysis.notes[0]).toContain('2 of 3');
  });

  test('checked candidates with no match store the count but add no note', () => {
    const analysis = { ...makeChainAnalysis(TOKEN), earlyBuyers: [{ address: '0xaaa', boughtPct: 2 }] };
    applySmartMoney(analysis, index(W('0xother')));
    expect(analysis.smartMoney).toEqual({ checked: 1, matched: [] });
    expect(analysis.notes).toEqual([]);
  });

  test('matched wallets in one funding cluster are flagged as an insider cluster', () => {
    const analysis = {
      ...makeChainAnalysis(TOKEN),
      earlyBuyers: [{ address: '0xaaa', boughtPct: 2 }, { address: '0xbbb', boughtPct: 2 }],
      funding: { windowBlocks: 150, traced: 2, untraced: 0, clusteredPct: 4, clusters: [{ funder: '0xfunder', wallets: 2, boughtPct: 4, members: ['0xaaa', '0xbbb'] }] },
    };
    applySmartMoney(analysis, index(W('0xaaa'), W('0xbbb')));
    expect(analysis.smartMoney?.sharedFunder).toBe('0xfunder');
    expect(analysis.notes[0]).toContain('insider cluster');
  });

  test('never throws on a malformed analysis', () => {
    const analysis = { ...makeChainAnalysis(TOKEN), topHolders: undefined as never };
    expect(() => applySmartMoney(analysis, index(W('0xaaa')), silentLogger)).not.toThrow();
  });
});

describe('loadTrackedIndex', () => {
  test('keys by walletKey and reads only tracked wallets', async () => {
    const store = new FakeStore();
    store.trackedWallets = [W('0xAbC'), W('0xdef', { status: 'unverified', score: 0 })];
    const idx = await loadTrackedIndex(store, silentLogger);
    expect([...idx.keys()]).toEqual(['evm:0xabc']);
  });

  test('a failing read is an empty index, not an error', async () => {
    const store = new FakeStore();
    store.failOn = { method: 'listTrackedWallets' };
    expect((await loadTrackedIndex(store, silentLogger)).size).toBe(0);
  });
});

describe('the pipeline stores the match on the chain analysis', () => {
  test('a tracked early buyer lands in the saved analysis; a failing list read does not stop the run', async () => {
    const snapshot = makeSnapshot(TOKEN);
    const analyzeToken = async () => ({ ...makeChainAnalysis(TOKEN), earlyBuyers: [{ address: '0xaaa', boughtPct: 3 }] });

    const harness = makeHarness({ snapshots: [snapshot], analyzeToken });
    harness.store.trackedWallets = [W('0xaaa')];
    const on = { ...makeConfig(), walletsMatch: true };
    const record = await runPipeline(on, silentLogger, harness.deps, { runId: 'run_sm', concurrency: 1 });
    expect(record.status).toBe('ok');
    expect(harness.store.chainAnalyses[0]?.smartMoney?.matched.map((m) => m.wallet)).toEqual(['0xaaa']);

    const broken = makeHarness({ snapshots: [snapshot], analyzeToken });
    broken.store.failOn = { method: 'listTrackedWallets' };
    const ok = await runPipeline(on, silentLogger, broken.deps, { runId: 'run_sm2', concurrency: 1 });
    expect(ok.status).toBe('ok');
    expect(broken.store.chainAnalyses[0]?.smartMoney).toBeUndefined();
  });

  test('off by default (WALLETS_MATCH unset): the list is not read and nothing is stored', async () => {
    const snapshot = makeSnapshot(TOKEN);
    const analyzeToken = async () => ({ ...makeChainAnalysis(TOKEN), earlyBuyers: [{ address: '0xaaa', boughtPct: 3 }] });
    const harness = makeHarness({ snapshots: [snapshot], analyzeToken });
    harness.store.trackedWallets = [W('0xaaa')];
    expect(makeConfig().walletsMatch).toBeFalsy();
    await runPipeline(makeConfig(), silentLogger, harness.deps, { runId: 'run_sm3', concurrency: 1 });
    expect(harness.store.calls).not.toContain('listTrackedWallets');
    expect(harness.store.chainAnalyses[0]?.smartMoney).toBeUndefined();
  });
});
