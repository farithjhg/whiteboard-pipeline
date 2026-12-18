// What a month costs and how many views pay for it. RPM (what the channel
// earns per 1,000 views after YouTube's share) varies widely by niche,
// audience country and season, so it is an input, never assumed.
import { TIMINGS } from './golpo.js';

// Golpo bills the timing a render asks for, which is the next allowed length
// at or above the script (a 4.5-minute script bills as 8).
export function monthly({ videos, minutes, golpoUsdPerMinute, claudeUsdPerScript, otherUsd = 0 }) {
  const golpo = videos * minutes * golpoUsdPerMinute;
  const claude = videos * claudeUsdPerScript;
  return { golpo, claude, other: otherUsd, total: golpo + claude + otherUsd };
}

export function breakEvenViews(totalUsd, rpm) {
  return Math.ceil((totalUsd / rpm) * 1000);
}

export function report({ cfg, store, videos, minutes, rpms, otherUsd = 0 }) {
  const scripted = store.all().filter((j) => j.spend?.claudeUsd);
  const measured = scripted.length ? scripted.reduce((s, j) => s + j.spend.claudeUsd, 0) / scripted.length : null;
  const claudeUsdPerScript = measured ?? 0.5;
  const studio = cfg.golpo.engine === 'golpo_studio' ? 2 : 1;
  const golpoUsdPerMinute = (60 * cfg.golpo.creditsPerSecond * studio) / cfg.golpo.creditsPerUsd;
  const billed = TIMINGS.find((t) => t >= minutes) ?? minutes;
  const m = monthly({ videos, minutes: billed, golpoUsdPerMinute, claudeUsdPerScript, otherUsd });
  const lines = [
    `${videos} videos/month at ${minutes} min each${billed !== minutes ? ` (billed as ${billed} min, the next length Golpo offers)` : ''}`,
    `  Golpo API Only:  $${m.golpo.toFixed(2)}  ($${golpoUsdPerMinute.toFixed(2)}/min of video)`,
    `  Claude scripts:  $${m.claude.toFixed(2)}  ($${claudeUsdPerScript.toFixed(2)}/script, ${measured === null ? 'a guess until you draft one' : `measured over ${scripted.length}`})`,
    ...(otherUsd ? [`  Other:           $${otherUsd.toFixed(2)}`] : []),
    `  Total:           $${m.total.toFixed(2)}/month`,
    '  Plus, once: the API Only plan starts with a purchase of at least $200 (12,000 credits).',
    '',
    'Monthly views needed to break even (once the channel is in the YouTube Partner Program):',
    ...rpms.map((r) => `  at $${r} RPM: ${breakEvenViews(m.total, r).toLocaleString()} views`),
  ];
  return lines.join('\n');
}
