#!/usr/bin/env python3
"""Generate the reaction animations of the serpiff snake.

The snake is the favicon's S, verbatim (only the eye hole is removed); everything
else is drawn in the favicon's 64-unit coordinate space and scaled by K. One SVG
per reaction, animated with SMIL, colours taken from the app's CSS variables with
the favicon's light/dark colours as fallbacks:

    approve            party hat made of diff-line bars, a flicking tongue
    approve-confetti   the same, with confetti falling inside the image
    comment            speech bubble in which the two diff lines are written
    change-request     half-closed eye, only red lines in the bubble, a head shake

Plus three still images, in the favicon's own 64-unit frame rather than scaled by K:

    all-viewed         the approve face, and where the favicon's diff lines were, a red C drawn
                       backwards, a green check drawn into it, a tongue flick, then both clear and
                       the loop repeats -> web/public/all-viewed.svg
    sleeping           shut eyes, no tongue, and where the diff lines were, two Zs (green then red)
                       rising and fading -> web/public/sleeping.svg
    sonar              round eyes, no tongue, a sonar ping sweeping down-right off the snout as
                       four arcs lighting up from the centre out -> web/public/sonar.svg

And a still variant of each of the three the app plays (approve-confetti, comment, change-request), for
prefers-reduced-motion: reduce, which SMIL inside an <img> cannot honour by itself. Built with no SMIL
element at all, each part choosing its own still value -> web/public/reactions/<name>-still.svg only
(approve-confetti-still.svg, comment-still.svg, change-request-still.svg).

Usage: python3 reactions.py            writes docs/logo/reactions/*.svg, web/public/all-viewed.svg,
                                        web/public/sleeping.svg, web/public/sonar.svg and
                                        web/public/reactions/*-still.svg
       python3 reactions.py --stdout NAME   prints one of them
"""
import math
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
FAVICON = HERE.parent.parent.parent / 'web' / 'public' / 'favicon.svg'
OUT_DIR = HERE.parent / 'reactions'
ALL_VIEWED = FAVICON.parent / 'all-viewed.svg'
# Issue #78: EmptyMark's two dedicated stills (docs/design.md §12/§14) — same still frame as
# `all-viewed.svg` above, same publish location (`web/public/`, read straight from there; unlike
# the four animated reactions they have no `docs/logo/reactions/` copy to keep in sync).
SLEEPING = FAVICON.parent / 'sleeping.svg'
SONAR = FAVICON.parent / 'sonar.svg'
# M4 段階 2 (docs/design.md §16 "Party Snake"): the app plays three of the
# four reactions above (not the confetti-less `approve` — the app always
# uses the confetti version) from its own `web/public/reactions/`, copied
# byte-for-byte from `docs/logo/reactions/` below rather than re-derived —
# one source of truth for the SVGs, two publish locations. The `<name>-still.svg` variants
# (prefers-reduced-motion, `web_stills()`) are written only here, with no `docs/logo/reactions/` copy.
WEB_REACTIONS_DIR = FAVICON.parent / 'reactions'
WEB_REACTIONS = ('approve-confetti', 'comment', 'change-request')

K = 2.5        # favicon units -> SVG user units
DUR = 1.6      # seconds per loop
SIZE = 165     # canvas height
WIDTH = 200    # canvas width, the same for all four so the snake sits at one place on screen whichever
               # reaction plays. Wide enough for the comment bubble at full size (its right edge lands
               # near 192 with the snake where it is — 175 clipped it, 190 left it 4 from the edge); approve simply keeps the room as
               # margin, and its confetti falls over the full width
SNAKE_Y = 5.6 - 8.1 / K             # favicon units. At 5.6 the S's body ran y 23.6-157.6 on the 165 canvas,
                                    # 8.1 below its centre; lifted so the body's centre is the canvas's
                                    # (the hat / bubble above it are lighter than the body, and a viewer
                                    # centres the body — 2026-09-21). The hat's top stays inside (2.4)
BODY_CENTRE_X = 19.9                # favicon units, measured: the S body's horizontal centre before translate
SNAKE_X = WIDTH / (2 * K) - BODY_CENTRE_X - 0.5
                                    # puts the body's centre 0.5 favicon units (1.25 canvas units) left of
                                    # the canvas's centre — tuned by eye against a crosshair on screen
                                    # (2026-09-21: the tail's leftward slant makes a dead-centre body read
                                    # as left of centre). Expressed against WIDTH so widening the canvas
                                    # never moves the snake relative to the middle

EASE = 'calcMode="spline" keySplines="0.45 0 0.55 1; 0.45 0 0.55 1"'


def load_logo():
    """The favicon's snake path without its eye hole, and the eye circle (cx, cy, r)."""
    text = FAVICON.read_text()
    d = re.search(r'<path class="s" fill-rule="evenodd" d="([^"]+)"', text).group(1)
    body, eye = d.split(' Z M', 1)                       # the eye is the second subpath
    m = re.match(r'([\d.]+) ([\d.]+) a([\d.]+)', eye)    # "31.70 14.71 a1.6 ..." = circle from its left point
    x0, cy, r = (float(v) for v in m.groups())
    return body + ' Z', (x0 + r, cy, r)


# ---------------------------------------------------------------- face parts

EYE_STROKE = 0.8


def eye_arc(cx, cy, r, rot=52):
    """Approve: the upper two fifths of the round eye as a stroked arc, turned to follow the head.
    The stroke's outer edge sits on the round eye's outline, so the closed eye is no bigger than the open one."""
    rc = r - EYE_STROKE / 2                       # centreline radius
    ch = cy - 0.2 * r                             # chord: two fifths of the eye's height from the top
    hw = math.sqrt(rc * rc - (cy - ch) ** 2)
    return (f'<path d="M {cx-hw:.2f} {ch:.2f} A {rc} {rc} 0 0 1 {cx+hw:.2f} {ch:.2f}" '
            f'transform="rotate({rot} {cx:.2f} {cy:.2f})" fill="none" stroke="#000" stroke-width="{EYE_STROKE}" stroke-linecap="round"/>')


def eye_round(cx, cy, r):
    """Comment: the favicon's round eye."""
    return f'<circle cx="{cx:.2f}" cy="{cy:.2f}" r="{r}" fill="#000"/>'


def eye_half(cx, cy, r, rot=52):
    """Change request: the round eye with a lid over its upper part."""
    return (eye_round(cx, cy, r) +
            f'<rect x="{cx-r-0.2:.2f}" y="{cy-r-0.2:.2f}" width="{2*r+0.4:.2f}" height="{r*0.95:.2f}" '
            f'transform="rotate({rot} {cx:.2f} {cy:.2f})" fill="#fff"/>')


def eye_sleep(cx, cy, r, rot=52):
    """Sleeping (#78): shut and relaxed, a shallow curve dipping DOWN, turned to the head's own tilt.
    `eye_arc` (approve) already owns the curve that bulges UP (a smile of an eye), so this takes the
    other one — the stroke's width matches `eye_arc`'s own."""
    return (f'<path d="M {cx-1.55:.2f} {cy-0.2:.2f} Q {cx:.2f} {cy+1.05:.2f} {cx+1.55:.2f} {cy-0.2:.2f}" '
            f'transform="rotate({rot} {cx:.2f} {cy:.2f})" fill="none" stroke="#000" stroke-width="0.85" stroke-linecap="round"/>')


def face_mask(name, eye_shape):
    """The eye is a real hole, as in the favicon: the body is drawn through a mask that cuts it out."""
    return (f'<mask id="face-{name}" maskUnits="userSpaceOnUse" x="-10" y="-10" width="80" height="90">'
            f'<rect x="-10" y="-10" width="80" height="90" fill="#fff"/>{eye_shape}</mask>')


TONGUE_ROOT = (30.4, 18.9)
TONGUE_DIRECTION = 73     # degrees in favicon space; 90 would be straight down
TONGUE_PATH = ('<path class="sk" d="M 0 0 L 8.6 0 M 8.6 0 L 10.6 -1.4 M 8.6 0 L 10.6 1.4" fill="none" '
               'stroke-width="0.9" stroke-linecap="round" stroke-linejoin="round"/>')


def tongue(waggle, still=False):
    """Forked tongue at the snout, body-coloured. Extends, optionally waggles, retracts into the head.
    `still`: no SMIL at all, so the inner groups carry no transform — the tongue as it is fully out."""
    parts = [f'<g transform="translate({TONGUE_ROOT[0]} {TONGUE_ROOT[1]}) rotate({TONGUE_DIRECTION})"><g>']
    if still:
        return ''.join(parts) + '<g>' + TONGUE_PATH + '</g></g></g>'
    if waggle:
        parts.append(
            '<animateTransform attributeName="transform" type="rotate" values="0; 0; -9; 9; -9; 9; 0; 0" '
            'keyTimes="0; 0.14; 0.2; 0.28; 0.36; 0.44; 0.5; 1" '
            f'dur="{DUR}s" repeatCount="indefinite" calcMode="spline" '
            'keySplines="0 0 1 1; 0.4 0 0.6 1; 0.4 0 0.6 1; 0.4 0 0.6 1; 0.4 0 0.6 1; 0.4 0 0.6 1; 0 0 1 1"/>')
    parts.append(
        '<g><animateTransform attributeName="transform" type="scale" values="0.05 1; 1 1; 1 1; 0.05 1; 0.05 1" '
        f'keyTimes="0; 0.1; 0.56; 0.66; 1" dur="{DUR}s" repeatCount="indefinite" calcMode="spline" '
        'keySplines="0.2 0 0.4 1; 0 0 1 1; 0.6 0 0.8 1; 0 0 1 1"/>'
        + TONGUE_PATH + '</g></g></g>')
    return ''.join(parts)


def tongue_out():
    """The same tongue, fully out and still."""
    return f'<g transform="translate({TONGUE_ROOT[0]} {TONGUE_ROOT[1]}) rotate({TONGUE_DIRECTION})">{TONGUE_PATH}</g>'


# ---------------------------------------------------------------- all-viewed's own animation (#78)
# One 3.8s loop, in order: the C is drawn (backwards), the check is drawn into it, the tongue —
# kept tucked in the head until now — flicks out and back, then both clear and it starts again.
# The body itself does NOT sway, at the user's explicit direction.

ALLVIEWED_LOOP = 3.8
ALLVIEWED_C_LEN = 46    # the C: a 276° arc of r=9.5 -> 2*pi*r*276/360 ~= 45.8
ALLVIEWED_K_LEN = 23    # the check: 3.59+3.59, then 12.25+12.25 diagonally ~= 22.4
ALLVIEWED_SPLINE = 'calcMode="spline" keySplines="0 0 1 1; 0.3 0 0.2 1; 0 0 1 1"'
# [seconds, rotation] the flick swings through, `additive="sum"` about the tongue's own root.
ALLVIEWED_FLICK_KEYS = [(0, 0), (1.5, 0), (1.62, -10), (1.76, 10), (1.9, -10), (2.04, 10), (2.18, -10), (2.32, 0), (ALLVIEWED_LOOP, 0)]
# [seconds, "x-scale y-scale"] the tongue's own extend/retract trick (`tongue`'s scale animation) —
# 0.05 keeps it swallowed in the snout, 1 is fully out.
ALLVIEWED_OUT_KEYS = [(0, '0.05 1'), (1.38, '0.05 1'), (1.5, '1 1'), (2.32, '1 1'), (2.44, '0.05 1'), (ALLVIEWED_LOOP, '0.05 1')]


def allviewed_t(seconds):
    return f'{seconds / ALLVIEWED_LOOP:.4f}'


def allviewed_animate(attr, spec):
    return f'<animate attributeName="{attr}" {spec} dur="{ALLVIEWED_LOOP}s" repeatCount="indefinite" {ALLVIEWED_SPLINE}/>'


def _allviewed_flick():
    """The tongue tastes the air once the check is finished: six quick swings over ~0.9s."""
    values = '; '.join(str(v) for _, v in ALLVIEWED_FLICK_KEYS)
    key_times = '; '.join(allviewed_t(s) for s, _ in ALLVIEWED_FLICK_KEYS)
    n = len(ALLVIEWED_FLICK_KEYS) - 1
    splines = '; '.join('0 0 1 1' if i in (0, n - 1) else '0.4 0 0.6 1' for i in range(n))
    return (f'<animateTransform attributeName="transform" type="rotate" additive="sum" '
            f'values="{values}" keyTimes="{key_times}" dur="{ALLVIEWED_LOOP}s" repeatCount="indefinite" '
            f'calcMode="spline" keySplines="{splines}"/>')


def _allviewed_extend():
    """Kept inside the head until its turn: scaling x to 0.05 about the tongue's own root retracts it
    into the snout (`tongue`'s own trick), so it shoots out just before the flick and is swallowed
    again right after."""
    values = '; '.join(v for _, v in ALLVIEWED_OUT_KEYS)
    key_times = '; '.join(allviewed_t(s) for s, _ in ALLVIEWED_OUT_KEYS)
    return (f'<animateTransform attributeName="transform" type="scale" '
            f'values="{values}" keyTimes="{key_times}" dur="{ALLVIEWED_LOOP}s" repeatCount="indefinite" '
            f'calcMode="spline" keySplines="0 0 1 1; 0.2 0 0.4 1; 0 0 1 1; 0.6 0 0.8 1; 0 0 1 1"/>')


def allviewed_tongue():
    """All viewed's own tongue: `tongue_out`'s geometry, animated to stay retracted until the check
    finishes drawing, then flick and retract again — timed against `check_in_c`'s own loop."""
    return (f'<g transform="translate({TONGUE_ROOT[0]} {TONGUE_ROOT[1]}) rotate({TONGUE_DIRECTION})">'
            + _allviewed_flick() + '<g>' + _allviewed_extend() + TONGUE_PATH + '</g></g>')


# ---------------------------------------------------------------- props

HAT_STILL_ROTATE = 62    # the middle of the wobble's 59-65 degrees


def hat(still=False):
    """Party hat floating off the head's upper right like a horn: diff-line bars, longest at the base,
    a dot at the tip, striped diagonally, wobbling a little. `still`: the tilt lives only in the
    animateTransform (additive="sum", 59-65), so a still one writes the wobble's middle as a static rotate."""
    base = (35.1, 7.55)
    half_width = 4.2
    bar, gap, n = 2.2, 0.87, 4          # bar thickness matches the lines in the speech bubble
    stripe_deg = -10                    # bars tilt against the hat's base
    t = math.radians(stripe_deg)
    dx, dy = math.cos(t), math.sin(t)
    bars = []
    for i in range(n):
        y = -bar / 2 - i * (bar + gap)                        # centre of bar i along the hat's axis
        length = (2 * half_width - bar) * (1 - i / (n - 1))   # end to end without caps; the last is a dot
        ax, ay = -length / 2 * dx, y - length / 2 * dy
        bx, by = length / 2 * dx, y + length / 2 * dy
        cls = 'rk' if i % 2 == 0 else 'ak'
        bars.append(f'<line class="{cls}" x1="{ax:.2f}" y1="{ay:.2f}" x2="{bx:.2f}" y2="{by:.2f}" '
                    f'stroke-width="{bar}" stroke-linecap="round"/>')
    if still:
        return f'<g transform="translate({base[0]} {base[1]}) rotate({HAT_STILL_ROTATE})">' + ''.join(bars) + '</g>'
    return (f'<g transform="translate({base[0]} {base[1]})">'
            f'<animateTransform attributeName="transform" type="rotate" values="59; 65; 59" additive="sum" '
            f'dur="{DUR/2}s" repeatCount="indefinite" {EASE}/>'
            + ''.join(bars) + '</g>')


def bubble(second_line_cls, still=False):
    """Speech bubble at the head's upper right. It pops out of its tail tip; inside, the favicon's two
    diff lines (long, then short) are written left to right. The second line is green for a comment
    and red for a change request. `still`: no SMIL, the bubble at scale 1 with both lines already written
    (stroke-dashoffset 0 — the animated one starts at the dash length, i.e. unwritten)."""
    bx, by, bw, bh, br = 38.5, 0.6, 17.5, 11.5, 2.8
    tip = (39.0, 16.8)
    outline = (f'M {bx+br} {by} H {bx+bw-br} A {br} {br} 0 0 1 {bx+bw} {by+br} V {by+bh-br} '
               f'A {br} {br} 0 0 1 {bx+bw-br} {by+bh} H {bx+5.8:.1f} L {tip[0]} {tip[1]} L {bx+2.8:.1f} {by+bh} '
               f'H {bx+br} A {br} {br} 0 0 1 {bx} {by+bh-br} V {by+br} A {br} {br} 0 0 1 {bx+br} {by} Z')
    lh, lgap, lx = 2.2, 1.8, bx + 3.2
    lines = [('rk', lx, by + 3.4, 11.0), (second_line_cls, lx, by + 3.4 + lh + lgap, 7.9)]
    written = []
    for i, (cls, x, y, w) in enumerate(lines):
        t0 = 0.2 + 0.22 * i
        dash = w + lh
        if still:
            written.append(f'<path class="{cls}" d="M {x} {y} h {w}" stroke-width="{lh}" stroke-linecap="round" '
                           f'stroke-dasharray="{dash} {dash}" stroke-dashoffset="0"/>')
            continue
        written.append(
            f'<path class="{cls}" d="M {x} {y} h {w}" stroke-width="{lh}" stroke-linecap="round" '
            f'stroke-dasharray="{dash} {dash}" stroke-dashoffset="{dash}">'
            f'<animate attributeName="stroke-dashoffset" values="{dash}; {dash}; 0; 0; {dash}; {dash}" '
            f'keyTimes="0; {t0:.2f}; {t0+0.18:.2f}; 0.9; 0.9001; 1" dur="{DUR}s" repeatCount="indefinite" '
            'calcMode="spline" keySplines="0 0 1 1; 0.3 0 0.6 1; 0 0 1 1; 0 0 1 1; 0 0 1 1"/></path>')
    pop = '' if still else (
            '<animateTransform attributeName="transform" type="scale" values="0 0; 1.1 1.1; 1 1; 1 1; 0 0; 0 0" '
            f'keyTimes="0; 0.1; 0.16; 0.86; 0.94; 1" dur="{DUR}s" repeatCount="indefinite" calcMode="spline" '
            'keySplines="0.2 0 0.4 1; 0.4 0 0.6 1; 0 0 1 1; 0.6 0 0.8 1; 0 0 1 1"/>')
    return (f'<g transform="translate({tip[0]} {tip[1]})"><g>' + pop +
            f'<g transform="translate({-tip[0]} {-tip[1]})">'
            f'<path class="sk" d="{outline}" fill="none" stroke-width="1.1" stroke-linejoin="round"/>'
            + ''.join(written) + '</g></g></g>')


CONFETTI_STILL_T = 1.6   # seconds into the loop that the still freezes: every piece has begun by then


def confetti(width, still=False):
    """Confetti in the three colours, falling and spinning across the whole image, in front of the snake
    so nothing shows through the eye hole or the speech bubble. 8 mirrored pairs: the two pieces of a pair
    sit at x and width - x with the same speed, size and sideways drift (opposite directions), and only
    differ in colour and start time — so neither half ever gets the faster or the denser fall.
    `still`: every piece frozen where the animation has it at CONFETTI_STILL_T (its static translate and
    rotate computed from the same x, drift, dur, begin and spin; no SMIL), so they are scattered over the
    canvas instead of all waiting above it."""
    pieces = []
    for k in range(16):
        j, side = divmod(k, 2)                      # pair, and which half of it
        # golden-ratio steps spread the 8 pairs over the left half, kept 14 in from the edge and 6 short
        # of the middle so a piece drifting 10 sideways on the way down never crosses the viewBox edge
        # (it would be clipped there and look snagged)
        x = 14 + ((j * 0.618034) % 1.0) * (width / 2 - 20)
        if side:
            x = width - x
        drift = (10 if j % 2 else -10) * (-1 if side else 1)
        cls = ['r', 'a', 's'][k % 3]
        dur = 1.2 + (j * 0.37) % 1.0
        begin = (j * 0.23 + side * 0.8) % 1.6
        spin = 360 if k % 2 else -360
        shape = (f'<rect class="{cls}" x="-3" y="-2" width="6" height="4" rx="0.8"/>' if j % 4 != 3
                 else f'<circle class="{cls}" r="2.2"/>')
        if still:
            p = ((CONFETTI_STILL_T - begin) % dur) / dur      # progress through the piece's own fall
            pieces.append(f'<g transform="translate({x + drift * p:.1f} {-8 + 180 * p:.1f})">'
                          f'<g transform="rotate({spin * p:.0f})">{shape}</g></g>')
            continue
        pieces.append(
            # the static transform is where the piece waits until its `begin`: above the canvas, not at
            # the origin (the top-left corner, where it would show as a snagged piece)
            f'<g transform="translate({x:.1f} -8)"><animateTransform attributeName="transform" type="translate" values="{x:.1f} -8; {x + drift:.1f} 172" '
            f'dur="{dur:.2f}s" begin="{begin:.2f}s" repeatCount="indefinite"/>'
            f'<g><animateTransform attributeName="transform" type="rotate" values="0; {spin}" '
            f'dur="{dur:.2f}s" begin="{begin:.2f}s" repeatCount="indefinite"/>{shape}</g></g>')
    return '<g class="confetti">' + ''.join(pieces) + '</g>'


def check_in_c():
    """All viewed: where the favicon's two diff lines sit, a C in the removed colour with a check in the
    added colour inside it. The check is the diff pane's old "everything viewed" mark (`AllViewedIcon`,
    ring radius 9 -> scaled to this radius): its long arm carries on past the ring, and the C's opening
    is turned to where the arm crosses so the arm leaves through it rather than over the line.

    Animated (#78): the C is drawn — backwards, a NEGATIVE `stroke-dashoffset` walking the dash from the
    arc's far end back towards its start, the other way round from the path's own direction — then the
    check is drawn into it, then (once `allviewed_tongue`'s own flick has had its say) both clear and
    the loop repeats; see `ALLVIEWED_LOOP` and friends below."""
    cx, cy, r = 50.8, 34.0, 9.5           # centre = centre of the favicon's two lines' bounding box
    width = 3.2                           # both strokes; the C is between the lines' 6 and the tongue's 0.9
    gap_centre, gap_half = -34, 42        # degrees; -34 is where the check's arm crosses the ring
    a1 = math.radians(gap_centre + gap_half)
    a2 = math.radians(gap_centre - gap_half + 360)
    c_on = (f'values="{-ALLVIEWED_C_LEN}; {-ALLVIEWED_C_LEN}; 0; 0" '
            f'keyTimes="0; {allviewed_t(0.15)}; {allviewed_t(0.75)}; 1"')
    k_on = (f'values="{ALLVIEWED_K_LEN}; {ALLVIEWED_K_LEN}; 0; 0" '
            f'keyTimes="0; {allviewed_t(0.85)}; {allviewed_t(1.45)}; 1"')
    fade = (f'values="1; 1; 0; 0" '
            f'keyTimes="0; {allviewed_t(2.6)}; {allviewed_t(3.1)}; 1"')
    c = (f'<path class="rk" d="M {cx + r*math.cos(a1):.2f} {cy + r*math.sin(a1):.2f} '
         f'A {r} {r} 0 1 1 {cx + r*math.cos(a2):.2f} {cy + r*math.sin(a2):.2f}" '
         f'fill="none" stroke-width="{width}" stroke-linecap="round" '
         f'stroke-dasharray="{ALLVIEWED_C_LEN}" stroke-dashoffset="{-ALLVIEWED_C_LEN}">'
         + allviewed_animate('stroke-dashoffset', c_on) + allviewed_animate('opacity', fade) + '</path>')
    k = r / 9
    pts = [(cx - 4.6*k, cy + 0.3*k), (cx - 1.2*k, cy + 3.7*k), (cx + 10.4*k, cy - 7.9*k)]
    check = (f'<path class="ak" d="M ' + ' L '.join(f'{x:.2f} {y:.2f}' for x, y in pts) + '" '
             f'fill="none" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round" '
             f'stroke-dasharray="{ALLVIEWED_K_LEN}" stroke-dashoffset="{ALLVIEWED_K_LEN}">'
             + allviewed_animate('stroke-dashoffset', k_on) + allviewed_animate('opacity', fade) + '</path>')
    return c + check


# ---------------------------------------------------------------- props: EmptyMark stills (#78)

Z_SMALL = {'x': 43.6, 'y': 39.2, 'size': 7, 'cls': 'ak', 'w': 2.6}    # the diff's short (+) line's slot
Z_BIG = {'x': 53.5, 'y': 27.6, 'size': 11, 'cls': 'rk', 'w': 3.2}     # the diff's long (-) line's slot


def _z(x, y, size, cls, w):
    """A Z drawn as three strokes, centred on (x, y)."""
    h = size / 2
    return (f'<path class="{cls}" d="M {x-h:.2f} {y-h:.2f} H {x+h:.2f} L {x-h:.2f} {y+h:.2f} H {x+h:.2f}" '
            f'fill="none" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round"/>')


def zz():
    """Sleeping: two Zs, each landing in the favicon bar slot whose colour it wears, rising and fading
    in a 3.6s loop — the small green one first, the big red one 1.8s (a breath) later. The two overlap
    a little partway through; that's fine, at the user's explicit direction."""
    def one(g, begin):
        return (f'<g><animateTransform attributeName="transform" type="translate" values="0 2.4; 0 -3.2" '
                f'dur="3.6s" begin="{begin}s" repeatCount="indefinite"/>'
                f'<g opacity="0"><animate attributeName="opacity" values="0; 1; 1; 0" '
                f'keyTimes="0; 0.22; 0.6; 1" dur="3.6s" begin="{begin}s" repeatCount="indefinite"/>'
                + _z(g['x'], g['y'], g['size'], g['cls'], g['w']) + '</g></g>')
    return one(Z_SMALL, 0) + one(Z_BIG, 1.8)


# The ping leaves the head itself: a dot just off the snout, then arcs around it spreading down and to
# the right — the direction the snake is already facing.
SONAR_GEOM = {'cx': 40.0, 'cy': 18.5, 'radii': (3.4, 9, 14.6, 20), 'half': 38, 'axis': 40, 'w': 3}


def _sonar_arc(r, cls, extra):
    a0 = math.radians(SONAR_GEOM['axis'] - SONAR_GEOM['half'])
    a1 = math.radians(SONAR_GEOM['axis'] + SONAR_GEOM['half'])
    x1, y1 = SONAR_GEOM['cx'] + r * math.cos(a0), SONAR_GEOM['cy'] + r * math.sin(a0)
    x2, y2 = SONAR_GEOM['cx'] + r * math.cos(a1), SONAR_GEOM['cy'] + r * math.sin(a1)
    return (f'<path class="{cls}" d="M {x1:.2f} {y1:.2f} A {r} {r} 0 0 1 {x2:.2f} {y2:.2f}" '
            f'fill="none" stroke-width="{SONAR_GEOM["w"]}" stroke-linecap="round">{extra}</path>')


def _sonar_ping(i):
    """The ping travels outward: each ripple lights in turn, the innermost first."""
    on, off = 0.06 + i * 0.16, 0.38 + i * 0.16
    return (f'<animate attributeName="opacity" values="0.15; 1; 0.15; 0.15" '
            f'keyTimes="0; {on:.2f}; {off:.2f}; 1" dur="2.4s" repeatCount="indefinite"/>')


def sonar():
    """Four arcs spreading from the ping's centre, colours alternating red/green from the inside out,
    each lighting up in turn (innermost first) in a 2.4s loop."""
    return ''.join(_sonar_arc(r, 'rk' if i % 2 == 0 else 'ak', _sonar_ping(i))
                    for i, r in enumerate(SONAR_GEOM['radii']))


# ---------------------------------------------------------------- whole-body motion

SWAY = (f'<animateTransform attributeName="transform" type="rotate" values="-2.5 21 57; 2.5 21 57; -2.5 21 57" '
        f'dur="{DUR}s" repeatCount="indefinite" {EASE}/>')

HEAD_SHAKE = ('<animateTransform attributeName="transform" type="rotate" '
              'values="0 21 57; 0 21 57; -2.5 21 57; 2.5 21 57; -2.5 21 57; 2.5 21 57; 0 21 57; 0 21 57" '
              f'keyTimes="0; 0.5; 0.56; 0.64; 0.72; 0.8; 0.86; 1" dur="{DUR}s" repeatCount="indefinite" '
              'calcMode="spline" keySplines="0 0 1 1; 0.4 0 0.6 1; 0.4 0 0.6 1; 0.4 0 0.6 1; 0.4 0 0.6 1; 0.4 0 0.6 1; 0 0 1 1"/>')


# ---------------------------------------------------------------- assembly

STYLE = '''<style>
.s{fill:var(--text,#1f2328)} .r{fill:var(--removed,#cf222e)} .a{fill:var(--added,#1a7f37)} .rk{stroke:var(--removed,#cf222e)} .ak{stroke:var(--added,#1a7f37)} .sk{stroke:var(--text,#1f2328)}
@media (prefers-color-scheme: dark){ .s{fill:var(--text,#e6edf3)} .r{fill:var(--removed,#f85149)} .a{fill:var(--added,#3fb950)} .rk{stroke:var(--removed,#f85149)} .ak{stroke:var(--added,#3fb950)} .sk{stroke:var(--text,#e6edf3)} }
</style>'''


def build(name, width, motion, eye, prop, waggle, with_confetti=False, still=False):
    """`still`: the same picture with no SMIL element anywhere (`motion` and `prop` must be passed already
    still, `motion` as ''), for prefers-reduced-motion — see `web_stills()`."""
    body, (cx, cy, r) = load_logo()
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {SIZE}" width="{width}" height="{SIZE}">
{STYLE}
<defs>{face_mask(name, eye(cx, cy, r))}</defs>
<g transform="scale({K}) translate({SNAKE_X:.2f} {SNAKE_Y:.2f})">
  <g>
    {motion}
    {tongue(waggle, still)}
    <path class="s" d="{body}" mask="url(#face-{name})"/>
    {prop}
  </g>
</g>
{confetti(width, still) if with_confetti else ''}
</svg>
'''


def build_still(name, eye, prop, tongue=True):
    """A still in the favicon's frame: same viewBox, same translate, so it is the favicon with the diff
    lines replaced by `prop` and the eye by `eye`. `tongue` is `True` for the ordinary still, fully-out
    tongue, `False` for none at all (`sleeping`/`sonar` — #78, neither reaction shows one), or a
    ready-made element string for a custom one (`all-viewed`'s own animated `allviewed_tongue()`)."""
    body, (cx, cy, r) = load_logo()
    tongue_el = tongue_out() if tongue is True else '' if tongue is False else tongue
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
{STYLE}
<defs>{face_mask(name, eye(cx, cy, r))}</defs>
<g transform="translate(-1.45 1.38)">
  {tongue_el}
  <path class="s" d="{body}" mask="url(#face-{name})"/>
  {prop}
</g>
</svg>
'''


def reactions():
    return {
        'approve': build('approve', WIDTH, SWAY, eye_arc, hat(), waggle=True),
        'approve-confetti': build('approve-confetti', WIDTH, SWAY, eye_arc, hat(), waggle=True, with_confetti=True),
        'comment': build('comment', WIDTH, SWAY, eye_round, bubble('ak'), waggle=True),
        'change-request': build('change-request', WIDTH, HEAD_SHAKE, eye_half, bubble('rk'), waggle=False),
    }


def web_stills():
    """`<name>-still` for each of WEB_REACTIONS: built without SMIL from the start (not stripped afterwards),
    so each part can pick its still value — see `hat`, `bubble`, `confetti`. Body sway is 0 and the
    tongue carries no transform (what is left once SMIL is removed: a fully out tongue), so `motion` is empty."""
    return {
        'approve-confetti-still': build('approve-confetti-still', WIDTH, '', eye_arc, hat(still=True),
                                        waggle=True, with_confetti=True, still=True),
        'comment-still': build('comment-still', WIDTH, '', eye_round, bubble('ak', still=True),
                               waggle=True, still=True),
        'change-request-still': build('change-request-still', WIDTH, '', eye_half, bubble('rk', still=True),
                                      waggle=False, still=True),
    }


def stills():
    return {
        'all-viewed': build_still('all-viewed', eye_arc, check_in_c(), tongue=allviewed_tongue()),
        # #78's two dedicated EmptyMark stills — neither shows a tongue.
        'sleeping': build_still('sleeping', eye_sleep, zz(), tongue=False),
        'sonar': build_still('sonar', eye_round, sonar(), tongue=False),
    }


def main(argv):
    all_svgs = {**reactions(), **stills(), **web_stills()}
    if len(argv) >= 2 and argv[0] == '--stdout':
        sys.stdout.write(all_svgs[argv[1]])
        return
    OUT_DIR.mkdir(exist_ok=True)
    rxns = reactions()
    for name, svg in rxns.items():
        (OUT_DIR / f'{name}.svg').write_text(svg, newline='\n')
        print(f'wrote {OUT_DIR / f"{name}.svg"}')
    all_stills = stills()
    ALL_VIEWED.write_text(all_stills['all-viewed'], newline='\n')
    print(f'wrote {ALL_VIEWED}')
    SLEEPING.write_text(all_stills['sleeping'], newline='\n')
    print(f'wrote {SLEEPING}')
    SONAR.write_text(all_stills['sonar'], newline='\n')
    print(f'wrote {SONAR}')

    WEB_REACTIONS_DIR.mkdir(exist_ok=True)
    for name in WEB_REACTIONS:
        (WEB_REACTIONS_DIR / f'{name}.svg').write_text(rxns[name], newline='\n')
        print(f'wrote {WEB_REACTIONS_DIR / f"{name}.svg"}')
    # the still variants (prefers-reduced-motion: reduce), web/public/reactions/ only
    for name, svg in web_stills().items():
        (WEB_REACTIONS_DIR / f'{name}.svg').write_text(svg, newline='\n')
        print(f'wrote {WEB_REACTIONS_DIR / f"{name}.svg"}')


if __name__ == '__main__':
    main(sys.argv[1:])
