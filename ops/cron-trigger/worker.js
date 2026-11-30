// Fires the hourly full run on time. GitHub's own `schedule` trigger is
// best-effort (in Oct 2026 it delivered about one 30-minute tick in eight); a
// `repository_dispatch` starts a run within seconds. The full run still asks
// the cadence gate, and an extra tick queues on the `provenance-run`
// concurrency group instead of overlapping. Launches are judged inside every
// full run. See README.md for setup.

const EVENTS = {
  // Keep in sync with `triggers.crons` in wrangler.toml.
  // Every hour; the cadence gate decides whether the hour is due (every 4 h at
  // base, every 2 h elevated, hourly at peak: docs/cadence.md). A skipped tick
  // is a gate-only run, billed a minute on a private repo.
  '0 * * * *': 'full-run',
};

async function dispatch(env, eventType) {
  const res = await fetch(`https://api.github.com/repos/${env.REPO}/dispatches`, {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      'user-agent': 'provenance-cron-trigger',
      'x-github-api-version': '2022-11-28',
    },
    body: JSON.stringify({ event_type: eventType }),
  });
  // 204 is success. Anything else is logged with the body, never the token.
  if (res.status !== 204) {
    throw new Error(`dispatch ${eventType} failed: ${res.status} ${await res.text()}`);
  }
}

export default {
  async scheduled(event, env, ctx) {
    const eventType = EVENTS[event.cron];
    if (!eventType) throw new Error(`no event for cron ${event.cron}`);
    ctx.waitUntil(dispatch(env, eventType));
  },
};
