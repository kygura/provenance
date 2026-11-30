import { NextResponse } from 'next/server';
import { TOKEN_ID_RE, dispatchWorkflow, guardAdmin } from '@/lib/admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Research one token: workflow_dispatch on research.yml with input `token_id`. */
export async function POST(request: Request) {
  const denied = guardAdmin(request);
  if (denied) return denied;

  let tokenId: unknown;
  try {
    tokenId = ((await request.json()) as { tokenId?: unknown }).tokenId;
  } catch {
    return NextResponse.json({ error: 'Body must be JSON: {"tokenId":"chain:address"}.' }, { status: 400 });
  }
  if (typeof tokenId !== 'string' || tokenId.length > 100 || !TOKEN_ID_RE.test(tokenId)) {
    return NextResponse.json({ error: 'tokenId must look like chain:address.' }, { status: 400 });
  }
  return dispatchWorkflow('research.yml', { token_id: tokenId });
}
