import { describe, expect, test } from 'bun:test';
import {
  HIT_RATE_PRIOR,
  MAX_TOKENS_TRADED,
  RECENCY_HALF_LIFE_DAYS,
  earliness,
  coTradingClusters,
  CO_TRADE_MIN_SAME_BLOCK,
  EARLINESS_CAP_MINUTES,
  matchSmartMoney,
  preferredChain,
  rankWallets,
  walletKey,
  winnerWeight,
  type TrackedWallet,
  type WalletActivity,
  type WalletPosition,
  type WinnerToken,
} from './wallets';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const OLD = '2024-01-01T00:00:00.000Z';

function winner(symbol: string, launchedAt?: string): WinnerToken {
  return {
    tokenId: `solana:${symbol}`,
    chain: 'solana',
    address: symbol,
    symbol,
    ...(launchedAt ? { launchedAt } : {}),
    addedAt: OLD,
  };
}

function pos(wallet: string, token: string, minutes?: number, role: WalletPosition['role'] = 'early-buyer'): WalletPosition {
  return {
    wallet,
    chain: 'solana',
    tokenId: `solana:${token}`,
    role,
    rank: 1,
    ...(minutes !== undefined ? { minutesAfterLaunch: minutes } : {}),
  };
}

function act(wallet: string, tokensTraded: number, truncated = false): WalletActivity {
  return { wallet, chain: 'solana', tokensTraded, windowDays: 365, measuredAt: OLD, truncated };
}

const winners = [winner('A', OLD), winner('B', OLD), winner('C', OLD)];

describe('walletKey', () => {
  test('one lowercase evm: key for an address on every EVM chain; Solana keeps its case', () => {
    expect(walletKey('ethereum', '0xABCdef')).toBe('evm:0xabcdef');
    expect(walletKey('base', '0xAB')).toBe(walletKey('ethereum', '0xab'));
    expect(walletKey('solana', 'AbC')).toBe('solana:AbC');
  });

  test('preferredChain keeps ethereum once seen, else the first chain', () => {
    expect(preferredChain('base', 'ethereum')).toBe('ethereum');
    expect(preferredChain('ethereum', 'base')).toBe('ethereum');
    expect(preferredChain('base', 'base')).toBe('base');
  });
});

describe('earliness and recency', () => {
  test('earliness is capped for the first 15 minutes, halves an hour in, and untimed counts 0.5', () => {
    expect(earliness({ minutesAfterLaunch: 0 })).toBeCloseTo(0.8, 10);
    expect(earliness({ minutesAfterLaunch: 1 })).toBe(earliness({ minutesAfterLaunch: 0 }));
    expect(earliness({ minutesAfterLaunch: EARLINESS_CAP_MINUTES })).toBe(earliness({ minutesAfterLaunch: 0 }));
    expect(earliness({ minutesAfterLaunch: 30 })).toBeLessThan(earliness({ minutesAfterLaunch: 0 }));
    expect(earliness({ minutesAfterLaunch: 60 })).toBeCloseTo(0.5, 10);
    expect(earliness({})).toBe(0.5);
  });

  test('winner weight: unknown launch 1, fresh near 2, one half-life 1.5, old near 1', () => {
    expect(winnerWeight({}, NOW)).toBe(1);
    expect(winnerWeight({ launchedAt: NOW.toISOString() }, NOW)).toBeCloseTo(2, 10);
    const halfLife = new Date(NOW.getTime() - RECENCY_HALF_LIFE_DAYS * 86_400_000).toISOString();
    expect(winnerWeight({ launchedAt: halfLife }, NOW)).toBeCloseTo(1.5, 10);
    expect(winnerWeight({ launchedAt: '2015-01-01T00:00:00Z' }, NOW)).toBeCloseTo(1, 3);
    expect(winnerWeight({ launchedAt: 'not a date' }, NOW)).toBe(1);
  });
});

describe('rankWallets', () => {
  test('a wallet in a single winner is not returned at all', () => {
    const out = rankWallets({ winners, positions: [pos('w1', 'A', 0)], activity: [act('w1', 5)], now: NOW });
    expect(out).toEqual([]);
  });

  test('positions in tokens that are not winners are ignored', () => {
    const out = rankWallets({
      winners,
      positions: [pos('w1', 'A', 0), pos('w1', 'NOT-A-WINNER', 0)],
      activity: [act('w1', 5)],
      now: NOW,
    });
    expect(out).toEqual([]);
  });

  test('the prior shrinks 2 of 2: a wallet that bought 2 tokens is not a 100% hit rate', () => {
    const [w] = rankWallets({
      winners,
      positions: [pos('w1', 'A', 0), pos('w1', 'B', 0)],
      activity: [act('w1', 2)],
      now: NOW,
    });
    expect(w?.status).toBe('tracked');
    expect(w?.hitRate).toBeCloseTo(2 / (2 + HIT_RATE_PRIOR), 10);
    expect(w?.hitRate).toBeLessThan(0.2);
  });

  test('survivorship: 4 winners out of 500 tokens ranks below 2 winners out of 20', () => {
    const four = [winner('A', OLD), winner('B', OLD), winner('C', OLD), winner('D', OLD)];
    const out = rankWallets({
      winners: four,
      positions: [
        ...['A', 'B', 'C', 'D'].map((t) => pos('lucky', t, 0)),
        pos('picker', 'A', 0),
        pos('picker', 'B', 0),
      ],
      activity: [act('lucky', 500), act('picker', 20)],
      now: NOW,
    });
    expect(out.map((w) => w.wallet)).toEqual(['picker', 'lucky']);
    expect(out[0]!.score).toBeGreaterThan(out[1]!.score);
    expect(out[1]!.winnersHit).toBe(4);
  });

  test('a spray wallet is excluded however many winners it hit', () => {
    const [w] = rankWallets({
      winners,
      positions: [pos('bot', 'A', 0), pos('bot', 'B', 0), pos('bot', 'C', 0)],
      activity: [act('bot', MAX_TOKENS_TRADED + 1)],
      now: NOW,
    });
    expect(w).toMatchObject({ status: 'excluded', excludedReason: 'spray', score: 0, winnersHit: 3 });
    const [edge] = rankWallets({
      winners,
      positions: [pos('edge', 'A', 0), pos('edge', 'B', 0)],
      activity: [act('edge', MAX_TOKENS_TRADED)],
      now: NOW,
    });
    expect(edge?.status).toBe('tracked');
  });

  test('without activity a wallet is unverified, scores 0, and sorts last', () => {
    const out = rankWallets({
      winners,
      positions: [pos('known', 'A', 0), pos('known', 'B', 0), pos('blind', 'A', 0), pos('blind', 'B', 0), pos('blind', 'C', 0)],
      activity: [act('known', 10)],
      now: NOW,
    });
    expect(out.map((w) => [w.wallet, w.status, w.score > 0])).toEqual([
      ['known', 'tracked', true],
      ['blind', 'unverified', false],
    ]);
    expect(out[1]!.hitRate).toBeUndefined();
  });

  test('isExcluded marks infrastructure with its reason', () => {
    const [w] = rankWallets({
      winners,
      positions: [pos('router', 'A', 0), pos('router', 'B', 0)],
      activity: [act('router', 3)],
      now: NOW,
      isExcluded: (wallet) => (wallet === 'router' ? 'protocol:raydium' : undefined),
    });
    expect(w).toMatchObject({ status: 'excluded', excludedReason: 'protocol:raydium', score: 0 });
  });

  test('earlier entries and fresher winners score higher', () => {
    const fresh = winner('F', new Date(NOW.getTime() - 10 * 86_400_000).toISOString());
    const old = winner('O', '2020-01-01T00:00:00Z');
    const base = { winners: [fresh, old], activity: [act('early', 10), act('late', 10)], now: NOW };
    const [first, second] = rankWallets({
      ...base,
      positions: [pos('early', 'F', 1), pos('early', 'O', 1), pos('late', 'F', 600), pos('late', 'O', 600)],
    });
    expect(first?.wallet).toBe('early');
    expect(first!.score).toBeGreaterThan(second!.score);
    // Weight: fresh ~1.96, old ~1; earliness at 1 min is the 15-minute cap, 0.8.
    const expectedRaw = (winnerWeight(fresh, NOW) + winnerWeight(old, NOW)) * earliness({ minutesAfterLaunch: 1 });
    expect(first!.score).toBeCloseTo(expectedRaw * (2 / (10 + HIT_RATE_PRIOR)) * 10, 8);
  });

  test('a launch-block sniper and a picker 10 minutes in earn the same earliness', () => {
    const out = rankWallets({
      winners,
      positions: [pos('sniper', 'A', 0), pos('sniper', 'B', 0), pos('picker', 'A', 10), pos('picker', 'B', 10)],
      activity: [act('sniper', 10), act('picker', 10)],
      now: NOW,
    });
    expect(out).toHaveLength(2);
    expect(out[0]!.score).toBeCloseTo(out[1]!.score, 10);
  });

  test('one wallet that is both early buyer and top holder of a token counts that token once, at its best', () => {
    const [w] = rankWallets({
      winners,
      positions: [pos('w', 'A', 0), pos('w', 'A', undefined, 'top-holder'), pos('w', 'B', 0)],
      activity: [act('w', 10)],
      now: NOW,
    });
    expect(w?.winnersHit).toBe(2);
    expect(w?.tokens).toEqual(['solana:A', 'solana:B']);
  });

  test('EVM wallets group case-insensitively', () => {
    const evm = [
      { ...winner('A', OLD), tokenId: 'ethereum:0xa', chain: 'ethereum' as const },
      { ...winner('B', OLD), tokenId: 'ethereum:0xb', chain: 'ethereum' as const },
    ];
    const p = (wallet: string, tokenId: string): WalletPosition => ({ wallet, chain: 'ethereum', tokenId, role: 'early-buyer', rank: 1, minutesAfterLaunch: 0 });
    const out = rankWallets({
      winners: evm,
      positions: [p('0xAbC', 'ethereum:0xa'), p('0xabc', 'ethereum:0xb')],
      activity: [{ wallet: '0xABC', chain: 'ethereum', tokensTraded: 4, windowDays: 365, measuredAt: OLD, truncated: false }],
      now: NOW,
    });
    expect(out).toHaveLength(1);
    expect(out[0]?.status).toBe('tracked');
  });
});

describe('cross-chain EVM wallets', () => {
  const ethW: WinnerToken = { tokenId: 'ethereum:0xe1', chain: 'ethereum', address: '0xe1', symbol: 'E1', launchedAt: OLD, addedAt: OLD };
  const baseW: WinnerToken = { tokenId: 'base:0xb1', chain: 'base', address: '0xb1', symbol: 'B1', launchedAt: OLD, addedAt: OLD };
  const evmPos = (chain: 'ethereum' | 'base', wallet: string, tokenId: string): WalletPosition => ({
    wallet, chain, tokenId, role: 'early-buyer', rank: 1, minutesAfterLaunch: 0,
  });

  test('one address early on an Ethereum winner and a Base winner is one crossover, read on ethereum', () => {
    const out = rankWallets({
      winners: [ethW, baseW],
      // Base position first, checksum case differs: still one wallet.
      positions: [evmPos('base', '0xAbC', 'base:0xb1'), evmPos('ethereum', '0xabc', 'ethereum:0xe1')],
      activity: [{ wallet: '0xabc', chain: 'ethereum', tokensTraded: 10, windowDays: 365, measuredAt: OLD, truncated: false }],
      now: NOW,
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ winnersHit: 2, chain: 'ethereum', status: 'tracked', tokens: ['base:0xb1', 'ethereum:0xe1'] });
  });

  test('a wallet tracked from Ethereum matches among a Base token\'s early buyers', () => {
    const tw: TrackedWallet = { wallet: '0xabc', chain: 'ethereum', score: 1, winnersHit: 2, tokens: [], status: 'tracked', updatedAt: OLD };
    const hit = matchSmartMoney({
      chain: 'base',
      candidates: [{ wallet: '0xABC', role: 'early-buyer' }],
      tracked: new Map([[walletKey('ethereum', '0xabc'), tw]]),
    });
    expect(hit?.matched.map((m) => m.wallet)).toEqual(['0xABC']);
  });
});

describe('matchSmartMoney', () => {
  function tracked(wallet: string, overrides: Partial<TrackedWallet> = {}): [string, TrackedWallet] {
    return [
      walletKey('solana', wallet),
      { wallet, chain: 'solana', score: 2, winnersHit: 3, tokens: ['solana:A', 'solana:B'], status: 'tracked', updatedAt: OLD, ...overrides },
    ];
  }

  test('undefined when there was nothing to check', () => {
    expect(matchSmartMoney({ chain: 'solana', candidates: [], tracked: new Map() })).toBeUndefined();
  });

  test('checked counts distinct candidates; no match gives an empty list', () => {
    const hit = matchSmartMoney({
      chain: 'solana',
      candidates: [
        { wallet: 'x', role: 'early-buyer' },
        { wallet: 'x', role: 'top-holder' },
        { wallet: 'y', role: 'top-holder' },
      ],
      tracked: new Map(),
    });
    expect(hit).toEqual({ checked: 2, matched: [] });
  });

  test('only tracked wallets match: unverified and excluded never do', () => {
    const hit = matchSmartMoney({
      chain: 'solana',
      candidates: ['t', 'u', 'e'].map((wallet) => ({ wallet, role: 'early-buyer' as const })),
      tracked: new Map([tracked('t'), tracked('u', { status: 'unverified', score: 0 }), tracked('e', { status: 'excluded', excludedReason: 'spray' })]),
    });
    expect(hit?.checked).toBe(3);
    expect(hit?.matched.map((m) => m.wallet)).toEqual(['t']);
  });

  test('a wallet that is both early buyer and holder is matched once, as early buyer', () => {
    const hit = matchSmartMoney({
      chain: 'solana',
      candidates: [
        { wallet: 't', role: 'top-holder' },
        { wallet: 't', role: 'early-buyer' },
      ],
      tracked: new Map([tracked('t')]),
    });
    expect(hit?.matched).toHaveLength(1);
    expect(hit?.matched[0]?.role).toBe('early-buyer');
  });

  test('EVM lookups ignore address case', () => {
    const key = walletKey('ethereum', '0xAbC');
    const hit = matchSmartMoney({
      chain: 'ethereum',
      candidates: [{ wallet: '0xABC', role: 'early-buyer' }],
      tracked: new Map([[key, { wallet: '0xAbC', chain: 'ethereum', score: 1, winnersHit: 2, tokens: [], status: 'tracked', updatedAt: OLD }]]),
    });
    expect(hit?.matched).toHaveLength(1);
  });

  test('matches are ordered best score first', () => {
    const hit = matchSmartMoney({
      chain: 'solana',
      candidates: [{ wallet: 'a', role: 'early-buyer' }, { wallet: 'b', role: 'early-buyer' }],
      tracked: new Map([tracked('a', { score: 1 }), tracked('b', { score: 4 })]),
    });
    expect(hit?.matched.map((m) => m.wallet)).toEqual(['b', 'a']);
  });

  test('two matched wallets with one funder are flagged as an insider cluster', () => {
    const hit = matchSmartMoney({
      chain: 'solana',
      candidates: [{ wallet: 'a', role: 'early-buyer' }, { wallet: 'b', role: 'early-buyer' }, { wallet: 'c', role: 'early-buyer' }],
      tracked: new Map([tracked('a'), tracked('b'), tracked('c')]),
      funders: new Map([[walletKey('solana', 'a'), 'FUNDER'], [walletKey('solana', 'b'), 'FUNDER'], [walletKey('solana', 'c'), 'OTHER']]),
    });
    expect(hit?.sharedFunder).toBe('FUNDER');
    expect(hit?.note).toContain('insider cluster');
  });

  test('distinct funders, or a funder shared with an unmatched wallet, are not flagged', () => {
    const tr = new Map([tracked('a'), tracked('b')]);
    const candidates = [{ wallet: 'a', role: 'early-buyer' as const }, { wallet: 'b', role: 'early-buyer' as const }, { wallet: 'z', role: 'early-buyer' as const }];
    const distinct = matchSmartMoney({
      chain: 'solana',
      candidates,
      tracked: tr,
      funders: new Map([['a', 'F1'], ['b', 'F2']]),
    });
    expect(distinct?.sharedFunder).toBeUndefined();
    const withUnmatched = matchSmartMoney({
      chain: 'solana',
      candidates,
      tracked: tr,
      funders: new Map([['a', 'F1'], ['z', 'F1']]),
    });
    expect(withUnmatched?.sharedFunder).toBeUndefined();
  });
});

describe('co-trading', () => {
  const prints = (offset: number, n: number, sameUntil: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`0xt${i}`, i < sameUntil ? 1000 + i : 5000 + i + offset]));

  test('wallets that first-buy the same tokens in the same blocks cluster; a few shared launch blocks do not', () => {
    const clusters = coTradingClusters([
      { key: 'a', firstBuys: prints(0, 20, 20) },
      { key: 'b', firstBuys: prints(1, 20, 19) },
      { key: 'c', firstBuys: prints(2, 21, 18) }, // links through a and b
      { key: 'sniper', firstBuys: prints(3, 40, 4) }, // shares 4 launch blocks: below the minimum
      { key: 'blind' }, // no fingerprint: never links
    ]);
    expect(clusters.get('a')).toBeDefined();
    expect(clusters.get('a')).toBe(clusters.get('b'));
    expect(clusters.get('a')).toBe(clusters.get('c'));
    expect(clusters.has('sniper')).toBe(false);
    expect(clusters.has('blind')).toBe(false);
    expect(CO_TRADE_MIN_SAME_BLOCK).toBe(5);
  });

  test('rank keeps the best-scoring co-trader tracked and excludes the rest as co-trading', () => {
    const fp = prints(0, 12, 12);
    const out = rankWallets({
      winners,
      positions: [pos('lead', 'A', 30), pos('lead', 'B', 30), pos('twin', 'A', 30), pos('twin', 'B', 30), pos('solo', 'A', 30), pos('solo', 'B', 30)],
      activity: [
        { ...act('lead', 12), firstBuys: fp },
        { ...act('twin', 40), firstBuys: fp },
        { ...act('solo', 12), firstBuys: prints(9, 12, 0) },
      ],
      now: NOW,
    });
    const by = Object.fromEntries(out.map((w) => [w.wallet, w]));
    expect(by.lead).toMatchObject({ status: 'tracked', coTraders: ['twin'] });
    expect(by.twin).toMatchObject({ status: 'excluded', excludedReason: 'co-trading', coTradesWith: 'lead', score: 0 });
    expect(by.solo?.status).toBe('tracked');
    expect(out.at(-1)?.wallet).toBe('twin');
  });
});
