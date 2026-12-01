#!/usr/bin/env python3
"""build:brand — cut the site's icons from the one brand logo.

  bun run build:brand

`public/brand/one-coin-logo.webp` is the lockup: the coin mascot standing on the
ONE-COIN STUDIOS wordmark, with hands, feet and sparkles around it. The header,
the tab, the touch icon and the manifest all show the coin alone, so this crops
it to its own dark rim — clipping exactly on that edge removes the limbs and the
sparkles without a visible cut — and writes:

  public/brand/one-coin-mark.png      512px, transparent: the manifest's icon
  public/brand/one-coin-mark-64.png    64px, transparent: the header, drawn at 32px
  public/brand/one-coin-mark-144.png  144px, transparent: the play page badge, drawn at 72px
  public/brand/favicon-192.png        192px, transparent: manifest
  public/brand/favicon-32.png          32px, transparent: the tab
  public/brand/apple-touch-icon.png   180px on cream: iOS paints transparency black
  public/brand/favicon.ico         16/32/48: the legacy tab request

The set is stamped with the logo it came from: every run records the source's
SHA-256 in scripts/lib/brand-source.json, and check:brand compares that against
the logo on disk. Replace the artwork without regenerating and the check fails,
so a new logo cannot ship beside icons cut from the old one.

The 512px mark is only for the manifest: the pages draw it at 32 and 72 px, so
each gets a copy cut to its own size rather than the 512px file.

The compression lives here and nowhere else, because this is the only script
allowed to write these files. A straight re-export of the artwork is ~160 kB of
PNG for something drawn at 32–72 px: a 3x3 median drops the render's grain,
colour is capped at six bits a channel, and fully transparent pixels lose the
colour hidden under them. That is about half the bytes with no visible change at
512 px, and none at all at icon size. The result is then measured against
scripts/lib/brand-budgets.json and refused if it is over, so regenerating cannot
quietly put the heavy file back. check:brand enforces the same budgets on the
files as committed.

Needs Python 3 and Pillow (`python3 -m pip install pillow`). CI does not run
this: check:brand inspects the committed files instead, so a push never depends
on a local Python install.

Exits 0 when every file is written within its budget, 1 when one is over,
2 on bad usage.
"""
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BRAND = ROOT / "public" / "brand"
SOURCE = BRAND / "one-coin-logo.webp"
BUDGETS = ROOT / "scripts" / "lib" / "brand-budgets.json"
RECORD = ROOT / "scripts" / "lib" / "brand-source.json"

# The coin's silhouette inside the logo, measured once from the artwork: the
# outer edge of its dark rim. Clipping on that radius is what removes the hands,
# the feet and the sparkles.
CX, CY, R = 640, 411, 274
PADDING = 0.075  # breathing room around the coin, as a share of its diameter
SUPERSAMPLE = 4  # the clip mask is drawn oversampled, so its edge is smooth
CREAM = (251, 243, 226)  # --cream; the touch icon has no alpha to rely on
SIZE = 512  # the mark's size, and what the manifest advertises
HEADER_SIZE = 64  # 2x the 32px the header draws, so it is crisp on a retina screen
BADGE_SIZE = 144  # 2x the 72px the play page's empty-state badge draws


def usage():
    print(
        "\n".join(
            [
                "Usage",
                "  bun run build:brand",
                "",
                "  Regenerates the brand icon set in public/brand/ from",
                "  one-coin-logo.webp: the 512px mark the manifest uses, the 64px",
                "  copy the header draws at 32px, the 144px copy the play badge",
                "  draws at 72px, the 192 and 32px favicons, the 180px touch icon",
                "  and favicon.ico.",
                "  Records the logo's SHA-256 in scripts/lib/brand-source.json, so",
                "  check:brand can tell whether the set still matches the artwork,",
                "  and fails if a file lands over its budget in",
                "  scripts/lib/brand-budgets.json.",
                "",
                "  Needs Python 3 with Pillow: python3 -m pip install pillow",
                "",
                "Exits 0 when every file is written within budget, 1 when one is",
                "over, 2 on bad usage.",
            ]
        )
    )


def fail(message):
    print(message, file=sys.stderr)
    return 1


def main(argv):
    if "--help" in argv or "-h" in argv:
        usage()
        return 0

    unknown = next((arg for arg in argv if arg.startswith("-")), None)
    if unknown:
        print(f"Unknown option {unknown}", file=sys.stderr)
        return 2

    try:
        from PIL import Image, ImageDraw, ImageFilter
    except ImportError:
        print(
            "build:brand needs Pillow: python3 -m pip install pillow",
            file=sys.stderr,
        )
        return 2

    if not SOURCE.exists():
        print(f"Missing {SOURCE.relative_to(ROOT)}", file=sys.stderr)
        return 1

    budgets = json.loads(BUDGETS.read_text())
    written = []

    def write(image, name, **options):
        path = BRAND / name
        image.save(path, **options)
        written.append((name, path.stat().st_size))
        return path

    # Crop the coin out of the lockup and clip it to its own rim.
    side = round(2 * R * (1 + 2 * PADDING))
    left = round(CX - side / 2)
    top = round(CY - side / 2)
    coin = Image.open(SOURCE).convert("RGB")
    coin = coin.crop((left, top, left + side, top + side)).convert("RGBA")

    mask = Image.new("L", (side * SUPERSAMPLE, side * SUPERSAMPLE), 0)
    ImageDraw.Draw(mask).ellipse(
        (
            (side / 2 - R) * SUPERSAMPLE,
            (side / 2 - R) * SUPERSAMPLE,
            (side / 2 + R) * SUPERSAMPLE,
            (side / 2 + R) * SUPERSAMPLE,
        ),
        fill=255,
    )
    coin.putalpha(mask.resize((side, side), Image.LANCZOS))

    master = coin.resize((SIZE, SIZE), Image.LANCZOS)

    def lean(image):
        """Smooth the render grain, cap colour precision, clear hidden colour."""
        smoothed = image.filter(ImageFilter.MedianFilter(3))
        red, green, blue, alpha = smoothed.split()
        step = lambda value: (value // 4) * 4  # noqa: E731 - six bits a channel
        colour = Image.merge("RGB", (red.point(step), green.point(step), blue.point(step)))
        hidden = alpha.point(lambda value: 255 if value == 0 else 0)
        colour.paste((0, 0, 0), mask=hidden)
        return Image.merge("RGBA", (*colour.split(), alpha))

    # Every page copy goes through the same treatment, so the small ones cannot
    # pick up a fringe the 512px mark does not have.
    def copy_at(size, name):
        source = master if size == SIZE else master.resize((size, size), Image.LANCZOS)
        write(lean(source), name, optimize=True, compress_level=9)

    copy_at(SIZE, "one-coin-mark.png")
    copy_at(HEADER_SIZE, "one-coin-mark-64.png")
    copy_at(BADGE_SIZE, "one-coin-mark-144.png")
    write(master.resize((192, 192), Image.LANCZOS), "favicon-192.png", optimize=True)
    write(master.resize((32, 32), Image.LANCZOS), "favicon-32.png", optimize=True)

    touch = Image.new("RGBA", (180, 180), CREAM + (255,))
    touch.alpha_composite(master.resize((180, 180), Image.LANCZOS))
    write(touch.convert("RGB"), "apple-touch-icon.png", optimize=True)

    write(
        master.resize((48, 48), Image.LANCZOS),
        "favicon.ico",
        sizes=[(16, 16), (32, 32), (48, 48)],
    )

    print(f"\nBrand icons  {BRAND.relative_to(ROOT)}/")
    over = []
    for name, size in written:
        limit = budgets.get(name)
        verdict = "over budget" if limit is not None and size > limit else f"budget {limit / 1024:.1f} kB"
        print(f"  {name:24s} {size / 1024:7.1f} kB  {verdict}")
        if limit is not None and size > limit:
            over.append(name)

    if over:
        return fail(
            f"\n{', '.join(over)} over budget — nothing should be shipped at the "
            "old size. Keep the compression in this script.\n"
        )

    # Only a complete, in-budget set is stamped: an aborted run leaves the old
    # hash in place, so check:brand keeps failing until regeneration succeeds.
    digest = hashlib.sha256(SOURCE.read_bytes()).hexdigest()
    record = {
        "source": SOURCE.relative_to(ROOT).as_posix(),
        "sha256": digest,
    }
    RECORD.write_text(json.dumps(record, indent=2) + "\n")

    print(f"\nWrote {len(written)} files, all within budget.")
    print(f"Stamped {record['source']} sha256:{(digest[:12])}…\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
