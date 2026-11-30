import { NextResponse } from 'next/server';
import { getLive } from '@/lib/live';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
// Discovery fans out to several public APIs; give a cold instance room to finish.
export const maxDuration = 60;

export async function GET() {
  try {
    return NextResponse.json(await getLive(), { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: `Live discovery failed: ${message.slice(0, 300)}` }, { status: 502 });
  }
}
