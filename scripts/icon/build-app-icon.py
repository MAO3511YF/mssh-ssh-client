"""Build the transparent MSSH master icon from the approved pink artwork."""

from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "design" / "icon-final" / "source.png"
MASTER = ROOT / "design" / "icon-final" / "mssh-app-icon-1024.png"
PUBLIC = ROOT / "public"

SIZE = 1024
CORNER_RADIUS = 240
# Pure interior pixels only: the outer glow and anti-aliased pink matte stay out.
ARTWORK_BOX = (11, 2, 390, 392)
SUPERSAMPLE = 4


def rounded_rect_alpha(size: int, radius: int, supersample: int) -> Image.Image:
    grid = size * supersample
    axis = (np.arange(grid, dtype=np.float32) + 0.5) / supersample
    xs, ys = np.meshgrid(axis, axis)
    half = size / 2
    inset = half - radius
    qx = np.abs(xs - half) - inset
    qy = np.abs(ys - half) - inset
    distance = (
        np.hypot(np.maximum(qx, 0), np.maximum(qy, 0))
        + np.minimum(np.maximum(qx, qy), 0)
        - radius
    )
    coverage = (distance <= 0).astype(np.float32)
    coverage = coverage.reshape(size, supersample, size, supersample).mean(axis=(1, 3))
    return Image.fromarray(np.round(coverage * 255).astype(np.uint8), "L")


def resize_icon(icon: Image.Image, size: int) -> Image.Image:
    return icon.resize((size, size), Image.Resampling.LANCZOS)


def write_web_icons(icon: Image.Image) -> None:
    png_targets = {
        "favicon-16.png": 16,
        "favicon-32.png": 32,
        "favicon-48.png": 48,
        "apple-touch-icon.png": 180,
        "icon-192.png": 192,
        "icon-512.png": 512,
    }
    for filename, size in png_targets.items():
        resize_icon(icon, size).save(PUBLIC / filename, optimize=True)
    ico_frames = [
        resize_icon(icon, size) for size in (16, 24, 32, 48, 64, 128, 256)
    ]
    ico_frames[-1].save(
        PUBLIC / "favicon.ico",
        format="ICO",
        append_images=ico_frames[:-1],
        sizes=[frame.size for frame in ico_frames],
    )


def main() -> None:
    source = Image.open(SOURCE).convert("RGB")
    artwork = source.crop(ARTWORK_BOX).resize((SIZE, SIZE), Image.Resampling.LANCZOS)
    artwork = artwork.filter(ImageFilter.UnsharpMask(radius=1.6, percent=65, threshold=2))
    icon = artwork.convert("RGBA")
    icon.putalpha(rounded_rect_alpha(SIZE, CORNER_RADIUS, SUPERSAMPLE))
    MASTER.parent.mkdir(parents=True, exist_ok=True)
    icon.save(MASTER, optimize=True)
    write_web_icons(icon)
    alpha = icon.getchannel("A")
    print(f"saved {MASTER.relative_to(ROOT)} {icon.size} {icon.mode} alpha={alpha.getextrema()}")


if __name__ == "__main__":
    main()
