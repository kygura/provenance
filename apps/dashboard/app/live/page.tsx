import { LatestScanned, LiveScanner } from '@/components/LiveScanner';
import { ScanButton, SettingsPanel, UnlockBox } from '@/components/Admin';
import { Panel, SiteNav } from '@/components/ui';
import { actionsUrl } from '@/lib/admin';

export const dynamic = 'force-dynamic';

export default function LivePage() {
  return (
    <>
      <SiteNav current="live" />
      <div className="flex flex-col gap-3 px-3 py-3">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-[16px] text-ink">Live scanner</h1>
            <p className="mt-0.5 text-[11px] text-ink-muted">
              Fresh from the trending and new-pool feeds, through the same filter the worker uses. Read-only; nothing is
              written. Polls every 30 s while this tab is visible.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <ScanButton />
            <a href={actionsUrl()} target="_blank" rel="noopener noreferrer" className="text-[11px] text-ink-muted underline">
              GitHub Actions
            </a>
            <UnlockBox />
          </div>
        </header>
        <SettingsPanel />
        <Panel title="Discovery" subtitle="What the next run would see right now">
          <div className="-m-3">
            <LiveScanner />
          </div>
        </Panel>
        <Panel title="Latest scanned" subtitle="Newest tokens stored by the most recent run with snapshots">
          <div className="-m-3">
            <LatestScanned />
          </div>
        </Panel>
      </div>
    </>
  );
}
