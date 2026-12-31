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
wbp produce <id>             # optional: the director checks it and redoes failed voices and drawings
wbp attach <id>              # makes that video (and its video.srt subtitles) the one that gets uploaded
wbp upload                   # uploads as private (or scheduled, see below), with the subtitles as a caption track
wbp status                   # every job and its stage
wbp ui                       # the same steps in the browser, with a Render button and an assistant on the local model
```

**Fixing what you see.** A drawing you don't like: **Improve** under the scene in `wbp ui` (or `render.py --improve N --note "…"`) has the art director rewrite its description and draw it again; drawings that fail the check every time get the same treatment on their own (`--rewrites`, 2 by default). To say exactly what a scene shows, open **Prompt** under it, change the words and press **Save and draw**: your words are drawn as written (the art director leaves them alone), and if no try is usable the old picture stays. A sentence you want to change after approving: **Edit the script** on the job page, which checks it again and proofreads it; the video made from the old words is set aside, so a fresh render is needed before **Use this video**. Details in section 8 of the Mac guide.

**The director.** `wbp produce <id>` (or **Fix until it passes** on the job page) renders, checks, and sends every voice the listener heard wrong and every drawing the reviewer flagged back to its agent, until the check passes, for up to 3 rounds. In `wbp ui`, the **Models** panel shows each step live: which agent, which model, on what, for how long.

**Closing the page or restarting the App.** Everything runs on the Mac, not in the page: close the browser and it goes on; open the page again and it follows what is running and tells you when it ends. A render goes on even when the App is closed or restarted (its output is in `output/<id>/local/render.log`); the App, started again, follows it to its end and will not start a second render of the same video. Other tasks that the App's stop cut off show as **interrupted** on the Activity page, with **Run again**; a render run again picks up from the scenes it had finished.

**A video from a recording.** Have a podcast, a talk or a narration of your own? **From a recording…** on the Board (or `wbp from-audio talk.mp3 [--title "…"]`) keeps the file, has Whisper write it down word by word, and asks the editor for a title, description, tags and how to draw it. The words become the script, which waits in "Scripts to review" like any other: read it, approve it, render it. The render does not speak anything: it cuts the recording into scenes (40 words each by default, cut in the pauses) and draws each one, so the drawings follow your voice. A word fixed by hand in the script still finds its place. 17 minutes take about 25 s to write down; the drawings take most of the time (about a minute each).

**A topic you name, researched on the web.** **Find topics** only looks on YouTube for old videos that did very well, to tell their subject again; it cannot find anything new. For a subject of your own (a product launched this month, say), **Research a topic** on the Board (or `wbp topic "the new AWS Context and RAG"`) searches the web, reads the best four pages on this Mac and keeps them as the idea's sources. Official documentation is the source of truth: the researcher (your model) first names the official sites for the subject (docs.aws.amazon.com for an AWS service), those are searched first and their pages are marked **official**, and the script follows them where another page disagrees. The researcher then reads the pages, says what the video still needs (the alternatives, a comparison) and searches for that too; **Fill the gaps** on an idea's page does it again, and **Find more on the web** searches with your own words. Wikipedia stays for old, well-known subjects. The script is written from them, and every fact it states waits in the claims for you to check. The assistant can search the web and read pages too, and says which addresses it used. It needs one key in the channel's `.env`: `BRAVE_SEARCH_API_KEY` (api-dashboard.search.brave.com, free monthly credits; a card is asked, to prevent abuse) `SERPER_API_KEY` (serper.dev, Google results, free credits to start) or `SERPAPI_API_KEY` (serpapi.com, Google results, 250 free searches a month; a SerpApi key put on the Serper line by mistake is recognised). With more than one, Brave goes first, then Serper, then SerpApi. Each search and page read shows in the Models panel.

**Subtitles.** Every render writes `local/video.srt` from the approved words, timed to the voice, and by default writes them into the picture too: each drawing is made a little smaller to leave a white band at the bottom, and the words appear there in dark ink (`render.subtitles: "track"` in `wbp.config.json`, or `"subtitles": "track"` in `channel.json`, for the .srt only; `render.subtitlesBand`, 0.16 by default, for the band's height). `wbp upload` sends it as a subtitle track; this needs `wbp auth-youtube` to have been run since subtitles were added, or the log tells you to add the file in Studio. `local/burn_subtitles.py` burns it into a copy (`video.subs.mp4`) for Shorts and social posts.

**The agents.** A proofreader (before approving) and a final check (after rendering: it hears every scene back, measures loudness, looks at the characters again) are the same for every channel. The `agents` section of `wbp.config.json` makes them yours: `proofread.guide`, `proofread.keep` (deliberate slang), `proofread.terms` (names spelled so), `check.loudness`, `check.ignore`. See section 8 of the Mac guide.

A script is kept under `script.targetMinutes × script.maxLengthRatio` (4 × 1.15 by default); a draft that runs long is sent back once to be cut.

Optional: drop a `thumbnail.jpg` or `thumbnail.png` (1280×720) into `output/<id>/` before uploading. Custom thumbnails need a verified YouTube channel.

**Scheduling.** With `"youtube": { "schedule": { "enabled": true, "timesUtc": ["15:00"] } }`, each upload goes up private with a `publishAt`, and YouTube publishes it at the next free slot. Otherwise `youtube.privacyStatus` applies. It defaults to `private` so you watch each video before anyone else does.

**Cron.** `wbp run` uploads whatever is rendered and reports what is waiting for review or a render. `wbp run --draft N` also writes N new scripts per run; they still wait for your review. A lock stops two runs from overlapping, and job state is reloaded on every change, so you can approve scripts while a run is going:

```cron
0 * * * *  cd ~/my-channel && wbp run >> run.log 2>&1
```

Rendering stays a manual step, because someone has to watch each video before it is attached.

## Choosing the voice

**New video** on the Board asks what the video is about and who narrates it: the channel's voice, one of your recordings from the Voice page (cloned), or a system voice (Phonon's, as `ollama show phonon` lists them). Each video keeps its own choice. On a video's page, **Change voice** picks another one before it is attached; after a render, only the scenes' voices are made again, the drawings stay.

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

**Sources.** Without any, the brief comes from what the model remembers, and every fact needs checking from scratch. Give it text you trust first (an interview, a book page, liner notes), and it takes its facts from that and names the source of each (`— source: S1 · Interview, 1998`); a fact it adds from memory says so.

```bash
wbp source <id> --file entrevista.txt --label "Interview with the composer, 1998" [--url https://…]
pbpaste | wbp source <id> --label "Liner notes"     # or pipe it in
wbp source <id>                                     # list them (output/<id>/sources/S1.md…)
wbp source <id> --remove S2
wbp brief <id> --again                              # after adding a source to a briefed job; old brief kept as brief.prev.md
```

Paste the passage, not a link: pages are not fetched. Long sources are cut to fit the model's context (`script.ollamaNumCtx`), and the run says which.

**Wikipedia** (optional): set `"wikipedia": true` in `channel.json` and research looks each new idea up in the channel language's Wikipedia. When an article clearly about it is found (its title is the song or person, and its text names the artist or a word of the niche, like "vallenato"), it becomes the idea's first source and the card says "documented". It does not change the score. If the lookup finds nothing, or the wrong thing, name the article yourself: `wbp source <id> --wikipedia "Exact title"`. In `wbp ui`, the Sources box on an idea or brief does all of this.

The story follows an **arc**, one beat per step. Song ideas (`niche.mode: "untold"`) use the `song` arc: hook, setting, people, conflict, turn, the song's life, legacy, close. Other ideas use `story.defaultArc`. Arcs live in `story.arcs` (see `src/config.js`), and `channel.json` can add or replace them.

In `script.md` each beat looks like this, and only the lines under it are spoken:

```markdown
### Beat 4 · conflict
Facts: F2, F5
Picture: a man alone at a table with a blank sheet and an accordion beside him
Sound: music drops out; one slow accordion phrase
Esa noche no podía dormir...
```

`local/render.py` turns each beat into one or more scenes, never mixing two beats in one drawing, and uses the beat's `Picture:` as the idea for its drawing. Change a beat's picture and only its scenes are redrawn; its voice is kept. The song's recited lines (`## Opening`) come right after the hook. `Sound:` is what the sound stage below plans from.

### Niches: what kinds of stories the channel tells

A niche is a kind of story (song stories, composer biographies, the festival…) with the searches that find its ideas and the arc its stories follow. The channel's niches are listed in `channel.json` (see `channel.example.json`):

```json
"niches": [
  { "name": "song stories", "queries": ["vallenato"], "mode": "untold",
    "titleMustInclude": ["historia"], "saturationQuery": "historia {topic}", "arc": "song" }
]
```

Any `niche` setting from `wbp.config.json` can be set per niche; the rest are shared. A channel without `niches` keeps working with its `niche` section.

```bash
wbp niches --explore "vallenato"     # your model proposes kinds of stories; YouTube measures each (data/niches.json)
wbp niches --adopt "song stories"    # add one you want to channel.json
wbp research                         # ideas in every niche, each tagged with it (or --niche "<name>")
wbp niches                           # how each niche is doing: ideas waiting, made, rejected, median score
```

In `--explore`, the model only proposes names and searches; every number (views a year of the top videos, how many recent videos already tell such stories) comes from YouTube. `--max-searches` caps the run (default 20 searches, about 2,000 of the 10,000 daily quota units). Research keeps **one idea per subject**: another upload of the same song ("Video Letra", "Audio Oficial", artist first or last) is not a new idea, and neither is a subject the channel already had, in any stage, rejected included.

### Sound: licensed music, planned beat by beat

The channel keeps the music it may use in `music/`, listed in `music/library.json`. Each track has its role, its moods, **its licence and where it came from**:

```bash
wbp music add ~/Music/fondo.m4a --role bed --mood nostalgic --licence "own recording" --source "recorded by the channel, 2026"
wbp music add motivo.m4a --role motif --mood tender --licence "YouTube Audio Library" --source "studio.youtube.com" --credit "Motivo — Artist Name"
wbp music                    # every track, and what each still lacks (file, licence, source)
```

Roles: `bed` loops under the narration; `motif` is a short melody that comes back; `sting` marks a moment. A track without a licence or a source is never offered.

Once a story is approved:

```bash
wbp sound <id>               # the local model reads each beat's Sound: line -> output/<id>/sound.json
```

The **cue sheet** says, for each beat, whether the bed plays or drops out (silence is a choice), and which motif or sting plays, either **under** the beat's words or **after** them: then the last picture of the beat holds and the melody plays alone, for up to `sound.interludeMax` seconds (12). Adjust it by ear on the job page in `wbp ui` ("Music, beat by beat": listen to each track, change it, save), or in the file. `wbp sound <id> --again` plans it afresh and drops your changes.

`local/render.py` mixes from the cue sheet when there is one: the bed fades out and back in where a beat drops it, picking up where it would have been, and everything dips while the voice speaks. Music uploaded on the job page (`local/music.m4a`) is used only when the cue sheet names it as the bed. Without a cue sheet, render works as before. Every render writes `local/sounds.json`, a ledger of each sound in the mix.

**The rights check.** `render.py` names any sound without a licence before it starts, and `wbp upload` holds back a video while any sound in its ledger has no licence. Library tracks get theirs with `wbp music licence music/x.m4a --licence "…" --source "…"`; music and clip sources uploaded for one video get theirs on its page in `wbp ui` (licence boxes) or with `wbp rights <id> music.m4a --licence "…" --source "…"`. Or take the sound out: `wbp unattach <id>` (or "Change and render again") puts a rendered video back to approved, so you can change its cue sheet and render again; only the mix is redone. Each sound's `credit`, if any, is added to the description as a `Music:` line. A licence written down is your statement, not a check: keep the receipts.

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
python3 -m unittest discover -s local    # local renderer; the end-to-end tests need numpy, Pillow, ffmpeg and whiteboard-animator
```

A change to the prompts, the style or the image model is measured with the bench, which draws the same invented scenes with the real models and counts what came out right (`docs/mac-mini-local.md`, "Measuring a change to the drawings").

The tests use a fake Ollama server and fake YouTube clients, plus a local HTTP server that cuts a resumable upload partway through, so they need no models, no keys and no network. GitHub Actions runs both on every pull request (`.github/workflows/test.yml`: Node 22 on Linux; Python 3.12 on an Apple Silicon Mac with ffmpeg, numpy, Pillow and whiteboard-animator).
