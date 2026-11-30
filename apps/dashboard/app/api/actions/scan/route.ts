import { dispatchWorkflow, guardAdmin } from '@/lib/admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Scan now: workflow_dispatch on provenance.yml. Bypasses the cadence gate; no inputs. */
export async function POST(request: Request) {
  const denied = guardAdmin(request);
  if (denied) return denied;
  return dispatchWorkflow('provenance.yml');
}
