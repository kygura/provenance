# Wallet crossover ("smart money")

> **Parked (off by default).** Runs only compare live tokens with the tracked
> list, and the brief only shows matches, when `WALLETS_MATCH` is set. The
> first full pass found mostly bots (a launch-block sniper, a two-wallet bot,
> a five-wallet farm), most of them dormant since mid-2024, on a small sample
> of 46 winners. The manual `wallets` commands and stored tables still work.

Evidence, not a score input. `rules.ts` and `scoring.ts` do not read any of
this: tracked-wallet matches are stored on the chain analysis
(`chain_analysis.data_json` → `smartMoney`) and shown as one line in the brief.
They stay out of the score until outcomes (`docs/calibration.md`) show that
tokens with tracked-wallet entries survive more than tokens without.

## What it measures

A list of established memecoin winners (mainly 2024, `data/winners-2024.json`)
is the ground truth. For each winner we read who bought it early and, on
Solana, who holds it. A wallet that shows up in two or more winners is a
candidate; the ranking decides whether it earned that or got lucky.

Order of work: **Ethereum first, Base next, Solana optional.**

### Why the ranking needs a denominator

Only winners are listed, so every wallet on the list "picked winners" by
construction. A wallet that bought 500 tokens and hit four of them is noise; a
wallet that bought 20 and hit four is not. So each candidate gets a count of
how many distinct tokens it bought in a window (`wallets activity`), and:

    hitRate = winnersHit / (tokensTraded + HIT_RATE_PRIOR)      prior = 10
    score   = Σ weight(winner) × earliness × hitRate × 10

- **The prior** (10) is added to the denominator so 2 of 2 is a hit rate of
  2/12, not 100%. It takes real volume of real hits to approach 1.
- **Spray exclusion**: over `MAX_TOKENS_TRADED` (1500) tokens bought, the wallet
  is `excluded` as `spray` whatever it hit. Routers, exchanges, pools,
  bonding curves and burn addresses (`labels.ts`) are `excluded` with their
  label.
- **Earliness** is `1 / (1 + max(15, minutesAfterLaunch) / 60)`: 0.8 for any
  entry in the first 15 minutes, 0.5 an hour in. The cap
  (`EARLINESS_CAP_MINUTES`) stops launch-block snipers outranking pickers on
  speed alone. A top-holder position with no timing counts 0.5.
- **Recency weight**: a winner counts `1 + 0.5 ** (ageDays / 180)`, so fresh
  winners count up to 2 and established ones 1. A winner with no known launch
  counts 1.
- **Unverified**: a wallet with no activity row has no denominator, scores 0,
  and is never matched against a live token.

### The co-trading rule

A multi-wallet bot spreads one operator over several addresses, and each one
would rank as its own picker. Funding traces miss this when every wallet is
funded through an exchange. So `wallets activity` keeps, for each EVM wallet,
the block of its first buy of every token (`wallet_first_buys`, from the same
explorer read: no extra requests), and `wallets rank` links two tracked wallets
when at least 5 tokens (`CO_TRADE_MIN_SAME_BLOCK`) were first bought by both in
the same block and those cover at least half (`CO_TRADE_MIN_SHARE`) of the
smaller wallet's tokens. Linking is transitive. The best-scoring wallet of a
cluster stays `tracked` and lists the others in `coTraders`; the rest are
`excluded` as `co-trading`, with `coTradesWith` naming the lead.

Independent snipers share the odd launch block; a bot farm shares nearly all
of them. On the first real check, three Binance-funded wallets shared 97 to 99
same-block first buys of 102 tokens; the two top snipers shared none.

An activity row read before fingerprints existed is re-read once by the next
`wallets activity`, without `--refresh`.

### The shared-funder rule

A cabal that keeps launching winners looks like alpha: the same wallets are
early to every one. When two or more *matched* wallets on a live token share a
funder (from the funding trace, `chain_analysis.funding.clusters[].members`)
the hit gets `sharedFunder` and the note "matched wallets share a funder: reads
as an insider cluster, not independent smart money". The brief says "share a
funder: insider-cluster read" rather than counting them as agreement.

## CLI sequence

All manual, all take `--dry-run` (compute and print, write nothing). None of
them runs in a scheduled workflow.

    bun run apps/worker/src/cli.ts wallets import data/winners-2024.json
    bun run apps/worker/src/cli.ts wallets backfill [--token <id>] [--limit 200]
    bun run apps/worker/src/cli.ts wallets activity [--max 300]
    bun run apps/worker/src/cli.ts wallets rank
    bun run apps/worker/src/cli.ts wallets show [--top 50] [--wallet <addr>]
    bun run apps/worker/src/cli.ts wallets funders [--top 10] [--wallet <a,b>]

`funders` is read-only. It traces who first funded each of the top tracked
wallets, and who funded those funders, and prints any group of wallets that
share a non-hub source: one operator counted as several picks. About two
Etherscan calls per address per hop.

1. **import**: reads a JSON array of `{chain, address, symbol, launchedAt?,
   note?}`. Each entry is checked against DexScreener and refused (printed,
   skipped) when the address lists no pair or lists under a different symbol.
   **The seed file's addresses were written from memory**; that check is the
   safety net, so read the "skip" lines. Chains: `ethereum`, `base`, `solana`.
2. **backfill**: for winners with no positions (or `--token`): early buyers
   (Ethereum: Etherscan token transfers out of the launch pools; Base: Alchemy
   asset transfers when `ALCHEMY_API_KEY` is set, else Blockscout;
   Solana: Helius transactions of the mint) and, on Solana, current top
   holders. The first buy also fills in the winner's `launchedAt`.
3. **activity**: for wallets in 2+ winners with no activity row (or one older
   than 30 days; `--refresh` re-measures those too), most winners first, up
   to `--max`. Each wallet gets its own window: one year ending 30 days after
   its own latest winner entry (its first buy, else that winner's launch),
   rounded up to a UTC day. Not "the last year", and not the era of the
   newest winner: a wallet early in 2023 is judged on what it traded around
   then. With no entry time known it falls back to the year ending 30 days
   after the newest winner's launch.
4. **rank**: ranks everything stored and replaces the `tracked_wallets` table.
5. **show**: prints the table, or one wallet and the winners it hit.

Pipeline runs (`provenance.yml`, `launches.yml`) read the `tracked` wallets
once per run and match them against each analysed token's early buyers and
top holders. An empty list costs one query and changes nothing.

## Keys

| Key | Needed for | Without it |
|---|---|---|
| `ETHERSCAN_API_KEY` | Ethereum: early buyers, activity | `ethereum skipped: ETHERSCAN_API_KEY not set` (one line per chain). Base does not need it (Blockscout, below) |
| `ALCHEMY_API_KEY` | Base: early buyers | Base falls back to Blockscout (Cloudflare-challenged from GitHub runners). Set it as the `ALCHEMY_API_KEY` repository secret for `wallets.yml`; the free tier is enough |
| `HELIUS_API_KEY` | Solana: early buyers, activity | `solana skipped: HELIUS_API_KEY not set`, one line; EVM carries on |

Solana is optional. `getTransactionsForAddress` is a Helius-only method, not
standard Solana RPC. The Helius docs meter it at about 10 credits per 100
transactions returned (full mode, 10-credit minimum), and the free plan has
1M credits a month. **Whether the free plan can call this method at all is
unconfirmed**: the method page does not say. If it is refused, the backfill
prints Helius's error as a note and writes nothing for that token.

## Data sources

- **Etherscan V2, free key (Ethereum).** Token transfers and
  `getblocknobytime`. The free plan allows 5 calls/s and a daily budget; the
  fetchers wait 350 ms between calls (about 3/s).
- **Blockscout, no key (Base, and a fallback).** Blockscout serves an
  Etherscan-compatible API (`https://base.blockscout.com/api`,
  `https://eth.blockscout.com/api`) with the same `module/action` calls. Etherscan's
  free key refuses Base ("Free API access is not supported for this chain"),
  so Base goes straight to Blockscout and `wallets` runs on Base without
  `ETHERSCAN_API_KEY`. If Etherscan refuses any other chain with that message,
  the chain is remembered for the rest of the process and read from Blockscout
  from then on (Etherscan is asked at most once per chain per run). The
  Etherscan key is never sent to Blockscout. Its own rate limiter waits 300 ms
  between calls.
- **Alchemy, free key (Base early buyers).** Etherscan's free key refuses Base
  and Blockscout serves a Cloudflare challenge to GitHub runners, so with
  `ALCHEMY_API_KEY` set the Base backfill reads the chain directly
  (`https://base-mainnet.g.alchemy.com/v2/<key>`). The free tier limits
  `eth_getLogs` to a 10-block range, which is useless for a token's history,
  so `alchemy_getAssetTransfers` is used instead: the token's ERC-20 transfers,
  oldest first, 1000 per page, up to 3 pages. A buy is a transfer from a
  contract (pool or router) to an EOA, decided by one batched `eth_getCode`
  per page (20 addresses per batch, spaced, with backoff on HTTP 429; EIP-7702 delegated accounts count as
  EOAs). Mints, transfers to contracts and wallet-to-wallet transfers are not
  buys. That is about 1-3 transfer calls plus a few small code batches per page, per
  token, and no pool list is needed. The key sits in the URL path, so it is
  redacted from every note. Without the key, Base goes through Blockscout as
  before.
- **Base activity is not measured.** `wallets activity` skips every Base wallet
  before any request and prints `base: activity not measured (Base wallets
  stay unranked)` once. They have no activity row, so `rank` leaves them
  `unverified` (score 0) and they are never matched against a live token. This
  is intentional: there is no free per-wallet history source for Base.
- **One EVM address is one wallet across chains.** `walletKey` gives every
  EVM chain the same `evm:<address>` key, so an address early on an Ethereum
  winner and on a Base winner counts as one crossover with two winners, and a
  tracked wallet matches a token on either chain. Such a wallet is read on
  Ethereum (`preferredChain`): its activity comes from Etherscan, so the
  denominator counts its Ethereum tokens only and undercounts Base trading
  (its hit rate reads optimistic). A wallet seen only on Base stays
  `unverified`. Rows stored with the older `ethereum:`/`base:` keys still
  group correctly, since every reader recomputes the key from (chain, wallet).
- **Cloudflare.** Blockscout may answer bots with a Cloudflare challenge page
  instead of JSON. That prints `Blockscout returned a non-JSON page (likely a
  bot challenge) for <chain>`, the token or wallet gets no rows, and nothing
  is retried or bypassed. Run again later or from another network.
- **RPC (`eth_getCode`).** `activity` checks each EVM candidate over the
  configured RPC (`RPC_ETHEREUM`, `RPC_BASE`, else the public defaults), one
  batch per chain. A contract (MEV bot, router) gets an activity row marked
  past the spray ceiling, so `rank` excludes it (shown as `spray`) without any
  explorer call. If the RPC check fails, wallets take the normal path.

Frugality rules (the explorer key is shared and small):

- Window ends are rounded to a UTC day, and block lookups are cached per
  (chain, timestamp), so wallets whose windows end the same day share them.
- A wallet's transfers stop paging once it has received more than 1500
  distinct tokens (it would be excluded as spray anyway); the row is marked
  `truncated`.
- `activity` drops wallets that are known infrastructure (exchange, router,
  pool, burn address) before calling anything, and prints how many.
- `backfill` and `activity` end with an approximate request count per host (etherscan, blockscout, alchemy).

## Limitations

- **Solana live matching uses top holders only.** The Solana analyser has no
  early-buyer read, so `earlyBuyers` exists on EVM analyses only. EVM top
  holders are not backfilled (a winner's holders today say little about who
  was early).
- **Launch pools must be known.** EVM early buyers are transfers out of the
  pools DexScreener lists now. A token whose launch pool has since been
  abandoned reads "no buy found" and gets nothing. Buys routed through an
  unlabelled aggregator contract are credited to the contract, an undercount,
  not a false match.
- **Activity counts receipts.** On EVM every token the wallet received counts,
  airdropped spam included, so airdrop-heavy wallets read as sprayers: the
  error is toward exclusion. On Solana it counts mints whose balance rose.
- **Page caps give floors.** When a fetch hits its page cap, `truncated` is
  set and the count is a floor, which makes the hit rate optimistic, not
  pessimistic. Spray detection still works when the floor itself exceeds 1500,
  but a very active wallet whose capped count stays under 1500 can be ranked
  as tracked. Raise `--max`/the page caps in `history.ts` if that shows up.
- **Solana buyers are fee payers.** A relayed swap (someone else paying the
  fee) is missed rather than misattributed, and a Pump.fun creator who buys in
  the create transaction is rank 1 (the shared-funder rule is what catches a
  deployer cabal).
- **Funding clusters stop at hubs** (`docs/launch-lane.md`): wallets funded
  through separate exchange withdrawals do not cluster, and the trace needs
  `ETHERSCAN_API_KEY`.
- **Evidence only.** A match is "per the tracked-wallet list", not a verdict.

## Future work

- **EVM without Etherscan.** If Etherscan rate limits bind, early buyers can
  come from `eth_getLogs` over the launch block range on a public RPC (the
  analyser already replays Transfer logs that way). It needs no key but a
  block range per winner, which the first-pool lookup would have to supply.
