import { NextResponse } from 'next/server';
import {
  SETTINGS,
  type SettingName,
  getActionsVariable,
  guardAdmin,
  isSettingName,
  isSettingValue,
  setActionsVariable,
} from '@/lib/admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'cache-control': 'no-store' };

/** Reads CADENCE_MODE and RESEARCH_MODE. `value` is null when unset; `effective` is what a run would use. */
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
      effective: r.value !== null && isSettingValue(name, r.value) ? r.value : SETTINGS[name].fallback,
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
  if (!isSettingValue(body.name, body.value)) {
    return NextResponse.json(
      { error: `value for ${body.name} must be one of ${SETTINGS[body.name].values.join(', ')}.` },
      { status: 400 },
    );
  }
  const r = await setActionsVariable(body.name, body.value as string);
  if (!r.ok) {
    return NextResponse.json(
      { error: `GitHub rejected the update: ${r.message}`, status: r.status },
      { status: 502, headers: NO_STORE },
    );
  }
  return NextResponse.json({ ok: true, name: body.name, value: body.value }, { headers: NO_STORE });
}
