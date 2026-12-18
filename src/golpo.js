// Golpo REST API v2: https://video.golpoai.com/api-docs/endpoints/v2
// Needs an API key, which only the API Only tier, Scale, or Business with the
// API add-on include. The Growth plan the tutorial recommends has no key.
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// The timing values the API accepts, in minutes.
export const TIMINGS = [0.25, 0.5, 1, 2, 4, 8, 10, 15, 30, 60];

const STYLE_FIELD = {
  golpo_sketch: 'sketch_style_variant',
  golpo_canvas: 'canvas_style_variant',
  golpo_studio: 'studio_style_variant',
};

export class GolpoError extends Error {
  constructor(status, detail, path) {
    super(`Golpo ${path} returned ${status}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
    this.status = status;
    this.detail = detail;
  }
}

// A custom_script must fit inside the timing it is sent with, so pick the
// shortest allowed timing at or above the script's spoken length.
export function pickTiming(estimatedMinutes, maxMinutes) {
  const t = TIMINGS.find((m) => m >= estimatedMinutes);
  if (t === undefined || t > maxMinutes) {
    throw new Error(
      `Script runs about ${estimatedMinutes.toFixed(1)} min; the longest allowed here is ${maxMinutes} min (golpo.maxMinutes). Shorten it.`,
    );
  }
  return t;
}

export function estimateMinutes(script, wordsPerMinute) {
  const words = script.trim().split(/\s+/).filter(Boolean).length;
  return words / wordsPerMinute;
}

export function buildPayload(job, cfg) {
  const g = cfg.golpo;
  const styleField = STYLE_FIELD[g.engine];
  if (!styleField) throw new Error(`Unknown golpo.engine "${g.engine}"`);
  const timing = pickTiming(estimateMinutes(job.script.script, cfg.script.wordsPerMinute), g.maxMinutes);
  const payload = {
    prompt: job.script.title,
    custom_script: job.script.script,
    timing: String(timing),
    golpo_video_engine: g.engine,
    [styleField]: g.styleVariant,
    narration_voice: g.narrationVoice,
    narration_language: g.narrationLanguage,
    enable_color: g.enableColor,
    video_orientation: g.orientation,
    visibility: 'private',
    watermark: false,
  };
  if (g.narrationInstructions) payload.narration_instructions = g.narrationInstructions;
  if (g.backgroundTrack) payload.background_track = g.backgroundTrack;
  if (job.script.visual_instructions) payload.visual_instructions = job.script.visual_instructions;
  // Studio rejects scene_pacing-driven transitions; sketch rejects pen styles.
  if (g.engine !== 'golpo_studio' && g.scenePacing) payload.scene_pacing = g.scenePacing;
  if (g.engine !== 'golpo_sketch' && g.penAnimationStyle) payload.pen_animation_style = g.penAnimationStyle;
  return payload;
}

// Golpo bills the requested timing. Studio costs twice the sketch/canvas rate.
export function estimateCredits(timingMinutes, cfg) {
  const rate = cfg.golpo.creditsPerSecond * (cfg.golpo.engine === 'golpo_studio' ? 2 : 1);
  const credits = timingMinutes * 60 * rate;
  return { credits, usd: credits / cfg.golpo.creditsPerUsd };
}

export class Golpo {
  constructor({ apiKey, baseUrl, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.sleep = sleep;
  }

  // Retries 429 and 5xx with backoff. Never retries the generate POST, which
  // would start (and bill) a second render.
  async request(method, path, body, { retry = true } = {}) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await this.fetch(`${this.baseUrl}${path}`, {
          method,
          headers: { 'x-api-key': this.apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        if (!retry || attempt >= 4) throw err;
        await this.sleep(2 ** attempt * 2000);
        continue;
      }
      if (res.ok) return res.json();
      const text = await res.text();
      let detail = text;
      try {
        detail = JSON.parse(text).detail ?? text;
      } catch {}
      if (retry && (res.status === 429 || res.status >= 500) && attempt < 4) {
        await this.sleep(2 ** attempt * 2000);
        continue;
      }
      throw new GolpoError(res.status, detail, path);
    }
  }

  credits() {
    return this.request('GET', '/api/v2/users/credits');
  }

  async generate(payload) {
    const res = await this.request('POST', '/api/v2/videos/generate', payload, { retry: false });
    const jobId = res.job_id ?? res.video_id ?? res.id;
    if (!jobId) throw new Error(`Golpo accepted the request but returned no job id: ${JSON.stringify(res)}`);
    return { jobId, response: res };
  }

  status(jobId) {
    return this.request('GET', `/api/v2/videos/status/${encodeURIComponent(jobId)}`);
  }

  // Poll until completed or failed. Renders take 10 to 20 minutes; there is
  // no completion webhook.
  async waitFor(jobId, { deadlineMs, onStatus = () => {} } = {}) {
    const deadline = Date.now() + deadlineMs;
    let delay = 15_000;
    while (Date.now() < deadline) {
      const s = await this.status(jobId);
      onStatus(s);
      if (s.status === 'completed') {
        if (!s.video_url) throw new Error(`Golpo job ${jobId} completed without a video_url`);
        return s;
      }
      if (s.status === 'failed') {
        throw Object.assign(new Error(`Golpo job ${jobId} failed: ${s.error ?? 'no reason given'}`), { golpoFailed: true });
      }
      await this.sleep(delay);
      delay = Math.min(60_000, Math.round(delay * 1.4));
    }
    throw new Error(`Golpo job ${jobId} still not done after ${Math.round(deadlineMs / 60000)} min; run render again to keep waiting`);
  }

  async download(url, dest) {
    const res = await this.fetch(url);
    if (!res.ok || !res.body) throw new Error(`Downloading ${url} failed: ${res.status}`);
    const tmp = `${dest}.part`;
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
    fs.renameSync(tmp, dest);
    return fs.statSync(dest).size;
  }
}
