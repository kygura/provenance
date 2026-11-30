import { getActionsVariable, normalizeSettingValue, type SettingName } from '@/lib/admin';

/**
 * The three scan-filter settings the worker reads from GitHub repository variables, as /live
 * should see them. Only read when GITHUB_DISPATCH_TOKEN is set; any miss or error falls back
 * silently to process.env (and then to loadConfig's defaults). Cached per server instance.
 */

export const LIVE_SETTING_NAMES = [
  'MIN_LIQUIDITY_USD',
  'MAX_MARKET_CAP_USD',
  'PROVENANCE_CHAINS',
] as const satisfies readonly SettingName[];

export type LiveOverrides = Partial<Record<(typeof LIVE_SETTING_NAMES)[number], string>>;

const OK_TTL_MS = 5 * 60_000;
// After an error, retry sooner than a full TTL but not on every poll.
const ERR_TTL_MS = 60_000;

let cache: { at: number; ttl: number; overrides: LiveOverrides } | undefined;
let inflight: Promise<LiveOverrides> | undefined;
let logged = false;

function logOnce(message: string): void {
  if (logged) return;
  logged = true;
  console.warn(`[live] ${message}; using process.env/defaults`);
}

async function read(): Promise<{ overrides: LiveOverrides; ok: boolean }> {
  const results = await Promise.all(LIVE_SETTING_NAMES.map(async (n) => ({ n, r: await getActionsVariable(n) })));
  const overrides: LiveOverrides = {};
  let ok = true;
  for (const { n, r } of results) {
    if (!r.ok) {
      ok = false;
      logOnce(`could not read ${n} from GitHub (${r.message})`);
      continue;
    }
    // Unset, or a value the dashboard would not accept: leave it to process.env.
    const value = r.value === null ? undefined : normalizeSettingValue(n, r.value);
    // An empty chain list means "every chain" for the worker; do not let it mask a Vercel fallback.
    if (value) overrides[n] = value;
  }
  return { overrides, ok };
}

export async function getLiveOverrides(): Promise<LiveOverrides> {
  if (!process.env.GITHUB_DISPATCH_TOKEN) return {};
  const now = Date.now();
  if (cache && now - cache.at < cache.ttl) return cache.overrides;
  inflight ??= read()
    .then(({ overrides, ok }) => {
      cache = { at: Date.now(), ttl: ok ? OK_TTL_MS : ERR_TTL_MS, overrides };
      return overrides;
    })
    .finally(() => {
      inflight = undefined;
    });
  return inflight;
}

/** Drops the cache so the next /live build re-reads GitHub (called after a settings save). */
export function resetLiveSettings(): void {
  cache = undefined;
}
