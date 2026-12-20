# Pipeline design: from niche to finished story video

Status: phase 1 is built (December 2026): the channel profile, the fact brief, stories in beats, and scenes from beats. Phases 2 to 4 are proposals. Written for the vallenato channel, but nothing in it is specific to one genre.

## Why a new design

`wbp` began as one straight line for explainer videos: one popular old video → one script → one render → upload. The vallenato work added real features to that line, each as a switch:

| Added for vallenato | Where it lives now |
|---|---|
| Songs whose story nobody has told yet | `niche.mode: "untold"` in `src/research.js` |
| A song's first lines, recited and credited | `## Opening` in `script.md` (`src/review.js`) |
| A Spanish narrator with a regional accent | `render.clone` (`local/tts_clone.py`, Voice page) |
| Background music, a clip under one scene | uploads on a job's page (`src/ui/media.js`) |
| Colour drawings, a correctly drawn accordion and sombrero vueltiao | `render.look`, `render.motifs` |

They work, but there is no pipeline around them:

1. **Research jumps straight to single videos.** Nothing asks *which corner of vallenato* is worth a channel (song stories? composers? the Festival de la Leyenda Vallenata? rivalries and *piquerias*?), so every idea is "one popular song".
2. **An idea and its story are the same thing.** The model gets a song title and writes finished narration in one go. Nobody checks the facts before the story is built on them, and the story has no structure beyond what the model chooses.
3. **The script is written for an explainer, not a story.** The system prompt asks for "one idea at a time" teaching. A song's story needs characters, a place, a conflict and a turn.
4. **Sound comes last, by hand.** Voice, music and melody are decided after the script is approved, by uploading files on the job page. The script can't say "the accordion comes in here" or "silence before the verse".
5. **Nothing tracks the rights to the sound.** A clip's source and licence are not recorded, yet sound is the part most likely to draw a Content ID claim.

## The pipeline

Six stages. Each one writes files a person can read and edit, and each has a clear gate.

```
 1 NICHES          2 IDEAS             3 STORY                         4 SOUND                5 RENDER        6 PUBLISH + LEARN
 seed terms   ──>  niche ──> ideas ──> brief ──> outline ──> script ──> cue sheet      ──>    drawings,  ──>  upload, credits,
 "vallenato"       (pick)    (pick)   (facts     (beats)    (narration  voice, music,          animation,      then views and
                                       checked)              per beat)  melody, verse          mix             retention back
                                                                                                               into 1 and 2
   you pick         you pick    you tick     you edit       you approve    you approve           you watch
```

| # | Stage | Command | Writes | Person's gate |
|---|---|---|---|---|
| 1 | Niches | `wbp niches` | `data/niches.json` | choose 1–3 niches for the channel |
| 2 | Ideas | `wbp ideas` | jobs at stage `idea`, each with `idea.json` | shortlist |
| 3a | Brief | `wbp brief <id>` | `output/<id>/brief.md` | tick each fact, add sources |
| 3b | Story | `wbp story <id>` | `output/<id>/story.md` (beats + narration) | edit, approve |
| 4 | Sound | `wbp sound <id>` | `output/<id>/sound.json` | listen, approve; every asset has a licence |
| 5 | Render | `wbp render <id>` | `output/<id>/local/video.mp4` | watch all of it |
| 6 | Publish | `wbp upload`, `wbp stats` | YouTube; `data/stats.json` | choose when to publish |

The channel's identity (language, region, audience, narrator, look, motifs, music library, pronunciations) moves into one **channel profile**, `channel.json`, that every stage reads. Today it is spread across `niche`, `script`, `render` and `voice/`.

### 1. Niches: where is there an audience and no one telling the story?

Input: a few seed terms (`vallenato`, `historia vallenato`, `compositores vallenatos`) and the region and language (`CO`, `es`).

1. Search each seed with the YouTube API, old and recent windows (quota: 100 searches a day, so a run is capped by `niches.searchBudget`).
2. The local model groups the titles it found into candidate niches and names each one: *song stories*, *composer biographies*, *Festival de la Leyenda Vallenata*, *famous rivalries and piquerias*, *accordion masters*, *places in the songs*…
3. Each niche gets:
   - **demand:** views per year of its top videos;
   - **supply:** how many videos already tell such stories, and how good they are (views, recency);
   - **gap:** demand ÷ supply, the same idea as today's score, one level up;
   - **story potential:** does the niche come with documented people, places and events, or only opinions?
4. `data/niches.json` lists them, ranked, with example titles for each. You pick the ones the channel covers; they go into `channel.json`.

### 2. Ideas: specific stories inside a niche

An idea is **subject + angle**, not just a source video:

```json
{ "niche": "song stories", "subject": "<song> (<composer>)",
  "angle": "<one sentence: the story this video tells about it>",
  "evidence": { "songViews": 12000000, "storyVideos": 1, "topStoryViews": 20000 },
  "knownFacts": 3, "score": 7.9 }
```

Sources of ideas, all scored the same way:
- **Popular songs with untold stories:** today's `untold` mode, unchanged, becomes one idea source.
- **People and events in the niche:** composers, *juglares*, festival winners, found from the niche's titles.
- **Brainstorm:** the local model proposes angles, but an idea only survives if research finds demand for its subject.

Score = demand × gap × story potential, minus ideas too close to ones the channel already made. `wbp ideas` lists them; you shortlist.

### 3. Story: facts first, then structure, then words

Three files, so a wrong fact is caught before a story is built on it.

**3a. `brief.md`: what we know.** The model writes what it believes is documented: people, dates, places, how the song came about, where accounts differ. Each fact is a checkbox, with room for a source:

```
- [ ] <composer> wrote "<song>" — source:
- [ ] It was first recorded by <artist> in <year> — source:
- [ ] Disputed: whether the person in the song was real — source:
```

You tick facts, fix them, add sources, delete what you can't confirm. **Only ticked facts reach the story.** This replaces "claims to verify" at the end of a finished script: checking happens once, before writing, and the script can't add facts the brief doesn't have.

**3b. `story.md`: beats.** The model turns the ticked facts into a story arc and writes it as beats. A default arc for a song story:

| Beat | Purpose |
|---|---|
| hook | a moment or question that makes you stay |
| verse | the song's first lines, recited and credited (today's `## Opening`) |
| setting | the place and time |
| people | who the composer was, who the song was about |
| conflict | what went wrong, or what was at stake |
| turn | the night it was written, the decision, the change |
| the song's life | how it was recorded, became known, who sang it |
| legacy | why it still matters |
| close | a last image or line |

Each beat carries its narration plus what the next stages need:

```markdown
## Beat 4 · conflict
Facts: 2, 5
Picture: a man alone at a table with a blank sheet and an accordion beside him
Sound: music drops out; a single accordion phrase, slow
Narration:
Esa noche no podía dormir...
```

Arcs are templates in `channel.json`, so the channel can have its own (a biography arc, a festival arc).

**3c. Narration.** Written per beat, in the channel's voice and language, read aloud by the model's own word count to fit `targetMinutes`. The system prompt is a storyteller's (a *cuentero*), not an explainer's. `wbp approve` checks that every fact the narration uses is ticked in the brief, and that the verse rules still hold (two lines, under 30 words, credited).

### 4. Sound: voice, music and melody, planned per beat

`wbp sound <id>` reads each beat's `Sound:` line and writes a **cue sheet**, `sound.json`, that a person adjusts in the UI by ear:

```json
{ "voice": { "profile": "narrador", "seed": 4242, "style": "contando una historia" },
  "cues": [
    { "beat": 1, "music": "lib/acordeon-intro.m4a", "volume": 0.3, "fadeIn": 1.5 },
    { "beat": 2, "verse": "opening_voice.wav" },
    { "beat": 4, "music": null, "melody": "lib/motivo-lento.m4a", "at": "end" },
    { "beat": 9, "music": "lib/cierre.m4a", "fadeOut": 3 } ] }
```

- **Voice.** The cloned narrator stays a channel-wide profile (today's Voice page), with seed and delivery hint. A beat can change delivery (slower for the conflict, warmer for the close). Quotes from real people are read by the narrator as quotes; the design never clones the voice of the composer or anyone else without their permission.
- **Music library.** `music/` with a `library.json`: each file's mood (nostalgic, festive, tense), key and tempo if known, and its **licence and source** (your own recording, YouTube Audio Library, a licence you bought). The cue sheet picks from the library by mood; clips are cut as today (`src/ui/media.js`).
- **Melodies.** Short accordion or guitar motifs that come back through a video and across the channel, so it has a sound of its own. Recorded by you, or by a musician with permission. A local music model could sketch them later, but only one whose licence allows commercial use; that choice is left open.
- **The song itself.** Only the recited, credited verse. Singing it, playing its melody, or using its recording performs the composition, and Content ID can hand the video's money to the publisher.
- **Rights ledger.** Every sound in the final mix is listed with its source and licence. `wbp upload` refuses a video with an unlicensed sound, and the description credits the music used.

### 5. Render

`local/render.py` stays the renderer, with two changes:
- **Scenes come from beats.** Today it splits the narration into ~30-word scenes on its own. It will take each beat as one or more scenes and use the beat's `Picture:` line as the start of its drawing prompt.
- **The mix comes from the cue sheet.** Music, melodies, the verse and their volumes and fades come from `sound.json`, not from uploads attached afterwards.

Everything it already does (cloned voice, colour look, motifs, drawing checks, reuse of unchanged scenes) is kept.

### 6. Publish and learn

- Upload as today, with the song, composer and music credits written into the description.
- `wbp stats` reads views, watch time and retention of each upload (free YouTube Analytics API) into `data/stats.json`.
- Those numbers feed back: niches and idea sources that perform get more weight in stages 1 and 2. Retention by beat shows which parts of the arc lose viewers.

## Job stages and files

```
idea ──> briefed ──> storied ──> approved ──> sounded ──> rendered ──> uploaded
            (facts ticked)   (story approved)   (cues approved)  (watched)
any stage ──> failed (retry puts it back)       idea/briefed/storied ──> rejected
```

```
channel.json                      the channel profile (replaces parts of wbp.config.json)
data/niches.json                  stage 1
data/stats.json                   stage 6
music/library.json, music/*.m4a   sounds the channel may use, with licences
output/<id>/idea.json             stage 2
output/<id>/brief.md              stage 3a
output/<id>/story.md              stage 3b-c (replaces script.md)
output/<id>/sound.json            stage 4
output/<id>/local/                stage 5, as today
```

Existing jobs keep working: a `script.md` job is treated as a story with one beat per ~30 words and no brief, and `## Opening` becomes its verse beat.

## What phase 1 built, and where it differs from the plan above

- **`channel.json`** is read next to `wbp.config.json` and wins over it for the settings it names. Arcs, look and motifs live there.
- **`brief.md`** (`wbp brief`, stage `briefed`): facts get ids (`F1`, `F2`…) that stay fixed once drafting starts. `wbp draft` refuses while a fact is unticked and sends only ticked facts, plus the open questions as things not to claim. `story.requireSources` also asks for a source on every ticked fact.
- **The story stays in `script.md`**, not a new `story.md`: the beats are `### Beat N · kind` blocks inside `## Script`, with `Facts:`, `Picture:` and `Sound:` lines. That keeps the UI editor, approve, upload, the opening verse and the renderer working on one file. A script without beat headings is still an explainer script, so old jobs are unchanged.
- **`claims_to_verify` remains**, for any claim in the narration that is not a brief fact. Ideally it is empty.
- **Approve** also refuses a beat that names a fact the brief does not have ticked.
- **Render**: each beat becomes its own scenes, its `Picture:` guides the drawing, and the verse comes after the hook. A changed picture redraws only that beat and keeps its voice. `Sound:` is stored in `scenes.json` but not used yet; that is phase 2.
- **`script.format`** chooses the flow: `"explainer"` (the default, as before) or `"story"`.
- **Stages**: phase 1 adds `briefed` between `idea` and the existing `scripted`; `storied` and `sounded` above are not built.


## What phase 2 built, and where it differs from the plan above

- **Music library**: `music/library.json`, written by `wbp music add`. Each track has a file, title, role (`bed`, `motif`, `sting`), moods, licence, source and an optional credit. Key and tempo are not recorded yet. `wbp music` lists the tracks and what each lacks. A track with no licence or no source is never offered to the planner or the UI.
- **Cue sheet**: `wbp sound <id>` (or "Plan the music" in `wbp ui`) writes `output/<id>/sound.json` for an approved story. The model sees each beat's `Sound:` line and the usable tracks, and must answer with tracks from that list (a schema enum). An invented track is dropped. Per beat the sheet says whether the bed plays, plus an optional cue `under` the words or `after` them. The verse has its own bed switch. Fades are fixed in the renderer rather than written per cue. With an empty library, the sheet has no music and says how to add some.
- **No `sounded` stage**: the job stays `approved`, and `sound.json` is an editable file like `script.md`. It is edited on the job page, where each track can be heard. Planning again needs `--again`, so edits are not overwritten by accident.
- **Voice is unchanged**: one channel narrator (the Voice page). There is no change of delivery per beat yet.
- **Melodies**: these are library tracks with the `motif` role, recorded by you or licensed. An interlude (`after`) holds the beat's last picture and plays the motif alone. No music model was added.
- **Mix**: `render.py` plays the bed only through the beats that keep it, with fades where it stops. Each run of the bed starts at its own timestamp, so it continues rather than restarting. Interludes are added by padding the scene's audio with silence (`pad_NN.wav`; the cached voice is untouched). Scene clips uploaded in the UI still work. `local/music.m4a` is used only if the sheet names it as the bed (`local/music.m4a`). Without a sheet, the old mix runs unchanged.
- **Rights ledger**: every render writes `local/sounds.json`. `wbp upload` looks up each sound's licence:
  - library tracks in `library.json`;
  - a job's uploads in `local/rights.json`, set on the job page or with `wbp rights`.

  A clip inherits its source's licence. A video rendered before the ledger existed is checked from its uploaded music and clips. Upload holds back any video with an unlicensed sound. Credits become `Music:` lines in the description. `render.py` warns about the same sounds before it starts. After a refusal, either give the sound a licence (`wbp music licence`, `wbp rights`) or run `wbp unattach <id>`, which takes the video back to `approved` so the cue sheet can change, and render again.

## Phase 3: the requirement, the options, and what was built

**The requirement, in plain words.** Each week, a shortlist of videos worth making. Each one shows that people care (views), that its story isn't already told (competitors), and that it is documented well enough to tell truthfully. Separately, and rarely, a way to see which kinds of stories around "vallenato" have an audience and a gap, so you can choose what the channel covers.

**What was wrong for that:**
- one niche only, with the song arc tied to `mode: "untold"`;
- the same song was re-found through another upload (lyric video, audio) and became a new idea, so it had to be rejected by hand;
- nothing showed whether a story is documented before the brief, and the brief's facts come from the model's own memory.

**Options, judged on upkeep and accuracy:**

| Need | Option | Upkeep | Accuracy | Choice |
|---|---|---|---|---|
| Choose niches | A. As first designed: the model clusters titles into niches and scores each cluster on every run | high: clustering prompt, clusters change between runs, quota on every run | low: the numbers depend on how the model grouped titles | no |
| | B. Niches named in `channel.json`, each with its searches, mode and arc | none: a list you edit a few times a year | every number from YouTube | **built** |
| | C. B, plus `wbp niches --explore <seed>`: the model proposes candidates once, YouTube measures each, you adopt the ones you want | one prompt, run when you want it, capped searches | the model only guesses names; demand and competitors are measured | **built** |
| Repeated ideas | D. Compare by video id (what was there) | – | the same song comes back through every re-upload | replaced |
| | E. Compare by subject: a title's parts (song, artist) as a set, against every job ever, rejected included | one function, no service | same song under any upload title is one idea; two songs by one artist stay two | **built** |
| Idea sources | F. Today's "untold" songs and "revive" topics, per niche | exists | proven demand | **kept** |
| | G. The model brainstorms subjects | prompt upkeep | demand unproven; the design already said it must be measured anyway | not built |
| | H. People and events pulled from YouTube titles by the model | prompt upkeep | names misread from titles | not built; a "composers" niche in revive mode covers much of it |
| Story potential and facts | I. None: the brief comes from the model's memory | – | a local model knows little about specific vallenato songs; every fact must be checked from scratch | today |
| | J. Your own sources: text you paste or files you drop (`output/<id>/sources/`) are given to the brief, and each fact says which source it came from | none, no new service | as good as the sources you choose | **built** |
| | K. Wikipedia (es): look up the subject at idea time; "has an article" ranks story potential, and the article's text goes to the brief with its link as the source | a second outside service (free, no key, stable API) | objective signal; coverage of specific vallenato songs is patchy, better for composers | **built, opt-in; shown, not scored** |
| Quota | L. Daily quota bookkeeping in a file | a moving part | exact | not built |
| | M. Print the searches a run used, and cap explore runs | none | estimate | **built** |

**Why J and K.** They are the biggest accuracy gain in the whole pipeline: the brief goes from "what the model remembers" to "what a source says". You chose to build them, J first.

**How J and K were built, and the choices inside them:**

| Choice | Options | Taken, and why |
|---|---|---|
| How a source gets in | fetch any link you give; or paste the text | **paste.** A fetched page brings menus, ads and paywalls, and a scraper breaks with every site. You know which passage matters. Wikipedia is the one exception: its API returns plain text. |
| Where facts say they came from | free text; or the source's id | **its id (S1, S2…), or "memory".** The answer's schema only allows the ids given, so the model cannot cite a source that doesn't exist; an id that slips through is turned into "memory". brief.md shows the source's name next to the id, and lists every source with its file. |
| Long sources | send them whole; or fit them | **fit them** into `script.ollamaNumCtx`, short ones whole first; a cut one is marked "[…]" and the run says so. A source silently cut by the model's context would read as "not in the source". |
| A source added after the brief | let it be; or write the brief again | **`wbp brief <id> --again`.** The old brief, with your ticks, is kept as `brief.prev.md`. Merging ticks into a new brief would guess which new fact is which old one. |
| Wikipedia on or off | always on; or opt-in | **opt-in**: `"wikipedia": true` in channel.json (its `languageCode`) or `sources.wikipedia: "es"`. A second outside service should be a choice. When it can't be reached, research keeps its ideas and says so. |
| The wrong article | take the top search result; or check it | **check it.** Song titles are often common phrases, shared with a film, a novel or another song. An article is taken only when its title is a part of the idea's title and its text names another part (the artist) or a word of the niche's searches ("vallenato"). Otherwise nothing is taken, and you can name the article: `wbp source <id> --wikipedia "<exact title>"`. |
| Ranking by "has an article" | add it to the score; or show it | **show it** ("documented" on the card). Coverage of vallenato songs is patchy, so a score bonus would push composers and famous songs over the untold ones the channel is for. Revisit with phase 4's results. |
| Source text in the job store | in `state.json`; or files | **files** (`output/<id>/sources/S1.md`), readable and editable like brief.md, with a small head (Source, URL, Kind, Added). |

**What phase 3 left out on purpose:** brainstormed ideas, people and events taken from titles, a quota file, and weighting niches by results (phase 4).

## Agents: who checks what

Each stage already had a writer (the local model) and a gate (you). Agents sit between the two, so what reaches you has been read, heard and looked at once. They only report, or correct when asked; none of them skips your approval.

| Agent | Stage | What it does | Where |
|---|---|---|---|
| Writer | 3 | brief, beats, narration | `wbp brief`, `wbp draft` |
| Proofreader | 3, before approve | spelling, accents, grammar and consistency, keeping the regional way of speaking; names and words the voice will say wrong, with a respelling | `wbp proofread <id> [--apply]`, `src/proofread.js` |
| Art director | 5, per drawing | the drawing matches its scene, motifs drawn right, no text | `vision_check` in `local/render.py` |
| Music | 4 | picks licensed library tracks per beat by mood | `wbp sound <id>`, `src/sound.js` |
| Final reviewer | 5, after render | hears every scene back with Whisper and compares it word by word with the script; loudness, peaks and silences; the video's length; each recurring character looked at again (drawn twice, wrong hair or clothes) | `wbp check <id> [--no-vision]`, `local/review_video.py` |

**How the two new ones decide.**
- The proofreader's answers are checked before they are shown: a quote that is not in the narration, a "fix" that changes nothing, or a word the voice already knows is dropped. `--apply` writes fixes only into `## Script` and only where the quote appears once; the verse is never touched. Respellings go into `voice/pronunciation.json`, so every later narration uses them.
- The final reviewer compares words by sound, not spelling: accents, numbers in digits or words, s/z/c, b/v and a silent h don't count, and two equal vowels merging ("bola a esto") is not a skip. ll and l do count. Whisper, run without a prompt, wrote "Valedupar" for the take that said it wrong and "Valledupar" for the right one. Words Whisper was unsure of are listed to listen to, not to fix, because it also mishears regional speech ("párele bola").
- "fix" means the video should not go out like that; "listen" and "look" ask for a person's ear or eye. The check passes with no "fix". Results: `local/review.json`, also on the job page.

**Not built yet:** a director (`wbp produce <id>`) that runs the agents in order and sends a rejected part back to the agent that made it, with a cap on tries: re-narrate a scene the reviewer heard wrong, redraw one with a wrong character.

## Build order

Each phase works on its own and is useful before the next one exists.

1. **Channel profile and story beats** (built). `channel.json`; `brief.md` with fact gating; `story.md` with beats; a storyteller's prompt; render scenes from beats. This changes video quality the most.
2. **Sound stage** (built; see above). Music library with licences, the cue sheet, the mix in `render.py`, the rights check at upload. Most of the parts exist in `src/ui/media.js`; this gives them a plan to follow.
3. **Niches and ideas** (built in part; see above). `wbp niches`, idea sources and scoring, with today's `untold` mode as the first idea source.
4. **Learn.** `wbp stats` and the feedback into scoring.

Phase 3 comes after 1 and 2 because the channel already has a niche (vallenato song stories) and a working idea source; what it lacks is how each video is told and how it sounds.

## Open questions

1. **Melodies:** will you record the motifs yourself (or with a musician), or do you want a local music model looked into?
2. **Voices:** one narrator only, or a second voice for dialogue and quotes (a second recorded person, with their permission)?
3. **Length and format:** keep around 4 minutes, or longer stories (8–12 minutes) plus Shorts cut from the hook and verse?
4. **Niches beyond song stories:** composer biographies and the Festival are natural next ones. Are there others you want the niche search to consider?
