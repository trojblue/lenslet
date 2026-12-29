"""Create the local UI font with fontTools 4.63.0 and Brotli 1.2.0.

Run in a temporary directory with the file below saved as original.ttf.
https://raw.githubusercontent.com/google/fonts/8409f033cd7dee08914990602f0df5f5e70e0c14/ofl/ibmplexsans/IBMPlexSans%5Bwdth,wght%5D.ttf
Distribute the result with IBM's OFL.txt and the reserved name notice.
"""
from hashlib import sha256
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

SOURCE = Path("original.ttf")
SHA256 = "3b031aa4216174205bd8471f88a49b91f093169e9e87bd5262242bc5967fe2e3"
# Preserve all characters in @fontsource-variable/ibm-plex-sans@6.0.0 Latin.
LATIN = """
0020-007E 00A0-00FF 0131 0152-0153 02BB-02BC 02C6 02DA 02DC 0300-0301
0303-0304 0308-0309 0323 2002 2009 200B 2013-2014 2018-201A 201C-201E
2022 2026 2032-2033 2039-203A 2044 20AC 2122 2191 2193 2212 2215 FEFF FFFD
"""
SYMBOLS = "≈≥≤→←↩"


def make() -> None:
    if sha256(SOURCE.read_bytes()).hexdigest() != SHA256:
        raise ValueError("Unexpected source font")
    font = TTFont(SOURCE, recalcTimestamp=False)
    options = subset.Options(bidi_closure=False, ignore_missing_unicodes=False)
    options.layout_features += ["lnum", "onum"]
    options.name_IDs += [7, 8, 9, 11, 12, 13, 14]
    subsetter = subset.Subsetter(options=options)
    subsetter.populate(unicodes=subset.parse_unicodes(LATIN), text=SYMBOLS)
    subsetter.subset(font)
    instantiateVariableFont(font, {"wdth": 100}, inplace=True, optimize=False)
    for record in font["name"].names:
        if record.nameID == 7:
            continue  # Retain the original trademark notice.
        name = record.toUnicode().replace("IBM Plex Sans", "Lenslet Sans")
        name = name.replace("IBMPlexSans", "LensletSans")
        if record.nameID == 3:
            name = "LensletSans-Regular;3.201;Subset"
        record.string = name.encode(record.getEncoding())
    font.flavor = "woff2"
    font.save("lenslet-sans.woff2")


if __name__ == "__main__":
    make()
