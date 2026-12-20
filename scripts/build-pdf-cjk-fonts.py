#!/usr/bin/env python3
"""
Builds the CJK fallback fonts of the binary PDF (src/server/services/pdf-font.ts, "CJK fallback"):

- public/pdf-fonts/noto-sans-jp.ttf.gz: Noto Sans JP Regular, cut down to kana, CJK punctuation,
  fullwidth forms and every character of Windows-932 (JIS X 0208 levels 1 and 2 plus the NEC and IBM
  extensions): the kanji of practically every Japanese business name.
- public/pdf-fonts/noto-sans-sc.ttf.gz: Noto Sans SC Regular, cut down to the GB 2312 characters the
  Japanese font doesn't have (simplified Chinese hanzi).
- public/pdf-fonts/noto-sans-kr.ttf.gz: Noto Sans KR Regular, cut down to the 2,350 Hangul syllables
  of KS X 1001 and the compatibility jamo.

They're static assets, not part of the Worker bundle: together they are about 2.2 MB gzipped, and the
Worker's whole budget is 2.5 MB (scripts/check-worker-size.mjs). The PDF renderer reads them through
the ASSETS binding only when a document has CJK text, and embeds just the glyphs it uses.

Regular only: bold CJK text is drawn in the regular weight (a second weight would double the size).

License: Noto Sans JP, SC and KR are (c) The Noto Project Authors, SIL Open Font License 1.1
(public/pdf-fonts/OFL.txt; see NOTICE). Noto has no Reserved Font Names.

Needs Python 3 with fontTools (`pip install fonttools`). Run from the repo root:
    python3 scripts/build-pdf-cjk-fonts.py
"""

import gzip
import hashlib
import io
import pathlib
import urllib.request

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

# google/fonts, pinned: (file, commit, sha256 of the variable font).
SOURCES = {
    "jp": (
        "ofl/notosansjp/NotoSansJP%5Bwght%5D.ttf",
        "66a36c8c94b1a5d992ee4e7f392fccfe4945767c",
        "c2f3b4d463500a2ddcd3849cded1fceeb9fd6d1c32e6cbecd568453ba50fc68f",
    ),
    "sc": (
        "ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf",
        "a85815a42757630ce188fdad368c2dfc444d4773",
        "a3041811a78c361b1de50f953c805e0244951c21c5bd412f7232ef0d899af0da",
    ),
    "kr": (
        "ofl/notosanskr/NotoSansKR%5Bwght%5D.ttf",
        "b38c5c93af322c45f633e17ac440ec1e6c94d489",
        "194018e6b2b293a7964f037b25c0249ce1418bc9ab3c971060a03aa57861e252",
    ),
}
OUT = pathlib.Path("public/pdf-fonts")


def dbcs(encoding: str, leads, trails) -> set[str]:
    """Every CJK character (U+2E80 and up) of a double-byte encoding."""
    chars = set()
    for lead in leads:
        for trail in trails:
            try:
                ch = bytes([lead, trail]).decode(encoding)
            except UnicodeDecodeError:
                continue
            if len(ch) == 1 and ord(ch) >= 0x2E80:
                chars.add(ch)
    return chars


def character_sets() -> dict[str, set[str]]:
    jp = dbcs("cp932", [*range(0x81, 0xA0), *range(0xE0, 0xFD)], range(0x40, 0xFD))
    jp |= {chr(c) for c in [*range(0x3000, 0x3100), *range(0x31F0, 0x3200), *range(0xFF00, 0xFFF0)]}
    sc = dbcs("gb2312", range(0xA1, 0xF8), range(0xA1, 0xFF)) - jp
    kr = {
        c
        for c in dbcs("euc_kr", range(0xA1, 0xFF), range(0xA1, 0xFF))
        if 0xAC00 <= ord(c) <= 0xD7A3 or 0x3130 <= ord(c) <= 0x318F
    }
    return {"jp": jp, "sc": sc, "kr": kr}


def build(key: str, chars: set[str]) -> bytes:
    path, commit, sha256 = SOURCES[key]
    with urllib.request.urlopen(f"https://github.com/google/fonts/raw/{commit}/{path}") as res:
        data = res.read()
    if hashlib.sha256(data).hexdigest() != sha256:
        raise SystemExit(f"{path}: checksum mismatch")
    font = instancer.instantiateVariableFont(TTFont(io.BytesIO(data), recalcTimestamp=False), {"wght": 400}, updateFontNames=True)
    options = subset.Options()
    options.layout_features = []
    options.drop_tables += ["GSUB", "GPOS", "GDEF", "BASE", "DSIG", "STAT", "meta", "vhea", "vmtx", "VORG"]
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    options.hinting = False
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=[ord(c) for c in chars])
    subsetter.subset(font)
    out = io.BytesIO()
    font.save(out)
    return gzip.compress(out.getvalue(), compresslevel=9, mtime=0)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for key, chars in character_sets().items():
        target = OUT / f"noto-sans-{key}.ttf.gz"
        target.write_bytes(build(key, chars))
        print(f"wrote {target} ({len(chars)} characters, {target.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
