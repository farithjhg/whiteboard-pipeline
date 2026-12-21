// The object every pipeline stage takes: config, job store, logger and the
// outside services, created lazily so a command only needs the keys it uses.
// Shared by the CLI and the local web UI.
import { need } from './config.js';
import { Store } from './store.js';
import { YouTubeResearch, YouTubeUploader, accessToken, grantedScopes, CAPTION_SCOPE } from './youtube.js';

export function context(cfg, { log = (m) => console.log(m) } = {}) {
  const store = new Store(cfg.paths.data);
  const youtubeOAuth = {
    clientId: cfg.env.youtubeClientId,
    clientSecret: cfg.env.youtubeClientSecret,
    dataDir: cfg.paths.data,
  };
  return {
    cfg,
    store,
    log,
    now: () => Date.now(),
    deps: {
      fetch: () => globalThis.fetch,
      research: () => new YouTubeResearch({ apiKey: need(cfg.env.youtubeApiKey, 'YOUTUBE_API_KEY', 'Create one in Google Cloud with the YouTube Data API v3 enabled.') }),
      uploader: async () => {
        need(youtubeOAuth.clientId, 'YOUTUBE_CLIENT_ID', 'Create a Desktop OAuth client in Google Cloud.');
        need(youtubeOAuth.clientSecret, 'YOUTUBE_CLIENT_SECRET', 'Create a Desktop OAuth client in Google Cloud.');
        const token = await accessToken(youtubeOAuth);
        return new YouTubeUploader({ token, captions: grantedScopes(youtubeOAuth.dataDir).includes(CAPTION_SCOPE) });
      },
    },
  };
}
