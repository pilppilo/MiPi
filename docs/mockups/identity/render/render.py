"""Renders the avatars, icons and flat marks for MIPI-223. Python 3, `pip install numpy scipy opencv-python-headless`.

    python3 docs/mockups/identity/render/render.py <out-dir>

One rule: every bot shares one body, finish and eyes; only the top edge (TOP) and the colour (COLOURS) change.
"""

import os
import sys

import cv2
import numpy as np
from scipy.ndimage import gaussian_filter1d
from scipy.sparse import coo_matrix
from scipy.sparse.linalg import spsolve

S = 1400  # working pixels
VIEW = 230  # drawing units across; the body is about 160 wide, from (0, 12), drawn at an offset of (35, 42)
U = S / VIEW


def smooth(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def gauss(u, m, s):
    return np.exp(-(((u - m) / s) ** 2))


# How far the top edge drops across the width, u = -1 (left) to 1 (right). Rows of avatars.webp, in order.
TOP = {
    "dip": lambda u: 22 * gauss(u, 0, 0.49),
    "dome": lambda u: 34 * np.abs(u) ** 2.1,
    "peak": lambda u: 40 * (np.sqrt(u * u + 0.03) - 0.17),
    "slope": lambda u: 17 * (1 + u) - 2,
    "crown": lambda u: 6.5 * (1 - np.cos(2.75 * np.pi * u)) * (np.abs(u) < 0.727) + 14 * smooth(0.727, 1.05, np.abs(u)),
    "tabs": lambda u: 20 * (1 - smooth(0.30, 0.62, np.abs(u))),
    "crest": lambda u: 26 * (1 - gauss(u, -0.42, 0.44)),
    "flat": lambda u: 10 + 0 * u,
}
# Name, lit colour, shadow colour. Columns of avatars.webp, in order.
COLOURS = [
    ("jade", "#63c2a0", "#125240"),
    ("sky", "#7db4d2", "#1f5472"),
    ("rose", "#d898a8", "#74344a"),
    ("straw", "#efcf6a", "#9a6614"),
    ("sand", "#dccbb2", "#84694a"),
    ("lilac", "#aaa3dc", "#453d85"),
    ("clay", "#d98a6a", "#7a3018"),
    ("slate", "#97a3b0", "#3b4654"),
]


def outline(top, n=5.2, a=82, b=64, cy=76, taper=0.05):
    u = np.concatenate([np.linspace(0, 0.93, 220), 1 - np.geomspace(0.07, 1e-5, 220)[1:], [1.0]])
    v = (1 - u**n) ** (1 / n)
    x, y = np.concatenate([-u[::-1], u[1:]]), np.concatenate([v[::-1], v[1:]])
    points = []
    for px, py in [(p, cy - b * q) for p, q in zip(x, y)] + [(p, cy + b * q) for p, q in zip(x[::-1], y[::-1])]:
        if py < cy:
            py += float(top(px)) * (cy - py) / b
        points.append((80 + a * px * (1 - taper * ((py - (cy - b)) / (2 * b))), py))
    return points


def mask(name):
    m = np.zeros((S, S), np.uint8)
    p = np.array([((x + 35) * U, (y + 42) * U) for x, y in outline(TOP[name])])
    cv2.fillPoly(m, [np.int32(p * 16)], 255, cv2.LINE_AA, 4)
    hard = (cv2.GaussianBlur(m.astype(np.float32), (0, 0), 3 * U) > 124).astype(np.float32) * 255
    return cv2.GaussianBlur(hard, (0, 0), 2.2 * U)


def height(m, reach=34):
    """An inflated surface: a screened Poisson solve gives a flat plateau with soft shoulders and no creases."""
    n = 350
    inside = cv2.resize(m, (n, n), interpolation=cv2.INTER_AREA) > 127
    index = -np.ones((n, n), int)
    ys, xs = np.nonzero(inside)
    count = len(ys)
    index[ys, xs] = np.arange(count)
    k = 1 / (reach * n / VIEW) ** 2
    rows, cols, vals = [np.arange(count)], [np.arange(count)], [np.full(count, 4 + k)]
    for dy, dx in ((0, 1), (0, -1), (1, 0), (-1, 0)):
        q = index[ys + dy, xs + dx]
        g = q >= 0
        rows.append(np.arange(count)[g])
        cols.append(q[g])
        vals.append(np.full(g.sum(), -1.0))
    matrix = coo_matrix((np.concatenate(vals), (np.concatenate(rows), np.concatenate(cols))), shape=(count, count))
    h = np.zeros((n, n), np.float32)
    h[ys, xs] = spsolve(matrix.tocsc(), np.full(count, k))
    return np.sqrt(np.clip(cv2.GaussianBlur(cv2.resize(h, (S, S), interpolation=cv2.INTER_CUBIC), (0, 0), 4), 0, 1))


def linear(colour):
    return (np.array([int(colour[i : i + 2], 16) for i in (1, 3, 5)]) / 255.0) ** 2.2


def render(name, lit, shade, size, highlight=0.06, rim=0.06):
    """One avatar without eyes, as BGRA. Satin: a broad soft key from above, no hard glint."""
    m = mask(name)
    h = cv2.GaussianBlur(height(m), (0, 0), 12)
    gy, gx = np.gradient(h * 60 * U)
    nz = 1 / np.sqrt(gx * gx + gy * gy + 1)
    nx, ny = -gx * nz, -gy * nz

    def light(x, y, z):
        v = np.array([x, y, z]) / np.linalg.norm([x, y, z])
        return nx * v[0] + ny * v[1] + nz * v[2]

    key = np.clip(smooth(-0.55, 1.05, light(-0.25, -0.85, 0.55)), 0, 1)
    key = np.clip(key * (1.08 - 0.26 * np.linspace(0, 1, S)[:, None]), 0, 1)
    rgb = linear(shade)[None, None] * (1 - key[..., None]) + linear(lit)[None, None] * key[..., None]
    glow = smooth(0.80, 1.0, light(-0.30, -0.62, 1.0)) ** 2
    rgb = rgb + (cv2.GaussianBlur(glow.astype(np.float32), (0, 0), 22) * highlight)[..., None]
    rgb = rgb + (smooth(0.45, 1, 1 - nz) * np.clip(-ny, 0, 1) * rim)[..., None]
    alpha = smooth(0.44, 0.56, m / 255.0)[..., None]
    rgb = np.clip(rgb, 0, 1) ** (1 / 2.2) + np.random.default_rng(1).normal(0, 0.004, (S, S, 1))
    out = np.concatenate([np.clip(rgb, 0, 1)[..., ::-1] * alpha, alpha], 2).astype(np.float32)
    out = cv2.resize(out, (size, size), interpolation=cv2.INTER_AREA)
    a = out[..., 3:]
    out[..., :3] = np.where(a > 1e-3, out[..., :3] / np.maximum(a, 1e-3), 0)
    return np.uint8(np.clip(out, 0, 1) * 255)


def flat_path(name):
    """The outline as a smooth SVG path in the 160-unit drawing space."""
    m = cv2.resize(mask(name), (920, 920), interpolation=cv2.INTER_AREA)
    found, _ = cv2.findContours((m > 127).astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    p = gaussian_filter1d(max(found, key=len)[:, 0].astype(float), 5, axis=0, mode="wrap")
    q = p[::24] / 4 - np.array([35, 42]) + 0.12
    n = len(q)
    d = f"M{q[0][0]:.2f} {q[0][1]:.2f}"
    for i in range(n):
        a, b, c, e = q[i - 1], q[i], q[(i + 1) % n], q[(i + 2) % n]
        one, two = b + (c - a) / 6, c - (e - b) / 6
        d += f"C{one[0]:.2f} {one[1]:.2f} {two[0]:.2f} {two[1]:.2f} {c[0]:.2f} {c[1]:.2f}"
    return d + "Z"


def main(out):
    os.makedirs(out, exist_ok=True)
    cell = 400
    sheet = np.zeros((cell * len(TOP), cell * len(COLOURS), 4), np.uint8)
    for r, name in enumerate(TOP):
        for c, (_, lit, shade) in enumerate(COLOURS):
            sheet[r * cell : (r + 1) * cell, c * cell : (c + 1) * cell] = render(name, lit, shade, cell)
    cv2.imwrite(os.path.join(out, "avatars.webp"), sheet, [cv2.IMWRITE_WEBP_QUALITY, 92])
    cv2.imwrite(os.path.join(out, "mipi-1024.png"), render("dip", *COLOURS[0][1:], 1024))
    with open(os.path.join(out, "outlines.json"), "w") as f:
        import json

        json.dump({name: flat_path(name) for name in TOP}, f, indent=2)
        f.write("\n")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "out")
