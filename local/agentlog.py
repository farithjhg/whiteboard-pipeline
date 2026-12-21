"""What the models are doing, for the activity panel in wbp ui.

Each step a model takes prints one line when it starts and one when it ends:

    @@agent {"id": "4021-3", "agent": "art director", "model": "gemma4:31b",
             "what": "scene 10", "status": "start"}
    @@agent {"id": "4021-3", "status": "done", "ms": 8123}

The lines are printed only when WBP_ACTIVITY=1, which wbp ui sets for the
scripts it runs: it reads them out of the task's output and shows them. In a
terminal nothing changes. Use it as a context manager:

    with step("illustrator", "Z-Image Turbo", "scene 3, try 1") as s:
        draw()
        s.detail = "ok"
"""
from __future__ import annotations

import itertools
import json
import os
import time

PREFIX = "@@agent "
_ids = itertools.count(1)


def enabled() -> bool:
    return os.environ.get("WBP_ACTIVITY") == "1"


def emit(**event) -> None:
    if enabled():
        print(PREFIX + json.dumps(event, ensure_ascii=False), flush=True)


class step:
    def __init__(self, agent: str, model: str, what: str = ""):
        self.agent, self.model, self.what = agent, model, what
        self.detail = ""

    def __enter__(self) -> "step":
        self.id = f"{os.getpid()}-{next(_ids)}"
        self.t0 = time.time()
        emit(id=self.id, agent=self.agent, model=self.model, what=self.what[:160], status="start")
        return self

    def __exit__(self, kind, err, tb) -> bool:
        ms = int((time.time() - self.t0) * 1000)
        detail = str(err)[:200] if err and not isinstance(err, KeyboardInterrupt) else self.detail
        emit(id=self.id, status="error" if kind else "done", ms=ms, detail=str(detail)[:200])
        return False
