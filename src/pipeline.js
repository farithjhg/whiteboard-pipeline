// The stages, each safe to re-run. State moves only through Store, which is
// saved after every change.
import fs from 'node:fs';
import path from 'node:path';
import { findIdeas } from './research.js';
import { writeScript } from './scriptwriter.js';
import { toMarkdown, fromMarkdown, openingProblems } from './review.js';
import { buildPayload, estimateCredits, GolpoError, pickTiming, estimateMinutes } from './golpo.js';
import { cleanMetadata, videoResource } from './youtube.js';

function jobDir(cfg, id) {
  const dir = path.join(cfg.paths.output, id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function addSpend(job, key, usd) {
  return { ...job.spend, [key]: Number(((job.spend?.[key] ?? 0) + usd).toFixed(4)) };
}

// ---- research ----

export async function research(ctx, queries) {
  const { cfg, store, log } = ctx;
  const q = queries?.length ? queries : cfg.niche.queries;
  if (!q.length) throw new Error('No search terms. Add niche.queries to wbp.config.json or pass --query.');
  const known = new Set(store.all().map((j) => j.source?.id).filter(Boolean));
  const yt = ctx.deps.research();
  const ideas = await findIdeas({ yt, cfg, queries: q, skipSourceIds: known, log, now: ctx.now() });
  const created = ideas.map((v) =>
    store.create({
      source: { id: v.id, title: v.title, channelTitle: v.channelTitle, views: v.views, seconds: v.seconds, publishedAt: v.publishedAt, query: v.query },
      research: { score: v.score, viewsPerYear: v.viewsPerYear, recentStrong: v.recentStrong, recentTopViews: v.recentTopViews, ...(v.mode ? { mode: v.mode, competitors: v.competitors } : {}) },
    }),
  );
  log(`${created.length} new ideas (${yt.searchCalls} of the 100 daily search.list calls used)`);
  return created;
}

// ---- scripts ----

export async function draft(ctx, { ids, top = 1 } = {}) {
  const { cfg, store, log } = ctx;
  const ideas = ids?.length
    ? ids.map((id) => store.get(id))
    : store.inStage('idea').sort((a, b) => (b.research?.score ?? 0) - (a.research?.score ?? 0)).slice(0, top);
  const done = [];
  for (const idea of ideas) {
    if (idea.stage !== 'idea') throw new Error(`${idea.id} is ${idea.stage}, not an idea`);
    const avoidTitles = store.all().map((j) => j.script?.title).filter(Boolean);
    log(`Writing a script for ${idea.id}: inspired by "${idea.source.title}"`);
    let res;
    try {
      res = await writeScript({
        idea,
        cfg,
        avoidTitles,
        client: cfg.script.provider === 'ollama' ? undefined : ctx.deps.anthropic(),
        fetchImpl: ctx.deps.fetch?.() ?? globalThis.fetch,
        log,
      });
    } catch (err) {
      store.fail(idea.id, 'script', err);
      log(`  failed: ${err.message}`);
      continue;
    }
    let job = store.update(
      idea.id,
      { stage: 'scripted', script: res.script, scriptMeta: { words: res.words, model: res.model, usage: res.usage }, spend: addSpend(idea, 'claudeUsd', res.usd) },
    );
    const file = path.join(jobDir(cfg, job.id), 'script.md');
    fs.writeFileSync(file, toMarkdown(job));
    log(`  ${res.words} words, $${res.usd} -> ${path.relative(cfg.paths.root, file)}`);
    if (!cfg.review.required) {
      job = store.update(job.id, { stage: 'approved', approvedBy: 'auto' }, 'review.required is false');
      log('  approved without review (review.required is false)');
    }
    done.push(job);
  }
  return done;
}

export function approve(ctx, id, { force = false } = {}) {
  const { cfg, store } = ctx;
  const job = store.get(id);
  if (job.stage !== 'scripted') throw new Error(`${id} is ${job.stage}; only scripted jobs can be approved`);
  const file = path.join(cfg.paths.output, id, 'script.md');
  const parsed = fromMarkdown(fs.readFileSync(file, 'utf8'));
  if (parsed.unchecked.length && !force) {
    throw new Error(
      `${parsed.unchecked.length} claim(s) in ${path.relative(cfg.paths.root, file)} are not ticked:\n${parsed.unchecked.map((c) => `  - ${c}`).join('\n')}\nCheck them and mark "- [x]", or pass --force.`,
    );
  }
  const opening = openingProblems(parsed.opening);
  if (opening.length) throw new Error(`${path.relative(cfg.paths.root, file)}: ${opening.join('; ')}.`);
  // Fails here, not after paying for a render, when an edit made it too long.
  const minutes = estimateMinutes(parsed.script, cfg.script.wordsPerMinute);
  const local = cfg.render?.engine === 'local';
  const timing = local ? null : pickTiming(minutes, cfg.golpo.maxMinutes);
  const { unchecked, ...script } = parsed;
  const updated = store.update(id, { stage: 'approved', script, approvedBy: 'person', approvedAt: new Date(ctx.now()).toISOString() });
  if (local) {
    ctx.log(`${id}: about ${minutes.toFixed(1)} min of narration. Render it on this machine: python local/render.py output/${id}`);
  } else {
    const { usd } = estimateCredits(timing, cfg);
    ctx.log(`${id}: about ${minutes.toFixed(1)} min of narration; renders as ${timing} min for about $${usd.toFixed(2)}`);
  }
  return updated;
}

export function reject(ctx, id, reason = '') {
  const job = ctx.store.get(id);
  if (!['idea', 'scripted'].includes(job.stage)) throw new Error(`${id} is ${job.stage}; only ideas and scripts can be rejected`);
  return ctx.store.update(id, { stage: 'rejected', rejectReason: reason }, reason || 'rejected');
}

// ---- render ----

async function finishRender(ctx, golpo, job) {
  const { cfg, store, log } = ctx;
  try {
    const s = await golpo.waitFor(job.golpo.jobId, {
      deadlineMs: cfg.golpo.pollDeadlineMinutes * 60_000,
      onStatus: (st) => {
        if (st.status !== job.golpo.lastStatus) {
          job = store.update(job.id, { golpo: { ...job.golpo, lastStatus: st.status } });
          log(`  ${job.id}: ${st.status}`);
        }
      },
    });
    const file = path.join(jobDir(cfg, job.id), 'video.mp4');
    const bytes = await golpo.download(s.video_url, file);
    store.update(job.id, {
      stage: 'rendered',
      golpo: { ...job.golpo, videoUrl: s.video_url, completedAt: new Date(ctx.now()).toISOString() },
      video: { file: path.relative(cfg.paths.root, file), bytes },
    });
    log(`  ${job.id}: saved ${(bytes / 1e6).toFixed(1)} MB`);
  } catch (err) {
    if (err.golpoFailed) job = store.update(job.id, { golpo: { ...job.golpo, renderFailed: true } });
    store.fail(job.id, 'render', err);
    log(`  ${job.id}: ${err.message}`);
  }
}

export async function render(ctx, { limit } = {}) {
  const { cfg, store, log } = ctx;
  const golpo = ctx.deps.golpo();

  // A job marked rendering without a Golpo job id crashed between the
  // request and its answer. It may or may not be rendering (and billed), so
  // a person decides instead of a blind resubmit.
  for (const job of store.inStage('rendering').filter((j) => !j.golpo?.jobId)) {
    store.update(job.id, { stage: 'failed', failedStage: 'render', lastError: 'Interrupted while submitting to Golpo', golpo: { ...job.golpo, uncertainSubmit: true } });
    log(`${job.id}: interrupted mid-submit. Check your Golpo library, then "wbp retry ${job.id} --force" if it is not there.`);
  }

  const inflight = store.inStage('rendering');
  const room = Math.max(0, Math.min(limit ?? Infinity, cfg.golpo.maxConcurrentRenders - inflight.length));
  const queue = store.inStage('approved').slice(0, room);

  if (queue.length) {
    const plans = [];
    for (const job of queue) {
      try {
        const payload = buildPayload(job, cfg);
        plans.push({ job, payload, estimate: estimateCredits(Number(payload.timing), cfg) });
      } catch (err) {
        // Nothing was sent, so retry puts it straight back in the queue.
        store.fail(job.id, 'render', err);
        log(`${job.id}: ${err.message}`);
      }
    }
    const needed = plans.reduce((s, p) => s + p.estimate.credits, 0);
    const balance = plans.length ? await golpo.credits() : {};
    if (typeof balance.credits === 'number' && balance.credits < needed) {
      throw new Error(`Golpo balance is ${balance.credits} credits; these ${plans.length} render(s) need about ${needed}.`);
    }
    for (const { job, payload, estimate } of plans) {
      let j = store.update(job.id, { stage: 'rendering', golpo: { submittedAt: new Date(ctx.now()).toISOString(), payload, estimate } });
      try {
        const { jobId } = await golpo.generate(payload);
        j = store.update(j.id, { golpo: { ...j.golpo, jobId }, spend: addSpend(j, 'golpoUsdEstimate', estimate.usd) });
        log(`${j.id}: submitted to Golpo as ${jobId} (${payload.timing} min, about $${estimate.usd.toFixed(2)})`);
      } catch (err) {
        // A 4xx answer means Golpo refused: nothing started, safe to retry.
        const refused = err instanceof GolpoError && err.status < 500;
        store.update(j.id, { stage: 'failed', failedStage: 'render', lastError: err.message, golpo: { ...j.golpo, uncertainSubmit: !refused } });
        log(`${j.id}: ${err.message}`);
      }
    }
  }

  const waiting = store.inStage('rendering').filter((j) => j.golpo?.jobId);
  if (waiting.length) log(`Waiting on ${waiting.length} render(s); Golpo takes 10 to 20 minutes each`);
  await Promise.all(waiting.map((job) => finishRender(ctx, golpo, job)));
  return store.inStage('rendered');
}

// For plans without an API key (Growth and below): render the approved script
// by hand (Golpo dashboard, or Claude with the Golpo MCP connector), download
// the MP4, and attach it here so upload can take over.
export function attach(ctx, id, videoFile) {
  const { cfg, store } = ctx;
  const job = store.get(id);
  if (job.stage !== 'approved') throw new Error(`${id} is ${job.stage}; attach a video to an approved script`);
  if (!fs.existsSync(videoFile)) throw new Error(`No file ${videoFile}`);
  const dest = path.join(jobDir(cfg, id), 'video.mp4');
  fs.copyFileSync(videoFile, dest);
  const bytes = fs.statSync(dest).size;
  return store.update(id, { stage: 'rendered', golpo: { manual: true, source: path.resolve(videoFile) }, video: { file: path.relative(cfg.paths.root, dest), bytes } }, 'attached by hand');
}

// ---- upload ----

export function nextSlots(cfg, store, count, now) {
  const taken = new Set(store.all().map((j) => j.youtube?.publishAt).filter(Boolean));
  const { timesUtc, minDaysFromNow } = cfg.youtube.schedule;
  const slots = [];
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() + minDaysFromNow);
  for (let d = 0; slots.length < count && d < 3650; d++) {
    for (const t of [...timesUtc].sort()) {
      const [h, m] = t.split(':').map(Number);
      const at = new Date(day.getTime() + d * 86_400_000);
      at.setUTCHours(h, m, 0, 0);
      const iso = at.toISOString();
      if (at.getTime() > now && !taken.has(iso) && slots.length < count) slots.push(iso);
    }
  }
  return slots;
}

export async function upload(ctx, { limit, ids } = {}) {
  const { cfg, store, log } = ctx;
  const ready = store.inStage('rendered').filter((j) => !ids?.length || ids.includes(j.id));
  if (ids?.length && ready.length < ids.length) throw new Error(`Only rendered videos can be uploaded; not rendered: ${ids.filter((id) => !ready.some((j) => j.id === id)).join(', ')}`);
  const jobs = ready.slice(0, limit ?? cfg.youtube.maxUploadsPerRun);
  if (!jobs.length) return [];
  const uploader = await ctx.deps.uploader();
  const uploaded = [];
  for (let job of jobs) {
    let publishAt = job.youtube?.publishAt ?? null;
    if (!publishAt && cfg.youtube.schedule.enabled) [publishAt] = nextSlots(cfg, store, 1, ctx.now());
    const s = job.script;
    const meta = cleanMetadata({
      title: s.title,
      description: [s.description, cfg.youtube.disclosureLine].filter(Boolean).join('\n\n'),
      tags: [...s.tags, ...cfg.youtube.defaultTags],
    });
    const resource = videoResource(meta, cfg, publishAt);
    try {
      const result = await uploader.upload({
        file: path.join(cfg.paths.root, job.video.file),
        resource,
        notifySubscribers: cfg.youtube.notifySubscribers,
        sessionUrl: job.youtube?.sessionUrl,
        onSession: (sessionUrl) => {
          job = store.update(job.id, { youtube: { ...job.youtube, sessionUrl, publishAt } });
        },
      });
      job = store.update(job.id, {
        stage: 'uploaded',
        youtube: { ...job.youtube, videoId: result.id, url: `https://youtu.be/${result.id}`, publishAt, privacy: resource.status.privacyStatus, uploadedAt: new Date(ctx.now()).toISOString() },
      });
      log(`${job.id}: uploaded ${job.youtube.url} (${publishAt ? `publishes ${publishAt}` : resource.status.privacyStatus})`);
      for (const name of ['thumbnail.jpg', 'thumbnail.png']) {
        const thumb = path.join(cfg.paths.output, job.id, name);
        if (!fs.existsSync(thumb)) continue;
        try {
          await uploader.setThumbnail(result.id, thumb);
          log(`  thumbnail set from ${name}`);
        } catch (err) {
          log(`  ${err.message}`);
        }
        break;
      }
      uploaded.push(job);
    } catch (err) {
      store.fail(job.id, 'upload', err);
      log(`${job.id}: ${err.message}`);
    }
  }
  return uploaded;
}

// ---- recovery ----

export function retry(ctx, id, { force = false } = {}) {
  const { store } = ctx;
  const job = store.get(id);
  if (job.stage !== 'failed') throw new Error(`${id} is ${job.stage}, not failed`);
  if (job.failedStage === 'script') return store.update(id, { stage: 'idea', lastError: null }, 'retry');
  if (job.failedStage === 'upload') return store.update(id, { stage: 'rendered', lastError: null }, 'retry');
  if (job.failedStage === 'render') {
    // Golpo has the job: keep waiting on it rather than paying again.
    if (job.golpo?.jobId && !job.golpo.renderFailed && !force) return store.update(id, { stage: 'rendering', lastError: null }, 'retry: resume polling');
    if (job.golpo?.uncertainSubmit && !force) {
      throw new Error(`${id} may already be rendering on Golpo. Check your Golpo library; if it is not there, run retry ${id} --force.`);
    }
    return store.update(id, { stage: 'approved', golpo: null, lastError: null }, force ? 'retry --force: new render' : 'retry');
  }
  throw new Error(`Don't know how to retry stage ${job.failedStage}`);
}
