"""Build transparent brand assets from branding/lume-logo-original.jpg.

Usage (from repo root):
    python scripts/branding/build_brand_assets.py

Outputs:
    branding/lume-logo-transparent.png   navy wordmark, transparent background (light UIs / docs)
    src/assets/lume-logo-light.png       light wordmark + accent colors, transparent (dark UIs)
    branding/lume-icon-1024.png          rounded-square app icon source (for `pnpm tauri icon`)
    public/favicon.png                   64px favicon
"""

from __future__ import annotations

import math
from collections import deque
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "branding" / "lume-logo-original.jpg"

WHITE = (255, 255, 255)
NAVY = (55, 66, 84)
LIGHT = (241, 245, 250)
ACCENTS = [
    (128, 216, 232),  # blue bar
    (128, 228, 199),  # teal / green bar
    (252, 160, 132),  # orange dot
]


def ink(pixel: tuple[int, int, int]) -> tuple[int, int, int]:
    return (255 - pixel[0], 255 - pixel[1], 255 - pixel[2])


def norm2(v: tuple[int, int, int]) -> int:
    return v[0] * v[0] + v[1] * v[1] + v[2] * v[2]


def dot(a: tuple[int, int, int], b: tuple[int, int, int]) -> int:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


NAVY_V = ink(NAVY)
ACCENT_V = [ink(c) for c in ACCENTS]


def nearest_accent(v: tuple[int, int, int]) -> tuple[int, int, int]:
    # Compare directions on the white-blend line; scale-invariant (cosine).
    best = 0
    best_score = -1e9
    vn = math.sqrt(norm2(v)) or 1.0
    for i, av in enumerate(ACCENT_V):
        an = math.sqrt(norm2(av))
        score = dot(v, av) / (vn * an)
        if score > best_score:
            best_score = score
            best = i
    return ACCENT_V[best], ACCENTS[best]


def estimate_alpha(v: tuple[int, int, int], core_v: tuple[int, int, int]) -> float:
    a = dot(v, core_v) / norm2(core_v)
    # Suppress JPEG noise around the glyph edges.
    a = (a - 0.035) / 0.965
    return max(0.0, min(1.0, a))


def rgba_for(pixel: tuple[int, int, int], light: bool) -> tuple[int, int, int, int]:
    v = ink(pixel)
    d = 255 - min(pixel)
    if d < 9:
        return (0, 0, 0, 0)
    mx = max(v)
    chroma = (mx - min(v)) / mx if mx else 0.0
    if chroma > 0.35:
        core_v, rgb = nearest_accent(v)
        a = estimate_alpha(v, core_v)
        if light:
            return (*rgb, round(a * 255))
        return (*rgb, round(a * 255))
    a = estimate_alpha(v, NAVY_V)
    color = LIGHT if light else NAVY
    return (*color, round(a * 255))


def content_bbox(im: Image.Image) -> tuple[int, int, int, int]:
    px = im.load()
    w, h = im.size
    xs: list[int] = []
    ys: list[int] = []
    for y in range(h):
        for x in range(w):
            if 255 - min(px[x, y]) > 9:
                xs.append(x)
                ys.append(y)
    return min(xs), min(ys), max(xs) + 1, max(ys) + 1


def build_logo(src: Image.Image, light: bool) -> Image.Image:
    rgb = src.convert("RGB")
    x0, y0, x1, y1 = content_bbox(rgb)
    pad = 6
    x0, y0 = max(0, x0 - pad), max(0, y0 - pad)
    x1, y1 = min(rgb.width, x1 + pad), min(rgb.height, y1 + pad)
    sp = rgb.load()
    out = Image.new("RGBA", (x1 - x0, y1 - y0), (0, 0, 0, 0))
    op = out.load()
    for y in range(y0, y1):
        for x in range(x0, x1):
            op[x - x0, y - y0] = rgba_for(sp[x, y], light)
    despeckle(out)
    return out


def despeckle(im: Image.Image, min_area: int = 10, alpha_floor: int = 12) -> None:
    """Drop isolated JPEG-noise pixels that are not attached to any glyph."""
    px = im.load()
    w, h = im.size
    seen = [[False] * w for _ in range(h)]
    for y in range(h):
        for x in range(w):
            if seen[y][x] or px[x, y][3] <= alpha_floor:
                continue
            queue = deque([(x, y)])
            seen[y][x] = True
            cells: list[tuple[int, int]] = []
            while queue:
                cx, cy = queue.popleft()
                cells.append((cx, cy))
                for dx in (-1, 0, 1):
                    for dy in (-1, 0, 1):
                        nx, ny = cx + dx, cy + dy
                        if (
                            0 <= nx < w
                            and 0 <= ny < h
                            and not seen[ny][nx]
                            and px[nx, ny][3] > alpha_floor
                        ):
                            seen[ny][nx] = True
                            queue.append((nx, ny))
            if len(cells) < min_area:
                for cx, cy in cells:
                    px[cx, cy] = (0, 0, 0, 0)


def rounded_icon(logo: Image.Image, size: int = 1024) -> Image.Image:
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    radius = 224
    mask = Image.new("L", (size * 4, size * 4), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, size * 4 - 1, size * 4 - 1), radius=radius * 4, fill=255
    )
    mask = mask.resize((size, size), Image.LANCZOS)
    bg = Image.new("RGBA", (size, size), (250, 251, 253, 255))
    canvas.paste(bg, (0, 0), mask)

    target_w = 772
    scale = target_w / logo.width
    target_h = round(logo.height * scale)
    scaled = logo.resize((target_w, target_h), Image.LANCZOS)
    x = (size - target_w) // 2
    y = (size - target_h) // 2
    canvas.alpha_composite(scaled, (x, y))
    return canvas


def main() -> None:
    src = Image.open(SRC)
    navy_logo = build_logo(src, light=False)
    light_logo = build_logo(src, light=True)

    dark_out = ROOT / "branding" / "lume-logo-transparent.png"
    navy_logo.save(dark_out)

    light_out = ROOT / "src" / "assets" / "lume-logo-light.png"
    light_out.parent.mkdir(parents=True, exist_ok=True)
    light_logo.save(light_out)

    icon = rounded_icon(navy_logo)
    icon_out = ROOT / "branding" / "lume-icon-1024.png"
    icon.save(icon_out)

    favicon_dir = ROOT / "public"
    favicon_dir.mkdir(exist_ok=True)
    icon.resize((64, 64), Image.LANCZOS).save(favicon_dir / "favicon.png")

    print(f"logo  : {navy_logo.size[0]}x{navy_logo.size[1]} -> {dark_out}")
    print(f"light : {light_logo.size[0]}x{light_logo.size[1]} -> {light_out}")
    print(f"icon  : {icon.size[0]}x{icon.size[1]} -> {icon_out}")


if __name__ == "__main__":
    main()
