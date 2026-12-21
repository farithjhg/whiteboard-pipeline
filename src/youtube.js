// YouTube Data API v3: research (API key) and uploads (OAuth, resumable).
// Default quota per Google Cloud project: 100 search.list calls, 100
// videos.insert calls, and 10,000 units for everything else, per day.
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';

const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
// youtube.upload sends videos; youtube.force-ssl is what captions.insert needs.
// A sign-in from before subtitles has only the first: uploads still work, and
// subtitles wait until "wbp auth-youtube" is run again.
export const UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
export const CAPTION_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const SCOPE = `${UPLOAD_SCOPE} ${CAPTION_SCOPE}`;

export function parseDuration(iso) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso ?? '');
  if (!m) return null;
  const [, d = 0, h = 0, min = 0, s = 0] = m.map((x) => (x === undefined ? 0 : Number(x)));
  return d * 86400 + h * 3600 + min * 60 + s;
}

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`YouTube ${new URL(url).pathname} ${res.status}: ${body.error?.message ?? 'error'}`);
  return body;
}

export class YouTubeResearch {
  constructor({ apiKey, fetchImpl = fetch }) {
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.searchCalls = 0;
  }

  async search({ q, publishedAfter, publishedBefore, order = 'viewCount', maxResults = 50, regionCode, relevanceLanguage }) {
    const p = new URLSearchParams({ part: 'snippet', type: 'video', q, order, maxResults: String(maxResults), key: this.apiKey });
    if (publishedAfter) p.set('publishedAfter', new Date(publishedAfter).toISOString());
    if (publishedBefore) p.set('publishedBefore', new Date(publishedBefore).toISOString());
    if (regionCode) p.set('regionCode', regionCode);
    if (relevanceLanguage) p.set('relevanceLanguage', relevanceLanguage);
    this.searchCalls++;
    const body = await getJson(this.fetch, `${API}/search?${p}`);
    return (body.items ?? []).map((i) => i.id?.videoId).filter(Boolean);
  }

  async details(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const p = new URLSearchParams({ part: 'snippet,statistics,contentDetails', id: ids.slice(i, i + 50).join(','), key: this.apiKey });
      const body = await getJson(this.fetch, `${API}/videos?${p}`);
      for (const v of body.items ?? []) {
        out.push({
          id: v.id,
          title: v.snippet?.title ?? '',
          description: v.snippet?.description ?? '',
          channelTitle: v.snippet?.channelTitle ?? '',
          publishedAt: v.snippet?.publishedAt,
          tags: v.snippet?.tags ?? [],
          views: Number(v.statistics?.viewCount ?? 0),
          seconds: parseDuration(v.contentDetails?.duration),
        });
      }
    }
    return out;
  }
}

// ---- OAuth (installed-app flow with PKCE and a loopback redirect) ----

export function tokenPath(dataDir) {
  return path.join(dataDir, 'youtube-token.json');
}

export async function authorize({ clientId, clientSecret, dataDir, port = 4785, fetchImpl = fetch, log = console.log }) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = `http://127.0.0.1:${port}`;
  const url = `${AUTH_URL}?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  })}`;

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const q = new URL(req.url, redirectUri).searchParams;
      if (!q.has('code') && !q.has('error')) {
        res.writeHead(404).end();
        return;
      }
      const ok = q.get('state') === state && q.has('code');
      res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/plain' });
      res.end(ok ? 'YouTube access granted. You can close this tab.' : `Sign-in failed: ${q.get('error') ?? 'state mismatch'}`);
      server.close();
      ok ? resolve(q.get('code')) : reject(new Error(q.get('error') ?? 'OAuth state mismatch'));
    });
    server.listen(port, '127.0.0.1', () => log(`Open this link in a browser on this computer and allow access:\n\n${url}\n`));
    server.on('error', reject);
  });

  const token = await postToken(fetchImpl, {
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: verifier,
  });
  if (!token.refresh_token) throw new Error('Google returned no refresh token; revoke the app at myaccount.google.com/permissions and try again');
  fs.writeFileSync(tokenPath(dataDir), JSON.stringify({ refresh_token: token.refresh_token, scope: token.scope }), { mode: 0o600 });
  return tokenPath(dataDir);
}

async function postToken(fetchImpl, form) {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google token endpoint ${res.status}: ${body.error_description ?? body.error ?? 'error'}`);
  return body;
}

// The scopes the saved sign-in was granted, from the token file.
export function grantedScopes(dataDir) {
  try {
    return (JSON.parse(fs.readFileSync(tokenPath(dataDir), 'utf8')).scope ?? '').split(/\s+/).filter(Boolean);
  } catch {
    return [];
  }
}

export async function accessToken({ clientId, clientSecret, dataDir, fetchImpl = fetch }) {
  const file = tokenPath(dataDir);
  if (!fs.existsSync(file)) throw new Error('No YouTube sign-in yet. Run "wbp auth-youtube" first.');
  const { refresh_token } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const t = await postToken(fetchImpl, { client_id: clientId, client_secret: clientSecret, refresh_token, grant_type: 'refresh_token' });
  return t.access_token;
}

// ---- Upload ----

// YouTube rejects < and > in titles and descriptions, titles over 100
// characters, descriptions over 5000 bytes, and tag lists over 500 characters.
export function cleanMetadata({ title, description, tags }) {
  const strip = (s) => s.replace(/[<>]/g, '').trim();
  let t = strip(title);
  if (t.length > 100) t = `${t.slice(0, 99).trimEnd()}…`;
  let d = strip(description);
  while (Buffer.byteLength(d) > 5000) d = d.slice(0, -50);
  const kept = [];
  let len = 0;
  for (const raw of tags) {
    const tag = strip(raw).replace(/,/g, '');
    const cost = tag.length + (tag.includes(' ') ? 2 : 0) + (kept.length ? 1 : 0);
    if (!tag || kept.includes(tag) || len + cost > 500) continue;
    kept.push(tag);
    len += cost;
  }
  return { title: t, description: d, tags: kept };
}

export function videoResource(meta, cfg, publishAt) {
  const y = cfg.youtube;
  const status = {
    privacyStatus: publishAt ? 'private' : y.privacyStatus,
    selfDeclaredMadeForKids: false,
    containsSyntheticMedia: y.containsSyntheticMedia,
  };
  if (publishAt) status.publishAt = publishAt;
  return {
    snippet: {
      title: meta.title,
      description: meta.description,
      tags: meta.tags,
      categoryId: y.categoryId,
      defaultLanguage: y.defaultLanguage,
      defaultAudioLanguage: y.defaultLanguage,
    },
    status,
  };
}

export class YouTubeUploader {
  constructor({ token, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), captions = true }) {
    this.token = token;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    // false when the sign-in lacks youtube.force-ssl: setCaptions would be refused.
    this.captions = captions;
  }

  async startSession(resource, size, notifySubscribers) {
    const p = new URLSearchParams({ uploadType: 'resumable', part: 'snippet,status', notifySubscribers: String(notifySubscribers) });
    const res = await this.fetch(`${UPLOAD}/videos?${p}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(size),
        'X-Upload-Content-Type': 'video/mp4',
      },
      body: JSON.stringify(resource),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(`YouTube upload start ${res.status}: ${body.error?.message ?? 'error'}`);
    }
    const location = res.headers.get('location');
    if (!location) throw new Error('YouTube gave no upload session URL');
    return location;
  }

  // Ask how many bytes the session already has: -1 when none.
  async received(sessionUrl, size) {
    const res = await this.fetch(sessionUrl, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Range': `bytes */${size}` },
    });
    if (res.status === 200 || res.status === 201) return { done: await res.json() };
    if (res.status === 308) {
      const range = res.headers.get('range');
      return { last: range ? Number(range.split('-')[1]) : -1 };
    }
    if (res.status === 404 || res.status === 410) return { expired: true };
    throw new Error(`YouTube upload status ${res.status}`);
  }

  // Sends the file, resuming from what YouTube already has after a network
  // error or a 5xx. onSession lets the caller save the URL before any bytes
  // go out, so a killed run can resume instead of uploading twice.
  async upload({ file, resource, notifySubscribers, sessionUrl, onSession = () => {} }) {
    const size = fs.statSync(file).size;
    let start = 0;
    if (sessionUrl) {
      const r = await this.received(sessionUrl, size);
      if (r.done) return r.done;
      if (r.expired) sessionUrl = null;
      else start = r.last + 1;
    }
    if (!sessionUrl) {
      sessionUrl = await this.startSession(resource, size, notifySubscribers);
      onSession(sessionUrl);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.fetch(sessionUrl, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${this.token}`,
            'Content-Type': 'video/mp4',
            'Content-Length': String(size - start),
            ...(start > 0 ? { 'Content-Range': `bytes ${start}-${size - 1}/${size}` } : {}),
          },
          body: Readable.toWeb(fs.createReadStream(file, { start })),
          duplex: 'half',
        });
        if (res.status === 200 || res.status === 201) return res.json();
        if (res.status < 500 && res.status !== 308) {
          const body = await res.json().catch(() => ({}));
          throw Object.assign(new Error(`YouTube upload ${res.status}: ${body.error?.message ?? 'error'}`), { fatal: true });
        }
      } catch (err) {
        if (err.fatal || attempt >= 5) throw err;
      }
      await this.sleep(2 ** attempt * 2000);
      const r = await this.received(sessionUrl, size);
      if (r.done) return r.done;
      if (r.expired) throw new Error('YouTube upload session expired; run upload again to start over');
      start = r.last + 1;
    }
  }

  // An .srt as the video's subtitle track (captions.insert, 400 quota units).
  async setCaptions(videoId, srtFile, { language = 'en', name = '' } = {}) {
    if (!this.captions) throw new Error('subtitles need YouTube access to captions; run "wbp auth-youtube" again to allow it');
    const boundary = `wbp${crypto.randomBytes(12).toString('hex')}`;
    const meta = { snippet: { videoId, language, name, isDraft: false } };
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
      fs.readFileSync(srtFile),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await this.fetch(`${UPLOAD}/captions?uploadType=multipart&part=snippet`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      const scope = res.status === 403 && /scope|permission/i.test(out.error?.message ?? '') ? '; run "wbp auth-youtube" again to allow subtitles' : '';
      throw new Error(`Subtitles ${res.status}: ${out.error?.message ?? 'error'}${scope}`);
    }
    return out;
  }

  async setThumbnail(videoId, imageFile) {
    const type = imageFile.endsWith('.png') ? 'image/png' : 'image/jpeg';
    const res = await this.fetch(`${UPLOAD}/thumbnails/set?videoId=${encodeURIComponent(videoId)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': type },
      body: fs.readFileSync(imageFile),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(`Thumbnail ${res.status}: ${body.error?.message ?? 'error'} (custom thumbnails need a verified channel)`);
    }
  }
}
