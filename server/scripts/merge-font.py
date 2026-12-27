# Makes server/fonts/Excalifont.woff2, which render.ts draws text with, from
# the subsets Excalidraw ships: resvg doesn't fall back from one subset of a
# family to the next. Run by hand after npm install in the repo root, when
# Excalidraw's font changes:
#
#   pip install fonttools brotli && python3 server/scripts/merge-font.py
from pathlib import Path
from tempfile import TemporaryDirectory

from fontTools import merge
from fontTools.ttLib import TTFont

root = Path(__file__).resolve().parents[2]
subsets = sorted((root / "node_modules/@excalidraw/excalidraw/dist/prod/fonts/Excalifont").glob("*.woff2"))
with TemporaryDirectory() as tmp:
    parts = []
    for i, path in enumerate(subsets):
        font = TTFont(path)
        for table in ("GSUB", "GPOS", "GDEF"):
            if table in font:
                del font[table]
        font.flavor = None
        parts.append(f"{tmp}/{i}.ttf")
        font.save(parts[-1])
    merged = merge.Merger().merge(parts)
    merged.flavor = "woff2"
    merged.save(root / "server/fonts/Excalifont.woff2")
