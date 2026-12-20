# whiteboard-pipeline (`wbp`)

Makes explainer videos for a "faceless whiteboard" YouTube channel, entirely with local models: find topics that did well years ago, have a local model write an original script, draw, voice and animate it on your own Mac, then upload it to YouTube. A person reads and fact-checks every script and watches every video before it goes up.

```
research ──> idea ──draft──> scripted ──(you edit + approve)──> approved ──render──> attach ──> rendered ──upload──> uploaded
YouTube API      Ollama       output/<id>/script.md               local/render.py   (you watch)           YouTube API
```

Nothing is paid per video. Scripts come from Ollama (`gemma4:31b` by default); `local/render.py` splits the narration into scenes, has Ollama describe a drawing for each, reads it with Ollama's Phonon voice, draws it with Z-Image Turbo (mflux), checks each drawing and animates the lot with whiteboard-animator. Only research and upload go online, through Google's free YouTube Data API.

**Setting up a Mac from scratch** (Homebrew, Ollama, the models, the Python for rendering): [docs/mac-mini-local.md](docs/mac-mini-local.md). It was written on an Apple Silicon Mac mini with 48 GB.

## About the idea

The project began from a viral tutorial: "revive old niches" by expanding short videos that drew millions of views years ago, with AI writing and animating them. What holds up and what doesn't:

- **Topic research from old hits is plausible.** Only the old video's title and view count are used; its content is never fetched. Each topic is then checked against how crowded it is now.
- **Copying or mass-producing doesn't pay.** Since July 2025, YouTube's *inauthentic content* policy refuses monetization for "mass-produced, generic, repetitive" video, and the "reused content" policy covers copying. Each video needs its own angle and real checking, which is why review is built in.
- **Income claims like "$40,000 a month" are unverifiable.** A new channel can't earn from ads until it joins the YouTube Partner Program: 1,000 subscribers plus 4,000 watch hours in a year, or 10M Shorts views in 90 days.

## Setup

You need Node 22.13 or newer, Ollama, and for rendering the Python environment from step 6 of the Mac guide.

```bash
git clone https://github.com/farithjhg/whiteboard-pipeline.git && cd whiteboard-pipeline
npm install
npm link              # optional: puts "wbp" on your PATH
ollama pull gemma4:31b && ollama pull phonon
mkdir ~/my-channel && cd ~/my-channel
wbp init              # writes wbp.config.json, .env.example and channel.example.json
cp .env.example .env  # then fill in the YouTube keys
```

1. **YouTube:** in a Google Cloud project, enable *YouTube Data API v3*, then:
   - create an **API key** for research (`YOUTUBE_API_KEY`);
   - create an **OAuth client ID** of type *Desktop app* for uploads (`YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`). On the OAuth consent screen, add your own Google account as a test user;
   - run `wbp auth-youtube` once and open the link it prints, on the same computer. The refresh token is saved to `data/youtube-token.json` (mode 600).

   A Google Cloud project in *Testing* status issues refresh tokens that expire after 7 days. Publish the consent screen, or run `auth-youtube` again when uploads start failing.
2. Edit `wbp.config.json`: your niche's search terms, script length, audience and voice, the Ollama model, and `render.python` / `render.voice`. See `src/config.js` for every setting and its default.

The YouTube Data API is free. Its default daily quota is 100 `search.list` calls and 100 uploads per project. A research run spends one search per query plus `niche.saturationChecksPerRun` (10 by default) to measure how crowded the best topics are now.

## Daily use

```bash
wbp research                 # finds old hits in your niche and scores how crowded each topic is now
wbp ideas                    # ranked list
wbp draft --top 3            # the local model writes three scripts into output/<id>/script.md
# Read each script.md. Fix anything. Check every claim, tick it "- [x]",
# or delete it together with the sentence it supports.
wbp approve <id>             # refuses while a claim is unticked
wbp render                   # prints the local/render.py command for each approved script
# run it, then watch output/<id>/local/video.mp4 all the way through
wbp attach <id>              # makes that video the one that gets uploaded
wbp upload                   # uploads as private (or scheduled, see below)
wbp status                   # every job and its stage
wbp ui                       # the same steps in the browser, with a Render button and an assistant on the local model
```

A script is kept under `script.targetMinutes × script.maxLengthRatio` (4 × 1.15 by default); a draft that runs long is sent back once to be cut.

Optional: drop a `thumbnail.jpg` or `thumbnail.png` (1280×720) into `output/<id>/` before uploading. Custom thumbnails need a verified YouTube channel.

**Scheduling.** With `"youtube": { "schedule": { "enabled": true, "timesUtc": ["15:00"] } }`, each upload goes up private with a `publishAt`, and YouTube publishes it at the next free slot. Otherwise `youtube.privacyStatus` applies. It defaults to `private` so you watch each video before anyone else does.

**Cron.** `wbp run` uploads whatever is rendered and reports what is waiting for review or a render. `wbp run --draft N` also writes N new scripts per run; they still wait for your review. A lock stops two runs from overlapping, and job state is reloaded on every change, so you can approve scripts while a run is going:

```cron
0 * * * *  cd ~/my-channel && wbp run >> run.log 2>&1
```

Rendering stays a manual step, because someone has to watch each video before it is attached.

## Story format: facts first, then a story in beats

For a storytelling channel (the true story behind a song, a person, an event), set `"format": "story"` in `channel.json` or under `script` in `wbp.config.json`. Each idea then goes through a fact check before anything is written:

```bash
wbp brief --top 1            # the local model lists what it believes is documented -> output/<id>/brief.md
# Open brief.md. Tick each fact once you have checked it ("- [x]") and put where after "source:".
# Fix or delete the rest. Add facts you know as new "- [x]" lines.
wbp draft <id>               # refuses while a fact is unticked; tells the story from the ticked facts only
# Read output/<id>/script.md: the story, beat by beat. Edit freely.
wbp approve <id>             # also refuses a beat that names a fact brief.md doesn't have ticked
```

The story follows an **arc**, one beat per step. Song ideas (`niche.mode: "untold"`) use the `song` arc: hook, setting, people, conflict, turn, the song's life, legacy, close. Other ideas use `story.defaultArc`. Arcs live in `story.arcs` (see `src/config.js`), and `channel.json` can add or replace them.

In `script.md` each beat looks like this, and only the lines under it are spoken:

```markdown
### Beat 4 · conflict
Facts: F2, F5
Picture: a man alone at a table with a blank sheet and an accordion beside him
Sound: music drops out; one slow accordion phrase
Esa noche no podía dormir...
```

`local/render.py` turns each beat into one or more scenes, never mixing two beats in one drawing, and uses the beat's `Picture:` as the idea for its drawing. Change a beat's picture and only its scenes are redrawn; its voice is kept. The song's recited lines (`## Opening`) come right after the hook. `Sound:` is kept in `scenes.json` for the sound stage that comes next ([docs/pipeline-design.md](docs/pipeline-design.md)).

**Channel profile.** `channel.json`, next to `wbp.config.json`, says who the channel is in one place: `language`, `languageCode`, `region`, `audience`, `voice` (how the narration sounds), `format`, `arc`, `arcs`, `look` and `motifs`. Its values win over the same settings in `wbp.config.json`. `wbp init` writes `channel.example.json` to start from.

## When something fails

`wbp status` shows the failed stage and the error. `wbp retry <id>` puts the job back: a failed draft becomes an idea again, a failed upload goes back to *rendered* and resumes the same YouTube upload session from the last byte received. For render problems (Ollama not running, a drawing that keeps failing its check) see section 9 of the Mac guide.

## Policies worth knowing before you publish

- **Review is on for a reason.** `review.required: false` approves scripts unread. That is the "mass-produced" pattern YouTube demonetizes, and it puts unverified claims under your channel's name. The CLI warns when it's off.
- **AI disclosure.** YouTube's *altered or synthetic content* label (`containsSyntheticMedia`) is meant for realistic content: real-looking people, places or events. Whiteboard animation usually doesn't need it, so it defaults to `false`; set it `true` when it applies. Separately, every description ends with `youtube.disclosureLine`, a plain note that the video was made with AI assistance.
- **Uploads from unverified API projects.** Since November 2, 2026 these are no longer forced to private, so no Google audit is needed to post your own videos.

## Development

```bash
npm test
python3 -m unittest discover -s local    # local renderer; the end-to-end test needs whiteboard-animator and ffmpeg
```

The tests use a fake Ollama server and fake YouTube clients, plus a local HTTP server that cuts a resumable upload partway through, so they need no models, no keys and no network.
