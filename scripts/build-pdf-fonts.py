#!/usr/bin/env python3
"""
Builds the fonts the binary PDF embeds (src/server/services/pdf-font.ts), as base64:

- pdf-fonts/noto-sans.ts: Noto Sans Regular and Bold, cut down to the characters invoices need
  (Latin with Latin Extended, Greek, Cyrillic, punctuation, currency signs), for documents the
  WinAnsi fonts below can't draw.
- pdf-fonts/standard-fonts.ts: the sans, serif and mono fonts of every other document, regular and
  bold, cut down to WinAnsiEncoding (Latin-1 and the Windows-1252 extras such as the euro sign).
  They're built from Liberation Sans, Serif and Mono 2.1.5, which have the same advance widths as
  Helvetica, Times and Courier, so a document lays out exactly as it did with the standard PDF
  fonts, but the fonts are embedded (PDF/UA-1, and every viewer draws the same glyphs).

Licenses: Noto Sans is (c) The Noto Project Authors and Liberation is (c) Google Corporation and
Red Hat, Inc., both under the SIL Open Font License 1.1 (pdf-fonts/OFL.txt, pdf-fonts/OFL-Liberation.txt;
see NOTICE). Liberation has Reserved Font Names ("Liberation", "Arimo", "Tinos", "Cousine"), and a
subset is a Modified Version under the OFL, so the cut-down fonts are renamed Freshbos PDF Sans,
Serif and Mono.

Needs Python 3 with fontTools (`pip install fonttools`). Run from the repo root:
    python3 scripts/build-pdf-fonts.py
"""

import base64
import hashlib
import io
import pathlib
import tarfile
import urllib.request

from fontTools import subset
from fontTools.ttLib import TTFont

NOTO_SOURCE = "https://github.com/notofonts/notofonts.github.io/raw/main/fonts/NotoSans/unhinted/ttf/NotoSans-{}.ttf"
NOTO_OUT = pathlib.Path("src/server/services/pdf-fonts/noto-sans.ts")
NOTO_UNICODES = (
    "U+0020-007E,U+00A0-024F,U+0259,U+02B9-02DD,"  # Latin, Latin-1, Latin Extended-A and -B, modifiers
    "U+0370-03FF,"  # Greek
    "U+0400-052F,"  # Cyrillic and Cyrillic Supplement
    "U+1E00-1EFF,"  # Latin Extended Additional (Vietnamese and others)
    "U+2000-206F,U+20A0-20C0,U+2100-2122,U+2126,"  # punctuation, currency signs, letterlike (№ ™)
    "U+2190-2195,U+2212,U+2215,U+2219,U+221E,U+2248,U+2260,U+2264,U+2265,U+25CA,U+FB01,U+FB02,U+FFFD"
)

LIBERATION_SOURCE = "https://github.com/liberationfonts/liberation-fonts/files/7261482/liberation-fonts-ttf-2.1.5.tar.gz"
LIBERATION_SHA256 = "7191c669bf38899f73a2094ed00f7b800553364f90e2637010a69c0e268f25d0"
STANDARD_OUT = pathlib.Path("src/server/services/pdf-fonts/standard-fonts.ts")
# WinAnsiEncoding: ASCII, Latin-1 and the Windows-1252 characters in 0x80..0x9F.
WIN_ANSI = (
    "U+0020-007E,U+00A0-00FF,"
    "U+20AC,U+201A,U+0192,U+201E,U+2026,U+2020,U+2021,U+02C6,U+2030,U+0160,U+2039,U+0152,U+017D,"
    "U+2018,U+2019,U+201C,U+201D,U+2022,U+2013,U+2014,U+02DC,U+2122,U+0161,U+203A,U+0153,U+017E,U+0178"
)
# (export name, file in the Liberation archive, new family, new PostScript name, style)
STANDARD = [
    ("SANS_REGULAR", "LiberationSans-Regular.ttf", "Freshbos PDF Sans", "FreshbosPDFSans", "Regular"),
    ("SANS_BOLD", "LiberationSans-Bold.ttf", "Freshbos PDF Sans", "FreshbosPDFSans-Bold", "Bold"),
    ("SERIF_REGULAR", "LiberationSerif-Regular.ttf", "Freshbos PDF Serif", "FreshbosPDFSerif", "Regular"),
    ("SERIF_BOLD", "LiberationSerif-Bold.ttf", "Freshbos PDF Serif", "FreshbosPDFSerif-Bold", "Bold"),
    ("MONO_REGULAR", "LiberationMono-Regular.ttf", "Freshbos PDF Mono", "FreshbosPDFMono", "Regular"),
    ("MONO_BOLD", "LiberationMono-Bold.ttf", "Freshbos PDF Mono", "FreshbosPDFMono-Bold", "Bold"),
]


def cut(font: TTFont, unicodes: str) -> TTFont:
    options = subset.Options()
    options.layout_features = []
    options.drop_tables += ["GSUB", "GPOS", "GDEF", "DSIG", "STAT", "kern", "gasp", "hdmx", "LTSH", "VDMX"]
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    options.hinting = False
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=subset.parse_unicodes(unicodes))
    subsetter.subset(font)
    return font


def encode(font: TTFont) -> str:
    out = io.BytesIO()
    font.save(out)
    return base64.b64encode(out.getvalue()).decode("ascii")


def build_noto(weight: str) -> str:
    with urllib.request.urlopen(NOTO_SOURCE.format(weight)) as res:
        font = TTFont(io.BytesIO(res.read()), recalcTimestamp=False)
    return encode(cut(font, NOTO_UNICODES))


def rename(font: TTFont, family: str, postscript: str, style: str) -> None:
    """Replaces the Reserved Font Names (OFL section 3) in the name table."""
    name = font["name"]
    full = family if style == "Regular" else f"{family} {style}"
    values = {
        1: family,
        2: style,
        3: f"{postscript};Freshbos subset of Liberation 2.1.5",
        4: full,
        6: postscript,
    }
    for record in list(name.names):
        if record.nameID in values:
            name.setName(values[record.nameID], record.nameID, record.platformID, record.platEncID, record.langID)
    for record in name.names:
        if record.nameID in (1, 3, 4, 6):
            text = record.toUnicode()
            assert all(rfn not in text for rfn in ("Liberation", "Arimo", "Tinos", "Cousine")) or record.nameID == 3


def build_standard() -> dict[str, str]:
    with urllib.request.urlopen(LIBERATION_SOURCE) as res:
        archive = res.read()
    if hashlib.sha256(archive).hexdigest() != LIBERATION_SHA256:
        raise SystemExit("Liberation archive checksum mismatch")
    fonts: dict[str, str] = {}
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        for export, file, family, postscript, style in STANDARD:
            member = tar.extractfile(f"liberation-fonts-ttf-2.1.5/{file}")
            assert member is not None
            font = cut(TTFont(io.BytesIO(member.read()), recalcTimestamp=False), WIN_ANSI)
            rename(font, family, postscript, style)
            fonts[export] = encode(font)
    return fonts


def main() -> None:
    regular, bold = build_noto("Regular"), build_noto("Bold")
    NOTO_OUT.write_text(
        "// Generated by scripts/build-pdf-fonts.py: do not edit.\n"
        "// Noto Sans (c) The Noto Project Authors, SIL Open Font License 1.1 (see OFL.txt in this folder),\n"
        "// cut down to Latin, Latin Extended, Greek, Cyrillic, punctuation and currency signs.\n"
        f'export const NOTO_SANS_REGULAR =\n  "{regular}";\n'
        f'export const NOTO_SANS_BOLD =\n  "{bold}";\n'
    )
    print(f"wrote {NOTO_OUT} ({NOTO_OUT.stat().st_size} bytes)")

    standard = build_standard()
    STANDARD_OUT.write_text(
        "// Generated by scripts/build-pdf-fonts.py: do not edit.\n"
        "// Freshbos PDF Sans, Serif and Mono: Liberation Sans, Serif and Mono 2.1.5 (c) 2010 Google Corporation,\n"
        "// (c) 2012 Red Hat, Inc., SIL Open Font License 1.1 (see OFL-Liberation.txt in this folder), cut down\n"
        "// to WinAnsiEncoding, unhinted, and renamed as the license's Reserved Font Names require.\n"
        + "".join(f'export const {k} =\n  "{v}";\n' for k, v in standard.items())
    )
    print(f"wrote {STANDARD_OUT} ({STANDARD_OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
