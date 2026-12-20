#!/usr/bin/env python3
"""
Builds the emoji fallback font of the binary PDF (src/server/services/pdf-font.ts, "Emoji fallback"):

- public/pdf-fonts/noto-emoji.ttf.gz: Noto Emoji (the monochrome outline font) at weight 400, cut
  down to the single-code-point emoji (no skin-tone, flag, keycap or joiner sequences: the PDF
  renderer draws a sequence's base emoji), scaled to 1000 units per em like Noto Sans so its glyphs
  can go into the same embedded subset font.

It is a static asset, not part of the Worker bundle. The PDF renderer reads it through the ASSETS
binding only when a document has emoji, and embeds just the glyphs it uses.

License: Noto Emoji is (c) Google LLC / The Noto Project Authors, SIL Open Font License 1.1
(public/pdf-fonts/OFL.txt; see NOTICE). Noto has no Reserved Font Names.

Needs Python 3 with fontTools (`pip install fonttools`). Run from the repo root:
    python3 scripts/build-pdf-emoji-font.py
"""

import gzip
import hashlib
import io
import pathlib
import urllib.request

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.ttLib.scaleUpem import scale_upem
from fontTools.varLib import instancer

# google/fonts, pinned: (file, commit, sha256 of the variable font).
SOURCE = (
    "ofl/notoemoji/NotoEmoji%5Bwght%5D.ttf",
    "b979dba422e445492b0eb9951ac52ee0b4d648c3",
    "de6c18832938afc99caf132b39d6a30a19bac7f2e812e28db2535b4608d27551",
)
OUT = pathlib.Path("public/pdf-fonts/noto-emoji.ttf.gz")


def wanted(cp: int) -> bool:
    """Emoji drawn on their own: not ASCII or Latin-1 (Noto Sans draws those), not sequence parts."""
    if cp < 0x2000:
        return False
    if 0x1F1E6 <= cp <= 0x1F1FF or 0x1F3FB <= cp <= 0x1F3FF:  # flag letters, skin tones
        return False
    if cp in (0x200D, 0x20E3, 0xFE0E, 0xFE0F) or 0xE0020 <= cp <= 0xE007F:  # joiners, keycap, tags
        return False
    return True


def main() -> None:
    path, commit, sha256 = SOURCE
    with urllib.request.urlopen(f"https://github.com/google/fonts/raw/{commit}/{path}") as res:
        data = res.read()
    if hashlib.sha256(data).hexdigest() != sha256:
        raise SystemExit(f"{path}: checksum mismatch")
    font = instancer.instantiateVariableFont(
        TTFont(io.BytesIO(data), recalcTimestamp=False), {"wght": 400}, updateFontNames=True
    )
    unicodes = [cp for cp in font.getBestCmap() if wanted(cp)]
    options = subset.Options()
    options.layout_features = []
    options.drop_tables += ["GSUB", "GPOS", "GDEF", "BASE", "DSIG", "STAT", "meta", "vhea", "vmtx", "VORG"]
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    options.hinting = False
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=unicodes)
    subsetter.subset(font)
    scale_upem(font, 1000)
    out = io.BytesIO()
    font.save(out)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_bytes(gzip.compress(out.getvalue(), compresslevel=9, mtime=0))
    print(f"wrote {OUT} ({len(unicodes)} characters, {OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
