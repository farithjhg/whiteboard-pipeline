# whiteboard-pipeline (`wbp`)

Automates the "faceless whiteboard channel" workflow: find topics that did well years ago, have Claude write an original script, render it with Golpo, upload it to YouTube. A person reads and fact-checks every script before money is spent on a render.

```
research ──> idea ──draft──> scripted ──(you edit + approve)──> approved ──render──> rendered ──upload──> uploaded
             YouTube API     Claude        output/<id>/script.md               Golpo API      MP4       YouTube API
                                                                    or: wbp attach <id> file.mp4 (no API plan)
```

**Running it for free on a Mac:** with `script.provider: "ollama"` and `render.engine: "local"`, scripts come from a local model and videos are drawn, voiced and animated on your own machine (`local/render.py`), with no Claude or Golpo spend. Step by step for an Apple Silicon Mac: [docs/mac-mini-local.md](docs/mac-mini-local.md).

## What the tutorial gets right, and what it leaves out

Checked against Golpo's API docs and pricing, Google's YouTube Data API docs and YouTube's monetization policies (December 2026).

| Claim | Holds up? | What it means for automation |
| --- | --- | --- |
| Claude + Golpo connect through MCP | Yes. The hosted connector is `https://mcp.golpoai.com/mcp`, signed in with OAuth | It works **inside a chat**: you type a prompt and wait. Nothing runs on a schedule. |
| The Growth plan (about $200/month) is the one to buy | For chat use, yes | **Growth includes no API key**, so a script can't call Golpo. An API key comes with the *API Only* tier, *Scale*, or *Business* with the API add-on. Without one, use `wbp attach` (below). |
| A render takes 10 to 20 minutes | Yes | Golpo has no completion webhook, so `wbp render` polls, and resumes the same job after a crash rather than paying twice. |
| "Revive old niches": expand old hits that got millions of views | Plausible as topic research | Only the old video's title and view count are used. Its content is never fetched. Since July 2025, YouTube's *inauthentic content* policy has refused monetization for "mass-produced, generic, repetitive" video, and the "reused content" policy covers copying. Each video needs its own angle and real checking. |
| $1,600 in 10 days, "$40,000 a month" | Unverifiable marketing | Use `wbp costs` to see the views needed just to break even. A new channel can't earn from ads until it joins the YouTube Partner Program: 1,000 subscribers plus 4,000 watch hours in a year, or 10M Shorts views in 90 days. |

## What it costs (API path)

```
$ wbp costs --videos 12 --minutes 4 --rpm 2,5,10
12 videos/month at 4 min each
  Golpo API Only:  $96.00  ($2.00/min of video)
  Claude scripts:  $6.00  ($0.50/script, a guess until you draft one)
  Total:           $102.00/month
  Plus, once: the API Only plan starts with a purchase of at least $200 (12,000 credits).

Monthly views needed to break even (once the channel is in the YouTube Partner Program):
  at $2 RPM: 51,000 views
  at $5 RPM: 20,400 views
  at $10 RPM: 10,200 views
```

- **Golpo API Only:** 120 credits ($2) per minute of video for sketch and canvas, double for `golpo_studio`. The longest video on this tier is 10 minutes. Golpo bills the *length slot* you request (0.25, 0.5, 1, 2, 4, 8, 10… minutes), so a 4.2-minute script bills as 8. The script writer keeps drafts inside the slot of `script.targetMinutes`, and `approve` prints what your edited script will cost.
- **Claude:** Claude Opus 5.5 at $4 / $20 per million input / output tokens. After your first draft, the report uses your measured cost per script instead of the guess.
- **YouTube Data API:** free. The default daily quota is 100 `search.list` calls and 100 uploads per project. A research run spends one search per query plus `niche.saturationChecksPerRun` (10 by default) to measure how crowded the best topics are now.

## Setup

You need Node 22.13 or newer.

```bash
git clone https://github.com/farithjhg/whiteboard-pipeline.git && cd whiteboard-pipeline
npm install
npm link              # optional: puts "wbp" on your PATH
mkdir ~/my-channel && cd ~/my-channel
wbp init              # writes wbp.config.json and .env.example
cp .env.example .env  # then fill it in
```

1. **Claude:** set `ANTHROPIC_API_KEY` in `.env`, or leave it unset if you signed in with `ant auth login`.
2. **Golpo** (API plans only): copy *Create API Key* from the dashboard into `GOLPO_API_KEY`.
3. **YouTube:** in a Google Cloud project, enable *YouTube Data API v3*, then:
   - create an **API key** for research (`YOUTUBE_API_KEY`);
   - create an **OAuth client ID** of type *Desktop app* for uploads (`YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`). On the OAuth consent screen, add your own Google account as a test user;
   - run `wbp auth-youtube` once and open the link it prints, on the same computer. The refresh token is saved to `data/youtube-token.json` (mode 600).

   A Google Cloud project in *Testing* status issues refresh tokens that expire after 7 days. Publish the consent screen, or run `auth-youtube` again when uploads start failing.
4. Edit `wbp.config.json`: your niche's search terms, script length, audience and voice, and the Golpo style and voice. See `src/config.js` for every setting and its default.

## Daily use

```bash
wbp research                 # finds old hits in your niche and scores how crowded each topic is now
wbp ideas                    # ranked list
wbp draft --top 3            # Claude writes three scripts into output/<id>/script.md
# Read each script.md. Fix anything. Check every claim, tick it "- [x]",
# or delete it together with the sentence it supports.
wbp approve <id>             # refuses while a claim is unticked; prints the render cost
wbp render                   # submit to Golpo, wait, download output/<id>/video.mp4
wbp upload                   # uploads as private (or scheduled, see below)
wbp status                   # every job, its stage, its spend
wbp ui                       # the same steps in the browser, plus an assistant on the local model
```

Optional: drop a `thumbnail.jpg` or `thumbnail.png` (1280×720) into `output/<id>/` before uploading. Custom thumbnails need a verified YouTube channel.

**Scheduling.** With `"youtube": { "schedule": { "enabled": true, "timesUtc": ["15:00"] } }`, each upload goes up private with a `publishAt`, and YouTube publishes it at the next free slot. Otherwise `youtube.privacyStatus` applies. It defaults to `private` so you watch each video before anyone else does.

**Cron.** `wbp run` renders whatever is approved and uploads whatever is rendered. A lock stops two runs from overlapping, and job state is reloaded on every change, so you can approve scripts while a run is waiting on Golpo:

```cron
0 * * * *  cd ~/my-channel && wbp run >> run.log 2>&1
```

`wbp run --draft N` also writes N new scripts per run. They still wait for your review.

### Without a Golpo API plan (Growth and below)

Everything except rendering stays automated:

1. `wbp approve <id>` as usual.
2. Render it yourself. Either paste the `## Script` section of `output/<id>/script.md` into the Golpo dashboard, or, in Claude with the Golpo connector (`claude mcp add --transport http golpo https://mcp.golpoai.com/mcp` in Claude Code), ask it to make a whiteboard video from that script.
3. Download the MP4, then run `wbp attach <id> path/to/video.mp4`.
4. `wbp upload`, or let cron do it.

## When something fails

`wbp status` shows the failed stage and the error. `wbp retry <id>` puts the job back where it failed, without paying twice for a render:

| What happened | What `retry` does |
| --- | --- |
| Golpo refused the request (4xx) | Nothing started, so it resubmits |
| Network error or 5xx while submitting, or the process died mid-submit | The render **may** have started and been billed. Check your Golpo library first; `retry --force` resubmits. |
| Still rendering when polling gave up | Keeps waiting on the same Golpo job |
| Golpo reported the render failed | Starts a new render |
| Upload interrupted | Resumes the same YouTube upload session from the last byte received |

## Policies worth knowing before you publish

- **Review is on for a reason.** `review.required: false` sends scripts to Golpo unread. That is the "mass-produced" pattern YouTube demonetizes, and it puts unverified claims under your channel's name. The CLI warns when it's off.
- **AI disclosure.** YouTube's *altered or synthetic content* label (`containsSyntheticMedia`) is meant for realistic content: real-looking people, places or events. Whiteboard animation usually doesn't need it, so it defaults to `false`; set it `true` when it applies. Separately, every description ends with `youtube.disclosureLine`, a plain note that the video was made with AI assistance.
- **Uploads from unverified API projects.** Since November 2, 2026 these are no longer forced to private, so no Google audit is needed to post your own videos.

## Development

```bash
npm test
python3 -m unittest discover -s local    # local renderer; the end-to-end test needs whiteboard-animator and ffmpeg
```

The tests use fake Claude, Golpo and YouTube clients, plus a local HTTP server that cuts a resumable upload partway through, so they need no keys and spend nothing. Nothing in this folder has been run against the live Golpo or YouTube APIs yet. The first real `wbp render` is the first time a request reaches Golpo, so start with a single short video (`"targetMinutes": 1`).
