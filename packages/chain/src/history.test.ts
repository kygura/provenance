import { beforeEach, describe, expect, test } from 'bun:test';
import {
  fetchEvmEarlyBuyers,
  fetchEvmEarlyBuyersAlchemy,
  fetchEvmWalletActivity,
  fetchSolanaEarlyBuyers,
  fetchSolanaTopHolders,
  fetchSolanaWalletActivity,
  fetchWalletActivity,
  getRequestCounts,
  resetHistoryState,
  solanaBuyer,
  solanaMintsGained,
  type HeliusTx,
} from './history';
import { MAX_TOKENS_TRADED } from '@provenance/core';
import { MockRpcTransport } from './mock';

beforeEach(() => resetHistoryState());

const KEY = 'SECRETKEY123';
const TOKEN = '0xaaaa000000000000000000000000000000000001';
const POOL = '0xbbbb000000000000000000000000000000000002';
const POOL2 = '0xbbbb000000000000000000000000000000000003';
const ROUTER = '0x7a250d5630b4cf539739df2c5dacb4c659f2488d';

function recorder(respond: (url: URL) => unknown | Promise<unknown>) {
  const seen: URL[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    seen.push(url);
    const body = await respond(url);
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { impl, seen };
}

function tx(from: string, to: string, seconds: number) {
  return { from, to, timeStamp: String(seconds), contractAddress: TOKEN };
}

const T0 = 1_700_000_000;

describe('fetchEvmEarlyBuyers', () => {
  test('buyers in first-buy order with minutes after launch; routers, burns and the token itself are skipped', async () => {
    const f = recorder(() => ({
      status: '1',
      result: [
        tx('0xdeployer', POOL, T0 - 600), // liquidity add: not a buy
        tx(POOL, ROUTER, T0), // first trade, to a router: launch, but no position
        tx(POOL, '0xAAA1', T0 + 30),
        tx(POOL, '0xaaa1', T0 + 90), // repeat buyer: one position
        tx(POOL2, '0xaaa2', T0 + 3600), // a second pool counts
        tx(POOL, TOKEN, T0 + 3601), // tax collection
        tx(POOL, '0x000000000000000000000000000000000000dead', T0 + 3602),
        tx('0xaaa1', '0xaaa3', T0 + 4000), // wallet to wallet: not a buy
      ],
    }));
    const notes: string[] = [];
    const out = await fetchEvmEarlyBuyers({
      chain: 'ethereum',
      token: TOKEN.toUpperCase().replace('0X', '0x'),
      pools: [POOL, POOL2.toUpperCase().replace('0X', '0x')],
      etherscanApiKey: KEY,
      notes,
      fetchImpl: f.impl,
      rateLimitMs: 0,
    });
    expect(out.launchedAt).toBe(new Date(T0 * 1000).toISOString());
    expect(out.positions.map((p) => [p.wallet, p.rank, p.minutesAfterLaunch, p.role])).toEqual([
      ['0xaaa1', 1, 0.5, 'early-buyer'],
      ['0xaaa2', 2, 60, 'early-buyer'],
    ]);
    expect(out.positions[0]?.tokenId).toBe(`ethereum:${TOKEN}`);
    expect(out.positions[0]?.firstBuyAt).toBe(new Date((T0 + 30) * 1000).toISOString());
    expect(notes).toEqual([]);

    const url = f.seen[0]!;
    expect(url.searchParams.get('module')).toBe('account');
    expect(url.searchParams.get('action')).toBe('tokentx');
    expect(url.searchParams.get('contractaddress')).toBe(TOKEN);
    expect(url.searchParams.get('sort')).toBe('asc');
    expect(url.searchParams.get('offset')).toBe('1000');
    expect(url.searchParams.get('chainid')).toBe('1');
  });

  test('follows pages until the limit and stops early on a short page', async () => {
    const pageOf = (n: number, start: number) =>
      Array.from({ length: n }, (_, i) => tx(POOL, `0x${(start + i).toString(16).padStart(40, '0')}`, T0 + start + i));
    const f = recorder((url) => ({ status: '1', result: url.searchParams.get('page') === '1' ? pageOf(1000, 1) : pageOf(10, 5000) }));
    const out = await fetchEvmEarlyBuyers({ chain: 'base', token: TOKEN, pools: [POOL], etherscanApiKey: KEY, notes: [], fetchImpl: f.impl, rateLimitMs: 0, limit: 5000 });
    expect(out.positions).toHaveLength(1010);
    expect(f.seen.map((u) => u.searchParams.get('page'))).toEqual(['1', '2']);

    const capped = recorder(() => ({ status: '1', result: pageOf(1000, 1) }));
    const few = await fetchEvmEarlyBuyers({ chain: 'ethereum', token: TOKEN, pools: [POOL], etherscanApiKey: KEY, notes: [], fetchImpl: capped.impl, rateLimitMs: 0, limit: 25 });
    expect(few.positions).toHaveLength(25);
    expect(capped.seen).toHaveLength(1);
  });

  test('no key, no pools, no buy: empty result with a reason, never a throw', async () => {
    const notes: string[] = [];
    expect((await fetchEvmEarlyBuyers({ chain: 'ethereum', token: TOKEN, pools: [POOL], etherscanApiKey: '', notes })).positions).toEqual([]);
    expect((await fetchEvmEarlyBuyers({ chain: 'ethereum', token: TOKEN, pools: [], etherscanApiKey: KEY, notes })).positions).toEqual([]);
    const f = recorder(() => ({ status: '1', result: [tx('0xdeployer', POOL, T0)] }));
    const none = await fetchEvmEarlyBuyers({ chain: 'ethereum', token: TOKEN, pools: [POOL], etherscanApiKey: KEY, notes, fetchImpl: f.impl, rateLimitMs: 0 });
    expect(none).toEqual({ positions: [] });
    expect(notes.map((n) => n.split(':')[0])).toEqual(['early buyers not read', 'early buyers not read', 'no buy from a known pool found for 0xaaaa000000000000000000000000000000000001']);
  });

  test('an Etherscan error body and a thrown fetch both become notes, and neither carries the key', async () => {
    const notes: string[] = [];
    const refused = recorder(() => ({ status: '0', message: 'NOTOK', result: `Invalid API Key ${KEY}` }));
    await fetchEvmEarlyBuyers({ chain: 'ethereum', token: TOKEN, pools: [POOL], etherscanApiKey: KEY, notes, fetchImpl: refused.impl, rateLimitMs: 0 });
    const boom = (async () => {
      throw new Error(`connect failed for https://api.etherscan.io/v2/api?apikey=${KEY}`);
    }) as unknown as typeof fetch;
    await fetchEvmEarlyBuyers({ chain: 'ethereum', token: TOKEN, pools: [POOL], etherscanApiKey: KEY, notes, fetchImpl: boom, rateLimitMs: 0 });
    expect(notes.length).toBeGreaterThanOrEqual(2);
    expect(notes.join('\n')).toContain('<redacted>');
    expect(notes.join('\n')).not.toContain(KEY);
  });
});

describe('base chain through Blockscout', () => {
  const blockscoutBody = (url: URL) =>
    url.searchParams.get('action') === 'getblocknobytime'
      ? { status: '1', result: { blockNumber: '10' } }
      : url.searchParams.get('contractaddress')
        ? { status: '1', result: [tx(POOL, '0xaaa1', T0)] }
        : { status: '1', result: [{ to: '0xaaa1', contractAddress: TOKEN, from: POOL }] };

  test('early buyers and activity go to Blockscout, with no apikey or chainid, and work without a key', async () => {
    const f = recorder(blockscoutBody);
    const notes: string[] = [];
    const early = await fetchEvmEarlyBuyers({ chain: 'base', token: TOKEN, pools: [POOL], etherscanApiKey: '', notes, fetchImpl: f.impl, rateLimitMs: 0 });
    expect(early.positions[0]).toMatchObject({ chain: 'base', tokenId: `base:${TOKEN}` });
    const activity = await fetchWalletActivity({ chain: 'base', wallet: '0xAAA1', notes, fetchImpl: f.impl, rateLimitMs: 0 });
    expect(activity).toMatchObject({ chain: 'base', tokensTraded: 1 });
    expect(notes).toEqual([]);
    expect(f.seen.every((u) => u.host === 'base.blockscout.com' && u.pathname === '/api')).toBe(true);
    expect(f.seen.every((u) => !u.searchParams.has('apikey') && !u.searchParams.has('chainid'))).toBe(true);
    // A key that is set is still never sent to Blockscout.
    const keyed = recorder(blockscoutBody);
    await fetchEvmEarlyBuyers({ chain: 'base', token: TOKEN, pools: [POOL], etherscanApiKey: KEY, notes: [], fetchImpl: keyed.impl, rateLimitMs: 0 });
    expect(keyed.seen.every((u) => !u.toString().includes(KEY))).toBe(true);
    expect(getRequestCounts().etherscan).toBe(0);
    expect(getRequestCounts().blockscout).toBe(f.seen.length + keyed.seen.length);
  });

  test('a Cloudflare challenge page is a note, not a throw', async () => {
    const f = recorder(() => new Response('<html><title>Just a moment...</title></html>', { status: 403, headers: { 'content-type': 'text/html' } }));
    const notes: string[] = [];
    const out = await fetchEvmEarlyBuyers({ chain: 'base', token: TOKEN, pools: [POOL], etherscanApiKey: '', notes, fetchImpl: f.impl, rateLimitMs: 0 });
    expect(out.positions).toEqual([]);
    expect(notes).toContain('Blockscout returned a non-JSON page (likely a bot challenge) for base');
  });
});

describe('Etherscan free-tier refusal', () => {
  const refusal = { status: '0', message: 'NOTOK', result: 'Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage.' };

  test('Etherscan is asked once per chain, then Blockscout answers, including the second call', async () => {
    const f = recorder((url) => {
      if (url.host === 'api.etherscan.io') return refusal;
      return { status: '1', result: [tx(POOL, '0xaaa1', T0)] };
    });
    const notes: string[] = [];
    const base = { token: TOKEN, pools: [POOL], etherscanApiKey: KEY, notes, fetchImpl: f.impl, rateLimitMs: 0 };
    // Ethereum's free key works in reality; here it is refused, as for any chain the plan does not cover.
    const first = await fetchEvmEarlyBuyers({ ...base, chain: 'ethereum' });
    const second = await fetchEvmEarlyBuyers({ ...base, chain: 'ethereum' });
    expect(first.positions).toHaveLength(1);
    expect(second.positions).toHaveLength(1);
    expect(f.seen.filter((u) => u.host === 'api.etherscan.io')).toHaveLength(1);
    expect(f.seen.filter((u) => u.host === 'eth.blockscout.com')).toHaveLength(2);
    expect(f.seen.filter((u) => u.host === 'eth.blockscout.com').every((u) => !u.searchParams.has('apikey'))).toBe(true);
    expect(notes).toEqual([]);
    expect(getRequestCounts()).toEqual({ etherscan: 1, blockscout: 2, alchemy: 0 });
  });
});

describe('fetchEvmWalletActivity', () => {
  const WALLET = '0xCCCC000000000000000000000000000000000004';
  const other = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

  test('resolves the window to blocks, then counts distinct tokens received', async () => {
    const f = recorder((url) => {
      if (url.searchParams.get('action') === 'getblocknobytime') {
        return { status: '1', message: 'OK', result: url.searchParams.get('closest') === 'after' ? '1000' : '2000' };
      }
      return {
        status: '1',
        result: [
          { to: WALLET.toLowerCase(), contractAddress: other(1), from: other(9), blockNumber: '1100' },
          { to: WALLET.toLowerCase(), contractAddress: other(1), from: other(9), blockNumber: '1500' }, // same token again
          { to: WALLET.toLowerCase(), contractAddress: other(2), from: other(9), blockNumber: '1200' },
          { to: other(8), contractAddress: other(3), from: WALLET.toLowerCase(), blockNumber: '1300' }, // a send: not counted
        ],
      };
    });
    const until = new Date('2024-12-31T00:00:00Z');
    const out = await fetchEvmWalletActivity({ chain: 'ethereum', wallet: WALLET, etherscanApiKey: KEY, notes: [], fetchImpl: f.impl, rateLimitMs: 0, until, windowDays: 100 });
    expect(out).toMatchObject({ wallet: WALLET, chain: 'ethereum', tokensTraded: 2, windowDays: 100, truncated: false });
    // The co-trading fingerprint: each bought token's first block; sends are not buys.
    expect(out?.firstBuys).toEqual({ [other(1)]: 1100, [other(2)]: 1200 });
    const [after, before, list] = f.seen;
    const untilSeconds = until.getTime() / 1000;
    expect(after?.searchParams.get('timestamp')).toBe(String(untilSeconds - 100 * 86_400));
    expect(before?.searchParams.get('timestamp')).toBe(String(untilSeconds));
    expect(list?.searchParams.get('startblock')).toBe('1000');
    expect(list?.searchParams.get('endblock')).toBe('2000');
    expect(list?.searchParams.get('address')).toBe(WALLET.toLowerCase());
  });

  test('hitting the page cap marks the count as a floor', async () => {
    const full = Array.from({ length: 1000 }, (_, i) => ({ to: WALLET.toLowerCase(), contractAddress: other(i), from: '0x' + 'f'.repeat(40) }));
    const f = recorder((url) => (url.searchParams.get('action') === 'getblocknobytime' ? { status: '1', result: '5' } : { status: '1', result: full }));
    const out = await fetchEvmWalletActivity({ chain: 'ethereum', wallet: WALLET, etherscanApiKey: KEY, notes: [], fetchImpl: f.impl, rateLimitMs: 0, maxPages: 2 });
    expect(out?.truncated).toBe(true);
    expect(out?.tokensTraded).toBe(1000); // same 1000 tokens on both pages
    expect(f.seen.filter((u) => u.searchParams.get('action') === 'tokentx')).toHaveLength(2);
  });

  test('the window is resolved once per chain: two wallets cost two block lookups, not four', async () => {
    const f = recorder((url) => (url.searchParams.get('action') === 'getblocknobytime' ? { status: '1', result: '7' } : { status: '1', result: [] }));
    const until = new Date('2024-12-31T00:00:00Z');
    const common = { chain: 'ethereum' as const, etherscanApiKey: KEY, notes: [], fetchImpl: f.impl, rateLimitMs: 0, until, windowDays: 100 };
    await fetchEvmWalletActivity({ ...common, wallet: WALLET });
    await fetchEvmWalletActivity({ ...common, wallet: other(5) });
    expect(f.seen.filter((u) => u.searchParams.get('action') === 'getblocknobytime')).toHaveLength(2);
    expect(f.seen.filter((u) => u.searchParams.get('action') === 'tokentx')).toHaveLength(2);
  });

  test('paging stops once distinct tokens pass MAX_TOKENS_TRADED, and the count is a floor', async () => {
    const page = (n: number) => Array.from({ length: 1000 }, (_, i) => ({ to: WALLET.toLowerCase(), contractAddress: other(n * 1000 + i + 1), from: other(9) }));
    let served = 0;
    const f = recorder((url) => {
      if (url.searchParams.get('action') === 'getblocknobytime') return { status: '1', result: '5' };
      return { status: '1', result: page(served++) };
    });
    const out = await fetchEvmWalletActivity({ chain: 'ethereum', wallet: WALLET, etherscanApiKey: KEY, notes: [], fetchImpl: f.impl, rateLimitMs: 0, maxPages: 10 });
    expect(out?.truncated).toBe(true);
    expect(out!.tokensTraded).toBeGreaterThan(MAX_TOKENS_TRADED);
    expect(f.seen.filter((u) => u.searchParams.get('action') === 'tokentx')).toHaveLength(2); // 2000 > 1500; pages 3-10 never read
  });

  test('a window that cannot be resolved, or no key, gives undefined and a note', async () => {
    const notes: string[] = [];
    const bad = recorder(() => ({ status: '0', message: 'NOTOK', result: 'Error! No closest block found' }));
    expect(await fetchEvmWalletActivity({ chain: 'ethereum', wallet: WALLET, etherscanApiKey: KEY, notes, fetchImpl: bad.impl, rateLimitMs: 0 })).toBeUndefined();
    expect(await fetchEvmWalletActivity({ chain: 'ethereum', wallet: WALLET, etherscanApiKey: '', notes })).toBeUndefined();
    expect(notes.some((n) => n.includes('could not resolve the window'))).toBe(true);
  });
});

// ---------------------------------------------------------------- Solana

const MINT = 'MintMintMintMintMintMintMintMintMintMint1';

function swap(payer: string, mint: string, pre: string | undefined, post: string, blockTime = 0, extra: Partial<HeliusTx> = {}): HeliusTx {
  return {
    blockTime,
    transaction: { message: { accountKeys: [payer, 'other'] } },
    meta: {
      err: null,
      preTokenBalances: pre === undefined ? [] : [{ mint, owner: payer, uiTokenAmount: { amount: pre } }],
      postTokenBalances: [{ mint, owner: payer, uiTokenAmount: { amount: post } }],
    },
    ...extra,
  };
}

describe('solana transaction readers', () => {
  test('buyer is the fee payer whose own balance rose', () => {
    expect(solanaBuyer(swap('w1', MINT, undefined, '500'), MINT)).toBe('w1');
    expect(solanaBuyer(swap('w1', MINT, '500', '900'), MINT)).toBe('w1');
    expect(solanaBuyer(swap('w1', MINT, '500', '100'), MINT)).toBeUndefined(); // a sell
    expect(solanaBuyer(swap('w1', 'OTHERMINT', undefined, '500'), MINT)).toBeUndefined();
    const failed = swap('w1', MINT, undefined, '500');
    failed.meta!.err = { InstructionError: [0, 'Custom'] };
    expect(solanaBuyer(failed, MINT)).toBeUndefined();
    const notPayer = swap('w1', MINT, undefined, '500');
    notPayer.meta!.postTokenBalances![0]!.owner = 'someone-else';
    expect(solanaBuyer(notPayer, MINT)).toBeUndefined();
  });

  test('jsonParsed account keys are read too, and several token accounts of one owner are summed', () => {
    const parsed = swap('w1', MINT, undefined, '500');
    parsed.transaction = { message: { accountKeys: [{ pubkey: 'w1' }] } };
    expect(solanaBuyer(parsed, MINT)).toBe('w1');
    const split: HeliusTx = {
      ...swap('w1', MINT, '300', '300'),
      meta: {
        err: null,
        preTokenBalances: [{ mint: MINT, owner: 'w1', uiTokenAmount: { amount: '300' } }],
        postTokenBalances: [
          { mint: MINT, owner: 'w1', uiTokenAmount: { amount: '100' } },
          { mint: MINT, owner: 'w1', uiTokenAmount: { amount: '250' } },
        ],
      },
    };
    expect(solanaBuyer(split, MINT)).toBe('w1'); // 350 > 300
  });

  test('mints gained are those whose balance rose for the wallet', () => {
    const t: HeliusTx = {
      meta: {
        err: null,
        preTokenBalances: [{ mint: 'A', owner: 'w', uiTokenAmount: { amount: '10' } }, { mint: 'B', owner: 'w', uiTokenAmount: { amount: '10' } }],
        postTokenBalances: [
          { mint: 'A', owner: 'w', uiTokenAmount: { amount: '5' } }, // sold down
          { mint: 'B', owner: 'w', uiTokenAmount: { amount: '20' } },
          { mint: 'C', owner: 'w', uiTokenAmount: { amount: '1' } },
          { mint: 'D', owner: 'pool', uiTokenAmount: { amount: '99' } },
        ],
      },
    };
    expect(solanaMintsGained(t, 'w').sort()).toEqual(['B', 'C']);
  });
});

function heliusTransport(pages: { data: HeliusTx[]; paginationToken?: string | null }[]) {
  const seenParams: unknown[][] = [];
  const transport = new MockRpcTransport({
    handlers: {
      getTransactionsForAddress: ({ call }) => {
        seenParams.push([...call.params]);
        const token = (call.params[1] as { paginationToken?: string }).paginationToken;
        const index = token ? Number(token) : 0;
        return { result: pages[index] ?? { data: [], paginationToken: null } };
      },
    },
  });
  return { transport, seenParams };
}

describe('fetchSolanaEarlyBuyers', () => {
  test('reads pages with the documented request shape, ranks buyers, dates the launch', async () => {
    const { transport, seenParams } = heliusTransport([
      { data: [swap('dev', MINT, undefined, '900', T0), swap('w1', MINT, undefined, '50', T0 + 60)], paginationToken: '1' },
      { data: [swap('w1', MINT, '50', '80', T0 + 90), swap('w2', MINT, undefined, '10', T0 + 600), swap('seller', MINT, '10', '0', T0 + 700)], paginationToken: null },
    ]);
    const notes: string[] = [];
    const out = await fetchSolanaEarlyBuyers({ mint: MINT, heliusApiKey: KEY, transport, notes, rateLimitMs: 0 });
    expect(out.launchedAt).toBe(new Date(T0 * 1000).toISOString());
    expect(out.positions.map((p) => [p.wallet, p.rank, p.minutesAfterLaunch])).toEqual([
      ['dev', 1, 0],
      ['w1', 2, 1],
      ['w2', 3, 10],
    ]);
    expect(notes).toEqual([]);

    const [address, options] = seenParams[0] as [string, Record<string, unknown>];
    expect(address).toBe(MINT);
    expect(options).toMatchObject({ transactionDetails: 'full', sortOrder: 'asc', limit: 100, filters: { status: 'succeeded' }, maxSupportedTransactionVersion: 1 });
    expect(options.paginationToken).toBeUndefined();
    expect((seenParams[1] as [string, Record<string, unknown>])[1].paginationToken).toBe('1');
    expect(transport.requests[0]?.endpoint).toBe(`https://mainnet.helius-rpc.com/?api-key=${KEY}`);
  });

  test('stops at the limit and at the page cap', async () => {
    const many = Array.from({ length: 5 }, (_, i) => swap(`w${i}`, MINT, undefined, '1', T0 + i));
    const { transport, seenParams } = heliusTransport([{ data: many, paginationToken: '1' }, { data: many, paginationToken: '2' }, { data: many, paginationToken: '3' }]);
    const limited = await fetchSolanaEarlyBuyers({ mint: MINT, heliusApiKey: KEY, transport, notes: [], rateLimitMs: 0, limit: 3 });
    expect(limited.positions).toHaveLength(3);
    expect(seenParams).toHaveLength(1);
    const { transport: t2, seenParams: p2 } = heliusTransport([{ data: [], paginationToken: '1' }, { data: [], paginationToken: '2' }, { data: [], paginationToken: '3' }]);
    await fetchSolanaEarlyBuyers({ mint: MINT, heliusApiKey: KEY, transport: t2, notes: [], rateLimitMs: 0, maxPages: 2 });
    expect(p2).toHaveLength(2);
  });

  test('a JSON-RPC refusal (plan, key) is a note without the key, and the result is empty', async () => {
    const transport = new MockRpcTransport({
      handlers: { getTransactionsForAddress: () => ({ error: { code: -32403, message: 'method not available on this plan' } }) },
    });
    const notes: string[] = [];
    const out = await fetchSolanaEarlyBuyers({ mint: MINT, heliusApiKey: KEY, transport, notes, rateLimitMs: 0 });
    expect(out.positions).toEqual([]);
    expect(notes.join('\n')).toContain('getTransactionsForAddress failed');
    expect(notes.join('\n')).toContain('method not available on this plan');
    expect(notes.join('\n')).not.toContain(KEY);
  });

  test('a missing key and a malformed payload are notes, not throws', async () => {
    const notes: string[] = [];
    expect((await fetchSolanaEarlyBuyers({ mint: MINT, heliusApiKey: ' ', notes })).positions).toEqual([]);
    const transport = new MockRpcTransport({ handlers: { getTransactionsForAddress: () => ({ result: { nope: true } }) } });
    await fetchSolanaEarlyBuyers({ mint: MINT, heliusApiKey: KEY, transport, notes, rateLimitMs: 0 });
    expect(notes[0]).toContain('HELIUS_API_KEY');
    expect(notes[1]).toContain('unexpected payload');
  });
});

describe('fetchSolanaWalletActivity', () => {
  const buys = (mints: string[]) => mints.map((m, i) => swap('wal', m, undefined, '5', T0 + i));

  test('counts distinct mints gained, within an anchored blockTime window', async () => {
    const { transport, seenParams } = heliusTransport([{ data: [...buys(['A', 'B']), ...buys(['A']), swap('wal', 'C', '9', '1', T0)], paginationToken: null }]);
    const until = new Date('2024-12-31T00:00:00Z');
    const out = await fetchSolanaWalletActivity({ wallet: 'wal', heliusApiKey: KEY, transport, notes: [], rateLimitMs: 0, until, windowDays: 30 });
    expect(out).toMatchObject({ wallet: 'wal', chain: 'solana', tokensTraded: 2, windowDays: 30, truncated: false });
    const options = (seenParams[0] as [string, Record<string, unknown>])[1];
    expect(options.filters).toEqual({
      status: 'succeeded',
      tokenAccounts: 'balanceChanged',
      blockTime: { gte: until.getTime() / 1000 - 30 * 86_400, lte: until.getTime() / 1000 },
    });
    expect(options.limit).toBe(1000);
  });

  test('a token still pending after the page cap marks the count as a floor', async () => {
    const { transport, seenParams } = heliusTransport([
      { data: buys(['A']), paginationToken: '1' },
      { data: buys(['B']), paginationToken: '2' },
    ]);
    const out = await fetchSolanaWalletActivity({ wallet: 'wal', heliusApiKey: KEY, transport, notes: [], rateLimitMs: 0, maxPages: 2 });
    expect(out).toMatchObject({ tokensTraded: 2, truncated: true });
    expect(seenParams).toHaveLength(2);
  });

  test('failure on the first page is undefined; the dispatcher routes by chain', async () => {
    const transport = new MockRpcTransport({ handlers: { getTransactionsForAddress: () => ({ error: { code: -1, message: 'nope' } }) } });
    const notes: string[] = [];
    expect(await fetchSolanaWalletActivity({ wallet: 'wal', heliusApiKey: KEY, transport, notes, rateLimitMs: 0 })).toBeUndefined();
    expect(await fetchWalletActivity({ chain: 'solana', wallet: 'wal', notes })).toBeUndefined(); // no key
    expect(await fetchWalletActivity({ chain: 'sui', wallet: 'x', notes })).toBeUndefined();
    expect(notes.some((n) => n.includes('no wallet-activity reader for sui'))).toBe(true);
  });
});

describe('fetchSolanaTopHolders', () => {
  test('owners are resolved and summed; pools, protocol authorities, exchanges and unresolved accounts are skipped', async () => {
    const RAYDIUM_AUTHORITY = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
    const BINANCE = '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9';
    const accounts: [string, string | undefined, string][] = [
      // [token account, owner, amount]
      ['acct-pool', RAYDIUM_AUTHORITY, '9000'],
      ['acct-whale-1', 'whale', '800'],
      ['acct-whale-2', 'whale', '700'],
      ['acct-cex', BINANCE, '1200'],
      ['acct-pair', 'pair-vault-owner', '600'],
      ['acct-mid', 'mid', '500'],
      ['acct-lost', undefined, '400'],
    ];
    const transport = new MockRpcTransport({
      handlers: {
        getTokenLargestAccounts: () => ({ result: { value: accounts.map(([address, , amount]) => ({ address, amount })) } }),
        getMultipleAccounts: ({ call }) => {
          const asked = call.params[0] as string[];
          return {
            result: {
              value: asked.map((a) => {
                const owner = accounts.find(([address]) => address === a)?.[1];
                return owner ? { data: { parsed: { info: { owner } } } } : null;
              }),
            },
          };
        },
      },
    });
    const notes: string[] = [];
    const out = await fetchSolanaTopHolders({ mint: MINT, rpcUrl: 'https://rpc.test/', transport, notes, rateLimitMs: 0, pools: ['pair-vault-owner'] });
    expect(out.map((p) => [p.wallet, p.rank, p.role])).toEqual([
      ['whale', 1, 'top-holder'],
      ['mid', 2, 'top-holder'],
    ]);
    expect(out[0]?.tokenId).toBe(`solana:${MINT}`);
    expect(out[0]?.minutesAfterLaunch).toBeUndefined();
  });

  test('an RPC failure is a note and an empty list', async () => {
    const transport = new MockRpcTransport({ handlers: { getTokenLargestAccounts: () => ({ error: { code: -32005, message: 'too busy' } }) } });
    const notes: string[] = [];
    expect(await fetchSolanaTopHolders({ mint: MINT, rpcUrl: 'https://rpc.test/', transport, notes, rateLimitMs: 0 })).toEqual([]);
    expect(notes[0]).toContain('getTokenLargestAccounts failed');
  });
});

describe('fetchEvmEarlyBuyersAlchemy', () => {
  const AKEY = 'ALCHKEY-abc123';
  const ZERO = '0x0000000000000000000000000000000000000000';
  const CONTRACT = '0xc000000000000000000000000000000000000001'; // pool
  const CONTRACT2 = '0xc000000000000000000000000000000000000002'; // router
  const EOA1 = '0xe000000000000000000000000000000000000001';
  const EOA2 = '0xe000000000000000000000000000000000000002';
  const EOA3 = '0xe000000000000000000000000000000000000003';
  const DELEGATED = '0xe000000000000000000000000000000000000004';
  const CODE: Record<string, string> = {
    [CONTRACT]: '0x6080',
    [CONTRACT2]: '0x6080',
    [EOA1]: '0x',
    [EOA2]: '0x',
    [EOA3]: '0x',
    [DELEGATED]: '0xef0100aabbccddeeff',
  };
  const iso = (offsetSeconds: number) => new Date((T0 + offsetSeconds) * 1000).toISOString();
  const row = (from: string, to: string, offset: number) => ({ from, to, blockNum: '0xa79a1a', metadata: { blockTimestamp: iso(offset) } });

  /** Fake Alchemy: transfer pages by pageKey, batched eth_getCode from CODE. */
  function alchemy(pages: Record<string, { transfers: unknown[]; pageKey?: string }>) {
    const calls: { url: URL; body: any }[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const body = JSON.parse(String(init?.body));
      calls.push({ url, body });
      if (Array.isArray(body)) {
        return Response.json(body.map((c: any) => ({ jsonrpc: '2.0', id: c.id, result: CODE[c.params[0]] ?? '0x' })));
      }
      const key = body.params[0].pageKey ?? 'first';
      return Response.json({ jsonrpc: '2.0', id: body.id, result: pages[key] });
    }) as typeof fetch;
    return { impl, calls };
  }
  const transferCalls = (c: { url: URL; body: any }[]) => c.filter((x) => !Array.isArray(x.body));
  const codeCalls = (c: { url: URL; body: any }[]) => c.filter((x) => Array.isArray(x.body));

  const run = (f: ReturnType<typeof alchemy>, extra: Record<string, unknown> = {}) => {
    const notes: string[] = [];
    const out = fetchEvmEarlyBuyersAlchemy({ chain: 'base', token: TOKEN, alchemyApiKey: AKEY, notes, fetchImpl: f.impl, rateLimitMs: 0, retryMs: [0, 0, 0], ...extra });
    return out.then((result) => ({ result, notes }));
  };

  test('classifies buys by code: contract to EOA counts; mint, contract recipient and EOA to EOA do not', async () => {
    const f = alchemy({
      first: {
        transfers: [
          row(ZERO, EOA1, 0), // mint
          row(CONTRACT, CONTRACT2, 10), // contract recipient
          row(EOA1, EOA2, 20), // wallet to wallet
          row(CONTRACT, EOA1, 60),
          row(CONTRACT2, EOA2, 120),
          row(CONTRACT, EOA1, 180), // repeat buyer: one position
          row(CONTRACT, DELEGATED, 240), // EIP-7702 account is an EOA
          row(CONTRACT, ZERO, 250), // burn
          row(CONTRACT, TOKEN, 260), // tax collection
        ],
      },
    });
    const { result, notes } = await run(f);
    expect(result.positions.map((p) => [p.wallet, p.rank])).toEqual([
      [EOA1, 1],
      [EOA2, 2],
      [DELEGATED, 3],
    ]);
    expect(result.positions[0]?.role).toBe('early-buyer');
    expect(result.positions[0]?.tokenId).toBe(`base:${TOKEN}`);
    expect(result.launchedAt).toBe(iso(60));
    expect(notes).toEqual([]);
    // One transfers call, one getCode batch.
    expect(transferCalls(f.calls)).toHaveLength(1);
    expect(codeCalls(f.calls)).toHaveLength(1);
    const batch = codeCalls(f.calls)[0]?.body as { method: string; params: string[] }[];
    expect(batch.every((c) => c.method === 'eth_getCode' && c.params[1] === 'latest')).toBe(true);
    expect(batch.map((c) => c.params[0])).not.toContain(ZERO);
    expect(new Set(batch.map((c) => c.params[0])).size).toBe(batch.length);
  });

  test('sends the documented request: URL map, params and no pageKey on page one', async () => {
    const f = alchemy({ first: { transfers: [row(CONTRACT, EOA1, 0)] } });
    await run(f);
    const first = transferCalls(f.calls)[0];
    expect(first?.url.href).toBe(`https://base-mainnet.g.alchemy.com/v2/${AKEY}`);
    expect(first?.body.method).toBe('alchemy_getAssetTransfers');
    expect(first?.body.params).toEqual([
      { fromBlock: '0x0', toBlock: 'latest', contractAddresses: [TOKEN], category: ['erc20'], order: 'asc', withMetadata: true, excludeZeroValue: true, maxCount: '0x3e8' },
    ]);
    const eth = alchemy({ first: { transfers: [] } });
    await fetchEvmEarlyBuyersAlchemy({ chain: 'ethereum', token: TOKEN, alchemyApiKey: AKEY, notes: [], fetchImpl: eth.impl, rateLimitMs: 0 });
    expect(eth.calls[0]?.url.host).toBe('eth-mainnet.g.alchemy.com');
  });

  test('pages with pageKey until the limit or the page cap; one getCode batch per page', async () => {
    const pages = {
      first: { transfers: [row(CONTRACT, EOA1, 0), row(CONTRACT, EOA2, 30)], pageKey: 'k2' },
      k2: { transfers: [row(CONTRACT, EOA2, 60), row(CONTRACT, EOA3, 90)], pageKey: 'k3' },
      k3: { transfers: [row(CONTRACT, DELEGATED, 120)] },
    };
    const f = alchemy(pages);
    const all = await run(f);
    expect(all.result.positions.map((p) => p.wallet)).toEqual([EOA1, EOA2, EOA3, DELEGATED]);
    expect(transferCalls(f.calls).map((c) => c.body.params[0].pageKey)).toEqual([undefined, 'k2', 'k3']);
    expect(codeCalls(f.calls)).toHaveLength(3);

    const capped = alchemy(pages);
    const two = await run(capped, { maxPages: 2 });
    expect(two.result.positions.map((p) => p.wallet)).toEqual([EOA1, EOA2, EOA3]);
    expect(transferCalls(capped.calls)).toHaveLength(2);

    const limited = alchemy(pages);
    const one = await run(limited, { limit: 2 });
    expect(one.result.positions.map((p) => p.wallet)).toEqual([EOA1, EOA2]);
    expect(transferCalls(limited.calls)).toHaveLength(1);
  });

  test('minutesAfterLaunch comes from the block timestamps, relative to the first buy', async () => {
    const f = alchemy({ first: { transfers: [row(ZERO, EOA3, -3600), row(CONTRACT, EOA1, 0), row(CONTRACT, EOA2, 90)] } });
    const { result } = await run(f);
    expect(result.launchedAt).toBe(iso(0));
    expect(result.positions.map((p) => p.minutesAfterLaunch)).toEqual([0, 1.5]);
    expect(result.positions[1]?.firstBuyAt).toBe(iso(90));
  });

  test('a getCode batch is chunked at 20 addresses (the free tier meters compute units per second)', async () => {
    const wallets = Array.from({ length: 120 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`);
    const f = alchemy({ first: { transfers: wallets.map((w, i) => row(CONTRACT, w, i)) } });
    await run(f, { limit: 500 });
    expect(codeCalls(f.calls).map((c) => (c.body as unknown[]).length)).toEqual([20, 20, 20, 20, 20, 20, 1]);
  });

  test('the key never reaches a note: transport errors, HTTP errors and RPC errors', async () => {
    const throwing = (async (input: string | URL | Request) => {
      throw new Error(`connect failed for ${String(input)}`);
    }) as unknown as typeof fetch;
    const a = await run({ impl: throwing, calls: [] });
    expect(a.result).toEqual({ positions: [] });
    expect(a.notes.join('\n')).toContain('Alchemy request failed');

    let tries = 0;
    const http = (async () => {
      tries += 1;
      return new Response('nope', { status: 429 });
    }) as unknown as typeof fetch;
    const b = await run({ impl: http, calls: [] });
    expect(tries).toBe(4); // first call plus three backoff retries
    expect(b.notes[0]).toBe('Alchemy answered HTTP 429 after 3 retries.');

    const rpcError = (async () => Response.json({ jsonrpc: '2.0', id: 1, error: { message: `bad key ${AKEY}` } })) as unknown as typeof fetch;
    const c = await run({ impl: rpcError, calls: [] });
    expect(c.notes[0]).toContain('Alchemy said');

    for (const notes of [a.notes, b.notes, c.notes]) expect(notes.join('\n')).not.toContain(AKEY);
    expect(c.notes[0]).toContain('<redacted>');
  });

  test('an unsupported chain or a missing key is a note and nothing is requested', async () => {
    const f = alchemy({ first: { transfers: [] } });
    const notes: string[] = [];
    expect(await fetchEvmEarlyBuyersAlchemy({ chain: 'solana', token: TOKEN, alchemyApiKey: AKEY, notes, fetchImpl: f.impl })).toEqual({ positions: [] });
    expect(await fetchEvmEarlyBuyersAlchemy({ chain: 'base', token: TOKEN, alchemyApiKey: ' ', notes, fetchImpl: f.impl })).toEqual({ positions: [] });
    expect(notes).toHaveLength(2);
    expect(notes.join('\n')).not.toContain(AKEY);
    expect(f.calls).toHaveLength(0);
  });

  test('counts every request under alchemy and resets', async () => {
    const f = alchemy({
      first: { transfers: [row(CONTRACT, EOA1, 0)], pageKey: 'k2' },
      k2: { transfers: [row(CONTRACT, EOA2, 30)] },
    });
    await run(f);
    expect(getRequestCounts()).toEqual({ etherscan: 0, blockscout: 0, alchemy: f.calls.length });
    expect(f.calls).toHaveLength(4);
    resetHistoryState();
    expect(getRequestCounts().alchemy).toBe(0);
  });

  test('no qualifying buy is a note, not an error', async () => {
    const f = alchemy({ first: { transfers: [row(ZERO, EOA1, 0)] } });
    const { result, notes } = await run(f);
    expect(result).toEqual({ positions: [] });
    expect(notes).toHaveLength(1);
  });
});
