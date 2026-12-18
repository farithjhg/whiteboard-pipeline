#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { loadConfig, need } from './config.js';
import { Store } from './store.js';
import { Golpo } from './golpo.js';
import { YouTubeResearch, YouTubeUploader, authorize, accessToken } from './youtube.js';
import * as P from './pipeline.js';
import { report } from './costs.js';

const HELP = `wbp: whiteboard video pipeline

  wbp init                         write wbp.config.json and .env.example here
  wbp research [--query "..."]     find proven old topics in your niche
  wbp ideas                        list ideas by score
  wbp draft [ids...] [--top N]     write scripts with Claude or Ollama (default: best idea)
  wbp review                       list scripts waiting for you
  wbp approve <id> [--force]       accept output/<id>/script.md as edited
  wbp reject <id> [reason]         drop an idea or script
  wbp render [--limit N]           send approved scripts to Golpo, wait, download
  wbp attach <id> <video.mp4>      use a video you rendered yourself (no API plan)
  wbp auth-youtube                 sign in to the YouTube channel (once)
  wbp upload [--limit N]           upload rendered videos (private or scheduled)
  wbp run [--draft N]              render + upload (and optionally draft N); for cron
  wbp status                       every job, its stage and spend
  wbp retry <id> [--force]         put a failed job back where it failed
  wbp costs --videos N --minutes M --rpm X[,Y]   monthly cost and break-even views
`;

function context(cfg) {
  const store = new Store(cfg.paths.data);
  const youtubeOAuth = {
    clientId: cfg.env.youtubeClientId,
    clientSecret: cfg.env.youtubeClientSecret,
    dataDir: cfg.paths.data,
  };
  return {
    cfg,
    store,
    log: (m) => console.log(m),
    now: () => Date.now(),
    deps: {
      research: () => new YouTubeResearch({ apiKey: need(cfg.env.youtubeApiKey, 'YOUTUBE_API_KEY', 'Create one in Google Cloud with the YouTube Data API v3 enabled.') }),
      anthropic: () => new Anthropic(),
      golpo: () => new Golpo({ apiKey: need(cfg.env.golpoApiKey, 'GOLPO_API_KEY', 'API keys come with the API Only, Scale, or Business + API plans.'), baseUrl: cfg.golpo.baseUrl }),
      uploader: async () => {
        need(youtubeOAuth.clientId, 'YOUTUBE_CLIENT_ID', 'Create a Desktop OAuth client in Google Cloud.');
        need(youtubeOAuth.clientSecret, 'YOUTUBE_CLIENT_SECRET', 'Create a Desktop OAuth client in Google Cloud.');
        return new YouTubeUploader({ token: await accessToken(youtubeOAuth) });
      },
    },
  };
}

function table(rows) {
  for (const j of rows) {
    const title = j.script?.title ?? j.source?.title ?? '';
    const extra = j.stage === 'failed' ? `  ! ${j.failedStage}: ${j.lastError}` : j.youtube?.url ? `  ${j.youtube.url}` : '';
    console.log(`${j.id}  ${j.stage.padEnd(9)}  ${title.slice(0, 60)}${extra}`);
  }
}

async function main(argv) {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      query: { type: 'string', multiple: true },
      top: { type: 'string' },
      limit: { type: 'string' },
      draft: { type: 'string' },
      force: { type: 'boolean' },
      videos: { type: 'string' },
      minutes: { type: 'string' },
      rpm: { type: 'string' },
      other: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, ...args] = positionals;
  if (!cmd || o.help) return console.log(HELP);
  const num = (v) => (v === undefined ? undefined : Number(v));

  if (cmd === 'init') {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const [from, to] of [['config.example.json', 'wbp.config.json'], ['.env.example', '.env.example']]) {
      if (fs.existsSync(to)) {
        console.log(`${to} already exists; left as is`);
        continue;
      }
      fs.copyFileSync(path.join(here, '..', from), to);
      console.log(`wrote ${to}`);
    }
    return;
  }

  const cfg = loadConfig();
  const ctx = context(cfg);
  const { store } = ctx;
  if (!cfg.review.required && ['draft', 'run'].includes(cmd)) {
    console.warn('Warning: review.required is false, so scripts go to Golpo unread. YouTube treats unreviewed mass-produced AI video as spam.');
  }

  switch (cmd) {
    case 'research':
      return table(await P.research(ctx, o.query));
    case 'ideas':
      for (const j of store.inStage('idea').sort((a, b) => b.research.score - a.research.score)) {
        console.log(`${j.id}  score ${j.research.score}  ${j.source.views.toLocaleString()} views ${j.source.publishedAt.slice(0, 4)}  ${j.research.recentStrong} strong recent  "${j.source.title}"`);
      }
      return;
    case 'draft':
      return table(await P.draft(ctx, { ids: args, top: num(o.top) ?? 1 }));
    case 'review':
      for (const j of store.inStage('scripted')) console.log(`${j.id}  ${j.scriptMeta.words} words  ${path.join('output', j.id, 'script.md')}  "${j.script.title}"`);
      return;
    case 'approve':
      return table([P.approve(ctx, need(args[0], 'job id', 'wbp approve <id>'), { force: o.force })]);
    case 'reject':
      return table([P.reject(ctx, need(args[0], 'job id', 'wbp reject <id>'), args.slice(1).join(' '))]);
    case 'render': {
      if (cfg.render.engine === 'local') {
        console.log('render.engine is "local": run python local/render.py output/<id> for each approved script, then wbp attach <id> output/<id>/local/video.mp4');
        return table(store.inStage('approved'));
      }
      const release = store.lock();
      try {
        return table(await P.render(ctx, { limit: num(o.limit) }));
      } finally {
        release();
      }
    }
    case 'attach':
      return table([P.attach(ctx, need(args[0], 'job id', 'wbp attach <id> <video.mp4>'), need(args[1], 'video file', 'wbp attach <id> <video.mp4>'))]);
    case 'auth-youtube': {
      const file = await authorize({
        clientId: need(cfg.env.youtubeClientId, 'YOUTUBE_CLIENT_ID', 'Create a Desktop OAuth client in Google Cloud.'),
        clientSecret: need(cfg.env.youtubeClientSecret, 'YOUTUBE_CLIENT_SECRET', 'Create a Desktop OAuth client in Google Cloud.'),
        dataDir: cfg.paths.data,
      });
      return console.log(`Signed in; refresh token saved to ${path.relative(process.cwd(), file)}`);
    }
    case 'upload': {
      const release = store.lock();
      try {
        return table(await P.upload(ctx, { limit: num(o.limit) }));
      } finally {
        release();
      }
    }
    case 'run': {
      const release = store.lock();
      try {
        if (o.draft) await P.draft(ctx, { top: num(o.draft) });
        if (cfg.render.engine === 'local') {
          const waitingRender = store.inStage('approved').length;
          if (waitingRender) console.log(`${waitingRender} approved script(s) to render locally: python local/render.py output/<id>`);
        } else if (store.inStage('approved').length || store.inStage('rendering').length) await P.render(ctx);
        await P.upload(ctx);
        const waiting = store.inStage('scripted').length;
        if (waiting) console.log(`${waiting} script(s) waiting for review: wbp review`);
        return;
      } finally {
        release();
      }
    }
    case 'status': {
      table(store.all());
      const total = (k) => store.all().reduce((s, j) => s + (j.spend?.[k] ?? 0), 0);
      return console.log(`\nSpend so far: Claude $${total('claudeUsd').toFixed(2)}, Golpo about $${total('golpoUsdEstimate').toFixed(2)}`);
    }
    case 'retry':
      return table([P.retry(ctx, need(args[0], 'job id', 'wbp retry <id>'), { force: o.force })]);
    case 'costs': {
      const rpms = need(o.rpm, '--rpm', 'Give your RPM (or several, comma-separated); YouTube Studio shows it once monetized.').split(',').map(Number);
      return console.log(report({ cfg, store, videos: num(o.videos) ?? 12, minutes: num(o.minutes) ?? cfg.script.targetMinutes, rpms, otherUsd: num(o.other) ?? 0 }));
    }
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
