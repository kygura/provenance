/**
 * Bun-native argument parsing. No dependency, and deliberately dumb: a flag is
 * either known to take a value or it is a boolean, and anything unrecognised is
 * a configuration error rather than a silently ignored typo.
 */
import {
  type AppConfig,
  type Chain,
  type RoutineConfig,
  effectiveRoutineMode,
  isTokenAddress,
  normalizeChain,
  parseResearchMode,
  parseTokenId,
  tokenId as makeTokenId,
  ROUTINE_MODES,
} from '@provenance/core';
import { configuredModelSpecs, fallbackModelSpecs, missingCredentials, PROVIDER_KEY_ENV, resolvePricing } from '@provenance/research';

export const COMMANDS = [
  'run',
  'discover',
  'launches',
  'watchlist',
  'analyze',
  'migrate',
  'seed',
  'alerts:test',
  'report',
  'brief',
  'cadence',
  'outcomes',
  'calibrate',
  'ingest',
  'research',
  'wallets',
  'help',
  'version',
] as const;

export type CommandName = (typeof COMMANDS)[number];

export function isCommand(value: string): value is CommandName {
  return (COMMANDS as readonly string[]).includes(value);
}

/** Flags that consume the following argument when not written as `--flag=value`. */
export const VALUE_FLAGS = [
  'limit',
  'chains',
  'sources',
  'run',
  'format',
  'status',
  'verdict',
  'lane',
  'dir',
  'since-hours',
  'token',
  'research-mode',
  'max',
  'top',
  'wallet',
] as const;

export const BOOLEAN_FLAGS = [
  'dry-run',
  'refresh',
  'fixtures',
  'no-llm',
  'verbose',
  'no-color',
  'json',
  'help',
  'version',
] as const;

const SHORT: Record<string, string> = {
  v: 'verbose',
  h: 'help',
  n: 'dry-run',
};

export type FlagValue = string | boolean;

export interface ParsedArgs {
  command?: CommandName;
  positionals: string[];
  flags: Record<string, FlagValue>;
  /** Parse-time complaints: unknown flags, missing values. Exit code 2 material. */
  errors: string[];
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { positionals: [], flags: {}, errors: [] };
  const rest: string[] = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;

    if (passthrough) {
      rest.push(arg);
      continue;
    }
    if (arg === '--') {
      passthrough = true;
      continue;
    }

    if (arg.startsWith('--') || (arg.startsWith('-') && arg.length > 1)) {
      const long = arg.startsWith('--');
      const body = long ? arg.slice(2) : arg.slice(1);
      const eq = body.indexOf('=');
      const rawName = eq === -1 ? body : body.slice(0, eq);
      const inline = eq === -1 ? undefined : body.slice(eq + 1);
      const name = long ? rawName : (SHORT[rawName] ?? rawName);

      if ((VALUE_FLAGS as readonly string[]).includes(name)) {
        // Peek, do not consume: `--limit --verbose` must not eat the next flag.
        const next = argv[i + 1];
        const value = inline ?? (next !== undefined && !next.startsWith('-') ? next : undefined);
        if (value === undefined) {
          parsed.errors.push(`--${name} expects a value`);
          continue;
        }
        if (inline === undefined) i += 1;
        parsed.flags[name] = value;
        continue;
      }

      if ((BOOLEAN_FLAGS as readonly string[]).includes(name)) {
        parsed.flags[name] = inline === undefined ? true : !['0', 'false', 'no'].includes(inline);
        continue;
      }

      parsed.errors.push(`unknown flag: ${long ? '--' : '-'}${rawName}`);
      continue;
    }

    if (!parsed.command) {
      if (isCommand(arg)) parsed.command = arg;
      else parsed.errors.push(`unknown command: ${arg}`);
      continue;
    }
    rest.push(arg);
  }

  parsed.positionals = rest;
  return parsed;
}

export function flagString(flags: Record<string, FlagValue>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

export function flagBool(flags: Record<string, FlagValue>, name: string): boolean {
  return flags[name] === true;
}

export function flagNumber(
  flags: Record<string, FlagValue>,
  name: string,
): { value?: number; error?: string } {
  const raw = flagString(flags, name);
  if (raw === undefined) return {};
  const value = Number(raw);
  if (!Number.isFinite(value)) return { error: `--${name} expects a number, got "${raw}"` };
  return { value };
}

export interface TokenIdCheck {
  tokenId?: string;
  error?: string;
}

/** `chain:address`, the chain known and the address well-formed for it. EVM ids come back lowercased. */
export function validateTokenId(raw: string | undefined): TokenIdCheck {
  const value = raw?.trim() ?? '';
  if (value === '') return { error: 'research needs --token chain:address (e.g. solana:So111…)' };
  const { chain, address } = parseTokenId(value);
  if (chain === 'unknown' || address === '') {
    return { error: `--token must look like chain:address with a known chain, got "${value}"` };
  }
  if (!isTokenAddress(chain, address)) return { error: `"${address}" is not a valid ${chain} token address` };
  return { tokenId: makeTokenId(chain, address) };
}

export interface AppliedArgs {
  app: AppConfig;
  errors: string[];
}

/**
 * Folds CLI flags onto a loaded config. Returns a copy: the caller may want the
 * untouched environment view (`alerts:test` does).
 */
export function applyFlags(app: AppConfig, parsed: ParsedArgs): AppliedArgs {
  const errors: string[] = [];
  const pipeline = { ...app.pipeline, sources: app.pipeline.sources.map((s) => ({ ...s })) };
  const next: AppConfig = { ...app, pipeline };

  const limit = flagNumber(parsed.flags, 'limit');
  if (limit.error) errors.push(limit.error);
  else if (limit.value !== undefined) pipeline.maxTokensPerRun = Math.max(0, Math.trunc(limit.value));

  const chains = flagString(parsed.flags, 'chains');
  if (chains !== undefined) {
    const wanted: Chain[] = chains
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map(normalizeChain);
    if (wanted.includes('unknown')) errors.push(`--chains contains an unrecognised chain: ${chains}`);
    pipeline.chains = wanted.filter((chain) => chain !== 'unknown');
  }

  const sources = flagString(parsed.flags, 'sources');
  if (sources !== undefined) {
    const wanted = sources
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean);
    const known = pipeline.sources.map((source) => source.id as string);
    for (const id of wanted) {
      if (!known.includes(id)) errors.push(`--sources contains an unknown source: ${id}`);
    }
    for (const source of pipeline.sources) source.enabled = wanted.includes(source.id);
  }

  // `--lane launches` is the fast cadence: the launch source alone, so a run
  // every 30 minutes judges new pools without re-scraping the trending lists.
  const lane = flagString(parsed.flags, 'lane');
  if (lane !== undefined) {
    if (lane !== 'launches') errors.push(`--lane must be "launches", got "${lane}"`);
    else {
      if (sources !== undefined) errors.push('--lane and --sources cannot be combined');
      for (const source of pipeline.sources) source.enabled = source.id === 'launches';
      next.launches = { ...app.launches, enabled: true };
    }
  }

  // `--research-mode` beats RESEARCH_MODE. Asking for a routine mode with no
  // trigger is an error, not a quiet downgrade to paid API research.
  const researchMode = flagString(parsed.flags, 'research-mode');
  if (researchMode !== undefined) {
    const mode = parseResearchMode(researchMode);
    if (!mode) errors.push(`--research-mode must be one of ${ROUTINE_MODES.join('|')}, got "${researchMode}"`);
    else {
      const hasTrigger = Boolean(app.routine.triggerUrl && app.routine.triggerToken);
      if (mode !== 'api' && !hasTrigger) {
        errors.push(`--research-mode ${mode} needs ROUTINE_TRIGGER_URL and ROUTINE_TRIGGER_TOKEN`);
      }
      const routine: RoutineConfig = { ...app.routine, requestedMode: mode, mode: effectiveRoutineMode(mode, hasTrigger) };
      next.routine = routine;
    }
  }

  const sinceHours = flagNumber(parsed.flags, 'since-hours');
  if (sinceHours.error) errors.push(sinceHours.error);
  else if (sinceHours.value !== undefined && sinceHours.value < 0) errors.push('--since-hours must be 0 or more');

  if (flagBool(parsed.flags, 'dry-run')) pipeline.dryRun = true;
  if (flagBool(parsed.flags, 'fixtures')) pipeline.useFixtures = true;
  if (flagBool(parsed.flags, 'verbose')) next.logLevel = 'debug';

  const format = flagString(parsed.flags, 'format');
  if (format !== undefined && !['table', 'json', 'markdown'].includes(format)) {
    errors.push(`--format must be one of table|json|markdown, got "${format}"`);
  }

  return { app: next, errors };
}

/**
 * True when the research stage must be skipped entirely.
 *
 * Only `--no-llm` does that. A keyless fixtures run still goes through the
 * research stage: `createResearcher` hands back the offline stub, which costs
 * nothing and makes `--fixtures` a real end-to-end rehearsal that produces
 * provenance rows instead of silently skipping the stage the project exists for.
 */
export function llmDisabled(_app: AppConfig, parsed: ParsedArgs): boolean {
  return flagBool(parsed.flags, 'no-llm');
}

/**
 * Environment checks per command. Every message names the variable to set, so a
 * misconfigured cron run says exactly what is missing (exit code 2).
 */
export function validateEnv(command: CommandName, app: AppConfig, parsed: ParsedArgs): string[] {
  const errors: string[] = [];
  // Fixtures mode never reaches the API, so it needs no key even though the
  // research stage still runs.
  // `research` pays for the API unless the mode is routine-only.
  const needsLlm =
    (command === 'run' || command === 'analyze' || (command === 'research' && app.routine.mode !== 'routine')) &&
    !llmDisabled(app, parsed) &&
    !app.pipeline.useFixtures;

  if (needsLlm) {
    for (const spec of missingCredentials(app)) {
      errors.push(
        `${PROVIDER_KEY_ENV[spec.provider]} is not set, needed for ${spec.provider}:${spec.model}. ` +
          'Set it, point LLM_MODEL / LLM_EXTRACT_MODEL / LLM_TRIAGE_MODEL at a provider you have a key for, ' +
          'or pass --fixtures or --no-llm to run without one.',
      );
    }
    const specs = configuredModelSpecs(app);
    if (
      specs.some((spec) => spec.provider === 'openai-compatible') &&
      !app.llm.providers?.['openai-compatible']?.baseUrl
    ) {
      errors.push('OPENAI_COMPATIBLE_BASE_URL is required for an openai-compatible: model.');
    }
    // A budget the tracker cannot price is a budget that never trips. Runtime
    // fallbacks are billed too, so they need a price; they need no key, since
    // config only keeps a fallback whose provider has one.
    if (Number.isFinite(app.llm.maxCostUsdPerRun)) {
      for (const spec of [...specs, ...fallbackModelSpecs(app)]) {
        if (spec.provider === 'openrouter') continue; // billed cost comes back per call
        if (!resolvePricing(spec.model, app.llm.pricing ?? {})) {
          errors.push(
            `No price for ${spec.provider}:${spec.model}, so LLM_MAX_COST_USD_PER_RUN cannot be enforced. ` +
              `Add it to LLM_PRICING as "${spec.model}=<input $/MTok>/<output $/MTok>".`,
          );
        }
      }
    }
  }
  if (!app.databaseUrl) {
    errors.push('DATABASE_URL is not set and no default applied.');
  }
  if (app.databaseUrl.startsWith('libsql://') && !app.databaseAuthToken) {
    errors.push('DATABASE_AUTH_TOKEN is required for a remote libsql:// DATABASE_URL.');
  }
  // Anything outside the JWT alphabet ends up in the Authorization header and
  // fails as "invalid header value", which names neither the variable nor the
  // cause. Describe the problem without echoing the secret.
  const token = app.databaseAuthToken;
  if (token && /[^A-Za-z0-9_.-]/.test(token)) {
    const found = [
      /\s/.test(token) && 'whitespace',
      /["']/.test(token) && 'quotes',
      token.includes('=') && "'='",
      /[^\x00-\x7F]/.test(token) && `${[...token].filter((ch) => ch > '\x7F').length} non-ASCII character(s), e.g. a look-alike dash`,
    ].filter(Boolean);
    errors.push(
      `DATABASE_AUTH_TOKEN is not a Turso token: it contains ${found.join(', ') || 'characters a token never has'}` +
        ` (${token.length} chars, ${token.includes('eyJ') ? 'a token-like "eyJ" part is inside' : 'no "eyJ" token part at all'}).` +
        ' Set the secret to the token alone, the text starting with "eyJ".',
    );
  }
  if (command === 'alerts:test') {
    const alerts = app.alerts;
    const configured =
      (alerts.telegramBotToken && alerts.telegramChatId) ||
      alerts.discordWebhookUrl ||
      alerts.genericWebhookUrl ||
      alerts.fileSink;
    if (!configured) {
      errors.push(
        'No alert channel configured: set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID, DISCORD_WEBHOOK_URL, ALERT_WEBHOOK_URL or ALERT_FILE_SINK.',
      );
    }
  }
  if (command === 'research') {
    const check = validateTokenId(flagString(parsed.flags, 'token'));
    if (check.error) errors.push(check.error);
  }
  if (command === 'analyze' && parsed.positionals.length === 0) {
    errors.push('analyze needs a token: `analyze <chain:address>` (e.g. solana:So111…).');
  }
  return errors;
}
