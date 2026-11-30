import { createClient, type Client, type InStatement, type Row } from '@libsql/client';
import type {
  Alert,
  AppConfig,
  CalibrationRow,
  ChainAnalysis,
  DeliveryResult,
  DossierQuery,
  Logger,
  OutcomeCandidate,
  OutcomeRecord,
  ProvenanceReport,
  ProvenanceScore,
  ProvenanceStore,
  RunRecord,
  RunStats,
  RunStatus,
  Setup,
  SocialFirstSeen,
  SocialSighting,
  TokenDossier,
  TokenSnapshot,
  TrackedStatus,
  TrackedWallet,
  WalletActivity,
  WalletPosition,
  WatchEntry,
  WatchQuery,
  WinnerToken,
} from '@provenance/core';
import { createLogger, OPEN_SETUP_STATUSES, outcomeMaxLagHours, silentLogger, walletKey } from '@provenance/core';
import {
  activityRowArgs,
  alertRowArgs,
  chainRowArgs,
  EMPTY_STATS,
  outcomeRowArgs,
  positionRowArgs,
  provenanceRowArgs,
  rowToActivity,
  rowToAlert,
  rowToCalibrationRow,
  rowToChainAnalysis,
  rowToOutcomeCandidate,
  rowToPosition,
  rowToProvenance,
  rowToRun,
  rowToScore,
  rowToSetup,
  rowToSnapshot,
  rowToSocialFirstSeen,
  rowToTracked,
  rowToWatch,
  rowToWinner,
  scoreRowArgs,
  setupRowArgs,
  snapshotRowArgs,
  tokenRowArgs,
  trackedRowArgs,
  text,
  watchRowArgs,
  winnerRowArgs,
  type SqlRow,
} from './mappers';
import { applyLocalPragmas, isRemoteUrl, migrate } from './migrate';

export interface LibsqlStoreOptions {
  /** `file:./data/provenance.db`, `libsql://…turso.io` or `:memory:`. */
  url: string;
  /** Required for remote libSQL only. */
  authToken?: string;
  logger?: Logger;
  /** Pre-built client, for tests that want to observe the traffic. */
  client?: Client;
}

/** Everything one token accumulated during a run, written as a single unit. */
export interface TokenBundle {
  snapshot: TokenSnapshot;
  chain?: ChainAnalysis;
  provenance?: ProvenanceReport;
  score?: ProvenanceScore;
  alerts?: { alert: Alert; deliveries: DeliveryResult[] }[];
}

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;
/** SQLite's default parameter ceiling is 999; stay well under it per statement. */
const ID_CHUNK = 200;

/**
 * ORDER BY is the one place a query builder is tempted to interpolate. It never
 * does here: the caller's `orderBy` is a key into this frozen map and nothing
 * else, so an unexpected value degrades to the documented default instead of
 * reaching SQL.
 */
const ORDER_BY: Record<NonNullable<DossierQuery['orderBy']>, string> = {
  // `IS NULL` first keeps unscored tokens at the bottom; SQLite has no NULLS LAST.
  score: 'sc.total IS NULL, sc.total DESC, sn.best_rank ASC, sn.token_id ASC',
  capturedAt: 'sn.captured_at DESC, sn.best_rank ASC, sn.token_id ASC',
  rank: 'sn.best_rank ASC, sn.captured_at DESC, sn.token_id ASC',
};

const SNAPSHOT_COLUMNS = `sn.token_id AS token_id, sn.captured_at AS captured_at, sn.best_rank AS best_rank,
    sn.source_count AS source_count, sn.metrics_json AS metrics_json, sn.pairs_json AS pairs_json,
    sn.appearances_json AS appearances_json, t.id AS id, t.chain AS chain, t.address AS address,
    t.symbol AS symbol, t.name AS name, t.image_url AS image_url, t.description AS description,
    t.socials_json AS socials_json`;

/**
 * `TokenSnapshot` identity is upserted into `tokens`; the measurement goes to
 * `snapshots`. min()/max() on the ISO strings mean a late-arriving backfill can
 * only ever widen the [first_seen_at, last_seen_at] window, never reset it.
 */
const TOKEN_UPSERT = `INSERT INTO tokens
    (id, chain, address, symbol, name, image_url, description, socials_json, first_seen_at, last_seen_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    chain = excluded.chain,
    address = excluded.address,
    symbol = excluded.symbol,
    name = excluded.name,
    image_url = COALESCE(excluded.image_url, tokens.image_url),
    description = COALESCE(excluded.description, tokens.description),
    socials_json = excluded.socials_json,
    first_seen_at = MIN(tokens.first_seen_at, excluded.first_seen_at),
    last_seen_at = MAX(tokens.last_seen_at, excluded.last_seen_at)`;

const SNAPSHOT_UPSERT = `INSERT INTO snapshots
    (id, run_id, token_id, captured_at, best_rank, source_count, metrics_json, pairs_json, appearances_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(run_id, token_id) DO UPDATE SET
    captured_at = excluded.captured_at,
    best_rank = excluded.best_rank,
    source_count = excluded.source_count,
    metrics_json = excluded.metrics_json,
    pairs_json = excluded.pairs_json,
    appearances_json = excluded.appearances_json`;

const CHAIN_UPSERT = `INSERT INTO chain_analysis
    (id, run_id, token_id, created_at, method, top10_pct, holder_count, data_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(run_id, token_id) DO UPDATE SET
    created_at = excluded.created_at,
    method = excluded.method,
    top10_pct = excluded.top10_pct,
    holder_count = excluded.holder_count,
    data_json = excluded.data_json`;

const PROVENANCE_UPSERT = `INSERT INTO provenance
    (id, run_id, token_id, created_at, meme_name, narrative_cluster, recycle_verdict,
     recycle_generation, confidence, model, prompt_version, report_json, anchor_verdict)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(run_id, token_id) DO UPDATE SET
    created_at = excluded.created_at,
    meme_name = excluded.meme_name,
    narrative_cluster = excluded.narrative_cluster,
    recycle_verdict = excluded.recycle_verdict,
    recycle_generation = excluded.recycle_generation,
    confidence = excluded.confidence,
    model = excluded.model,
    prompt_version = excluded.prompt_version,
    report_json = excluded.report_json,
    anchor_verdict = excluded.anchor_verdict`;

const SCORE_UPSERT = `INSERT INTO scores
    (id, run_id, token_id, computed_at, total, tier, components_json, penalties_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(run_id, token_id) DO UPDATE SET
    computed_at = excluded.computed_at,
    total = excluded.total,
    tier = excluded.tier,
    components_json = excluded.components_json,
    penalties_json = excluded.penalties_json`;

const ALERT_UPSERT = `INSERT INTO alerts
    (id, run_id, token_id, rule, severity, title, body, markdown, created_at, payload_json, deliveries_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    rule = excluded.rule,
    severity = excluded.severity,
    title = excluded.title,
    body = excluded.body,
    markdown = excluded.markdown,
    created_at = excluded.created_at,
    payload_json = excluded.payload_json,
    deliveries_json = excluded.deliveries_json`;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function placeholders(count: number): string {
  return new Array(count).fill('?').join(', ');
}

/** LIKE wildcards in user input are literal, not operators. */
function likeTerm(search: string): string {
  const escaped = search.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
  return `%${escaped}%`;
}

function ageHours(fetchedAt: string, now: number): number {
  const then = Date.parse(fetchedAt);
  if (!Number.isFinite(then)) return Number.POSITIVE_INFINITY;
  // Clock skew between the worker and the reader can make a row look like it was
  // fetched in the future; treat that as fresh rather than as infinitely stale.
  return Math.max(0, (now - then) / 3_600_000);
}

/**
 * Bun's fetch keeps idle sockets to remote libSQL (Turso) and hands one back
 * after the server has already closed it; the request then fails before it
 * reaches the database. These are the messages that failure surfaces as. A
 * statement error (constraint, syntax) never matches, so it is not retried.
 */
const TRANSIENT_TRANSPORT_ERROR =
  /socket connection was closed|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|fetch failed|other side closed|socket hang up/i;

const TRANSPORT_ATTEMPTS = 3;

function isTransientTransportError(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 4; depth += 1) {
    const message = current instanceof Error ? current.message : String(current);
    const code = (current as { code?: unknown }).code;
    if (TRANSIENT_TRANSPORT_ERROR.test(message) || (typeof code === 'string' && TRANSIENT_TRANSPORT_ERROR.test(code))) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * libSQL-backed `ProvenanceStore`. One class covers all three deployments —
 * the Bun worker on a local file, the Vercel dashboard on remote Turso over
 * HTTP, and `:memory:` in tests — because `@libsql/client` hides the transport
 * behind one API. The only behavioural difference is pragmas (see migrate.ts).
 */
export class LibsqlStore implements ProvenanceStore {
  private readonly client: Client;
  private readonly logger: Logger;
  private readonly url: string;
  private readied: Promise<void> | null = null;
  private isClosed = false;

  constructor(options: LibsqlStoreOptions) {
    this.url = options.url;
    this.logger = (options.logger ?? silentLogger).child('store');
    this.client =
      options.client ??
      createClient(
        options.authToken && isRemoteUrl(options.url)
          ? { url: options.url, authToken: options.authToken }
          : { url: options.url },
      );
  }

  /** Escape hatch for the seed script and for tests; not part of the contract. */
  get raw(): Client {
    return this.client;
  }

  private ready(): Promise<void> {
    this.readied ??= applyLocalPragmas(this.client, this.url).catch((error) => {
      // A store that cannot set pragmas is still a usable store.
      this.logger.warn('could not apply local pragmas', { error: String(error) });
    });
    return this.readied;
  }

  /**
   * Runs one client call, retrying a dropped connection. Safe for writes
   * because every write here is an `ON CONFLICT` upsert: replaying one that
   * did land leaves the same row (social_sightings.fetches can count one extra).
   */
  private async withRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        if (attempt >= TRANSPORT_ATTEMPTS || this.isClosed || !isTransientTransportError(error)) throw error;
        this.logger.warn('database connection dropped, retrying', { attempt, error: String(error) });
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
      }
    }
  }

  private async all(stmt: InStatement): Promise<Row[]> {
    await this.ready();
    const result = await this.withRetry(() => this.client.execute(stmt));
    return result.rows;
  }

  private async one(stmt: InStatement): Promise<Row | null> {
    const rows = await this.all(stmt);
    return rows[0] ?? null;
  }

  private async write(stmts: InStatement[]): Promise<void> {
    await this.ready();
    if (stmts.length === 0) return;
    if (stmts.length === 1) {
      // `batch` would wrap a single statement in a pointless transaction.
      await this.withRetry(() => this.client.execute(stmts[0] as InStatement));
      return;
    }
    await this.withRetry(() => this.client.batch(stmts, 'write'));
  }

  // -------------------------------------------------------------------------
  // schema
  // -------------------------------------------------------------------------

  async migrate(): Promise<void> {
    await this.ready();
    await migrate(this.client, this.logger);
  }

  // -------------------------------------------------------------------------
  // runs
  // -------------------------------------------------------------------------

  async startRun(id: string): Promise<RunRecord> {
    const run: RunRecord = {
      id,
      startedAt: new Date().toISOString(),
      status: 'running',
      stats: { ...EMPTY_STATS },
    };
    await this.write([
      {
        sql: `INSERT INTO runs (id, started_at, finished_at, status, stats_json, error)
              VALUES (?, ?, NULL, ?, ?, NULL)
              ON CONFLICT(id) DO UPDATE SET
                started_at = excluded.started_at,
                finished_at = NULL,
                status = excluded.status,
                stats_json = excluded.stats_json,
                error = NULL`,
        args: [run.id, run.startedAt, run.status, JSON.stringify(run.stats)],
      },
    ]);
    return run;
  }

  async finishRun(id: string, status: RunStatus, stats: RunStats, error?: string): Promise<void> {
    await this.write([
      {
        sql: `UPDATE runs SET finished_at = ?, status = ?, stats_json = ?, error = ? WHERE id = ?`,
        args: [new Date().toISOString(), status, JSON.stringify(stats), error ?? null, id],
      },
    ]);
  }

  async getRun(id: string): Promise<RunRecord | null> {
    const row = await this.one({ sql: 'SELECT * FROM runs WHERE id = ?', args: [id] });
    return row ? rowToRun(row as SqlRow, this.logger) : null;
  }

  async latestRun(): Promise<RunRecord | null> {
    const row = await this.one('SELECT * FROM runs ORDER BY started_at DESC, id DESC LIMIT 1');
    return row ? rowToRun(row as SqlRow, this.logger) : null;
  }

  async listRuns(limit = 20): Promise<RunRecord[]> {
    const rows = await this.all({
      sql: 'SELECT * FROM runs ORDER BY started_at DESC, id DESC LIMIT ?',
      args: [Math.max(1, Math.trunc(limit))],
    });
    return rows.map((row) => rowToRun(row as SqlRow, this.logger));
  }

  // -------------------------------------------------------------------------
  // writes
  // -------------------------------------------------------------------------

  async saveSnapshot(runId: string, snapshot: TokenSnapshot): Promise<void> {
    // Two statements, one transaction: a token row without its snapshot (or the
    // reverse) would show up in the dashboard as a half-written token.
    await this.write([
      { sql: TOKEN_UPSERT, args: tokenRowArgs(snapshot) },
      { sql: SNAPSHOT_UPSERT, args: snapshotRowArgs(runId, snapshot) },
    ]);
  }

  async saveChainAnalysis(runId: string, analysis: ChainAnalysis): Promise<void> {
    await this.write([{ sql: CHAIN_UPSERT, args: chainRowArgs(runId, analysis) }]);
  }

  async saveProvenance(runId: string, report: ProvenanceReport): Promise<void> {
    await this.write([{ sql: PROVENANCE_UPSERT, args: provenanceRowArgs(runId, report) }]);
  }

  async saveScore(runId: string, score: ProvenanceScore): Promise<void> {
    await this.write([{ sql: SCORE_UPSERT, args: scoreRowArgs(runId, score) }]);
  }

  async saveAlert(alert: Alert, deliveries: DeliveryResult[]): Promise<void> {
    await this.write([{ sql: ALERT_UPSERT, args: alertRowArgs(alert, deliveries) }]);
  }

  /**
   * Everything a run learned about one token, committed atomically. Preferred
   * over the per-entity setters inside the pipeline: a crash mid-token leaves
   * the token entirely absent rather than scored but unexplained.
   */
  async saveTokenBundle(runId: string, bundle: TokenBundle): Promise<void> {
    const stmts: InStatement[] = [
      { sql: TOKEN_UPSERT, args: tokenRowArgs(bundle.snapshot) },
      { sql: SNAPSHOT_UPSERT, args: snapshotRowArgs(runId, bundle.snapshot) },
    ];
    if (bundle.chain) stmts.push({ sql: CHAIN_UPSERT, args: chainRowArgs(runId, bundle.chain) });
    if (bundle.provenance) stmts.push({ sql: PROVENANCE_UPSERT, args: provenanceRowArgs(runId, bundle.provenance) });
    if (bundle.score) stmts.push({ sql: SCORE_UPSERT, args: scoreRowArgs(runId, bundle.score) });
    for (const entry of bundle.alerts ?? []) {
      stmts.push({ sql: ALERT_UPSERT, args: alertRowArgs(entry.alert, entry.deliveries) });
    }
    await this.write(stmts);
  }

  // -------------------------------------------------------------------------
  // per-token history
  // -------------------------------------------------------------------------

  async latestProvenance(tokenId: string): Promise<ProvenanceReport | null> {
    const row = await this.one({
      sql: 'SELECT * FROM provenance WHERE token_id = ? ORDER BY created_at DESC LIMIT 1',
      args: [tokenId],
    });
    return row ? rowToProvenance(row as SqlRow, this.logger) : null;
  }

  async latestSnapshot(tokenId: string): Promise<TokenSnapshot | null> {
    const row = await this.one({
      sql: `SELECT ${SNAPSHOT_COLUMNS}
            FROM snapshots sn JOIN tokens t ON t.id = sn.token_id
            WHERE sn.token_id = ?
            ORDER BY sn.captured_at DESC LIMIT 1`,
      args: [tokenId],
    });
    return row ? rowToSnapshot(row as SqlRow, row as SqlRow, this.logger) : null;
  }

  async latestChainAnalysis(tokenId: string): Promise<ChainAnalysis | null> {
    const row = await this.one({
      sql: 'SELECT * FROM chain_analysis WHERE token_id = ? ORDER BY created_at DESC LIMIT 1',
      args: [tokenId],
    });
    return row ? rowToChainAnalysis(row as SqlRow, this.logger) : null;
  }

  async scoreHistory(tokenId: string, limit = 50): Promise<ProvenanceScore[]> {
    // Most recent N, returned oldest first — the shape delta rules want.
    const rows = await this.all({
      sql: `SELECT * FROM (
              SELECT * FROM scores WHERE token_id = ? ORDER BY computed_at DESC LIMIT ?
            ) ORDER BY computed_at ASC`,
      args: [tokenId, Math.max(1, Math.trunc(limit))],
    });
    return rows.map((row) => rowToScore(row as SqlRow, this.logger));
  }

  async listAlerts(limit = 50): Promise<Alert[]> {
    const rows = await this.all({
      sql: 'SELECT * FROM alerts ORDER BY created_at DESC, id DESC LIMIT ?',
      args: [Math.max(1, Math.trunc(limit))],
    });
    return rows.map((row) => rowToAlert(row as SqlRow, this.logger));
  }

  // -------------------------------------------------------------------------
  // dossiers
  // -------------------------------------------------------------------------

  async listDossiers(query: DossierQuery = {}): Promise<TokenDossier[]> {
    const runId = query.runId ?? (await this.latestRunId());
    if (!runId) return [];

    // Step 1 — one "spine" query decides which tokens appear and in what order.
    // scores and provenance are joined here because every filter and every sort
    // key lives in a promoted column on one of them.
    const where: string[] = ['sn.run_id = ?'];
    const args: (string | number)[] = [runId];

    if (query.chain) {
      where.push('t.chain = ?');
      args.push(query.chain);
    }
    if (typeof query.minScore === 'number') {
      where.push('sc.total >= ?');
      args.push(query.minScore);
    }
    if (query.tier) {
      where.push('sc.tier = ?');
      args.push(query.tier);
    }
    if (query.anchor) {
      where.push('p.anchor_verdict = ?');
      args.push(query.anchor);
    }
    if (query.verdict) {
      where.push('p.recycle_verdict = ?');
      args.push(query.verdict);
    }
    if (query.search && query.search.trim() !== '') {
      const term = likeTerm(query.search.trim());
      where.push(`(
        lower(t.symbol) LIKE ? ESCAPE '\\'
        OR lower(t.name) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(p.meme_name, '')) LIKE ? ESCAPE '\\'
      )`);
      args.push(term, term, term);
    }

    // Whitelist lookup, never interpolation: an unknown key falls back silently.
    const orderKey = query.orderBy && query.orderBy in ORDER_BY ? query.orderBy : 'score';
    const order = ORDER_BY[orderKey];
    const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(query.limit ?? DEFAULT_LIST_LIMIT)));
    const offset = Math.max(0, Math.trunc(query.offset ?? 0));

    const spine = await this.all({
      sql: `SELECT sn.token_id AS token_id
            FROM snapshots sn
            JOIN tokens t ON t.id = sn.token_id
            LEFT JOIN scores sc ON sc.run_id = sn.run_id AND sc.token_id = sn.token_id
            LEFT JOIN provenance p ON p.run_id = sn.run_id AND p.token_id = sn.token_id
            WHERE ${where.join(' AND ')}
            ORDER BY ${order}
            LIMIT ? OFFSET ?`,
      args: [...args, limit, offset],
    });

    const tokenIds = spine.map((row) => text((row as SqlRow).token_id)).filter((id) => id !== '');
    return this.stitch(runId, tokenIds);
  }

  async getDossier(tokenId: string, runId?: string): Promise<TokenDossier | null> {
    let resolved = runId;
    if (!resolved) {
      // No run given: the newest run that actually saw this token, which is not
      // necessarily the newest run overall.
      const row = await this.one({
        sql: 'SELECT run_id FROM snapshots WHERE token_id = ? ORDER BY captured_at DESC LIMIT 1',
        args: [tokenId],
      });
      resolved = row ? text((row as SqlRow).run_id) : undefined;
    }
    if (!resolved) return null;
    const [dossier] = await this.stitch(resolved, [tokenId]);
    return dossier ?? null;
  }

  /**
   * The no-N+1 core. Given a run and an already-ordered set of token ids, every
   * table is read exactly once (chunked only to stay under SQLite's parameter
   * limit) and the five result sets are joined in memory. The whole thing is one
   * `batch(…, 'read')`, i.e. a single round trip — which is what makes the
   * dashboard tolerable against a remote Turso database.
   */
  private async stitch(runId: string, tokenIds: readonly string[]): Promise<TokenDossier[]> {
    if (tokenIds.length === 0) return [];
    await this.ready();

    type Kind = 'snapshot' | 'chain' | 'provenance' | 'score' | 'alert';
    const stmts: InStatement[] = [];
    const kinds: Kind[] = [];
    const push = (kind: Kind, sql: string, args: (string | number)[]) => {
      stmts.push({ sql, args });
      kinds.push(kind);
    };

    for (const ids of chunk(tokenIds, ID_CHUNK)) {
      const ph = placeholders(ids.length);
      push(
        'snapshot',
        `SELECT ${SNAPSHOT_COLUMNS}
         FROM snapshots sn JOIN tokens t ON t.id = sn.token_id
         WHERE sn.run_id = ? AND sn.token_id IN (${ph})`,
        [runId, ...ids],
      );
      push('chain', `SELECT * FROM chain_analysis WHERE run_id = ? AND token_id IN (${ph})`, [runId, ...ids]);
      push('provenance', `SELECT * FROM provenance WHERE run_id = ? AND token_id IN (${ph})`, [runId, ...ids]);
      push('score', `SELECT * FROM scores WHERE run_id = ? AND token_id IN (${ph})`, [runId, ...ids]);
      push(
        'alert',
        `SELECT * FROM alerts WHERE run_id = ? AND token_id IN (${ph}) ORDER BY created_at DESC, id DESC`,
        [runId, ...ids],
      );
    }

    const results = await this.withRetry(() => this.client.batch(stmts, 'read'));

    const snapshots = new Map<string, TokenSnapshot>();
    const chains = new Map<string, ChainAnalysis>();
    const reports = new Map<string, ProvenanceReport>();
    const scores = new Map<string, ProvenanceScore>();
    const alerts = new Map<string, Alert[]>();

    results.forEach((result, index) => {
      const kind = kinds[index];
      for (const row of result.rows) {
        const sqlRow = row as SqlRow;
        const id = text(sqlRow.token_id);
        if (id === '') continue;
        switch (kind) {
          case 'snapshot':
            snapshots.set(id, rowToSnapshot(sqlRow, sqlRow, this.logger));
            break;
          case 'chain':
            chains.set(id, rowToChainAnalysis(sqlRow, this.logger));
            break;
          case 'provenance':
            reports.set(id, rowToProvenance(sqlRow, this.logger));
            break;
          case 'score':
            scores.set(id, rowToScore(sqlRow, this.logger));
            break;
          case 'alert': {
            const list = alerts.get(id);
            if (list) list.push(rowToAlert(sqlRow, this.logger));
            else alerts.set(id, [rowToAlert(sqlRow, this.logger)]);
            break;
          }
          default:
            break;
        }
      }
    });

    const dossiers: TokenDossier[] = [];
    for (const id of tokenIds) {
      const snapshot = snapshots.get(id);
      if (!snapshot) continue; // token not in this run; nothing to render
      dossiers.push({
        snapshot,
        chain: chains.get(id),
        provenance: reports.get(id),
        score: scores.get(id),
        alerts: alerts.get(id) ?? [],
        runId,
      });
    }
    return dossiers;
  }

  private async latestRunId(): Promise<string | null> {
    const row = await this.one('SELECT id FROM runs ORDER BY started_at DESC, id DESC LIMIT 1');
    return row ? text((row as SqlRow).id) || null : null;
  }

  // -------------------------------------------------------------------------
  // watchlist
  // -------------------------------------------------------------------------

  /**
   * Upsert that never moves `first_seen_at`, an existing `expressed_at` or an
   * existing `social_at`: lead time is measured from the first catalogue, and
   * a token that dipped off the lists and came back has not expressed twice.
   */
  async saveWatch(entry: WatchEntry): Promise<void> {
    await this.write([
      {
        sql: `INSERT INTO watchlist (token_id, chain, address, symbol, name, status, first_seen_at,
                launched_at, expressed_at, lead_hours, referent, referent_confidence, updated_at, entry_json,
                anchor_verdict, anchor_type, anchor_date, social_at, social_lead_hours)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(token_id) DO UPDATE SET
                symbol = excluded.symbol,
                name = excluded.name,
                status = excluded.status,
                first_seen_at = min(watchlist.first_seen_at, excluded.first_seen_at),
                launched_at = coalesce(watchlist.launched_at, excluded.launched_at),
                expressed_at = coalesce(watchlist.expressed_at, excluded.expressed_at),
                lead_hours = coalesce(watchlist.lead_hours, excluded.lead_hours),
                referent = excluded.referent,
                referent_confidence = excluded.referent_confidence,
                updated_at = excluded.updated_at,
                entry_json = excluded.entry_json,
                anchor_verdict = excluded.anchor_verdict,
                anchor_type = excluded.anchor_type,
                anchor_date = excluded.anchor_date,
                social_at = coalesce(watchlist.social_at, excluded.social_at),
                social_lead_hours = coalesce(watchlist.social_lead_hours, excluded.social_lead_hours)`,
        args: watchRowArgs(entry),
      },
    ]);
  }

  async getWatch(tokenId: string): Promise<WatchEntry | null> {
    const row = await this.one({ sql: 'SELECT * FROM watchlist WHERE token_id = ?', args: [tokenId] });
    return row ? rowToWatch(row as SqlRow, this.logger) : null;
  }

  async listWatch(query: WatchQuery = {}): Promise<WatchEntry[]> {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (query.status) {
      where.push('status = ?');
      args.push(query.status);
    }
    if (query.chain) {
      where.push('chain = ?');
      args.push(query.chain);
    }
    if (query.verdict) {
      where.push('anchor_verdict = ?');
      args.push(query.verdict);
    }
    args.push(Math.max(1, Math.trunc(query.limit ?? 200)));
    const rows = await this.all({
      sql: `SELECT * FROM watchlist ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY first_seen_at DESC, token_id ASC LIMIT ?`,
      args,
    });
    return rows.map((row) => rowToWatch(row as SqlRow, this.logger));
  }

  // -------------------------------------------------------------------------
  // social sightings
  // -------------------------------------------------------------------------

  async recordSocialSightings(sightings: SocialSighting[]): Promise<void> {
    await this.write(
      sightings.map((sighting) => ({
        sql: `INSERT INTO social_sightings (token_id, platform, chain, address, first_seen_at, last_seen_at,
                peak_mentions, last_mentions, fetches)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
              ON CONFLICT(token_id, platform) DO UPDATE SET
                first_seen_at = min(social_sightings.first_seen_at, excluded.first_seen_at),
                last_seen_at = max(social_sightings.last_seen_at, excluded.last_seen_at),
                peak_mentions = max(social_sightings.peak_mentions, excluded.peak_mentions),
                last_mentions = excluded.last_mentions,
                fetches = social_sightings.fetches + 1`,
        args: [
          sighting.tokenId,
          sighting.platform,
          sighting.chain,
          sighting.tokenAddress,
          sighting.seenAt,
          sighting.seenAt,
          sighting.mentionCount,
          sighting.mentionCount,
        ],
      })),
    );
  }

  async socialFirstSeen(tokenIds: string[]): Promise<SocialFirstSeen[]> {
    const ids = [...new Set(tokenIds)];
    const out: SocialFirstSeen[] = [];
    // SQLite caps bound parameters per statement; stay well under it.
    for (let start = 0; start < ids.length; start += 400) {
      const chunk = ids.slice(start, start + 400);
      const rows = await this.all({
        sql: `SELECT token_id, min(first_seen_at) AS first_seen_at, group_concat(platform) AS platforms,
                     max(peak_mentions) AS peak_mentions
              FROM social_sightings WHERE token_id IN (${chunk.map(() => '?').join(', ')})
              GROUP BY token_id`,
        args: chunk,
      });
      out.push(...rows.map((row) => rowToSocialFirstSeen(row as SqlRow)));
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // setups (the brief routine's ledger)
  // -------------------------------------------------------------------------

  /**
   * Setups that are open (`watching`/`triggered`) or were touched since
   * `updatedSince`, newest first. With neither filter, every setup.
   */
  async listSetups(query: { open?: boolean; updatedSince?: string } = {}): Promise<Setup[]> {
    const where: string[] = [];
    const args: string[] = [];
    if (query.open) where.push(`status IN (${OPEN_SETUP_STATUSES.map(() => '?').join(', ')})`);
    if (query.open) args.push(...OPEN_SETUP_STATUSES);
    if (query.updatedSince) {
      where.push('updated_at >= ?');
      args.push(query.updatedSince);
    }
    const rows = await this.all({
      sql: `SELECT * FROM setups ${where.length > 0 ? `WHERE ${where.join(' OR ')}` : ''}
            ORDER BY created_at DESC, id ASC`,
      args,
    });
    return rows.map((row) => rowToSetup(row as SqlRow, this.logger));
  }

  /**
   * Upserts setups in one batch, so a brief's new setups and status changes
   * land together or not at all. `created_at` and the levels never move once
   * written; only the status fields do.
   */
  async upsertSetups(setups: readonly Setup[]): Promise<void> {
    await this.write(
      setups.map((setup) => ({
        sql: `INSERT INTO setups (id, token_id, chain, address, symbol, thesis, trigger, conviction, regime_json,
                entry_mcap_low, entry_mcap_high, invalidation_mcap, targets_json, kill_json, status, status_note,
                r_result, created_at, updated_at, expires_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                status_note = excluded.status_note,
                r_result = excluded.r_result,
                updated_at = excluded.updated_at`,
        args: setupRowArgs(setup),
      })),
    );
  }

  // -------------------------------------------------------------------------
  // outcomes (docs/calibration.md)
  // -------------------------------------------------------------------------

  /**
   * Full runs only: a launch-lane score is of a pool minutes old, a different
   * population (runs from before `lane` was recorded count as full). A day is
   * a candidate only once all of it is past the horizon, so the caller can
   * pick the day's latest run rather than its first to cross. The lower bound
   * keeps the history before the step existed unlabelled. The day probe is a
   * range on the ISO strings, not substr(), so the index serves it.
   */
  async outcomeCandidates(query: { horizonHours: number; now?: string }): Promise<OutcomeCandidate[]> {
    const nowMs = query.now ? Date.parse(query.now) : Date.now();
    const cutoff = new Date(nowMs - query.horizonHours * 3_600_000).toISOString();
    const oldest = new Date(nowMs - outcomeMaxLagHours(query.horizonHours) * 3_600_000).toISOString();
    const rows = await this.all({
      sql: `SELECT * FROM (
              SELECT sc.token_id AS token_id, sc.run_id AS run_id, r.started_at AS scored_at,
                     t.chain AS chain, t.address AS address,
                     coalesce(
                       (SELECT max(json_extract(p.value, '$.liquidityUsd')) FROM json_each(sn.pairs_json) p),
                       json_extract(sn.metrics_json, '$.liquidityUsd')) AS liq_at_score,
                     json_extract(sn.metrics_json, '$.priceUsd') AS price_at_score
              FROM scores sc
              JOIN runs r ON r.id = sc.run_id
              JOIN snapshots sn ON sn.run_id = sc.run_id AND sn.token_id = sc.token_id
              JOIN tokens t ON t.id = sc.token_id
              WHERE r.started_at >= ?
                AND date(r.started_at, '+1 day') <= ?
                AND coalesce(json_extract(r.stats_json, '$.lane'), 'full') = 'full'
                AND NOT EXISTS (
                  SELECT 1 FROM outcomes o
                  WHERE o.token_id = sc.token_id AND o.horizon_h = ?
                    AND o.scored_at >= substr(r.started_at, 1, 10)
                    AND o.scored_at < date(r.started_at, '+1 day')))
            WHERE liq_at_score > 0
            ORDER BY scored_at DESC, run_id DESC, token_id ASC`,
      args: [oldest, cutoff, Math.trunc(query.horizonHours)],
    });
    return rows.map((row) => rowToOutcomeCandidate(row as SqlRow));
  }

  async saveOutcomes(records: OutcomeRecord[]): Promise<void> {
    await this.write(
      records.map((record) => ({
        sql: `INSERT INTO outcomes (token_id, run_id, horizon_h, scored_at, measured_at, liq_at_score, liq_now,
                price_at_score, price_now, pair_found, survived)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(token_id, run_id, horizon_h) DO UPDATE SET
                measured_at = excluded.measured_at,
                liq_now = excluded.liq_now,
                price_now = excluded.price_now,
                pair_found = excluded.pair_found,
                survived = excluded.survived`,
        args: outcomeRowArgs(record),
      })),
    );
  }

  /**
   * The report a score was computed on is the token's latest one written at or
   * before the score: the same run's row when it was fresh, an earlier one
   * when the worker reused it inside the TTL.
   */
  async calibrationRows(horizonHours: number): Promise<CalibrationRow[]> {
    const rows = await this.all({
      sql: `SELECT o.token_id AS token_id, o.run_id AS run_id, o.scored_at AS scored_at, o.survived AS survived,
                   sc.total AS total, sc.tier AS tier, sc.components_json AS components_json,
                   p.recycle_generation AS recycle_generation,
                   json_extract(p.report_json, '$.organic.verdict') AS organic_verdict,
                   lower(p.meme_name) AS meme, p.narrative_cluster AS narrative_cluster
            FROM outcomes o
            JOIN scores sc ON sc.run_id = o.run_id AND sc.token_id = o.token_id
            LEFT JOIN provenance p ON p.id = (
              SELECT p2.id FROM provenance p2
              WHERE p2.token_id = o.token_id AND p2.created_at <= sc.computed_at
              ORDER BY p2.created_at DESC LIMIT 1)
            WHERE o.horizon_h = ?
              AND (julianday(o.measured_at) - julianday(o.scored_at)) * 24 <= ?
            ORDER BY o.scored_at ASC, o.token_id ASC`,
      args: [Math.trunc(horizonHours), outcomeMaxLagHours(horizonHours)],
    });
    return rows.map((row) => rowToCalibrationRow(row as SqlRow, this.logger));
  }

  // -------------------------------------------------------------------------
  // wallet crossover (docs/wallets.md)
  // -------------------------------------------------------------------------

  /** Keeps `added_at` and an already-known `launched_at`/`note`: a re-import must not erase the backfill. */
  async saveWinners(winners: WinnerToken[]): Promise<void> {
    await this.write(
      winners.map((winner) => ({
        sql: `INSERT INTO winners (token_id, chain, address, symbol, launched_at, added_at, note)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(token_id) DO UPDATE SET
                symbol = excluded.symbol,
                launched_at = coalesce(excluded.launched_at, winners.launched_at),
                note = coalesce(excluded.note, winners.note)`,
        args: winnerRowArgs(winner),
      })),
    );
  }

  async listWinners(): Promise<WinnerToken[]> {
    const rows = await this.all('SELECT * FROM winners ORDER BY added_at ASC, token_id ASC');
    return rows.map((row) => rowToWinner(row as SqlRow));
  }

  async saveWalletPositions(positions: WalletPosition[]): Promise<void> {
    for (let i = 0; i < positions.length; i += ID_CHUNK) {
      await this.write(
        positions.slice(i, i + ID_CHUNK).map((position) => ({
          sql: `INSERT INTO wallet_positions (wallet_key, wallet, chain, token_id, role, first_buy_at, minutes_after_launch, rank)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(wallet_key, token_id, role) DO UPDATE SET
                  first_buy_at = excluded.first_buy_at,
                  minutes_after_launch = excluded.minutes_after_launch,
                  rank = excluded.rank`,
          args: positionRowArgs(position),
        })),
      );
    }
  }

  async listWalletPositions(query: { tokenId?: string; wallet?: string; chain?: string } = {}): Promise<WalletPosition[]> {
    const where: string[] = [];
    const args: string[] = [];
    if (query.tokenId) {
      where.push('token_id = ?');
      args.push(query.tokenId);
    }
    if (query.wallet) {
      // wallet_key is case-folded for EVM only; match either spelling of the address.
      where.push('(wallet = ? OR lower(wallet) = lower(?))');
      args.push(query.wallet, query.wallet);
    }
    if (query.chain) {
      where.push('chain = ?');
      args.push(query.chain);
    }
    const rows = await this.all({
      sql: `SELECT * FROM wallet_positions ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY token_id ASC, role ASC, rank ASC`,
      args,
    });
    return rows.map((row) => rowToPosition(row as SqlRow));
  }

  async saveWalletActivity(rows: WalletActivity[]): Promise<void> {
    await this.write([
      ...rows.map((row) => ({
        sql: `INSERT INTO wallet_activity (wallet_key, wallet, chain, tokens_traded, window_days, truncated, measured_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(wallet_key) DO UPDATE SET
                tokens_traded = excluded.tokens_traded,
                window_days = excluded.window_days,
                truncated = excluded.truncated,
                measured_at = excluded.measured_at`,
        args: activityRowArgs(row),
      })),
      // The fingerprint rides with the count it was read with: a row measured
      // without one (a contract marker, Solana) clears any stale fingerprint.
      ...rows.map((row) =>
        row.firstBuys
          ? {
              sql: `INSERT INTO wallet_first_buys (wallet_key, data_json, measured_at) VALUES (?, ?, ?)
                    ON CONFLICT(wallet_key) DO UPDATE SET data_json = excluded.data_json, measured_at = excluded.measured_at`,
              args: [walletKey(row.chain, row.wallet), JSON.stringify(row.firstBuys), row.measuredAt],
            }
          : { sql: 'DELETE FROM wallet_first_buys WHERE wallet_key = ?', args: [walletKey(row.chain, row.wallet)] },
      ),
    ]);
  }

  async listWalletActivity(): Promise<WalletActivity[]> {
    const rows = await this.all(
      `SELECT a.*, f.data_json AS first_buys_json FROM wallet_activity a
       LEFT JOIN wallet_first_buys f ON f.wallet_key = a.wallet_key ORDER BY a.wallet_key ASC`,
    );
    return rows.map((row) => rowToActivity(row as SqlRow));
  }

  async replaceTrackedWallets(list: TrackedWallet[]): Promise<void> {
    await this.ready();
    const stmts: InStatement[] = [
      { sql: 'DELETE FROM tracked_wallets', args: [] },
      ...list.map((wallet) => ({
        sql: `INSERT OR REPLACE INTO tracked_wallets (wallet_key, wallet, chain, status, score, winners_hit,
                tokens_traded, hit_rate, data_json, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: trackedRowArgs(wallet),
      })),
    ];
    // Always a batch, even when the list is empty: the delete must not stand alone mid-way.
    await this.withRetry(() => this.client.batch(stmts, 'write'));
  }

  async listTrackedWallets(query: { status?: TrackedStatus } = {}): Promise<TrackedWallet[]> {
    const rows = await this.all({
      sql: `SELECT * FROM tracked_wallets ${query.status ? 'WHERE status = ?' : ''}
            ORDER BY score DESC, winners_hit DESC, wallet_key ASC`,
      args: query.status ? [query.status] : [],
    });
    return rows.map((row) => rowToTracked(row as SqlRow, this.logger));
  }

  // -------------------------------------------------------------------------
  // evidence cache
  // -------------------------------------------------------------------------

  async getCachedEvidence(key: string, maxAgeHours: number): Promise<string | null> {
    const row = await this.one({
      sql: 'SELECT content, fetched_at FROM evidence_cache WHERE key = ?',
      args: [key],
    });
    if (!row) return null;
    const sqlRow = row as SqlRow;
    // TTL is evaluated here rather than in SQL: ISO-8601 strings and SQLite's
    // julianday() disagree about fractional seconds and trailing `Z`.
    if (ageHours(text(sqlRow.fetched_at), Date.now()) > maxAgeHours) return null;
    return text(sqlRow.content);
  }

  async putCachedEvidence(key: string, url: string, content: string): Promise<void> {
    await this.write([
      {
        sql: `INSERT INTO evidence_cache (key, url, fetched_at, content)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET
                url = excluded.url,
                fetched_at = excluded.fetched_at,
                content = excluded.content`,
        args: [key, url, new Date().toISOString(), content],
      },
    ]);
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    try {
      this.client.close();
    } catch (error) {
      this.logger.warn('error closing client', { error: String(error) });
    }
  }
}

/**
 * The one constructor other packages use. `databaseUrl` alone covers all three
 * deployments; `databaseAuthToken` is read only when the URL is remote, so a
 * stray token in the environment cannot confuse a local file database.
 */
export function createStore(app: AppConfig): ProvenanceStore {
  return new LibsqlStore({
    url: app.databaseUrl,
    authToken: app.databaseAuthToken,
    logger: createLogger(app.logLevel, 'store'),
  });
}
