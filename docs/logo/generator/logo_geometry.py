#!/usr/bin/env python3
"""Geometry of the serpiff logo: the snake-shaped S and the two diff lines it stares at.

Writes logo-geometry.json next to this file, in the favicon's 64-unit space (before the
export step centres the artwork in the 64x64 box):

    body   closed SVG path of the snake's outline
    eye    circle cut out of the head
    lines  the two rounded bars (removed: long, added: short)
    bbox   bounding box of the outline

How the snake is built
    centreline   two half circles of radius R stacked into an S, but instead of flipping the
                 curvature at the junction it crosses zero over BLEND units of arc length,
                 so the outline has no kink where the arcs meet
    outline      the centreline offset by a half width that bulges into a round head at the
                 start, stays constant along the body and tapers to a point over the tail
    path         Catmull-Rom through every STEP-th sample, converted to cubic Beziers

The numbers below are the ones the logo was settled on; export.mjs turns the JSON into the
favicon, the icons, the badges and the wordmarks.
"""
import json
import math
from pathlib import Path

OUT = Path(__file__).resolve().parent / 'logo-geometry.json'

# centreline
CX, R = 21.0, 11.5          # both circles are centred on x = CX; they touch at (CX, MID)
MID = 32.0
TH0, TH1 = 30.0, 210.0      # where the top arc starts (the head) and the bottom arc ends (the tail)
BLEND = 6.0                 # arc length over which the curvature reverses at the junction
SAMPLES = 400

# outline
HALF_WIDTH = 4.2
HEAD_R = 5.8                # half width at the head cap
HEAD_LEN = 0.16             # fraction of the length over which the head bulge fades into the body
TAIL_START = 0.62           # fraction of the length where the tail starts tapering
TAIL_POW = 0.85
STEP = 6                    # every STEP-th sample becomes a Bezier knot

# eye: a little forward of the head cap's centre and out to the side away from the S's centre
EYE_R, EYE_FWD, EYE_SIDE = 1.6, 1.2, 2.0
EYE_AWAY_FROM = (21.0, 20.5)

# diff lines, right of the snake, centred on y = 34
LINE_X, LINE_H, LINE_GAP = 40.0, 6.0, 4.8
LINE_W_REMOVED, LINE_W_ADDED = 21.6, 15.6


def smooth(t):
    t = max(0.0, min(1.0, t))
    return t * t * (3 - 2 * t)


def dist(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def two_arcs(n=SAMPLES):
    """The plain two-arc S (used only to centre the smoothed one on the same box)."""
    tcy, bcy = MID - R, MID + R
    a0, a1 = math.radians(TH0), math.radians(270)
    b0, b1 = math.radians(90), math.radians(TH1 - 360)
    la, lb = (a1 - a0) * R, (b0 - b1) * R
    total = la + lb
    pts = []
    for i in range(n + 1):
        d = i / n * total
        if d <= la:
            th = a0 + d / R
            pts.append((CX + R * math.cos(th), tcy - R * math.sin(th)))
        else:
            th = b0 - (d - la) / R
            pts.append((CX + R * math.cos(th), bcy - R * math.sin(th)))
    return pts


def centreline(n=SAMPLES):
    """Samples (x, y, tx, ty, s) from head to tail, with unit tangent and normalised arc length."""
    tcy = MID - R
    a0 = math.radians(TH0)
    la = (math.radians(270) - a0) * R
    lb = (math.radians(90) - math.radians(TH1 - 360)) * R
    total = la + lb
    x = CX + R * math.cos(a0)
    y = tcy - R * math.sin(a0)
    heading = math.atan2(-math.cos(a0), -math.sin(a0))
    k0 = -1.0 / R                       # the top arc turns counter-clockwise on screen

    def curvature(d):
        if d < la - BLEND / 2:
            return k0
        if d > la + BLEND / 2:
            return -k0
        u = (d - (la - BLEND / 2)) / BLEND
        u = u * u * (3 - 2 * u)         # smoothstep: the curvature itself has no corner
        return k0 * (1 - 2 * u)

    pts = []
    ds = total / n
    for i in range(n + 1):
        d = i * ds
        pts.append((x, y, math.cos(heading), math.sin(heading), d / total))
        k1 = curvature(d)               # one RK2 step along the curve
        hm = heading + k1 * ds / 2
        k2 = curvature(d + ds / 2)
        x += math.cos(hm) * ds
        y += math.sin(hm) * ds
        heading += k2 * ds
    return pts


def bbox(pts):
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return min(xs), min(ys), max(xs), max(ys)


def half_width(s):
    w = HALF_WIDTH
    if s < HEAD_LEN:
        w = HALF_WIDTH + (HEAD_R - HALF_WIDTH) * (1 - smooth(s / HEAD_LEN))
    if s > TAIL_START:
        w = HALF_WIDTH * (((1 - s) / (1 - TAIL_START)) ** TAIL_POW)
    return w


def outline(pts):
    """Closed polyline around the centreline, and the head's position and tangent."""
    left, right = [], []
    for (x, y, tx, ty, s) in pts:
        nx, ny = -ty, tx
        w = half_width(s)
        left.append((x + nx * w, y + ny * w))
        right.append((x - nx * w, y - ny * w))
    x0, y0, tx0, ty0, _ = pts[0]
    base = math.atan2(-ty0, -tx0)
    r0 = half_width(0)
    cap = []
    for k in range(1, 40):
        a = base - math.pi / 2 + math.pi * k / 40
        cap.append((x0 + r0 * math.cos(a), y0 + r0 * math.sin(a)))
    if dist(cap[0], right[0]) > dist(cap[0], left[0]):
        cap.reverse()
    return list(reversed(right)) + cap + left, (x0, y0, tx0, ty0)


def catmull_path(seq, step=STEP):
    """Closed smooth cubic path through every step-th sample (Catmull-Rom converted to Bezier)."""
    knots = seq[::step]
    if dist(knots[-1], seq[-1]) > 0.05:
        knots.append(seq[-1])
    n = len(knots)
    out = [f'M{knots[0][0]:.2f} {knots[0][1]:.2f}']
    for i in range(n):
        p0, p1, p2, p3 = knots[(i - 1) % n], knots[i], knots[(i + 1) % n], knots[(i + 2) % n]
        c1 = (p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6)
        c2 = (p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6)
        out.append(f'C{c1[0]:.2f} {c1[1]:.2f} {c2[0]:.2f} {c2[1]:.2f} {p2[0]:.2f} {p2[1]:.2f}')
    return ' '.join(out) + ' Z'


def eye(head):
    x0, y0, tx, ty = head
    bx, by = -tx, -ty                   # the way the head faces
    nx, ny = -ty, tx
    ex, ey = x0 + bx * EYE_FWD, y0 + by * EYE_FWD
    c1 = (ex + nx * EYE_SIDE, ey + ny * EYE_SIDE)
    c2 = (ex - nx * EYE_SIDE, ey - ny * EYE_SIDE)
    return c1 if dist(c1, EYE_AWAY_FROM) > dist(c2, EYE_AWAY_FROM) else c2


def geometry():
    pts = centreline()
    # the integration starts at the head, so only the tail drifts from the two-arc S;
    # re-centre on the two-arc box to spread the drift evenly
    ref = bbox(two_arcs())
    b = bbox(pts)
    dx = (ref[0] + ref[2]) / 2 - (b[0] + b[2]) / 2
    dy = (ref[1] + ref[3]) / 2 - (b[1] + b[3]) / 2
    pts = [(x + dx, y + dy, tx, ty, s) for (x, y, tx, ty, s) in pts]
    seq, head = outline(pts)
    ex, ey = eye(head)
    y = 34 - (2 * LINE_H + LINE_GAP) / 2
    xs = [p[0] for p in seq]
    ys = [p[1] for p in seq]
    return dict(
        body=catmull_path(seq),
        eye=dict(cx=round(ex, 2), cy=round(ey, 2), r=EYE_R),
        lines=[dict(x=LINE_X, y=round(y, 2), w=LINE_W_REMOVED, h=LINE_H, kind='removed'),
               dict(x=LINE_X, y=round(y + LINE_H + LINE_GAP, 2), w=LINE_W_ADDED, h=LINE_H, kind='added')],
        bbox=dict(x=round(min(xs), 2), y=round(min(ys), 2),
                  w=round(LINE_X + LINE_W_REMOVED - min(xs), 2), h=round(max(ys) - min(ys), 2)),
    )


if __name__ == '__main__':
    g = geometry()
    OUT.write_text(json.dumps(g, indent=1))
    print(f'wrote {OUT}: eye {g["eye"]}, bbox {g["bbox"]}')
