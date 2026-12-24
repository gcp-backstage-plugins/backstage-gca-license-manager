#!/usr/bin/env python3
"""Build the two README diagrams as .excalidraw files (light + dark).

Usage: python3 gen.py OUTDIR
Writes functional (the path of a license request) and architecture (what the
plugin is made of), each as NAME.excalidraw and NAME-dark.excalidraw. Layout as code: fixed coordinates, fixed seeds, so a
second run gives the same files.
"""

import json
import random
import sys

LIGHT = {"bg": "#ffffff", "ink": "#1e1e1e", "muted": "#6b737c", "claude": "#d97757", "stop": "#c92a2a"}
DARK = {"bg": "#0d1117", "ink": "#d0d7de", "muted": "#8b949e", "claude": "#d97757", "stop": "#ff8787"}
# light fill -> dark fill (same hue, low luminance)
FILLS = {
    "blue": ("#a5d8ff", "#1b3a57"),
    "green": ("#b2f2bb", "#1d4428"),
    "teal": ("#c3fae8", "#143f37"),
    "red": ("#ffc9c9", "#562525"),
    "violet": ("#d0bfff", "#35275c"),
    "yellow": ("#ffec99", "#4a3f12"),
    "claude": ("#f9d9cb", "#5c2f1f"),
    "gray": ("#e9ecef", "#262c33"),
    "none": ("transparent", "transparent"),
}
EXCALIFONT = 5
CHAR_W = 0.5  # average glyph width / font size, enough to size free text


class Scene:
    def __init__(self, dark):
        self.dark = dark
        self.pal = DARK if dark else LIGHT
        self.els = []
        self.n = 0
        self.rnd = random.Random(42)

    def _base(self, kind, x, y, w, h, **kw):
        self.n += 1
        el = {
            "id": f"{kind[:2]}{self.n}",
            "type": kind,
            "x": x,
            "y": y,
            "width": w,
            "height": h,
            "angle": 0,
            "strokeColor": self.pal["ink"],
            "backgroundColor": "transparent",
            "fillStyle": "solid",
            "strokeWidth": 2,
            "strokeStyle": "solid",
            "roughness": 1,
            "opacity": 100,
            "groupIds": [],
            "frameId": None,
            "roundness": None,
            "seed": self.rnd.randint(1, 2**31 - 1),
            "version": 1,
            "versionNonce": self.rnd.randint(1, 2**31 - 1),
            "isDeleted": False,
            "boundElements": [],
            "updated": 1,
            "link": None,
            "locked": False,
        }
        el.update(kw)
        self.els.append(el)
        return el

    def text(self, x, y, s, size=20, align="left", w=None, color=None, container=None, valign="top"):
        lines = s.split("\n")
        h = len(lines) * size * 1.25
        if w is None:
            w = max(len(line) for line in lines) * size * CHAR_W
        return self._base(
            "text",
            x,
            y,
            w,
            h,
            text=s,
            originalText=s,
            fontSize=size,
            fontFamily=EXCALIFONT,
            textAlign=align,
            verticalAlign=valign,
            containerId=container,
            lineHeight=1.25,
            autoResize=True,
            strokeColor=self.pal.get(color, color) or self.pal["ink"],
        )

    def note(self, x, y, s, size=18, color="muted"):
        return self.text(x, y, s, size=size, color=color)

    def box(self, x, y, w, h, label="", fill="gray", size=20, dashed=False, ellipse=False, stroke=None, width=2):
        el = self._base(
            "ellipse" if ellipse else "rectangle",
            x,
            y,
            w,
            h,
            backgroundColor=FILLS[fill][1 if self.dark else 0],
            strokeStyle="dashed" if dashed else "solid",
            strokeWidth=width,
            strokeColor=self.pal.get(stroke, stroke) or self.pal["ink"],
            roundness=None if ellipse else {"type": 3},
        )
        if label:
            th = (label.count("\n") + 1) * size * 1.25
            t = self.text(
                x + 6, y + (h - th) / 2, label, size=size, align="center", w=w - 12, container=el["id"], valign="middle"
            )
            el["boundElements"].append({"type": "text", "id": t["id"]})
        return el

    def frame(self, x, y, w, h, title, size=22, stroke="muted", width=2):
        el = self.box(x, y, w, h, fill="none", stroke=stroke, width=width)
        self.text(x + 14, y + 10, title, size=size, color=stroke)
        return el

    def arrow(self, pts, both=False, dashed=False, start=None, end=None, color=None):
        x0, y0 = pts[0]
        rel = [[px - x0, py - y0] for px, py in pts]
        xs = [p[0] for p in rel]
        ys = [p[1] for p in rel]
        el = self._base(
            "arrow",
            x0,
            y0,
            max(xs) - min(xs),
            max(ys) - min(ys),
            points=rel,
            lastCommittedPoint=None,
            startArrowhead="arrow" if both else None,
            endArrowhead="arrow",
            elbowed=False,
            strokeStyle="dashed" if dashed else "solid",
            strokeColor=self.pal.get(color, color) or self.pal["ink"],
            roundness={"type": 2} if len(pts) == 2 else None,
            startBinding=None,
            endBinding=None,
        )
        for key, tgt in (("startBinding", start), ("endBinding", end)):
            if tgt is not None:
                el[key] = {"elementId": tgt["id"], "focus": 0, "gap": 4}
                tgt["boundElements"].append({"type": "arrow", "id": el["id"]})
        return el

    def doc(self):
        return {
            "type": "excalidraw",
            "version": 2,
            "source": "docs/diagrams/gen.py",
            "elements": self.els,
            "appState": {"viewBackgroundColor": self.pal["bg"], "gridSize": None},
            "files": {},
        }


def functional(dark):
    """The path of a license request, with the checks along it."""
    s = Scene(dark)
    s.text(40, 20, "GCA license manager: how a license reaches a developer", size=28)
    s.note(40, 62, "Pre-alpha. Shadow mode and simulated services are the defaults.")
    left, lw, right, rw, h = 40, 370, 540, 330, 100
    mid, gap = left + lw / 2, left + lw

    def row(i):
        return 110 + i * 158

    def step(i, label, fill, **kw):
        return s.box(left, row(i), lw, h, label, fill=fill, size=19, **kw)

    def side(i, label, fill, **kw):
        return s.box(right, row(i), rw, h, label, fill=fill, size=19, **kw)

    ask = step(0, "Developer, in Backstage\nMy License page:\ntraining, duration, questions", "blue")
    check = step(1, "Directory check\naccount status, authorised code,\nthe adopter's own rules", "yellow")
    seat = step(2, "Seat check\nseat free in the Google pool, and\nnobody waiting: reserve it", "yellow")
    shadow = step(3, "Shadow mode check\nmay the plugin write to Google?", "yellow")
    write = step(4, "Two writes to Google\n1. add to the access groups\n2. assign the license", "green")
    active = step(5, "License active\nshown with its end date,\nrenewable near the end", "green")
    purge = step(6, "Hourly purge\nremoves expired\nand unused licenses", "gray")

    admin = side(0, "Administrators, admin pages\nmanage the authorised codes,\napprove or reject escalations", "violet")
    refused = side(1, "Not eligible\nthe reason is shown,\nthe developer may escalate", "red")
    queue = side(2, "Waiting list\nposition shown,\nserved in order by a job", "teal")
    closed = side(3, "Nothing is written\nthe request is closed,\nthe developer is told", "red", stroke="stop", width=4)
    buffer = side(4, "Recovery buffer\nthe seat stays reserved,\na job tries again", "teal")

    down = (
        (ask, check, "send the form"),
        (check, seat, "eligible: the developer submits"),
        (seat, shadow, "seat reserved"),
        (shadow, write, "off: live"),
        (write, active, "both done"),
        (active, purge, "end date passed, or no use"),
    )
    for i, (a, b, label) in enumerate(down):
        s.arrow([(mid, row(i) + h), (mid, row(i + 1))], start=a, end=b)
        s.text(mid + 14, row(i) + h + 17, label, size=18)

    def out(i, a, b, label, color=None):
        s.arrow([(gap, row(i) + 34), (right, row(i) + 34)], start=a, end=b, color=color)
        s.text(gap + 12, row(i) + 6, label, size=18, color=color)

    def back(i, a, b, label):
        s.arrow([(right, row(i) + 70), (gap, row(i) + 70)], start=a, end=b)
        s.text(gap + 16, row(i) + 76, label, size=18)

    out(1, check, refused, "refused", "stop")
    out(2, seat, queue, "otherwise")
    back(2, queue, seat, "seat free")
    out(3, shadow, closed, "on: default", "stop")
    out(4, write, buffer, "timeout")
    back(4, buffer, write, "retry")
    up = right + rw / 2
    s.arrow([(up, row(1)), (up, row(0) + h)], start=refused, end=admin)
    s.text(up + 14, row(0) + h + 17, "escalate", size=18)
    s.note(right, row(0) + h + 9, "approved: it joins\nthe seat check", size=16)
    lane = right + rw + 34
    s.arrow([(gap, row(6) + 50), (lane, row(6) + 50), (lane, row(2) + 50), (right + rw, row(2) + 50)], start=purge, end=queue)
    s.text(gap + 24, row(6) + 18, "freed seat: the list is served now", size=18)
    s.note(right, row(5) + 14, "My License shows the step\nreached at any time.")
    return s.doc()


def architecture(dark):
    """Packages, what they call, and what surrounds them in the repository."""
    s = Scene(dark)
    s.text(40, 20, "GCA license manager: what it is made of", size=30)
    s.note(40, 64, "solid: in this repository · dashed: outside it · pre-alpha")

    app = s.box(40, 104, 860, 80, "Adopter's Backstage app\nadds the two plugins, and its own modules if needed", "none", dashed=True)
    plugins = s.frame(40, 240, 860, 500, "plugins/")
    front = s.box(60, 290, 390, 104, "gca-license-manager/  (frontend)\nMy License and admin pages, client", "blue", size=19)
    back = s.box(
        60,
        468,
        390,
        250,
        "gca-license-manager-backend/\n\nsrc/service: REST API and rules\nsrc/jobs: scheduled jobs\n"
        "src/procurement: Google client\nand its simulator (default)\nmigrations/: database tables",
        "claude",
        size=19,
        stroke="claude",
        width=4,
    )
    common = s.box(
        580, 290, 300, 214, "...-common/\n\ncontracts, permissions,\nconfiguration reader,\npure engines,\ne-mail texts", "yellow", size=19
    )
    node = s.box(580, 556, 300, 104, "...-node/\nextension points:\ndirectory, rules, access…", "violet", size=19)

    s.arrow([(255, 184), (255, 240)], start=app, end=plugins)
    s.text(269, 200, "adds both plugins", size=18)
    s.arrow([(820, 184), (820, 214), (930, 214), (930, 608), (880, 608)], start=app, end=node)
    s.text(640, 200, "its own modules", size=18)
    s.arrow([(255, 394), (255, 468)], start=front, end=back)
    s.text(269, 418, "REST, signed-in user", size=18)
    s.arrow([(450, 342), (580, 342)], start=front, end=common)
    s.text(474, 312, "imports", size=18)
    s.arrow([(450, 486), (580, 486)], start=back, end=common)
    s.text(474, 456, "imports", size=18)
    s.arrow([(450, 608), (580, 608)], start=back, end=node)
    s.text(474, 578, "offers", size=18)

    db = s.box(40, 800, 260, 104, "PostgreSQL\nrequests, licenses, waiting\nlist, audit log", "teal", size=19, dashed=True)
    google = s.box(330, 800, 260, 104, "Google Consumer\nProcurement API\norders and licenses", "green", size=19, dashed=True)
    core = s.box(620, 800, 280, 104, "gcp-core\nsibling repository,\npinned to a commit", "blue", size=19, dashed=True)
    reach = s.box(
        330, 966, 570, 80, "Cloud Identity groups · user directory · e-mail\nreached through gcp-core", "green", size=19, dashed=True
    )
    s.arrow([(170, 718), (170, 800)], both=True, start=back, end=db)
    s.arrow([(400, 718), (400, 800)], start=back, end=google)
    s.text(414, 762, "live mode only", size=18)
    s.arrow([(450, 694), (760, 694), (760, 800)], start=back, end=core)
    s.arrow([(760, 904), (760, 966)], start=core, end=reach)

    s.frame(40, 1090, 860, 176, "Around the code")
    kit = "templates/\nadopter kit: config,\nwiring, Terraform, CI"
    s.box(60, 1140, 260, 104, kit, "gray", size=19)
    s.box(340, 1140, 260, 104, ".github/workflows/\nCI: repository checks,\nbuild and tests", "gray", size=19)
    s.box(620, 1140, 260, 104, ".harness/\nvendored Belayline:\nmethod and checks", "gray", size=19)
    return s.doc()


def main():
    out = sys.argv[1]
    for name, fn in (("functional", functional), ("architecture", architecture)):
        for dark, suffix in ((False, ""), (True, "-dark")):
            with open(f"{out}/{name}{suffix}.excalidraw", "w", encoding="utf-8") as f:
                json.dump(fn(dark), f, indent=1)
                f.write("\n")


if __name__ == "__main__":
    main()
