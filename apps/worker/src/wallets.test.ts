import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_TOKENS_TRADED, loadConfig, type AppConfig, type WalletActivity, type WalletPosition } from '@provenance/core';
import { FakeStore } from './test-fakes';
import {
  activityWindowEnd,
  infrastructureReason,
  walletsActivity,
  walletsBackfill,
  walletsFunders,
  walletsImport,
  walletsRank,
  walletsShow,
  type WalletsContext,
  type WalletsDeps,
} from './wallets';

const BRETT = '0x532f27101965dd16442E59d40670FaF5eBB142E4';
const PEPE = '0x6982508145454Ce325dDbE47a25d4ec3d2311933';
const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';
const NOW = new Date('2026-06-01T00:00:00.000Z');

function pairRow(chainId: string, address: string, symbol: string, pairAddress: string) {
  return { chainId, pairAddress, baseToken: { address, symbol, name: symbol }, quoteToken: { address: 'q', symbol: 'WETH' }, liquidity: { usd: 1000 } };
}

/** DexScreener fake keyed by lowercase address. */
function pairs(table: Record<string, unknown[]>) {
  return async (addresses: string[]) => ({ pairs: addresses.flatMap((a) => table[a.toLowerCase()] ?? []) });
}

function app(keys: { etherscan?: string; helius?: string; alchemy?: string } = {}): AppConfig {
  return { ...loadConfig({}), etherscanApiKey: keys.etherscan, heliusApiKey: keys.helius, alchemyApiKey: keys.alchemy };
}

function noHistory(overrides: Partial<WalletsDeps['history']> = {}): WalletsDeps['history'] {
  const empty = async () => ({ positions: [] as WalletPosition[] });
  return {
    fetchEvmEarlyBuyers: empty,
    fetchEvmEarlyBuyersAlchemy: empty,
    fetchSolanaEarlyBuyers: empty,
    fetchSolanaTopHolders: async () => [],
    fetchWalletActivity: async () => undefined,
    ...overrides,
  };
}

function make(opts: { keys?: { etherscan?: string; helius?: string; alchemy?: string }; table?: Record<string, unknown[]>; history?: WalletsDeps['history']; isContract?: WalletsDeps['isContract']; dryRun?: boolean } = {}) {
  const store = new FakeStore();
  const lines: string[] = [];
  const ctx: WalletsContext = {
    app: app(opts.keys),
    store,
    print: (line) => lines.push(line),
    dryRun: opts.dryRun ?? false,
    now: NOW,
    deps: { fetchPairs: pairs(opts.table ?? {}), history: opts.history ?? noHistory(), isContract: opts.isContract ?? (async () => new Set<string>()) },
  };
  return { ctx, store, lines };
}

const winner = (chain: 'ethereum' | 'base' | 'solana', address: string, symbol: string, launchedAt?: string) => ({
  tokenId: chain === 'solana' ? `solana:${address}` : `${chain}:${address.toLowerCase()}`,
  chain,
  address,
  symbol,
  addedAt: '2026-01-01T00:00:00.000Z',
  ...(launchedAt ? { launchedAt } : {}),
});

describe('wallets import', () => {
  function withFile(rows: unknown[]) {
    const dir = mkdtempSync(join(tmpdir(), 'wallets-import-'));
    const file = join(dir, 'winners.json');
    writeFileSync(file, JSON.stringify(rows));
    return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }
  const table = {
    [BRETT.toLowerCase()]: [pairRow('base', BRETT, 'BRETT', '0xpool')],
    [PEPE.toLowerCase()]: [pairRow('ethereum', PEPE, 'SOMETHINGELSE', '0xpool2')],
  };

  test('saves a verified winner (base included); refuses a symbol mismatch and an address with no pair', async () => {
    const { ctx, store, lines } = make({ table });
    const f = withFile([
      { chain: 'base', address: BRETT, symbol: 'brett', note: 'seed' },
      { chain: 'ethereum', address: PEPE, symbol: 'PEPE' },
      { chain: 'solana', address: WIF, symbol: 'WIF' },
      { chain: 'nowhere', address: 'x', symbol: 'X' },
    ]);
    try {
      expect(await walletsImport(ctx, f.file)).toBe(0);
    } finally {
      f.cleanup();
    }
    expect(store.winners.map((w) => [w.tokenId, w.symbol, w.note])).toEqual([[`base:${BRETT.toLowerCase()}`, 'brett', 'seed']]);
    expect(lines.join('\n')).toContain('DexScreener says that address is SOMETHINGELSE');
    expect(lines.join('\n')).toContain('lists no pair');
    expect(lines.at(-1)).toBe('imported 1 winner(s), 3 skipped');
  });

  test('a "$"-prefixed DexScreener symbol still matches ($WIF is WIF)', async () => {
    const { ctx, store } = make({ table: { [WIF.toLowerCase()]: [pairRow('solana', WIF, '$WIF', 'pool')] } });
    const f = withFile([{ chain: 'solana', address: WIF, symbol: 'WIF' }]);
    try {
      expect(await walletsImport(ctx, f.file)).toBe(0);
    } finally {
      f.cleanup();
    }
    expect(store.winners.map((w) => w.symbol)).toEqual(['WIF']);
  });

  test('--dry-run writes nothing; a missing or malformed file is a usage error', async () => {
    const { ctx, store } = make({ table, dryRun: true });
    const f = withFile([{ chain: 'base', address: BRETT, symbol: 'BRETT' }]);
    try {
      await walletsImport(ctx, f.file);
    } finally {
      f.cleanup();
    }
    expect(store.winners).toEqual([]);
    expect(store.calls).not.toContain('saveWinners');
    expect(await walletsImport(make().ctx, undefined)).toBe(2);
    expect(await walletsImport(make().ctx, '/definitely/not/here.json')).toBe(2);
  });
});

describe('wallets backfill', () => {
  const brett = winner('base', BRETT, 'BRETT');
  const wif = winner('solana', WIF, 'WIF');
  const table = {
    [BRETT.toLowerCase()]: [pairRow('base', BRETT, 'BRETT', '0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa')],
  };
  const buyer = (wallet: string, tokenId: string): WalletPosition => ({ wallet, chain: 'base', tokenId, role: 'early-buyer', rank: 1, minutesAfterLaunch: 1 });

  test('without HELIUS_API_KEY solana is one skip line and the EVM chains carry on', async () => {
    const seen: unknown[] = [];
    const history = noHistory({
      fetchEvmEarlyBuyers: async (input) => {
        seen.push(input);
        return { positions: [buyer('0xw1', brett.tokenId)], launchedAt: '2024-02-10T00:00:00.000Z' };
      },
      fetchSolanaEarlyBuyers: async () => {
        throw new Error('must not be called');
      },
    });
    const { ctx, store, lines } = make({ keys: { etherscan: 'E' }, table, history });
    store.winners = [wif, brett, winner('solana', 'OTHERMINT', 'X')];
    await walletsBackfill(ctx, {});
    expect(lines.filter((l) => l.includes('solana skipped'))).toEqual(['solana skipped: HELIUS_API_KEY not set']);
    expect(store.walletPositions).toHaveLength(1);
    expect(store.winners.find((w) => w.symbol === 'BRETT')?.launchedAt).toBe('2024-02-10T00:00:00.000Z');
    // Base was asked through the base chain with the DexScreener pool, lowercased.
    expect(seen[0]).toMatchObject({ chain: 'base', token: BRETT, pools: ['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'], limit: 200 });
  });

  test('without ETHERSCAN_API_KEY ethereum is skipped by name, once; base still runs (Blockscout needs no key)', async () => {
    const seen: string[] = [];
    const history = noHistory({
      fetchEvmEarlyBuyers: async (input) => {
        seen.push(input.chain);
        return { positions: [] };
      },
    });
    const { ctx, store, lines } = make({ keys: { helius: 'H' }, history });
    store.winners = [
      brett,
      winner('base', '0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed', 'DEGEN'),
      winner('ethereum', PEPE, 'PEPE'),
      winner('ethereum', '0xE0f63a424a4439cBE457D80E4f4b51ad25b2c56C', 'SPX'),
    ];
    await walletsBackfill(ctx, {});
    expect(lines.filter((l) => l.includes('skipped'))).toEqual(['ethereum skipped: ETHERSCAN_API_KEY not set']);
    expect(seen).toEqual(['base', 'base']);
    expect(lines.some((l) => l.startsWith('explorer requests (approx):'))).toBe(true);
    expect(store.walletPositions).toEqual([]);
  });

  test('a base winner goes to Alchemy when ALCHEMY_API_KEY is set, and Blockscout (fetchEvmEarlyBuyers) when it is not', async () => {
    const alchemyCalls: { chain: string; token: string; key: string }[] = [];
    const etherscanCalls: string[] = [];
    const history = noHistory({
      fetchEvmEarlyBuyersAlchemy: async (input) => {
        alchemyCalls.push({ chain: input.chain, token: input.token, key: input.alchemyApiKey });
        return { positions: [buyer('0xw1', brett.tokenId)], launchedAt: '2024-02-24T06:47:51.000Z' };
      },
      fetchEvmEarlyBuyers: async (input) => {
        etherscanCalls.push(input.chain);
        return { positions: [] };
      },
    });
    const withKey = make({ keys: { alchemy: 'A' }, table, history });
    withKey.store.winners = [brett, winner('ethereum', PEPE, 'PEPE')];
    await walletsBackfill(withKey.ctx, {});
    expect(alchemyCalls).toEqual([{ chain: 'base', token: BRETT, key: 'A' }]);
    // Ethereum without an Etherscan key is still skipped; the Alchemy key does not change it.
    expect(withKey.lines.filter((l) => l.includes('skipped'))).toEqual(['ethereum skipped: ETHERSCAN_API_KEY not set']);
    expect(etherscanCalls).toEqual([]);
    expect(withKey.store.walletPositions.map((p) => p.wallet)).toEqual(['0xw1']);
    expect(withKey.store.winners.find((w) => w.tokenId === brett.tokenId)?.launchedAt).toBe('2024-02-24T06:47:51.000Z');
    expect(withKey.lines.some((l) => /alchemy \d+$/.test(l))).toBe(true);

    alchemyCalls.length = 0;
    const without = make({ keys: {}, table, history });
    without.store.winners = [brett];
    await walletsBackfill(without.ctx, {});
    expect(alchemyCalls).toEqual([]);
    expect(etherscanCalls).toEqual(['base']);
  });

  test('only winners without positions are done, the token option redoes one, a dry run writes nothing', async () => {
    const history = noHistory({ fetchEvmEarlyBuyers: async () => ({ positions: [buyer('0xw1', brett.tokenId)] }) });
    const { ctx, store } = make({ keys: { etherscan: 'E' }, table, history });
    store.winners = [brett];
    store.walletPositions = [buyer('0xold', brett.tokenId)];
    await walletsBackfill(ctx, {});
    expect(store.walletPositions.map((p) => p.wallet)).toEqual(['0xold']);
    await walletsBackfill(ctx, { token: brett.tokenId });
    expect(store.walletPositions.map((p) => p.wallet)).toEqual(['0xold', '0xw1']);

    const dry = make({ keys: { etherscan: 'E' }, table, history, dryRun: true });
    dry.store.winners = [brett];
    await walletsBackfill(dry.ctx, {});
    expect(dry.store.walletPositions).toEqual([]);
    expect(await walletsBackfill(make().ctx, { token: 'base:0xnope' })).toBe(2);
  });
});

describe('wallets activity', () => {
  const eth = winner('ethereum', PEPE, 'PEPE', '2024-03-01T00:00:00.000Z');
  const brett = winner('base', BRETT, 'BRETT', '2024-02-01T00:00:00.000Z');
  const wif = winner('solana', WIF, 'WIF');
  const pos = (wallet: string, w: { tokenId: string }, chain: 'ethereum' | 'base' | 'solana'): WalletPosition => ({ wallet, chain, tokenId: w.tokenId, role: 'early-buyer', rank: 1 });

  test('measures wallets with 2+ winners, most first, anchored to the newest winner; solana skipped once without a key', async () => {
    const calls: { wallet: string; chain: string; until?: Date; windowDays?: number }[] = [];
    const history = noHistory({
      fetchWalletActivity: async (input) => {
        calls.push({ wallet: input.wallet, chain: input.chain, until: input.until, windowDays: input.windowDays });
        return { wallet: input.wallet, chain: input.chain, tokensTraded: 7, windowDays: 365, measuredAt: NOW.toISOString(), truncated: false };
      },
    });
    const { ctx, store, lines } = make({ keys: { etherscan: 'E' }, history });
    store.winners = [eth, brett, wif];
    store.walletPositions = [
      pos('0xaaa', eth, 'ethereum'),
      pos('0xaaa', { tokenId: 'ethereum:0xother' }, 'ethereum'), // not a winner: ignored
      pos('0xbbb', eth, 'ethereum'),
      pos('0xbbb', { tokenId: eth.tokenId }, 'ethereum'),
      pos('0xccc', brett, 'base'),
      pos('0xccc', brett, 'base'),
      pos('sol1', wif, 'solana'),
    ];
    // 0xbbb: two positions on one winner is still one winner, so nobody has 2 yet.
    expect(await walletsActivity(ctx, {})).toBe(0);
    expect(calls).toEqual([]);
    expect(lines.at(-1)).toContain('nothing to measure');

    store.walletPositions.push(pos('0xbbb', brett, 'base'), pos('0xbbb', brett, 'ethereum'));
    store.walletPositions.push(pos('sol1', winner('solana', 'M2', 'M2'), 'solana'));
    store.winners.push(winner('solana', 'M2', 'M2'));
    await walletsActivity(ctx, {});
    expect(calls.map((c) => c.wallet)).toEqual(['0xbbb']);
    expect(lines.filter((l) => l.includes('solana skipped'))).toEqual(['solana skipped: HELIUS_API_KEY not set']);
    expect(store.walletActivity.map((a) => a.wallet)).toEqual(['0xbbb']);
    // No buy times stored: the window ends 30 days after this wallet's latest winner launch (2024-03-01), not now.
    expect(calls[0]?.until?.toISOString()).toBe('2024-03-31T00:00:00.000Z');
    expect(calls[0]?.windowDays).toBe(365);
  });

  test('each wallet is measured over a window ending 30 days after its own latest winner entry; --refresh re-measures fresh rows', async () => {
    const calls: { wallet: string; until?: Date }[] = [];
    const history = noHistory({
      fetchWalletActivity: async (input) => {
        calls.push({ wallet: input.wallet, until: input.until });
        return { wallet: input.wallet, chain: input.chain, tokensTraded: 7, windowDays: 365, measuredAt: NOW.toISOString(), truncated: false, firstBuys: {} };
      },
    });
    const { ctx, store } = make({ keys: { etherscan: 'E' }, history });
    const old = winner('ethereum', '0x0000000000000000000000000000000000000a01', 'OLD', '2023-04-01T00:00:00.000Z');
    const recent = winner('ethereum', '0x0000000000000000000000000000000000000a02', 'NEW', '2025-01-10T00:00:00.000Z');
    store.winners = [eth, old, recent];
    const at = (wallet: string, w: { tokenId: string }, firstBuyAt: string): WalletPosition => ({ ...pos(wallet, w, 'ethereum'), firstBuyAt });
    store.walletPositions = [
      // An early-2023 wallet: judged on 2022-23, not on the 2025 winner's era.
      at('0xold', old, '2023-04-01T00:05:00.000Z'),
      at('0xold', eth, '2023-05-02T10:00:00.000Z'),
      // A 2025 wallet.
      at('0xnew', eth, '2024-03-01T00:01:00.000Z'),
      at('0xnew', recent, '2025-01-10T01:00:00.000Z'),
    ];
    await walletsActivity(ctx, {});
    const until = Object.fromEntries(calls.map((c) => [c.wallet, c.until?.toISOString()]));
    expect(until).toEqual({ '0xold': '2023-06-02T00:00:00.000Z', '0xnew': '2025-02-10T00:00:00.000Z' });

    // Rows are fresh now: a second run measures nothing, --refresh measures both again.
    calls.length = 0;
    await walletsActivity(ctx, {});
    expect(calls).toEqual([]);
    await walletsActivity(ctx, { refresh: true });
    expect(calls.map((c) => c.wallet).sort()).toEqual(['0xnew', '0xold']);
  });

  test('base wallets are skipped before any request: one line, counted as skipped, other chains still measured', async () => {
    const calls: string[] = [];
    const codeChecks: string[] = [];
    const history = noHistory({
      fetchWalletActivity: async (input) => {
        calls.push(`${input.chain}:${input.wallet}`);
        return { wallet: input.wallet, chain: input.chain, tokensTraded: 4, windowDays: 365, measuredAt: NOW.toISOString(), truncated: false };
      },
    });
    const { ctx, store, lines } = make({
      keys: { etherscan: 'E', alchemy: 'A' },
      history,
      isContract: async (chain) => {
        codeChecks.push(chain);
        return new Set<string>();
      },
    });
    const degen = winner('base', '0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed', 'DEGEN', '2024-03-01T00:00:00.000Z');
    store.winners = [brett, degen, eth];
    store.walletPositions = [
      pos('0xb1', brett, 'base'),
      pos('0xb1', degen, 'base'),
      pos('0xb2', brett, 'base'),
      pos('0xb2', degen, 'base'),
      pos('0xe1', eth, 'ethereum'),
    ];
    const spx = winner('ethereum', '0xE0f63a424a4439cBE457D80E4f4b51ad25b2c56C', 'SPX', '2024-03-01T00:00:00.000Z');
    store.winners.push(spx);
    store.walletPositions.push(pos('0xe1', spx, 'ethereum'));
    await walletsActivity(ctx, {});
    expect(calls).toEqual(['ethereum:0xe1']);
    expect(codeChecks).toEqual(['ethereum']);
    expect(lines.filter((l) => l.startsWith('base:'))).toEqual(['base: activity not measured (Base wallets stay unranked)']);
    expect(lines.some((l) => l.includes('2 skipped'))).toBe(true);
    expect(store.walletActivity.map((a) => a.chain)).toEqual(['ethereum']);
  });

  test('base activity makes no request at all when only base wallets are candidates', async () => {
    const history = noHistory({
      fetchWalletActivity: async () => {
        throw new Error('must not be called');
      },
    });
    const { ctx, store, lines } = make({ keys: { alchemy: 'A' }, history });
    const degen = winner('base', '0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed', 'DEGEN');
    store.winners = [brett, degen];
    store.walletPositions = [pos('0xb1', brett, 'base'), pos('0xb1', degen, 'base')];
    await walletsActivity(ctx, {});
    expect(lines).toContain('base: activity not measured (Base wallets stay unranked)');
    expect(lines.at(-2)).toContain('measured 0 of 1 wallet(s), 1 skipped');
    expect(lines.at(-1)).toBe('explorer requests (approx): etherscan 0, blockscout 0, alchemy 0');
    expect(store.walletActivity).toEqual([]);
  });

  test('known excluded wallets are dropped before any request, with one line saying how many', async () => {
    const calls: string[] = [];
    const history = noHistory({
      fetchWalletActivity: async (input) => {
        calls.push(input.wallet);
        return { wallet: input.wallet, chain: input.chain, tokensTraded: 4, windowDays: 365, measuredAt: NOW.toISOString(), truncated: false };
      },
    });
    const { ctx, store, lines } = make({ keys: { etherscan: 'E' }, history });
    const other = { ...eth, tokenId: `${eth.tokenId}x` };
    store.winners = [eth, other];
    const BURN = '0x000000000000000000000000000000000000dead';
    const ROUTER = '0x7a250d5630b4cf539739df2c5dacb4c659f2488d';
    for (const w of [BURN, ROUTER, '0xperson']) store.walletPositions.push(pos(w, eth, 'ethereum'), pos(w, other, 'ethereum'));
    await walletsActivity(ctx, {});
    expect(calls).toEqual(['0xperson']);
    expect(lines.filter((l) => l.startsWith('dropped'))).toEqual(['dropped 2 known excluded wallet(s) before any request']);
  });

  test('contracts get an excluded-by-rank row and cost no explorer call; a failed RPC check changes nothing', async () => {
    const calls: string[] = [];
    const history = noHistory({
      fetchWalletActivity: async (input) => {
        calls.push(input.wallet);
        return { wallet: input.wallet, chain: input.chain, tokensTraded: 4, windowDays: 365, measuredAt: NOW.toISOString(), truncated: false };
      },
    });
    const other = { ...eth, tokenId: `${eth.tokenId}x` };
    const seed = (store: FakeStore) => {
      store.winners = [eth, other];
      for (const w of ['0xbot', '0xperson']) store.walletPositions.push(pos(w, eth, 'ethereum'), pos(w, other, 'ethereum'));
    };
    const asked: string[][] = [];
    const ok = make({ keys: { etherscan: 'E' }, history, isContract: async (_chain, addresses) => { asked.push([...addresses]); return new Set(['0xbot']); } });
    seed(ok.store);
    await walletsActivity(ok.ctx, {});
    expect(asked).toEqual([['0xbot', '0xperson']]); // one batch per chain
    expect(calls).toEqual(['0xperson']);
    const bot = ok.store.walletActivity.find((a) => a.wallet === '0xbot');
    expect(bot?.tokensTraded).toBeGreaterThan(MAX_TOKENS_TRADED);
    expect(ok.lines.some((l) => l.includes('1 contract(s)'))).toBe(true);

    await walletsRank(ok.ctx);
    expect(ok.store.trackedWallets.find((w) => w.wallet === '0xbot')).toMatchObject({ status: 'excluded' });

    calls.length = 0;
    const broken = make({ keys: { etherscan: 'E' }, history, isContract: async () => { throw new Error('rpc down'); } });
    seed(broken.store);
    await walletsActivity(broken.ctx, {});
    expect(calls.sort()).toEqual(['0xbot', '0xperson']);
  });

  test('a fresh row is not re-measured, a stale one is, and --max caps the work', async () => {
    const calls: string[] = [];
    const history = noHistory({
      fetchWalletActivity: async (input) => {
        calls.push(input.wallet);
        return { wallet: input.wallet, chain: input.chain, tokensTraded: 1, windowDays: 365, measuredAt: NOW.toISOString(), truncated: false, firstBuys: {} };
      },
    });
    const { ctx, store } = make({ keys: { etherscan: 'E' }, history });
    store.winners = [eth, brett];
    for (const w of ['0xa', '0xb', '0xc']) store.walletPositions.push(pos(w, eth, 'ethereum'), pos(w, { tokenId: eth.tokenId + 'x' }, 'ethereum'));
    store.winners.push({ ...eth, tokenId: eth.tokenId + 'x' });
    const act = (wallet: string, measuredAt: string): WalletActivity => ({ wallet, chain: 'ethereum', tokensTraded: 3, windowDays: 365, measuredAt, truncated: false, firstBuys: {} });
    store.walletActivity = [act('0xa', '2026-05-20T00:00:00.000Z'), act('0xb', '2026-01-01T00:00:00.000Z')];
    await walletsActivity(ctx, { max: 1 });
    expect(calls).toEqual(['0xb']); // 0xa is fresh; 0xb stale comes first, capped at 1
  });

  test('activityWindowEnd: newest launch + 30 days, never later than now, now when nothing is dated', () => {
    expect(activityWindowEnd([eth, brett], NOW).toISOString()).toBe('2024-03-31T00:00:00.000Z');
    expect(activityWindowEnd([wif], NOW)).toBe(NOW);
    expect(activityWindowEnd([winner('base', BRETT, 'B', '2026-05-30T00:00:00.000Z')], NOW)).toEqual(NOW);
  });
});

describe('wallets rank and show', () => {
  const w1 = winner('ethereum', PEPE, 'PEPE', '2024-03-01T00:00:00.000Z');
  const w2 = winner('ethereum', '0xE0f63a424a4439cBE457D80E4f4b51ad25b2c56C', 'SPX', '2024-04-01T00:00:00.000Z');
  const p = (wallet: string, tokenId: string): WalletPosition => ({ wallet, chain: 'ethereum', tokenId, role: 'early-buyer', rank: 1, minutesAfterLaunch: 2 });
  const act = (wallet: string, tokensTraded: number): WalletActivity => ({ wallet, chain: 'ethereum', tokensTraded, windowDays: 365, measuredAt: NOW.toISOString(), truncated: false });

  function seeded(dryRun = false) {
    const m = make({ dryRun });
    m.store.winners = [w1, w2];
    m.store.walletPositions = [
      p('0xpicker', w1.tokenId), p('0xpicker', w2.tokenId),
      p('0xspray', w1.tokenId), p('0xspray', w2.tokenId),
      p('0xblind', w1.tokenId), p('0xblind', w2.tokenId),
      p('0x7a250d5630b4cf539739df2c5dacb4c659f2488d', w1.tokenId), p('0x7a250d5630b4cf539739df2c5dacb4c659f2488d', w2.tokenId),
      p('0xsingle', w1.tokenId),
    ];
    m.store.walletActivity = [act('0xpicker', 12), act('0xspray', 4000), act('0x7a250d5630b4cf539739df2c5dacb4c659f2488d', 5)];
    return m;
  }

  test('rank stores picker as tracked, spray and routers as excluded, unmeasured as unverified', async () => {
    const { ctx, store, lines } = seeded();
    await walletsRank(ctx);
    const byWallet = Object.fromEntries(store.trackedWallets.map((w) => [w.wallet, w]));
    expect(byWallet['0xpicker']?.status).toBe('tracked');
    expect(byWallet['0xspray']).toMatchObject({ status: 'excluded', excludedReason: 'spray' });
    expect(byWallet['0xblind']?.status).toBe('unverified');
    expect(byWallet['0x7a250d5630b4cf539739df2c5dacb4c659f2488d']).toMatchObject({ status: 'excluded', excludedReason: 'protocol:uniswap' });
    expect(byWallet['0xsingle']).toBeUndefined();
    expect(lines[0]).toContain('1 tracked, 1 unverified');
    expect(lines.some((l) => l.includes('0xpicker'))).toBe(true);
  });

  test('--dry-run ranks and prints but writes nothing', async () => {
    const { ctx, store, lines } = seeded(true);
    await walletsRank(ctx);
    expect(store.trackedWallets).toEqual([]);
    expect(lines[0]).toContain('dry run');
  });

  test('show lists the ranking, one wallet with the winners it hit, and says so when empty', async () => {
    const { ctx, store, lines } = seeded();
    await walletsShow(ctx, {});
    expect(lines).toEqual(['no ranking yet: run `wallets rank`']);
    await walletsRank(ctx);
    lines.length = 0;
    await walletsShow(ctx, { top: 1 });
    expect(lines).toHaveLength(3); // header, one row, and the winners it hit
    expect(lines[1]).toContain('0xpicker');
    expect(lines[2]).toMatch(/hit: PEPE \(ethereum( \+\d+(m|\.\dh))?\), SPX \(ethereum( \+\d+(m|\.\dh))?\)/);
    lines.length = 0;
    expect(await walletsShow(ctx, { wallet: '0xPICKER' })).toBe(0);
    expect(lines.join('\n')).toMatch(/hit: PEPE \(ethereum[^)]*\), SPX \(ethereum[^)]*\)/);
    expect(await walletsShow(ctx, { wallet: '0xnobody' })).toBe(1);
    expect(store.calls).toContain('replaceTrackedWallets');
  });

  test('infrastructureReason knows routers, exchanges and burn addresses, not ordinary wallets', () => {
    expect(infrastructureReason('0x7A250d5630B4cF539739dF2C5dAcb4c659F2488D', 'ethereum')).toBe('protocol:uniswap');
    expect(infrastructureReason('5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9', 'solana')).toBe('cex:binance');
    expect(infrastructureReason('0x000000000000000000000000000000000000dEaD', 'base')).toBe('burn');
    expect(infrastructureReason('0xsomebody', 'ethereum')).toBeUndefined();
  });
});

describe('wallets activity fingerprints', () => {
  test('a fresh EVM row with no fingerprint is read again; spray rows are left alone', async () => {
    const w1 = winner('ethereum', PEPE, 'PEPE', '2024-03-01T00:00:00.000Z');
    const w2 = winner('ethereum', '0xE0f63a424a4439cBE457D80E4f4b51ad25b2c56C', 'SPX', '2024-04-01T00:00:00.000Z');
    const seen: string[] = [];
    const m = make({
      keys: { etherscan: 'k' },
      history: noHistory({
        fetchWalletActivity: async (input) => {
          seen.push(input.wallet);
          return { wallet: input.wallet, chain: input.chain, tokensTraded: 3, windowDays: 365, measuredAt: NOW.toISOString(), truncated: false, firstBuys: { '0xt': 1 } };
        },
      }),
    });
    const p = (wallet: string, tokenId: string): WalletPosition => ({ wallet, chain: 'ethereum', tokenId, role: 'early-buyer', rank: 1, minutesAfterLaunch: 2 });
    m.store.winners = [w1, w2];
    m.store.walletPositions = [p('0xold', w1.tokenId), p('0xold', w2.tokenId), p('0xspray', w1.tokenId), p('0xspray', w2.tokenId), p('0xdone', w1.tokenId), p('0xdone', w2.tokenId)];
    const row = (wallet: string, tokensTraded: number, firstBuys?: Record<string, number>): WalletActivity => ({
      wallet, chain: 'ethereum', tokensTraded, windowDays: 365, measuredAt: NOW.toISOString(), truncated: false, ...(firstBuys ? { firstBuys } : {}),
    });
    m.store.walletActivity = [row('0xold', 3), row('0xspray', MAX_TOKENS_TRADED + 1), row('0xdone', 3, { '0xt': 1 })];
    await walletsActivity(m.ctx, {});
    expect(seen).toEqual(['0xold']);
  });
});

describe('wallets funders', () => {
  const tracked = (wallet: string, score: number) => ({
    wallet, chain: 'ethereum' as const, score, winnersHit: 2, tokens: [], status: 'tracked' as const, updatedAt: NOW.toISOString(),
  });

  function seeded(funders: Record<string, string | undefined>, hubs: string[] = []) {
    const m = make();
    m.store.trackedWallets = [tracked('0xa1', 3), tracked('0xa2', 2), tracked('0xb1', 1)];
    const looked: string[][] = [];
    m.ctx.deps.lookupFunders = async (_chain, addresses) => {
      looked.push([...addresses]);
      return new Map(addresses.map((a) => [a, funders[a]] as const));
    };
    m.ctx.deps.hubFunders = async () => new Set(hubs);
    return { ...m, looked };
  }

  test('two wallets with one funder two hops up read as one operator; writes nothing', async () => {
    const { ctx, store, lines, looked } = seeded({ '0xa1': '0xf1', '0xa2': '0xf2', '0xb1': '0xcex', '0xf1': '0xroot', '0xf2': '0xroot' }, ['0xcex']);
    expect(await walletsFunders(ctx, {})).toBe(0);
    expect(looked).toEqual([['0xa1', '0xa2', '0xb1'], ['0xf1', '0xf2', '0xcex']]);
    const out = lines.join('\n');
    expect(out).toContain('shared funder 0xroot: wallets #1, #2');
    expect(out).not.toContain('#3 read');
    expect(out).toContain('1 hub funder(s) ignored');
    expect(store.calls).not.toContain('replaceTrackedWallets');
  });

  test('a shared exchange funder links nobody', async () => {
    const { ctx, lines } = seeded({ '0xa1': '0xcex', '0xa2': '0xcex', '0xb1': undefined }, ['0xcex']);
    await walletsFunders(ctx, { top: 3 });
    expect(lines.join('\n')).toContain('no shared funder');
  });

  test('--wallet picks wallets by address, case-insensitively', async () => {
    const { ctx, looked } = seeded({ '0xa2': '0xx', '0xb1': '0xx' });
    await walletsFunders(ctx, { wallet: '0xA2, 0xb1' });
    expect(looked[0]).toEqual(['0xa2', '0xb1']);
  });
});
