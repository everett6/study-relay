#!/usr/bin/env python3
"""Deterministically render Study Flow web and browser-extension icons from SVG."""

from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

from PIL import Image, IcoImagePlugin

SVG_NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", SVG_NS)

REPO_ROOT = Path(__file__).resolve().parents[2]
WEB_PUBLIC_DIR = REPO_ROOT / "web" / "public"
EXT_ICONS_DIR = REPO_ROOT / "extension" / "assets" / "icons"
CANONICAL_SVG = WEB_PUBLIC_DIR / "icon.svg"
PINNED_TAB_SVG = WEB_PUBLIC_DIR / "safari-pinned-tab.svg"

PNG_TARGETS: list[tuple[int, list[Path]]] = [
    (16, [WEB_PUBLIC_DIR / "favicon-16x16.png", EXT_ICONS_DIR / "icon-16.png"]),
    (32, [WEB_PUBLIC_DIR / "favicon-32x32.png", EXT_ICONS_DIR / "icon-32.png"]),
    (48, [WEB_PUBLIC_DIR / "favicon-48x48.png", EXT_ICONS_DIR / "icon-48.png"]),
    (128, [EXT_ICONS_DIR / "icon-128.png"]),
    (192, [WEB_PUBLIC_DIR / "icon-192.png"]),
    (512, [WEB_PUBLIC_DIR / "icon-512.png"]),
]


def find_inkscape() -> str:
    """Return the path to the Inkscape CLI binary."""
    candidate = shutil.which("inkscape") or "/usr/bin/inkscape"
    if not Path(candidate).is_file():
        raise FileNotFoundError(f"Inkscape binary not found at {candidate}")
    return candidate


def render_svg_to_png(
    inkscape_bin: str,
    svg_path: Path,
    out_path: Path,
    size: int,
    *,
    color_mode: str = "RGBA_8",
) -> None:
    """Render an SVG page cleanly to an exact size x size PNG via Inkscape."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        inkscape_bin,
        str(svg_path),
        "--export-type=png",
        "--export-area-page",
        f"--export-width={size}",
        f"--export-height={size}",
        f"--export-png-color-mode={color_mode}",
        "--export-overwrite",
        f"--export-filename={out_path}",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Inkscape failed ({proc.returncode}) for {out_path.name}:\n{proc.stderr.strip()}"
        )


def build_apple_touch_svg(source_svg: Path, dest_svg: Path) -> None:
    """Build an opaque full-bleed square SVG variant for iOS/macOS apple-touch-icon."""
    tree = ET.parse(source_svg)
    root = tree.getroot()

    # Remove rounded-corner clip and inner border stroke so the gradient fills 100% edge-to-edge.
    for elem in list(root):
        tag = elem.tag.rsplit("}", 1)[-1]
        if tag == "g":
            if "clip-path" in elem.attrib:
                del elem.attrib["clip-path"]
            for child in list(elem):
                ctag = child.tag.rsplit("}", 1)[-1]
                if ctag == "rect":
                    if child.attrib.get("fill") == "none":
                        elem.remove(child)
                    else:
                        child.set("rx", "0")
                        child.set("ry", "0")
        elif tag == "path" and elem.attrib.get("id") in ("study-wave", "focus-spark"):
            # Slight inset (0.92x) gives clean breathing room inside iOS squircle masks.
            elem.set("transform", "translate(256 256) scale(0.92) translate(-256 -256)")

    tree.write(dest_svg, encoding="utf-8", xml_declaration=True)


def generate_favicon_ico(
    png_16: Path, png_32: Path, png_48: Path, ico_path: Path
) -> None:
    """Package exact 16x16, 32x32, and 48x48 frames into a multi-resolution favicon.ico."""
    with (
        Image.open(png_16) as im16,
        Image.open(png_32) as im32,
        Image.open(png_48) as im48,
    ):
        r16 = im16.convert("RGBA")
        r32 = im32.convert("RGBA")
        r48 = im48.convert("RGBA")
        r48.save(
            ico_path,
            format="ICO",
            sizes=[(16, 16), (32, 32), (48, 48)],
            append_images=[r16, r32],
        )


def verify_outputs() -> None:
    """Verify dimensions, opacity, ICO embedded frames, and SVG files."""
    for expected_size, paths in PNG_TARGETS:
        for path in paths:
            with Image.open(path) as img:
                if img.size != (expected_size, expected_size):
                    raise AssertionError(
                        f"{path}: expected {(expected_size, expected_size)}, got {img.size}"
                    )

    apple_icon = WEB_PUBLIC_DIR / "apple-touch-icon.png"
    with Image.open(apple_icon) as img:
        if img.size != (180, 180):
            raise AssertionError(f"{apple_icon}: expected (180, 180), got {img.size}")
        if img.mode == "RGBA":
            alpha_min, _ = img.getchannel("A").getextrema()
            if alpha_min < 255:
                raise AssertionError(f"{apple_icon}: found transparent pixels (min alpha={alpha_min})")
        elif img.mode != "RGB":
            raise AssertionError(f"{apple_icon}: unexpected mode {img.mode}")

    ico_path = WEB_PUBLIC_DIR / "favicon.ico"
    with open(ico_path, "rb") as fp:
        ico = IcoImagePlugin.IcoFile(fp)
        sizes = set(ico.sizes())
        expected_ico_sizes = {(16, 16), (32, 32), (48, 48)}
        if sizes != expected_ico_sizes:
            raise AssertionError(
                f"{ico_path}: expected embedded sizes {expected_ico_sizes}, got {sizes}"
            )

    for svg_path in (CANONICAL_SVG, EXT_ICONS_DIR / "icon.svg", PINNED_TAB_SVG):
        if not svg_path.is_file() or svg_path.stat().st_size == 0:
            raise AssertionError(f"Missing or empty SVG: {svg_path}")
        ET.parse(svg_path)


def main() -> int:
    if not CANONICAL_SVG.is_file():
        raise FileNotFoundError(f"Canonical SVG missing: {CANONICAL_SVG}")

    inkscape_bin = find_inkscape()
    WEB_PUBLIC_DIR.mkdir(parents=True, exist_ok=True)
    EXT_ICONS_DIR.mkdir(parents=True, exist_ok=True)

    shutil.copyfile(CANONICAL_SVG, EXT_ICONS_DIR / "icon.svg")

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = Path(tmpdir)
        for size, targets in PNG_TARGETS:
            rendered = tmp / f"icon-{size}.png"
            render_svg_to_png(inkscape_bin, CANONICAL_SVG, rendered, size, color_mode="RGBA_8")
            for target in targets:
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(rendered, target)

        apple_svg = tmp / "apple-touch-icon.svg"
        apple_raw = tmp / "apple-touch-icon-raw.png"
        build_apple_touch_svg(CANONICAL_SVG, apple_svg)
        render_svg_to_png(inkscape_bin, apple_svg, apple_raw, 180, color_mode="RGB_8")
        with Image.open(apple_raw) as raw_img:
            raw_img.convert("RGB").save(WEB_PUBLIC_DIR / "apple-touch-icon.png", format="PNG")

    generate_favicon_ico(
        WEB_PUBLIC_DIR / "favicon-16x16.png",
        WEB_PUBLIC_DIR / "favicon-32x32.png",
        WEB_PUBLIC_DIR / "favicon-48x48.png",
        WEB_PUBLIC_DIR / "favicon.ico",
    )

    verify_outputs()
    print("Generated and verified all web and extension Study Flow icons successfully.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
