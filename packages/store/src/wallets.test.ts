import { describe, expect, test } from 'bun:test';
import type { TrackedWallet, WalletActivity, WalletPosition, WinnerToken } from '@provenance/core';
import { LibsqlStore } from './libsql-store';

async function open(): Promise<LibsqlStore> {
  const store = new LibsqlStore({ url: ':memory:' });
  await store.migrate();
  return store;
}

const winner = (symbol: string, extra: Partial<WinnerToken> = {}): WinnerToken => ({
  tokenId: `solana:${symbol}`,
  chain: 'solana',
  address: symbol,
  symbol,
  addedAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});

const position = (wallet: string, tokenId: string, extra: Partial<WalletPosition> = {}): WalletPosition => ({
  wallet,
  chain: 'ethereum',
  tokenId,
  role: 'early-buyer',
  rank: 1,
  minutesAfterLaunch: 2,
  firstBuyAt: '2024-03-01T00:00:00.000Z',
  ...extra,
});

describe('winners', () => {
  test('round-trips, and a re-import does not erase a backfilled launch time or the original addedAt', async () => {
    const store = await open();
    await store.saveWinners([winner('WIF', { note: 'seed' })]);
    await store.saveWinners([winner('WIF', { launchedAt: '2023-11-20T00:00:00.000Z', addedAt: '2026-06-01T00:00:00.000Z' })]);
    await store.saveWinners([winner('WIF')]); // plain re-import
    const [w] = await store.listWinners();
    expect(w).toEqual(winner('WIF', { launchedAt: '2023-11-20T00:00:00.000Z', note: 'seed' }));
    await store.close();
  });
});

describe('wallet positions', () => {
  test('upsert on (wallet, token, role), filters by token, wallet and chain', async () => {
    const store = await open();
    await store.saveWalletPositions([
      position('0xABC', 'ethereum:0xa'),
      position('0xdef', 'ethereum:0xa', { rank: 2 }),
      position('0xabc', 'ethereum:0xb'),
      position('0xabc', 'ethereum:0xa', { role: 'top-holder', minutesAfterLaunch: undefined, firstBuyAt: undefined, rank: 5 }),
    ]);
    // 0xABC and 0xabc are one EVM wallet: the second write replaced the first.
    await store.saveWalletPositions([position('0xabc', 'ethereum:0xa', { rank: 9 })]);

    const all = await store.listWalletPositions();
    expect(all).toHaveLength(4);
    const forA = await store.listWalletPositions({ tokenId: 'ethereum:0xa' });
    expect(forA.map((p) => [p.wallet.toLowerCase(), p.role, p.rank])).toEqual([
      ['0xabc', 'early-buyer', 9],
      ['0xdef', 'early-buyer', 2],
      ['0xabc', 'top-holder', 5],
    ].sort((x, y) => (x[1] as string).localeCompare(y[1] as string) || (x[2] as number) - (y[2] as number)));
    expect((await store.listWalletPositions({ wallet: '0xAbC' })).length).toBe(3);
    expect(await store.listWalletPositions({ chain: 'solana' })).toEqual([]);
    const holder = forA.find((p) => p.role === 'top-holder');
    expect(holder?.minutesAfterLaunch).toBeUndefined();
    expect(holder?.firstBuyAt).toBeUndefined();
    await store.close();
  });

  test('Solana keys are case-sensitive: two wallets differing in case stay two', async () => {
    const store = await open();
    const sol = (wallet: string) => position(wallet, 'solana:M', { chain: 'solana' });
    await store.saveWalletPositions([sol('AbC'), sol('aBc')]);
    expect(await store.listWalletPositions({ tokenId: 'solana:M' })).toHaveLength(2);
    await store.close();
  });
});

describe('wallet activity', () => {
  test('a re-measure replaces the count', async () => {
    const store = await open();
    const a = (n: number, truncated = false): WalletActivity => ({ wallet: '0xAbC', chain: 'base', tokensTraded: n, windowDays: 365, measuredAt: '2026-01-01T00:00:00.000Z', truncated });
    await store.saveWalletActivity([a(10)]);
    await store.saveWalletActivity([{ ...a(40, true), wallet: '0xabc' }]);
    const rows = await store.listWalletActivity();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tokensTraded: 40, truncated: true, windowDays: 365, chain: 'base' });
    await store.close();
  });
});

describe('wallet first buys', () => {
  test('the fingerprint round-trips with its activity row, and a row without one clears it', async () => {
    const store = await open();
    const a: WalletActivity = { wallet: '0xAbC', chain: 'ethereum', tokensTraded: 2, windowDays: 365, measuredAt: '2026-01-01T00:00:00.000Z', truncated: false };
    await store.saveWalletActivity([{ ...a, firstBuys: { '0xt1': 100, '0xt2': 205 } }]);
    expect((await store.listWalletActivity())[0]?.firstBuys).toEqual({ '0xt1': 100, '0xt2': 205 });
    await store.saveWalletActivity([a]);
    expect((await store.listWalletActivity())[0]?.firstBuys).toBeUndefined();
    await store.close();
  });
});

describe('tracked wallets', () => {
  const tracked = (wallet: string, score: number, status: TrackedWallet['status'] = 'tracked'): TrackedWallet => ({
    wallet,
    chain: 'ethereum',
    score,
    winnersHit: 2,
    tokens: ['ethereum:0xa', 'ethereum:0xb'],
    status,
    ...(status === 'tracked' ? { tokensTraded: 10, hitRate: 0.1 } : {}),
    ...(status === 'excluded' ? { excludedReason: 'spray' } : {}),
    updatedAt: '2026-06-01T00:00:00.000Z',
  });

  test('replace swaps the whole ranking; list is best score first and filters by status', async () => {
    const store = await open();
    await store.replaceTrackedWallets([tracked('0xa', 1), tracked('0xb', 3), tracked('0xc', 0, 'unverified'), tracked('0xd', 0, 'excluded')]);
    expect((await store.listTrackedWallets()).map((w) => w.wallet)).toEqual(['0xb', '0xa', '0xc', '0xd']);
    const only = await store.listTrackedWallets({ status: 'tracked' });
    expect(only.map((w) => w.wallet)).toEqual(['0xb', '0xa']);
    expect(only[0]).toEqual(tracked('0xb', 3));

    await store.replaceTrackedWallets([tracked('0xe', 2)]);
    expect((await store.listTrackedWallets()).map((w) => w.wallet)).toEqual(['0xe']);
    const excluded = tracked('0xd', 0, 'excluded');
    await store.replaceTrackedWallets([excluded]);
    expect((await store.listTrackedWallets())[0]).toEqual(excluded);
    await store.replaceTrackedWallets([]);
    expect(await store.listTrackedWallets()).toEqual([]);
    await store.close();
  });
});
