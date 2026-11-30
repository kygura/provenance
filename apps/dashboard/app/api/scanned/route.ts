import { NextResponse } from 'next/server';
import { latestScanned } from '@/lib/data';

export const dynamic = 'force-dynamic';

export async function GET() {
  const result = await latestScanned(30);
  if (!result.ok) {
    return NextResponse.json({ error: result.problem.title, hint: result.problem.hint }, { status: 503 });
  }
  return NextResponse.json({ rows: result.value }, { headers: { 'cache-control': 'no-store' } });
}
