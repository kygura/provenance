import { NextResponse } from 'next/server';
import { resetLiveSettings } from '@/lib/liveSettings';
import {
  SETTINGS,
  type SettingName,
  deleteActionsVariable,
  describeSetting,
  getActionsVariable,
  guardAdmin,
  isSettingName,
  normalizeSettingValue,
  setActionsVariable,
} from '@/lib/admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'cache-control': 'no-store' };

/** Reads every setting in SETTINGS. `value` is null when unset; `effective` is what a run would use. */
export async function GET(request: Request) {
  const denied = guardAdmin(request);
  if (denied) return denied;

  const names = Object.keys(SETTINGS) as SettingName[];
  const results = await Promise.all(names.map(async (n) => ({ name: n, r: await getActionsVariable(n) })));
  const settings: Record<string, { value: string | null; effective: string }> = {};
  for (const { name, r } of results) {
    if (!r.ok) {
      return NextResponse.json(
        { error: `GitHub rejected reading ${name}: ${r.message}` },
        { status: 502, headers: NO_STORE },
      );
    }
    settings[name] = {
      value: r.value,
      effective: (r.value !== null ? normalizeSettingValue(name, r.value) : undefined) ?? SETTINGS[name].fallback,
    };
  }
  return NextResponse.json({ settings }, { headers: NO_STORE });
}

/** Sets one variable: body {name, value}. Applies from the next workflow run. */
export async function POST(request: Request) {
  const denied = guardAdmin(request);
  if (denied) return denied;

  let body: { name?: unknown; value?: unknown };
  try {
    body = (await request.json()) as { name?: unknown; value?: unknown };
  } catch {
    return NextResponse.json({ error: 'Body must be JSON: {"name":"CADENCE_MODE","value":"peak"}.' }, { status: 400 });
  }
  if (!isSettingName(body.name)) {
    return NextResponse.json({ error: `name must be one of ${Object.keys(SETTINGS).join(', ')}.` }, { status: 400 });
  }
  const value = normalizeSettingValue(body.name, body.value);
  if (value === undefined) {
    return NextResponse.json(
      { error: `value for ${body.name} must be ${describeSetting(body.name)}.` },
      { status: 400 },
    );
  }
  // An empty chain list means "every chain", which is the variable being unset.
  const r =
    body.name === 'PROVENANCE_CHAINS' && value === ''
      ? await deleteActionsVariable(body.name)
      : await setActionsVariable(body.name, value);
  if (!r.ok) {
    return NextResponse.json(
      { error: `GitHub rejected the update: ${r.message}`, status: r.status },
      { status: 502, headers: NO_STORE },
    );
  }
  resetLiveSettings();
  return NextResponse.json({ ok: true, name: body.name, value }, { headers: NO_STORE });
}
