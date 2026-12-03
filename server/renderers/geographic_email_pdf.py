"""Optimize Chromium Geographic reports without flattening labels or report pages."""
import io
import math
import re
import sys
from pathlib import Path

import pymupdf as fitz
from PIL import Image

# The generated Census SVG begins with an opaque map frame and ends its road
# layers immediately before the reporting boundary. Match that frame precisely.
FRAME = re.compile(rb"\.949 \.9529 \.9412 RG \.949 \.9529 \.9412 rg\n(/G\d+ gs\n)0 0 (\d+) (\d+) re\nf\n")
BOUNDARY = b".4627 .1725 .251 RG .4627 .1725 .251 rg\n"


def replace_basemap(doc, page_number, dpi):
    page = doc[page_number]
    contents = page.read_contents()
    frame = FRAME.search(contents)
    if not frame:
        return
    end = contents.find(BOUNDARY, frame.end())
    if end < 0:
        return
    underlay = contents[frame.start():end]
    if len(underlay) < 100_000 or b" BT" in underlay or b"\nBT\n" in underlay:
        return
    width, height = map(int, frame.group(2, 3))
    if not (0 < width <= 800 and 0 < height <= 800):
        return
    resources = doc.xref_get_key(page.xref, "Resources")
    # Render the underlay in its own coordinate system with its original states.
    scratch = doc.new_page(width=width, height=height)
    doc.xref_set_key(scratch.xref, "Resources", resources[1])
    stream = doc.get_new_xref()
    doc.update_object(stream, "<<>>")
    doc.update_stream(stream, b"1 0 0 -1 0 %d cm\n" % height + underlay)
    scratch.set_contents(stream)
    pix = scratch.get_pixmap(dpi=dpi, alpha=False)
    img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    encoded = io.BytesIO()
    img.save(encoded, format="JPEG2000", quality_mode="rates", quality_layers=[40])
    # Register the underlay in the original page resources, then paint it using
    # the same clipped coordinate transform as the original vector paths.
    doc.delete_page(-1)
    page = doc[page_number]
    image = page.insert_image(fitz.Rect(0, 0, width, height), stream=encoded.getvalue())
    name = next(item[7] for item in page.get_images() if item[0] == image)
    replacement = (b"q\n" + frame.group(1) + b"%d 0 0 -%d 0 %d cm\n/%s Do\nQ\n" %
                   (width, height, height, name.encode("ascii")))
    new = doc.get_new_xref()
    doc.update_object(new, "<<>>")
    doc.update_stream(new, contents[:frame.start()] + replacement + contents[end:])
    page.set_contents(new)


def optimize_photos(doc, dpi, quality):
    # Size shared photographs for their largest placement. Keep other raster
    # assets (logos, masks and line art) in their original format.
    placements = {}
    for page in doc:
        for image in page.get_image_info(xrefs=True):
            xref = image["xref"]
            if not xref or doc.xref_get_key(xref, "Filter")[1] != "/DCTDecode":
                continue
            a, b, c, d, _, _ = image["transform"]
            scale = max(math.hypot(a, b) / image["width"], math.hypot(c, d) / image["height"])
            placements[xref] = max(scale, placements.get(xref, 0))
    for xref, scale in placements.items():
        raw = doc.xref_stream_raw(xref)
        if len(raw) < 48_000 or doc.xref_get_key(xref, "SMask")[0] != "null":
            continue
        with Image.open(io.BytesIO(raw)) as photo:
            if photo.mode != "RGB":
                continue
            ratio = min(1, scale * dpi / 72)
            dims = tuple(max(1, math.ceil(n * ratio)) for n in photo.size)
            resized = photo.resize(dims, Image.Resampling.LANCZOS) if dims != photo.size else photo
            encoded = io.BytesIO()
            resized.save(encoded, format="JPEG", quality=quality, optimize=True, subsampling=0)
            if encoded.tell() >= len(raw):
                continue
            doc.update_stream(xref, encoded.getvalue(), compress=False)
            doc.xref_set_key(xref, "Filter", "/DCTDecode")
            doc.xref_set_key(xref, "Width", str(dims[0]))
            doc.xref_set_key(xref, "Height", str(dims[1]))


def optimize(source, target):
    # Retry from the original only if the higher-resolution profile misses the
    # budget. Never repeatedly resample an already compressed map or photo.
    for dpi, quality in ((300, 88), (240, 84)):
        with fitz.open(source) as doc:
            optimize_photos(doc, dpi, quality)
            for page_number in range(len(doc)):
                replace_basemap(doc, page_number, dpi)
            doc.save(target, garbage=4, deflate=True, use_objstms=1)
        if Path(target).stat().st_size < 20_000_000:
            return
    raise ValueError("This report exceeds 20 MB at the minimum email print resolution.")


if __name__ == "__main__":
    optimize(sys.argv[1], sys.argv[2])
