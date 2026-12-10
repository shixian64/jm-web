import io
import sys
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pipeline import Detection, TranslationPipeline


@pytest.mark.parametrize("printed, expected_edits", [("為", 1), ("为", 0)])
def test_pixel_rescue_separates_traditional_and_already_simplified(printed, expected_edits):
    class FixedOCR(TranslationPipeline):
        def _detect(self, _arr):
            # Same OCR answer for both inputs; only the actual ink differs.
            return [Detection(((30, 18), (138, 18), (138, 62), (30, 62)), "因為人", .85,
                              char_confs=(.99, .55, .99), char_page_xs=(49., 85., 121.))]
    p = FixedOCR()
    p._full_cjk_vocab = True
    page = Image.new("RGB", (192, 96), "white")
    draw = ImageDraw.Draw(page)
    font = ImageFont.truetype(str(p.font_path), 34)
    for x, ch in zip((32, 68, 104), "因" + printed + "人"):
        draw.text((x, 16), ch, font=font, fill=(24, 24, 24))
    stream = io.BytesIO()
    page.save(stream, format="WEBP", lossless=True)
    src = stream.getvalue()
    out, stats = p.process(src)
    assert stats.candidate_chars == 1 and stats.edits == expected_edits
    if not expected_edits:
        assert out == src  # not just a counter: no glyph or background pixel changed
    else:
        new = np.asarray(Image.open(io.BytesIO(out))).astype(float)
        diff = np.abs(new - np.asarray(page))
        assert diff[18:62, 68:102].mean() > 5
        assert diff[:, :60].mean() < 1 and diff[:, 106:].mean() < 1

@pytest.mark.parametrize("orientation", ["horizontal", "vertical"])
def test_clipped_solid_panel_is_not_a_line_of_glyphs(orientation):
    from pipeline import _looks_like_panel_fill

    slab = np.zeros((48, 160), np.uint8)
    slab[:34, 8:152] = 255
    # Holes in the connected paper region (the actual dark printed strokes).
    slab[6:28:5, 14:145] = 0
    separate = slab.copy()
    separate[:, 30::31] = 0  # substantial coverage but disconnected glyph cells
    interior = np.pad(slab, ((4, 2), (0, 0)))
    def oriented(mask):
        return np.ascontiguousarray(mask.T if orientation == "vertical" else mask)
    assert _looks_like_panel_fill(oriented(slab), orientation, 5)
    assert not _looks_like_panel_fill(oriented(separate), orientation, 5)
    assert not _looks_like_panel_fill(oriented(interior), orientation, 5)
    assert not _looks_like_panel_fill(oriented(slab), orientation, 1)

@pytest.mark.parametrize("orientation", ["horizontal", "vertical"])
def test_fragment_from_clipped_background_keeps_its_raw_component_identity(orientation):
    from pipeline import _dominant_clipped_ink

    raw = np.zeros((60, 160), np.uint8)
    raw[:43, 9:151] = 255
    raw[5:38:5, 14:142] = 0
    owned = raw.copy()
    owned[:18] = 0  # line isolation made the panel interior look like a separate ink band
    def oriented(a):
        return np.ascontiguousarray(a.T if orientation == "vertical" else a)
    def rejects(raw_mask, owned_mask):
        return _dominant_clipped_ink(oriented(raw_mask), oriented(owned_mask), orientation, 6)
    assert rejects(raw, owned)
    # Independent characters may be clipped too: edge contact alone is not evidence.
    separate = raw.copy()
    separate[:, 28::26] = 0
    assert not rejects(separate, separate)
    # A clipped border can dominate the crop without owning any selected strokes.
    raw[:] = 0
    raw[:10, :] = 255
    for x in range(12, 150, 26):
        raw[20:47, x:x+18] = 255
    owned = raw.copy()
    owned[:10] = 0
    assert not rejects(raw, owned)

@pytest.mark.parametrize("centers, idx, confidence, lo, hi, expected", [
    ((119.47, 195.42), 1, .999, 146, 170, True),  # observed tilted two-character line
    ((119.47, 195.42), 1, .999, 190, 202, False),  # narrow but centered
    ((119.47, 195.42), 1, .89, 146, 170, False),   # weak positional evidence
    ((195.42,), 0, .999, 146, 170, False),         # no neighbor pitch
    ((25., 25.), 0, .999, 5, 11, False),           # co-located CTC tokens
    ((25., 55., 100.), 1, .999, 42, 49, False),    # exactly at 20% tolerance
])
def test_anchor_misses_narrow_box(centers, idx, confidence, lo, hi, expected):
    from pipeline import _anchor_misses_narrow_box
    assert _anchor_misses_narrow_box(idx, centers, confidence, lo, hi) == expected

@pytest.mark.parametrize("core,light,confidence,expected", [
    ("=_=.--", "他們認為這是", .9967, True),
    ("言系錄", "對話紀錄", .9978, False),  # the thin outline also reads as text
    ("=_=.--", "他們認為這是", .79, False),
    ("=_=.--", "他們認為這", .99, False),
])
def test_halo_veto_uses_both_masks_and_the_shared_lock(monkeypatch, core, light, confidence, expected):
    import pipeline as module
    from types import SimpleNamespace

    p = TranslationPipeline()
    p._ocr_serial = True
    recognizer = object()
    monkeypatch.setattr(p, "_ocr", SimpleNamespace(text_recognizer=recognizer))
    def read(rec, inputs):
        assert rec is recognizer and p._ocr_call_lock.locked()
        assert len(inputs) == 2 and not np.array_equal(inputs[0], inputs[1])
        return [(core, .6, (), ()), (light, confidence, (), ())]

    monkeypatch.setattr(module, "_recognize_with_ctc_positions", read)
    crop = np.zeros((20, 80, 3), np.uint8)
    crop[3:12, 7:16] = 255
    mask = np.zeros((20, 80), np.uint8)
    mask[6:8, 9:12] = 255
    text = "對話紀錄" if core == "言系錄" else "他們認為這是"
    assert p._halo_veto(crop, mask, text) is expected
    assert not p._ocr_call_lock.locked()
