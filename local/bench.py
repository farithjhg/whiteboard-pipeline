#!/usr/bin/env python3
"""A fixed test of how scenes come out, to measure a change to the prompts, the
style or the image model before it reaches a real video.

    python local/bench.py run now               # draw and judge every scene
    python local/bench.py run before --code DIR # the same with another copy of local/
    python local/bench.py compare before now

The scenes (bench_scenes.json) are invented and belong to no video; nothing
here reads or writes a channel. Every run draws the same descriptions from
the same seeds, so two runs differ only by what was changed. One question per
picture is answered by gemma4 without knowing what was asked for; the
counting and comparing is done by code. Pictures and answers are kept in
~/.wbp/bench by what they were made from: a run that is stopped goes on where
it was, and a change that leaves a scene's prompt alone does not draw it again.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.util
import json
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCENES = HERE / "bench_scenes.json"
STORE = Path.home() / ".wbp" / "bench"
SIZE, STEPS, QUANTIZE = (1280, 720), 9, 8  # render.py's own
SEEDS = [21, 22]

CHECKS = {
    "page": "white page, nothing cut",
    "count": "right number of people",
    "ages": "adults and children as asked",
    "whole": "everybody from head to feet",
    "things": "the objects asked for",
    "no_text": "no writing",
}

# Checked against 12 pictures counted by eye: people 12/12, feet 12/12, ages
# 10/12 (it takes a tiny figure up on a tower for a child). Letting gemma4
# think first gave the same answers in four times as long.
JUDGE = {
    "type": "object", "required": ["people", "things", "writing"],
    "properties": {
        "people": {"type": "array", "items": {"type": "object", "required": ["where", "looks", "feet_drawn"], "properties": {
            "where": {"type": "string"},
            "looks": {"type": "string", "enum": ["adult", "old person", "teenager", "child"]},
            "feet_drawn": {"type": "boolean"}}}},
        "things": {"type": "array", "items": {"type": "object", "required": ["name", "in_image"], "properties": {
            "name": {"type": "string"}, "in_image": {"type": "boolean"}}}},
        "writing": {"type": "boolean"},
    },
}


def question(scene: dict) -> str:
    """Says nothing of how many people or what ages were asked for."""
    return (
        "Look at this drawing and answer only from what you see.\n"
        "people: one entry for every person in it, from left to right, also small, far away or half hidden ones. Empty "
        "if there is nobody. where: their place and clothes, in a few words. looks: adult, old person, teenager or "
        "child, judged by the face and the size of the head against the body. feet_drawn: are this person's feet or "
        "shoes in the drawing? False when the figure ends at the chest, the waist or the knees.\n"
        "things: one entry for each of these, by the same name. in_image: is it in the drawing? "
        + "; ".join(scene["things"]) + "\n"
        "writing: are there any letters, words or numbers?"
    )


def score(scene: dict, page: bool, seen: dict) -> dict:
    people = seen.get("people") or []
    young = sum(p.get("looks") in ("child", "teenager") for p in people)
    there = {str(t.get("name", "")).strip().lower() for t in seen.get("things") or [] if t.get("in_image")}
    return {
        "page": page,
        "count": len(people) == scene["people"],
        "ages": young == scene["children"],
        "whole": all(p.get("feet_drawn") for p in people),
        "things": all(t.lower() in there for t in scene["things"]),
        "no_text": not seen.get("writing"),
    }


def digest(*parts) -> str:
    h = hashlib.sha256()
    for p in parts:
        h.update(p if isinstance(p, bytes) else str(p).encode())
        h.update(b"\0")
    return h.hexdigest()[:20]


def load_render(code: Path):
    """render.py from another copy of local/, to measure an older version."""
    sys.path.insert(0, str(code))
    spec = importlib.util.spec_from_file_location("bench_render", code / "render.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def rendering() -> bool:
    """A video being rendered on this Mac: it goes first."""
    r = subprocess.run(["pgrep", "-f", r"local/render\.py /"], capture_output=True, text=True)
    return bool(r.stdout.strip())


def give_way(busy=rendering, wait: float = 0) -> None:
    """Stops while a video renders, or with `wait` looks again every so many seconds."""
    if wait and busy():
        print("  a video is rendering: waiting for it to end", flush=True)
        while busy():
            time.sleep(wait)
    if busy():
        raise SystemExit("A video is rendering: the bench stops so it does not slow it down. Run the same command "
                         "again afterwards, or with --wait; what is done is kept.")


def run(render, name: str, bench: dict, seeds: list[int], store: Path, url: str, model: str, only: list[str] | None = None,
        drawer=None, ollama=None, busy=rendering, wait: float = 0) -> dict:
    pictures, answers = store / "pictures", store / "answers"
    pictures.mkdir(parents=True, exist_ok=True)
    answers.mkdir(exist_ok=True)
    scenes = [s for s in bench["scenes"] if not only or s["id"] in only]
    jobs = []
    for s in scenes:
        ch = bench["channels"][s["channel"]]
        prompt = render.scene_prompt({"narration": "", "cast": [], "drawing": s["drawing"]}, [], render.LOOKS[ch["look"]], ch["motifs"])
        for seed in seeds:
            jobs.append((s, seed, prompt, pictures / f"{digest(prompt, seed, *SIZE, STEPS, QUANTIZE)}.png"))
    give_way(busy, wait)
    ol = ollama or render.Ollama(url)
    todo = [j for j in jobs if not j[3].exists()]
    print(f"{len(jobs)} pictures of {len(scenes)} scenes; {len(jobs) - len(todo)} already drawn")
    if todo:
        ol.unload(model)
        draw = None  # loaded at the first picture
        for i, (s, seed, prompt, png) in enumerate(todo, 1):
            if wait and busy():
                draw = None  # its memory is for the render
                give_way(busy, wait)
                ol.unload(model)
            give_way(busy)
            draw = draw or drawer or render.Drawer(QUANTIZE, None, STEPS, *SIZE)
            t = time.time()
            part = png.with_name(f"{png.stem}.part.png")
            draw.draw(prompt, seed, part)
            part.replace(png)
            print(f"  drawn {i}/{len(todo)}: {s['id']} {seed} ({time.time() - t:.0f} s)", flush=True)
        del draw
    results = []
    for i, (s, seed, prompt, png) in enumerate(jobs, 1):
        # The page is judged as in a render: after tidy_drawing, on a copy.
        tidied = store / "tidied.png"
        tidied.write_bytes(png.read_bytes())
        if hasattr(render, "tidy_drawing"):
            render.tidy_drawing(tidied)
        page, why = render.pixel_check(tidied)
        q = question(s)
        saved = answers / f"{digest(png.read_bytes(), q, json.dumps(JUDGE), model)}.json"
        if saved.exists():
            seen = json.loads(saved.read_text())
        else:
            give_way(busy, wait)
            img = base64.b64encode(png.read_bytes()).decode()
            seen = ol.chat_json(model, [{"role": "user", "content": q, "images": [img]}], JUDGE,
                                agent="bench judge", what=f"{s['id']} {seed}", think=False)
            saved.write_text(json.dumps(seen, ensure_ascii=False))
        checks = score(s, page, seen)
        results.append({"scene": s["id"], "seed": seed, "picture": png.name, "prompt": prompt, "page": why,
                        "seen": seen, "checks": checks, "good": all(checks.values())})
        bad = [k for k, ok in checks.items() if not ok]
        print(f"  {i}/{len(jobs)} {s['id']} {seed}: {'good' if not bad else 'bad: ' + ', '.join(bad)}", flush=True)
    (store / "tidied.png").unlink(missing_ok=True)
    out = {"name": name, "at": time.strftime("%Y-%m-%d %H:%M"), "model": model, "results": results}
    runs = store / "runs"
    runs.mkdir(exist_ok=True)
    (runs / f"{name}.json").write_text(json.dumps(out, indent=2, ensure_ascii=False))
    return out


def rate(results: list[dict], key: str) -> str:
    n = sum(r["good"] if key == "good" else r["checks"][key] for r in results)
    return f"{n}/{len(results)}"


def table(a: dict, b: dict | None = None) -> str:
    """One run, or two on the pictures both have."""
    ra, rb = a["results"], (b or {}).get("results")
    if rb is not None:
        both = {(r["scene"], r["seed"]) for r in ra} & {(r["scene"], r["seed"]) for r in rb}
        ra, rb = ([r for r in x if (r["scene"], r["seed"]) in both] for x in (ra, rb))
        if not both:
            raise SystemExit("These two runs have no picture in common")
    head = f"{'':32}{a['name'][:14]:>15}" + (f"{b['name'][:14]:>15}" if b else "")
    lines = [head]
    for key, text in [("good", "GOOD (everything below)"), *CHECKS.items()]:
        lines.append(f"{text:32}{rate(ra, key):>15}" + (f"{rate(rb, key):>15}" if b else ""))
    if b:
        old = {(r["scene"], r["seed"]): r for r in ra}
        for label, was in (("Better", False), ("Worse", True)):
            hits = [f"{r['scene']} {r['seed']}" for r in rb
                    if old[(r["scene"], r["seed"])]["good"] is was and r["good"] is not was]
            lines.append(f"{label}: {', '.join(hits) or 'none'}")
        moved = abs(sum(r["good"] for r in ra) - sum(r["good"] for r in rb))
        if 0 < moved <= 2:
            lines.append("A difference of one or two pictures can be chance: run both with more --seeds before trusting it.")
    return "\n".join(lines)


def sheet(runs: list[dict], out: Path, store: Path) -> Path:
    """Every picture side by side, one column per run and seed, to look at."""
    from PIL import Image, ImageDraw

    w, h, top = 420, 236, 20
    seeds = sorted({r["seed"] for x in runs for r in x["results"]})
    ids = list(dict.fromkeys(r["scene"] for x in runs for r in x["results"]))
    page = Image.new("RGB", (len(runs) * len(seeds) * (w + 8), len(ids) * (h + top + 6)), "white")
    d = ImageDraw.Draw(page)
    for c, x in enumerate(runs):
        for r in x["results"]:
            left = (c * len(seeds) + seeds.index(r["seed"])) * (w + 8)
            y = ids.index(r["scene"]) * (h + top + 6)
            bad = [k for k, ok in r["checks"].items() if not ok]
            d.text((left + 4, y + 4), f"{x['name']} / {r['scene']} {r['seed']}: {'good' if not bad else ', '.join(bad)}",
                   fill="red" if bad else "darkgreen")
            with Image.open(store / "pictures" / r["picture"]) as im:
                page.paste(im.convert("RGB").resize((w, h)), (left, y + top))
    page.save(out)
    return out


def load_run(store: Path, name: str) -> dict:
    f = store / "runs" / f"{name}.json"
    if not f.exists():
        have = ", ".join(sorted(p.stem for p in (store / "runs").glob("*.json"))) or "none"
        raise SystemExit(f"There is no run called {name} (there are: {have})")
    return json.loads(f.read_text())


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="draw and judge the scenes, and keep the result under a name")
    r.add_argument("name")
    r.add_argument("--code", type=Path, default=HERE, help="a folder with another copy of render.py")
    r.add_argument("--seeds", default=",".join(map(str, SEEDS)), help="default %(default)s")
    r.add_argument("--scenes", default="", help="only these, by id, with commas")
    r.add_argument("--wait", action="store_true", help="while a video renders, wait for it instead of stopping")
    r.add_argument("--model", default="gemma4:31b")
    r.add_argument("--ollama", default="http://localhost:11434")
    c = sub.add_parser("compare", help="two runs next to each other")
    c.add_argument("before")
    c.add_argument("after")
    for p in (r, c):
        p.add_argument("--store", type=Path, default=STORE)
    a = ap.parse_args(argv)
    if a.cmd == "compare":
        x, y = load_run(a.store, a.before), load_run(a.store, a.after)
        print(table(x, y))
        print(f"Pictures: {sheet([x, y], a.store / f'{a.before}-{a.after}.png', a.store)}")
        return
    if not a.name.replace("-", "").replace("_", "").replace(".", "").isalnum() or a.name.startswith("."):
        raise SystemExit("A run's name has letters, numbers, dots and dashes only")
    bench = json.loads(SCENES.read_text())
    only = [s.strip() for s in a.scenes.split(",") if s.strip()]
    unknown = set(only) - {s["id"] for s in bench["scenes"]}
    if unknown:
        raise SystemExit(f"No scene called {', '.join(sorted(unknown))}")
    done = run(load_render(a.code.resolve()), a.name, bench, [int(s) for s in a.seeds.split(",")], a.store, a.ollama, a.model, only,
               wait=30 if a.wait else 0)
    print("\n" + table(done))
    print(f"Pictures: {sheet([done], a.store / f'{a.name}.png', a.store)}")


if __name__ == "__main__":
    main()
