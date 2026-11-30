import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

/**
 * Server-side only. Gate and GitHub dispatch for the run controls.
 *
 *   DASHBOARD_ADMIN_TOKEN   shared secret the owner types into the "unlock" box;
 *                           sent as the `x-admin-token` header.
 *   GITHUB_DISPATCH_TOKEN   fine-grained PAT, Actions: write and Variables: read/write on the
 *                           repo (the latter only for the settings panel). Never
 *                           leaves the server and never appears in a response.
 *   GITHUB_REPO             owner/name, default kygura/provenance
 *   GITHUB_REF              branch to dispatch on, default main
 */

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF_RE = /^[A-Za-z0-9_./-]{1,100}$/;

export function repoName(): string {
  const raw = process.env.GITHUB_REPO?.trim();
  return raw && REPO_RE.test(raw) ? raw : 'kygura/provenance';
}

export function actionsUrl(): string {
  return `https://github.com/${repoName()}/actions`;
}

/** Constant-time compare: hash both sides so lengths never leak. */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function json(status: number, body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

/**
 * Returns a response to send back when the request must not proceed, or
 * undefined when it is authorised and the server is configured.
 */
export function guardAdmin(request: Request): NextResponse | undefined {
  const expected = process.env.DASHBOARD_ADMIN_TOKEN;
  if (!expected) {
    return json(503, { error: 'Run controls are disabled: DASHBOARD_ADMIN_TOKEN is not set on the server.' });
  }
  const provided = request.headers.get('x-admin-token') ?? '';
  if (!safeEqual(provided, expected)) return json(401, { error: 'Unauthorized.' });
  if (!process.env.GITHUB_DISPATCH_TOKEN) {
    return json(503, { error: 'Run controls are disabled: GITHUB_DISPATCH_TOKEN is not set on the server.' });
  }
  return undefined;
}

/** workflow_dispatch on one workflow file. GitHub answers 204 on success. */
export async function dispatchWorkflow(
  workflow: string,
  inputs?: Record<string, string>,
): Promise<NextResponse> {
  const token = process.env.GITHUB_DISPATCH_TOKEN ?? '';
  const refRaw = process.env.GITHUB_REF?.trim();
  const ref = refRaw && REF_RE.test(refRaw) ? refRaw : 'main';
  const repo = repoName();
  const body: Record<string, unknown> = { ref };
  if (inputs && Object.keys(inputs).length > 0) body.inputs = inputs;

  let res: Response;
  try {
    res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'provenance-dashboard',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return json(502, { error: 'Could not reach the GitHub API.' });
  }

  if (res.status === 204 || res.ok) {
    return json(200, { ok: true, workflow, ref, actionsUrl: actionsUrl() });
  }

  let detail = '';
  try {
    const parsed = (await res.json()) as { message?: unknown };
    if (typeof parsed.message === 'string') detail = parsed.message.slice(0, 200);
  } catch {
    // Non-JSON error body: the status line is enough.
  }
  return json(502, {
    error: `GitHub rejected the dispatch: ${res.status} ${res.statusText}${detail ? ` (${detail})` : ''}`,
    status: res.status,
    actionsUrl: actionsUrl(),
  });
}

export const TOKEN_ID_RE = /^[a-z0-9-]+:[A-Za-z0-9]+$/;

/** Repository variables the settings panel may change, with allowed values and the default when unset. */
export const SETTINGS = {
  CADENCE_MODE: { values: ['peak', 'elevated', 'base', 'auto'], fallback: 'peak' },
  RESEARCH_MODE: { values: ['api-then-routine', 'api', 'routine', 'routine-then-api'], fallback: 'api-then-routine' },
} as const;

export type SettingName = keyof typeof SETTINGS;

export function isSettingName(name: unknown): name is SettingName {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(SETTINGS, name);
}

export function isSettingValue(name: SettingName, value: unknown): boolean {
  return typeof value === 'string' && (SETTINGS[name].values as readonly string[]).includes(value);
}

function githubHeaders(): Record<string, string> {
  return {
    authorization: `Bearer ${process.env.GITHUB_DISPATCH_TOKEN ?? ''}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'provenance-dashboard',
    'content-type': 'application/json',
  };
}

export interface GithubFailure {
  status: number;
  message: string;
}

async function failure(res: Response): Promise<GithubFailure> {
  let detail = '';
  try {
    const parsed = (await res.json()) as { message?: unknown };
    if (typeof parsed.message === 'string') detail = parsed.message.slice(0, 200);
  } catch {
    // Non-JSON error body: the status line is enough.
  }
  return { status: res.status, message: `${res.status} ${res.statusText}${detail ? ` (${detail})` : ''}` };
}

/** Reads one repository variable. `value: null` means GitHub answered 404 (unset). */
export async function getActionsVariable(
  name: SettingName,
): Promise<{ ok: true; value: string | null } | ({ ok: false } & GithubFailure)> {
  try {
    const res = await fetch(`https://api.github.com/repos/${repoName()}/actions/variables/${name}`, {
      headers: githubHeaders(),
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return { ok: true, value: null };
    if (!res.ok) return { ok: false, ...(await failure(res)) };
    const data = (await res.json()) as { value?: unknown };
    return { ok: true, value: typeof data.value === 'string' ? data.value : null };
  } catch {
    return { ok: false, status: 502, message: 'Could not reach the GitHub API.' };
  }
}

/** Updates a repository variable (PATCH), creating it (POST) when GitHub says it does not exist. */
export async function setActionsVariable(
  name: SettingName,
  value: string,
): Promise<{ ok: true } | ({ ok: false } & GithubFailure)> {
  const repo = repoName();
  const body = JSON.stringify({ name, value });
  try {
    let res = await fetch(`https://api.github.com/repos/${repo}/actions/variables/${name}`, {
      method: 'PATCH',
      headers: githubHeaders(),
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) {
      res = await fetch(`https://api.github.com/repos/${repo}/actions/variables`, {
        method: 'POST',
        headers: githubHeaders(),
        body,
        signal: AbortSignal.timeout(15_000),
      });
    }
    if (res.status === 204 || res.status === 201) return { ok: true };
    return { ok: false, ...(await failure(res)) };
  } catch {
    return { ok: false, status: 502, message: 'Could not reach the GitHub API.' };
  }
}
