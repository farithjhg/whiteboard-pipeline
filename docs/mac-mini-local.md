# Running wbp fully local on a Mac mini (M5 Pro, 48 GB)

Everything runs on the Mac: **Ollama** writes the scripts, and drawing, voice and animation run locally too. Only YouTube research and upload go online, through Google's free API.

```
wbp research ─> wbp draft ─> you edit + tick claims ─> wbp approve ─> python local/render.py ─> you watch ─> wbp attach ─> wbp upload
 YouTube API     Ollama        output/<id>/script.md                  Ollama + mflux + Phonon       video.mp4
                (gemma4:31b)                                           + whiteboard-animator
```

| Step | Tool | Memory while running | License |
|---|---|---|---|
| Script | Ollama, `gemma4:31b` | about 20 GB | Apache 2.0 |
| Drawing prompts and the check of each drawing | Ollama, `gemma4:31b` (reads images) | same model | Apache 2.0 |
| Narration | Ollama, `phonon` (English, Mac only) | about 0.2 GB | Apache 2.0 for the default `phonon` tag only |
| Drawings | Z-Image Turbo through `mflux` (Apple MLX) | about 7.5 GB at `-q 8` (measured) | Apache 2.0 according to its model card (see step 10) |
| Hand-drawn animation timed to the voice | `whiteboard-animator` + ffmpeg | CPU, small | MIT |

macOS lets the GPU use about 36 GB of the 48 GB. `gemma4:31b` and Z-Image fit together in that, and `local/render.py` unloads the language model while the image model loads, because loading uses the most memory.

**Before you start:**
- About **40 GB of free disk**: 20 GB for `gemma4:31b`, 10 GB for the Z-Image weights (with `-q 8`, mflux downloads the ready-made 8-bit build `mflux-community/z-image-turbo-mflux-q8`), plus room for videos.
- About an hour, mostly downloads.
- Steps 1–4, 6 and 7 were run on an M5 Pro Mac mini (48 GB) in December 2026 with Ollama 0.40.23, mflux and whiteboard-animator 0.1.1. `gemma4:31b` drafted a 1-minute script in about 70 seconds. The step 6 test drawing took under 3 minutes including the download. `local/render.py` turned the approved script into a 48-second, 4-scene video in about 10 minutes, most of it redraws. Steps 5 and 8 (YouTube) were not run. Step 7 is a short smoke test, so a problem shows up before you render a full video.

---

## 1. Install the basics

Open **Terminal**. Install Apple's command-line tools if you don't have them (a window pops up, click Install):

```bash
xcode-select --install
```

Install Homebrew (from https://brew.sh). It asks for your Mac password:

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```

Put it on your PATH, for this window and every new one. On Apple Silicon it lives in `/opt/homebrew`. If you skip this, you get `zsh: command not found: brew`:

```bash
echo 'eval "$(/opt/homebrew/bin/brew shellenv)"' >> ~/.zprofile && eval "$(/opt/homebrew/bin/brew shellenv)"
```

Then:

```bash
brew --version
brew install node ffmpeg uv git
```

Check them:

```bash
node --version    # v22.13 or newer
ffmpeg -version | head -1
ffmpeg -encoders 2>/dev/null | grep libx264    # must print a line
uv --version
```

## 2. Install Ollama and the models

Download Ollama for macOS from https://ollama.com/download, drag it to Applications and open it once. The llama icon in the menu bar means the server is running. Then:

```bash
ollama --version            # 0.40.11 or newer, for Phonon
ollama pull gemma4:31b      # about 20 GB: scripts, drawing prompts, drawing checks
ollama pull phonon          # about 110 MB: the English voice
```

Try them:

```bash
ollama run gemma4:31b "In two sentences, why do we shiver?"
ollama run phonon "Hello. This is the narration voice."
ollama show phonon          # lists about 38 voices: Hugh, Zoey, Freya, Easton...
ollama run phonon --voice Hugh "Testing the Hugh voice." > hugh.wav && afplay hugh.wav
```

Pick a voice you like, for step 8. Only pull the plain `phonon` tag: the `phonon:40m-…` tags and the non-English ones are CC BY-NC (no commercial use), and `phonon:31m-en` has only one voice.

**A smaller, faster model:** `gemma4:12b` (8 GB) writes faster, but it makes more factual mistakes. With 48 GB, `gemma4:31b` is the better default. `qwen3.8:27b` (19 GB) is an alternative that also reads images. If you switch, use the same name in steps 4 and 8.

## 3. Get wbp

```bash
cd ~
git clone https://github.com/farithjhg/whiteboard-pipeline.git
cd whiteboard-pipeline
npm install
npm link                    # puts "wbp" on your PATH
npm test                    # all tests should pass
```

The render commands in steps 7 and 8 use `~/whiteboard-pipeline/local/render.py`. If you cloned somewhere else, such as an external drive, use that folder instead. `npm link` points `wbp` at whichever folder you ran it in, so `git pull` there updates both.

## 4. Make a channel folder

```bash
mkdir ~/my-channel && cd ~/my-channel
wbp init
cp .env.example .env
open -e wbp.config.json
```

Make `wbp.config.json` look like this. Change the queries, audience and voice to fit your niche:

```json
{
  "niche": {
    "queries": ["how does the body survive", "survival science explained"],
    "oldWindow": { "from": "2018-01-01", "to": "2020-12-31" },
    "minViews": 1000000,
    "maxSourceSeconds": 600
  },
  "script": {
    "ollamaModel": "gemma4:31b",
    "targetMinutes": 4,
    "audience": "curious adults with no background in the topic",
    "channelVoice": "calm, curious, precise; plain words; no hype"
  },
  "render": { "python": "~/wbp-local/bin/python", "voice": null },
  "youtube": {
    "privacyStatus": "private",
    "schedule": { "enabled": false, "timesUtc": ["15:00"], "minDaysFromNow": 1 },
    "defaultTags": []
  },
  "review": { "required": true }
}
```

- `ollamaModel`: the model `wbp draft` asks for scripts.
- `render.python` and `render.voice`: the Python from step 6 and a voice from step 2, used by `wbp render` and `wbp ui`.
- An older config with `"provider": "claude"`, `"engine": "golpo"` or a `"golpo"` section still loads, with a warning: those services were removed.

## 5. Set up YouTube (free)

Open `.env` (`open -e .env`). For YouTube, follow step 3 of the main README's *Setup*: an API key for research and a Desktop-app OAuth client for uploads. Then run this once:

```bash
wbp auth-youtube
```

## 6. Install the drawing and animation tools

Create one Python environment for `local/render.py` and its two libraries:

```bash
uv venv ~/wbp-local -p 3.12
source ~/wbp-local/bin/activate
uv pip install mflux whiteboard-animator
```

Run `source ~/wbp-local/bin/activate` again in every new Terminal window before you use `local/render.py`.

Download the Z-Image Turbo weights and make one test drawing. The first run downloads about 10 GB, a few minutes on a fast connection. The weights are cached in `~/.cache/huggingface`, so later runs start at once:

```bash
cd ~/my-channel
mflux-generate-z-image-turbo \
  --prompt "A stick figure shivering in the snow next to a thermometer. Hand-drawn whiteboard sketch. Black marker line art on a pure white background, thick clean outlines, no shading, no text." \
  --width 1280 --height 720 --steps 9 --seed 42 -q 8 \
  --output test.png
open test.png
```

Animate that picture:

```bash
whiteboard-animate test.png --duration 8 -o test.mp4 && open test.mp4
```

You should see the stick figure draw itself stroke by stroke. If the background came out gray or textured, the animator treats it as ink. `local/render.py` checks for this and redraws.

If pip tries to compile OpenCV, run `uv pip install --only-binary=opencv-python-headless whiteboard-animator`.

## 7. Smoke test: one short video end to end

Make a 1-minute script first, so problems show up fast. In `wbp.config.json`, set `"targetMinutes": 1` for now. Then:

```bash
cd ~/my-channel
wbp research
wbp ideas
wbp draft --top 1           # gemma4:31b writes output/<id>/script.md
wbp review                  # shows the id and the file
```

Open `output/<id>/script.md`. Read it, fix it, check every claim and tick it `- [x]`, or delete the claim along with its sentence. Local models get facts wrong, so check carefully. Then:

```bash
wbp approve <id>
source ~/wbp-local/bin/activate
caffeinate -i python ~/whiteboard-pipeline/local/render.py output/<id> --voice Hugh
open output/<id>/local/video.mp4
```

`caffeinate -i` stops the Mac from sleeping during the render. If the video looks right, set `targetMinutes` back to 4.

## 8. Daily use

```bash
cd ~/my-channel
wbp research                 # find topics
wbp draft --top 3            # three scripts, free, on the Mac
# edit and tick each output/<id>/script.md
wbp approve <id>
source ~/wbp-local/bin/activate
caffeinate -i python ~/whiteboard-pipeline/local/render.py output/<id> --voice Hugh
open output/<id>/local/video.mp4       # watch all of it
wbp attach <id>              # takes output/<id>/local/video.mp4
wbp upload                   # private by default
```

What `local/render.py` does, and what it leaves in `output/<id>/local/`:

1. It splits the approved narration into scenes of about 30 words (about 12 seconds) on sentence boundaries. The words you approved are spoken exactly as written, and the model never rewrites them.
2. The **storyboard writer** (`gemma4:31b`) reads the whole narration, settles who appears in more than one scene and what they wear, and then writes for each scene its `"idea"` (what the viewer must understand) and its `"drawing"` (the picture that shows it). These go into `scenes.json`. The art director gets the idea and the first description too, so a rewrite keeps what the scene is about.
3. Phonon reads each scene into `scene_NN.wav`.
4. Z-Image Turbo draws `scene_NN.png` in black marker on white.
5. A drawing that is only badly placed is put right by code, without drawing it again: too big for the page (made smaller), an off-white page (whitened), people cut off by the bottom edge (ended in a loose brush edge). Then every drawing is checked twice: a pixel test for a white background, then `gemma4:31b` looks at it and answers whether it is flat line art (no photo-like objects), whether a viewer would recognize the scene's main subject, whether it shows some other subject instead (it says what the drawing looks like), and whether it has stray text. Small missing details don't fail a drawing. A failed drawing is redrawn with a new seed, up to 3 times. When all 3 fail, the **art director** (`gemma4:31b` again) reads what the checker said, rewrites that scene's `"drawing"` in `scenes.json` and the scene gets 3 more tries; it does this up to 2 times (`--rewrites`). If none passes, the best try is kept, with what the check said about that one. Scenes that never pass are listed at the end; in `wbp ui`, **Accept it** keeps such a drawing as it is and **Other tries** puts another one in its place (the last 8 are kept as `scene_NN.try<seed>.png`), and nothing is drawn again. If no try of a scene even passes the pixel test (gray, textured or photo-like every time), the render stops before animating and names the scene: rewrite its `"drawing"` in `scenes.json` and run again. Voices and the other drawings are kept.

   People keep their age from scene to scene. The writers say who each person is and how old ("a man of about 40"), the storyboard's list of people is kept in `scenes.json` (`"people"`) for later rewrites, an adult without an age gets one in the prompt, and the check fails an adult drawn as a child. A scene whose narration or drawing speaks of somebody young is left as it is. A motif called `people` says how the channel's people look; it is not an object.

   People are drawn from head to shoes. The image model only draws what it is told of: "a man in a blue shirt" ended at the waist. So the writers name the trousers or skirt and the shoes too, and where a description names only a shirt, blouse, jacket or dress, the prompt adds them. Close-ups and descriptions you wrote yourself are left as they are.

   You can stop a render at any moment and run it again. Each file is made under another name (`scene_NN.drawing.png`, `scene_NN.part.wav`, `video.part.mp4`) and takes its own only when it is finished, so what was done is kept, a drawing nobody accepted yet is drawn again, and `video.mp4` is never a video without its sound level or subtitles: until the new one is ready, the one from before stays. A scene whose **Improve** was stopped gets its new drawing in the next render, and if no try is usable it goes back to the drawing it had.
6. whiteboard-animator draws each picture while its narration plays and joins the scenes into `video.mp4`.
7. It writes `video.srt`, subtitles made from the approved words (not a transcription), timed by each scene's recording: a cut between sentences falls on the voice's real pause. `wbp attach` keeps it with the video and `wbp upload` sends it to YouTube as a subtitle track in the narration's language: viewers can turn it on and off, and YouTube can translate it. That needs the sign-in to allow captions: if you ran `wbp auth-youtube` before subtitles existed, run it once more. Without that permission the video still goes up, and the log says so; then add the file in Studio: *Subtitles → Add language → Upload file → With timing*.

   By default the render also writes the subtitles into the picture, in a white band under each drawing (the drawing is made 16% smaller to leave room). Set `render.subtitles` to `"track"` for the .srt only. Viewers who turn on YouTube's subtitles too will see them twice; leave the track out in YouTube Studio if that bothers you.

   For Shorts, Reels or TikTok, which often play muted and have no subtitle track, burn them into a copy: `~/wbp-local/bin/python local/burn_subtitles.py output/<id>/local/video.mp4` writes `video.subs.mp4` next to it (white text on a dark box, bottom centre; `--font-size` to change it). It takes a few seconds.

**Fixing one scene:** the easy way is **Improve** under the scene on the job page in `wbp ui`. Say what is wrong in your words ("the wave should be seen from the side, in a cut of the sea floor"), or leave it empty and the art director works from the checker's verdict. It rewrites that scene's `"drawing"`, draws it again with the same checks and animates the video again; the old picture stays as `scene_NN.before.png`. It takes 2 to 3 minutes. The button then reads "Improve again (n)". By hand: `python local/render.py output/<id> --improve 2 --note "…"` (repeat `--improve` for more scenes).

**Writing a scene's prompt yourself:** open **Prompt** under the scene. It shows the words the image model gets (the characters' looks and the style are added on their own). Change them and press **Save and draw** to draw only that scene now, or **Save** for the next render. Your words are drawn as written: the art director does not rewrite them, and if no try is usable the old picture stays. **Improve** hands the scene back to the art director.

Or do it yourself: open `scenes.json`, rewrite that scene's `"drawing"`, delete its `scene_NN.png`, then run the same command again. Finished voice and drawings are reused, so only that scene is redrawn. If you change the narration in `script.md`, only the scenes whose words changed get a new voice and drawing.

Useful options (`python local/render.py --help` lists them all):

| Option | Default | Use |
|---|---|---|
| `--voice Hugh` | the model's own voice | any name from `ollama show phonon` |
| `--scene-words 30` | 30 | lower means more, shorter scenes |
| `--tries 3` | 3 | drawings per scene; if none passes every check, the last one that passed the pixel test is kept |
| `--rewrites 2` | 2 | times the art director rewrites a scene whose drawings all failed, each followed by `--tries` more drawings; 0 turns it off |
| `--improve 4 --note "…"` | none | redraw scene 4 after the art director rewrites it, guided by your note; repeatable |
| `--quantize 4` | 8 | less memory, a bit rougher drawings |
| `--image-model-path filipstrand/Z-Image-Turbo-mflux-4bit` | none | a pre-quantized 4-bit download, smaller than the full weights |
| `--no-vision-check` | off | skip the model's check (faster, more bad drawings) |
| `--model gemma4:12b` | `gemma4:31b` | a faster model for prompts and checks |

**How long a 4-minute video takes:** about 18–20 scenes. Published mflux timings for Z-Image Turbo on M4 Pro-class Macs range from about 20 seconds to over a minute per 1024 px image, and the M5 Pro should be at least as fast. Count on **roughly 15 to 45 minutes**, depending on redraws. This is an estimate from those figures; the script prints the real time when it finishes.

**Cron:** `wbp run` drafts (with `--draft N`) and uploads, but doesn't render: it says how many approved scripts are waiting. `wbp render` prints the exact command for each. Render by hand or from `wbp ui`, because you need to watch each video before you attach it.

### The same steps in the browser: `wbp ui`

```bash
cd ~/my-channel
wbp ui                       # opens http://127.0.0.1:4777 (Ctrl+C stops it)
```

The **Board** shows every video as a note in its stage column, with a button for the next step. A script under review opens in an editor with its claims as checkboxes. Ticking one ticks it in `script.md`, and **Approve script** stays greyed out until every claim is ticked. An approved script has **Render video**, which runs `local/render.py` with its log streaming live. Afterwards the page shows the video and every scene with its check result. You click **Use this video** after watching it, then **Upload to YouTube**, which asks you to confirm first.

**Fix until it passes: the director.** On an approved video's page, **Fix until it passes** (or `wbp produce <id> [--rounds N]`) renders if there is no video yet, then runs the final check, and sends what failed back to the agent that made it:

- a scene whose voice the listener heard wrong (a word skipped, changed or added) is spoken again from new seeds, with two more takes each time to choose from;
- a scene whose drawing was flagged (a character drawn twice or not as cast, a drawing that never passed its check) goes to the art director with the reviewer's words as its note, and is drawn again.

Then it checks again, up to 3 rounds. After the first round it looks again only at the characters of the scenes it redrew (looking at one takes the vision model half a minute or more); voices are always heard in full. It stops when the check passes, when only you can fix what is left (loudness, things marked "listen" or "look"), or after its rounds, and says which. A round with a few scenes takes 5 to 15 minutes. It never uses or uploads the video: you still watch it.

**Models at work.** The **Models** button at the top right opens a side panel with every step an agent asks a model, live: who (art director, narrator, listener, character checker, proofreader, assistant…), which model, on what scene, and for how long, plus what Ollama holds in memory and how big it is. A run of the same agent is one row ("listener ×23"). The scripts print these steps only for `wbp ui` (it sets `WBP_ACTIVITY=1`); in a terminal nothing changes.

**Changing an approved script.** On an approved video's page, **Edit the script** opens it again. Saving runs the same checks as approving (every claim ticked, the opening, the beats' facts), then the proofreader. Render again to hear and see the change: only scenes whose words changed are narrated and drawn again.

The **Assistant** is `gemma4:31b` with read access to your jobs, scripts, scene checks and logs. Ask it things like "Which claims need a source?" or "Why did scene 2 fail?". It can't run anything itself. It offers the next step as a button, and nothing happens until you click it. Each answer takes about 30–60 seconds.

For the page, set the voice and the Python in `wbp.config.json` rather than on the command line:

```json
"render": { "voice": "Hugh", "python": "~/wbp-local/bin/python", "extraArgs": [] }
```

`extraArgs` takes any other `render.py` option, such as `["--quantize", "4"]`. The page listens only on 127.0.0.1 and refuses requests from other websites. It runs one render at a time and keeps the Mac awake while it runs.

### A voice in another language (or your own voice)

Phonon's commercial-use voice speaks only English: `phonon:40m-es` and the other language tags are CC BY-NC. For any other language, `local/render.py --tts clone` narrates in the voice of a short recording, through `mlx-audio`, with one of two models, both Apache 2.0:

- **VoxCPM2** (`"engine": "voxcpm2"`, the default) continues the recording, so it keeps more of the speaker's accent and rhythm. Use this one for a regional accent.
- **Qwen3-TTS 1.7B** (`"engine": "qwen3"`) copies the voice's sound, but the accent drifts towards a neutral one.

Record your own voice, or someone else's with their clear permission.

Both run in bf16, the full-precision weights. The 8-bit ports used before lose some of the voice, and with 48 GB there is room for bf16.

Install it in its own Python, so it can't clash with mflux:

```bash
uv venv ~/wbp-tts -p 3.12
source ~/wbp-tts/bin/activate
uv pip install -U mlx-audio mlx-whisper soundfile
```

`-U` also updates an existing `~/wbp-tts`. The cleaner and VoxCPM2's Hi-Fi mode below were checked against mlx-audio 0.6.13; an older one renders without cleaning and says so.

The easy way is the **Voice** page in `wbp ui`. Record there, or upload a phone recording. It keeps 6 to 25 seconds that end on a full sentence (14 for Qwen3), takes the room noise out with MossFormer2 (Apache 2.0, part of mlx-audio), and writes the words down for you to correct. If Whisper heard only a few words of a long recording (it happens with very punctuated text), it listens again without hints, so the reference is not cut to one second: a reference that short loses the accent. It then plays a test sentence, and **Use for narration** saves the settings below. A recording that is already clean, or that sounds less like the person once cleaned, can skip the cleaner: set `"clean": false` in `render.clone` and upload it again.

By hand: record 20 to 25 seconds of the voice reading a paragraph, in a quiet room with no music. A Mac mini has no microphone, so plug one in, or record on a phone and AirDrop it. `voice_prep.py` keeps whole sentences, cleans them and prints what they say; save those words next to it:

```bash
cd ~/my-channel && mkdir -p voice
~/wbp-tts/bin/python ~/whiteboard-pipeline/local/voice_prep.py ~/Downloads/recording.m4a voice/mi_voz_ref.wav --lang es --max-seconds 25
open -e voice/mi_voz_ref.txt      # paste the "text" it printed, and correct it to the exact words
```

Then tell `wbp.config.json` to use it, and set the script language:

```json
"script": { "language": "Spanish", ... },
"render": { "clone": { "refAudio": "voice/mi_voz_ref.wav", "refText": "voice/mi_voz_ref.txt", "lang": "es", "engine": "voxcpm2", "takes": 2 } }
```

`wbp ui` picks that up. By hand it's `python local/render.py output/<id> --tts clone --tts-engine voxcpm2 --tts-takes 2 --ref-audio voice/mi_voz_ref.wav --ref-text voice/mi_voz_ref.txt --lang es`.

The first run downloads the voice model (the bf16 weights are about twice the size of the old 8-bit ones) and Whisper (about 1.6 GB). How VoxCPM2 is used:

- **Hi-Fi mode** (`"mode": "hifi"`, the default): the recording is both continued, with its words, and given as the voice to clone. VoxCPM2's authors say this keeps the voice closest. `"mode": "continue"` only continues it, as before.
- **Steps** (`"steps"`, 4 to 30, default 16; VoxCPM2's own default is 10): more steps give more detail and take longer.
- **48 kHz:** VoxCPM2's narration is written at 48 kHz, not cut down to 24. Every scene of the video is joined at 48 kHz, so it can sit next to Phonon or your own recording.

`local/tts_clone.py` checks every clip with Whisper:

- **`takes`:** with `"takes": 2`, a scene is spoken up to twice, and the take whose words Whisper hears best is kept. That catches a mangled name.
- **Repeated reference:** Qwen3-TTS often says the recording's last words again before the new text. That part is cut.
- **Exclamations:** `¡…!` is spoken as a plain sentence, because both models shout it.
- **Volume:** every scene is levelled to -23 LUFS.

On an M5 Pro, VoxCPM2 8-bit at 10 steps narrated a 12-second scene in about 5 seconds. bf16 at 16 steps is slower; it has not been timed yet.

**Compare settings by ear.** `local/voice_ab.py` says the same sentence with the same seed in eight settings, each adding one change: the old Qwen3 and VoxCPM2 8-bit, then bf16, Hi-Fi, the cleaned 25 s reference, 16 steps at 48 kHz (the new default), the new default without the polish, and Qwen3 bf16. Run it from the channel folder on the recording as it arrived:

```bash
~/wbp-tts/bin/python ~/whiteboard-pipeline/local/voice_ab.py voice/originales/maria.m4a --lang es
open voice/ab-maria/index.html
```

`--only 1,6,7` runs some of them, and `--text "..."` says another sentence. Listen with headphones for the voice (does it sound like the person?), the accent, and noise or a robotic edge. To keep an older setting, put it in `render.clone`, for example `"model": "mlx-community/VoxCPM2-8bit", "mode": "continue", "steps": 10`.

**Opening with the song.** A script about a song can start with its first lines, recited, not sung. Fill in the `## Opening` section (research's "untold" mode adds it with the song's name):

```
## Opening
Song: Una hoja en blanco
Composer: Wilfran Castillo
> first line, exactly as sung
> second line
```

The first scene recites the lines, then says the song and its composer while they are written on the board by hand. Approve and `render.py` refuse more than 2 lines or 30 words, and an opening with no composer. A short, credited quote is how you comment on a song. Singing it, or quoting more, performs the composition, and YouTube can match that and hand the video's money to the publisher. Leave the `>` lines empty for no opening.

**The agents, made this channel's.** The proofreader and the final check are the same for every channel. An `agents` section in `wbp.config.json` (or `channel.json`) tells them how this one speaks:

```json
"agents": {
  "language": "es",
  "proofread": {
    "guide": "Costeño Spanish from the Colombian Caribbean, told like a story between friends.",
    "keep": ["ajá", "compa'e", "pa' que"],
    "terms": ["Valledupar", "Rafael Escalona", "Diomedes Díaz"]
  },
  "check": { "loudness": -14, "ignore": ["vallenato"], "vision": true }
}
```

`guide` says what to keep and what to fix, in plain words. `keep` is slang and regional speech that is deliberate and never "corrected". `terms` are names spelled exactly so. `check.loudness` is the target for the finished video in LUFS (YouTube plays at -14). `check.ignore` lists words Whisper mishears, so the check doesn't flag them. `language` defaults to the cloned voice's language, then the channel's.

**Proofread, then check.** Before approving, `wbp proofread <id>` (or "Proofread the script" on the job page) lists spelling and accent mistakes and the names the voice would say wrong; `--apply` corrects the script and adds the names to `voice/pronunciation.json`. After rendering, `wbp check <id>` (or "Check the video") hears every scene back and compares it with the script, measures loudness, and looks at each recurring character again. It takes a few minutes and writes `local/review.json`. A word it flags: fix the script or the pronunciation list, delete that scene's `scene_NN.wav`, render again.

**Pace.** Each drawing is traced over 55% of its scene, at most 4 s (`--draw-fraction`, `--draw-max`), then stays on screen while the narration goes on. For more pictures, set `render.sceneWords` lower: 15 changes the picture about every 5 s, against 12 s at the default 30. Changing it on a rendered video does not narrate again: each new, shorter scene is cut out of the old recording at the pause between sentences. Only a scene that straddles two old scenes is spoken again.

**Colour drawings.** Set `"render": {"look": "color"}` for an expressive editorial-marker look: black ink outlines filled with flat marker colour from a warm palette, like the AI whiteboard services. The animator traces the outlines and then brushes the colour in. The drawing descriptions then name each object's colour, and the drawing check accepts colour fills. List recurring objects in `render.motifs` so the image model draws them right. Without it, Z-Image draws a Mexican sombrero and a piano accordion:

```json
"motifs": [
  "sombrero vueltiao: the Colombian woven hat, cream colored, with thin black zigzag stripe bands; never a Mexican sombrero",
  "vallenato accordion: a small diatonic button accordion with round pearl buttons on both ends; never piano keys"
]
```

**Characters, moments, lived-in details.** Before the drawings, gemma4 writes a cast: the people who come back in several scenes, each described once like an ordinary person (age, build, skin, hair, a mark or two, one slightly worn outfit; never "handsome"). Each scene lists who is in it, and the image model gets that description right after the person's name, so the same face and clothes come back and each person keeps their role. The drawings call them by that name alone: a second description written next to it ("the neighbour, a man of 50 in a green vest") drew somebody else, or one person twice, so the writers are told not to add one and `by_name` takes out any that is left. Descriptions you wrote yourself are not touched. Drawings show a moment in the middle of an action rather than a pose, with one or two small lived-in details of `render.setting` (for example `"the Colombian Caribbean coast (Valledupar, La Guajira, Barranquilla)"`). Any `render.motifs` object mentioned in a drawing is spelled out the same way.

On the video page, **Characters** shows the cast: change a description and the scenes that person is in are drawn again on the next render. **New characters and drawings** writes a new cast and new descriptions for every scene and redraws them, keeping the narration (`render.py --redraw-prompts`).

**Steady voice, names and numbers, polish.** On the Voice page:

- **Seeds.** Each test shows its seed. A video is narrated from the seed of its voice's last test, so it sounds like what you heard, and remembers it (`voice_take` in its `scenes.json`): a scene said again later sounds like the rest, whatever you tested since. "Keep this take" saves the seed in `render.clone.seed`, which comes first for new videos in the channel's voice. The same seed gives identical audio. "Try a new seed" hears another take. Until then a voice stays on the take you heard last, also when you change the test sentence: the sentences you did not touch sound exactly the same, and only the changed ones are said anew. A different sentence still has its own intonation (a question goes up), with any seed.
- **Delivery hint** (VoxCPM2 only, `render.clone.style`): sent as `(hint)text`. With the same seed, the hints tried made the narration about 23% faster (3.0 to 3.65 words a second) with the words still right. Leave it empty to sound like your recording.
- **Names.** "How to say names" writes `voice/pronunciation.json` (Wilfran → Uílfran). Spanish numbers, dates, percentages and common abbreviations are read out in words on their own ("1997" → "mil novecientos noventa y siete", "1 canción" → "una canción").

Every clip is also polished before levelling: high-pass at 75 Hz, a little less 300 Hz boxiness, a light de-esser at about 6 kHz, gentle compression, and a peak limit. If it dulls the voice, untick **Polish every clip** on the Voice page (`"master": false`, `render.py --no-tts-master`): clips are then only levelled.

**Your own files.** On an approved video's page in `wbp ui` you can add three things. Render again afterwards to use them:

- **Opening recording:** the verse sung or spoken by you, in place of the cloned voice. It is levelled to match the narration.
- **Background music:** played softly under the whole video, dipping while the voice speaks (`render.py --music-volume`, default 0.25). Use only music you may monetize: your own, or the YouTube Audio Library. Give it a licence in the box under it, or the upload is held back. For a story with a cue sheet (`wbp sound`, README "Sound"), it plays only where the cue sheet picks it as the bed.
- **Clip music:** upload audio you have the rights to (YouTube Audio Library, your own recording, a licensed track), set a start and end by ear ("Set from player", "Play the cut"), and send the piece to the background music or under one scene. A scene clip starts with its scene, is cut with a short fade when the scene ends, and dips under the voice; its volume is set per clip. Clips live in `local/clips/` and are named in `scenes.json`, so they follow their scene through re-renders. There is no YouTube downloader: taking audio from other people's videos breaks YouTube's terms and draws Content ID claims.
- **Replace image:** a picture of your own for one scene, set on a white 1280x720 board. Line drawings animate best; a photo is "drawn" all at once. "Draw it instead" brings back the generated drawing.

**A voice that sounds synthetic usually comes from the reference, not the model.** A clip made by another AI voice gives you an AI voice. A real person's recording sounds far more natural. The reference also sets the mood. Read it with the energy you want, but don't shout: the copy comes out louder than the original.

## Measuring a change to the drawings

Two or three pictures cannot tell whether a new prompt is better. `local/bench.py` draws 16 invented scenes (`local/bench_scenes.json`: people arguing, a crowd clapping, a child with an adult, a scene with nobody, in both looks), always from the same seeds, and counts how many come out right: a white page with nothing cut, the right number of people, adults and children as asked, everybody from head to feet, the objects asked for and no writing. They belong to no channel, and no video is read or changed.

```bash
source ~/wbp-local/bin/activate
python local/bench.py run before          # before the change
python local/bench.py run after           # after it
python local/bench.py compare before after
```

`--code FOLDER` measures another copy of `local/`, such as an older version. A run is 32 pictures. What was drawn and judged is kept in `~/.wbp/bench`, so a stopped run goes on where it was and a scene whose prompt did not change is not drawn again. While a video renders the bench stops, or waits with `--wait`. `compare` also makes one image with every picture side by side: look at it, because the judge (`gemma4:31b`) can be wrong. Checked by eye on 12 pictures, it was right on the number of people and the feet in all 12 and on the ages in 10. A difference of one or two pictures can be chance; `--seeds 21,22,23,24` gives a firmer answer.

## 9. When something goes wrong

| Message or symptom | Fix |
|---|---|
| `Could not reach Ollama at http://localhost:11434` | Open the Ollama app (menu-bar icon). |
| `Ollama answered 404 … Run: ollama pull gemma4:31b` | Pull that model, or fix `ollamaModel` / `--model`. |
| `this model requires MLX support` | Phonon only runs on Apple Silicon. Check that you aren't running Terminal under Rosetta: `uname -m` must print `arm64`. |
| `hit the context limit` while drafting | Raise `"ollamaNumCtx": 32768` under `script`. |
| `mflux is not installed in this Python` | Run `source ~/wbp-local/bin/activate` first. |
| Mac slows down and swaps during drawing | Use `--quantize 4`, or quit other apps. Check memory with `ollama ps` and Activity Monitor. |
| Drawings keep failing the check | Press **Improve** on the scene with a note of what it should show, or rewrite the `"drawing"` in `scenes.json` with simpler objects. Line art with a few objects animates best. |
| `Subtitles 403 … run "wbp auth-youtube" again` | The sign-in predates subtitles. Run `wbp auth-youtube`; the next upload sends them. For a video already up, add `video.srt` in Studio. |
| A cloned voice comes out with another accent | The reference is too short or not the person's own voice. Record again on the Voice page and check it keeps 6 to 14 s. |
| Drawing runs ahead of or behind the voice | whiteboard-animator estimates timing from the length of each scene. Shorter scenes (`--scene-words 20`) keep picture and voice closer. |
| `wbp approve` refuses | A claim is still unticked. That is the review gate working. |

## 10. Licenses and YouTube

- **Free to use commercially:** Ollama, `gemma4`, the default `phonon` tag, whiteboard-animator and mflux. Run `ollama show phonon --license` once to confirm.
- **Z-Image Turbo:** its model card on Hugging Face (Tongyi-MAI/Z-Image-Turbo) lists Apache 2.0. Some write-ups say to double-check, so read the card before you monetize.
- **Avoid for a monetized channel:** FLUX.2 klein **9B** and `phonon:40m-*` are non-commercial. FLUX.2 klein **4B** is Apache 2.0 and is a fine alternative drawer (`mflux-generate-flux2 --model flux2-klein-4b`), but `local/render.py` uses Z-Image.
- **YouTube:** the review gate matters more with a local model, not less. The *inauthentic content* policy refuses monetization for mass-produced, repetitive video. Keep `review.required` on, watch every video, and give each one its own angle.
