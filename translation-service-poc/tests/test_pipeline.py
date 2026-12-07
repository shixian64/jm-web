from __future__ import annotations

import io
import sys
import warnings
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

from pipeline import Detection, TranslationPipeline


def png_with_text(background=(255, 255, 255)) -> bytes:
    image = Image.new("RGB", (160, 80), background)
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype(str(TranslationPipeline().font_path), 30)
    draw.text((30, 20), "什麼", font=font, fill=(28, 28, 28))
    stream = io.BytesIO()
    image.save(stream, format="PNG")
    return stream.getvalue()


class StubOCRPipeline(TranslationPipeline):
    def __init__(self, detection):
        super().__init__()
        self.detection = detection

    def _detect(self, _arr):
        return [self.detection]


def test_safe_glyph_is_redrawn():
    source = png_with_text()
    detection = Detection(((30.0, 20.0), (120.0, 20.0), (120.0, 52.0), (30.0, 52.0)), "什麼", 0.99)
    pipeline = StubOCRPipeline(detection)
    with warnings.catch_warnings():
        warnings.simplefilter("error", DeprecationWarning)
        output, stats = pipeline.process(source)
    assert stats.candidate_chars == 1
    assert stats.edits == 1
    assert output != source
    with Image.open(io.BytesIO(output)) as image:
        assert image.size == (160, 80)


def test_coloured_panel_is_left_untouched_except_for_encoding():
    # Strongly saturated artwork panels are left untouched
    source = png_with_text((240, 150, 170))
    detection = Detection(((30.0, 20.0), (120.0, 20.0), (120.0, 52.0), (30.0, 52.0)), "什麼", 0.99)
    pipeline = StubOCRPipeline(detection)
    _, stats = pipeline.process(source)
    assert stats.candidate_chars == 1
    assert stats.edits == 0
    assert stats.skipped_chars == 1

    # Soft pastel webtoon speech balloons with coloured (maroon) ink ARE translated cleanly
    pastel = Image.new("RGB", (180, 80), (255, 236, 238))
    pdraw = ImageDraw.Draw(pastel)
    font = ImageFont.truetype(str(TranslationPipeline().font_path), 30)
    pdraw.text((34, 20), "這裡關乎", font=font, fill=(96, 42, 45))
    pbuf = io.BytesIO()
    pastel.save(pbuf, format="PNG")
    pdet = Detection(((30.0, 18.0), (156.0, 18.0), (156.0, 56.0), (30.0, 56.0)), "這裡關乎", 0.92)
    _, pstats = StubOCRPipeline(pdet).process(pbuf.getvalue())
    assert pstats.candidate_chars == 3
    assert pstats.edits == 3
    assert pstats.skipped_chars == 0


def test_unchanged_webp_is_returned_byte_for_byte():
    image = Image.new("RGB", (32, 32), (255, 255, 255))
    stream = io.BytesIO()
    image.save(stream, format="WEBP", quality=92)
    source = stream.getvalue()
    detection = Detection(((2.0, 4.0), (28.0, 4.0), (28.0, 20.0), (2.0, 20.0)), "今天", 0.99)
    pipeline = StubOCRPipeline(detection)
    output, stats = pipeline.process(source)
    assert stats.edits == 0
    assert stats.encode_ms == 0
    assert output == source


def test_ocr_repairs_preserve_legitimate_words():
    pipeline = TranslationPipeline()
    assert pipeline._translate("檸檬茶與花瓣") == "柠檬茶与花瓣"
    assert pipeline._translate("講道理的人離開了") == "讲道理的人离开了"
    assert pipeline._translate("最後還是離開了") == "最后还是离开了"
    assert pipeline._translate("最筱遗是離阐了") == "最后还是离开了"
    assert pipeline._translate("追裡真的好嘱") == "这里真的好吗"
    assert pipeline._translate("應該没周題吧") == "应该没问题吧"
    assert pipeline._translate("你這是在翰嘛") == "你这是在干嘛"
    assert pipeline._translate("新台警22元") == "新台币22元"
    assert pipeline._translate("喜歡的翼性") == "喜欢的异性"
    assert pipeline._translate("怎檬做") == "怎样做"
    assert pipeline._translate("怎麼瓣") == "怎么办"
    assert pipeline._translate("怎魔瓣") == "怎么办"
    assert pipeline._translate("老檬子") == "老样子"
    assert pipeline._translate("道是什磨") == "这是什么"
    assert pipeline._translate("遗没好隅") == "还没好吗"
    assert pipeline._translate("燮成這棣") == "变成这样"
    assert pipeline._translate("離啊") == "谁啊"


def test_vertical_column_and_single_char_bubble_are_redrawn():
    font_path = TranslationPipeline().font_path
    font = ImageFont.truetype(str(font_path), 28)
    # 1) Vertical 4-char column on warm ivory paper + speech balloon outline nearby
    image = Image.new("RGB", (140, 220), (248, 245, 238))
    draw = ImageDraw.Draw(image)
    draw.rectangle((18, 12, 118, 206), outline=(22, 22, 22), width=2)
    for idx, ch in enumerate("這是什麼"):
        draw.text((52, 28 + idx * 38), ch, font=font, fill=(24, 24, 24))
    stream = io.BytesIO()
    image.save(stream, format="PNG")
    source = stream.getvalue()
    det = Detection(((48.0, 24.0), (86.0, 24.0), (86.0, 184.0), (48.0, 184.0)), "這是什麼", 0.62)
    output, stats = StubOCRPipeline(det).process(source)
    assert stats.candidate_chars == 2
    assert stats.edits == 2
    assert output != source

    # 2) Single-character Traditional exclamation bubble ("誰")
    single_img = Image.new("RGB", (100, 100), (255, 255, 255))
    ImageDraw.Draw(single_img).text((34, 32), "誰", font=font, fill=(20, 20, 20))
    s_buf = io.BytesIO()
    single_img.save(s_buf, format="PNG")
    single_det = Detection(((30.0, 28.0), (68.0, 28.0), (68.0, 68.0), (30.0, 68.0)), "誰", 0.58)
    _, s_stats = StubOCRPipeline(single_det).process(s_buf.getvalue())
    assert s_stats.candidate_chars == 1
    assert s_stats.edits == 1

    # 3) CTC-aligned partial span redraw preserves unrecognized middle glyphs ("繼續")
    col_img = Image.new("RGB", (120, 320), (252, 250, 244))
    col_draw = ImageDraw.Draw(col_img)
    spans_all = []
    for idx, ch in enumerate("讓我繼續看下去"):
        y_top = 24 + idx * 38
        col_draw.text((44, y_top), ch, font=font, fill=(22, 22, 22))
        spans_all.append((y_top, y_top + 32))
    c_buf = io.BytesIO()
    col_img.save(c_buf, format="PNG")
    # Simulate CTC recognizing indices [0, 1, 4, 5, 6] ("護我看下去") and skipping [2, 3] ("繼續")
    aligned = (spans_all[0], spans_all[1], spans_all[4], spans_all[5], spans_all[6])
    partial_det = Detection(
        ((40.0, 20.0), (80.0, 20.0), (80.0, 292.0), (40.0, 292.0)),
        "護我看下去",
        0.72,
        char_spans=aligned,
    )
    out_bytes, p_stats = StubOCRPipeline(partial_det).process(c_buf.getvalue())
    assert p_stats.candidate_chars == 1
    assert p_stats.edits == 1
    assert p_stats.skipped_chars == 0
    with Image.open(io.BytesIO(out_bytes)) as rendered:
        import numpy as np

        orig_mid = np.asarray(col_img)[spans_all[2][0] : spans_all[3][1], 40:80]
        rend_mid = np.asarray(rendered)[spans_all[2][0] : spans_all[3][1], 40:80]
        # Middle unrecognized glyphs ("繼續") still retain dense dark ink rather than being wiped
        assert int((rend_mid.mean(axis=2) < 120).sum()) >= int((orig_mid.mean(axis=2) < 120).sum()) * 0.85
