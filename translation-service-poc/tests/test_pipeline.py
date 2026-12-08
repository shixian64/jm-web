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


def test_v4_vertical_fence_and_multicolumn_deoverlap():
    import numpy as np
    from pipeline import _reassemble_vertical_crop_upright, _split_and_trim_vertical_boxes

    font_path = TranslationPipeline().font_path
    font = ImageFont.truetype(str(font_path), 24)
    page = Image.new("RGB", (200, 220), (255, 255, 255))
    draw = ImageDraw.Draw(page)
    # Two tightly spaced vertical columns (30px pitch) plus a vertical balloon wall at x=34
    draw.line(((34, 16), (34, 196)), fill=(18, 18, 18), width=2)
    for idx, ch in enumerate("對身體有益"):
        draw.text((44, 24 + idx * 28), ch, font=font, fill=(20, 20, 20))
    for idx, ch in enumerate("早上起來看"):
        draw.text((76, 24 + idx * 28), ch, font=font, fill=(20, 20, 20))
    arr = np.asarray(page)

    # 1) Merged 2-column box splits cleanly into 2 non-overlapping column polygons
    merged_box = [np.array([[40.0, 20.0], [104.0, 20.0], [104.0, 170.0], [40.0, 170.0]], dtype=np.float32)]
    split_boxes = _split_and_trim_vertical_boxes(arr, merged_box)
    assert len(split_boxes) == 2

    # 2) Overlapping neighbor vertical boxes trim cleanly at the whitespace valley
    overlapped = [
        np.array([[36.0, 20.0], [84.0, 20.0], [84.0, 170.0], [36.0, 170.0]], dtype=np.float32),
        np.array([[68.0, 20.0], [110.0, 20.0], [110.0, 170.0], [68.0, 170.0]], dtype=np.float32),
    ]
    trimmed = _split_and_trim_vertical_boxes(arr, overlapped)
    assert float(trimmed[0][:, 0].max()) <= float(trimmed[1][:, 0].min()) + 2.5

    # 3) Vertical crop contaminated by balloon wall (x=34) & neighbor column bleed (x=76..82)
    # isolates the 5 core glyphs cleanly without merging touching vertical pairs
    bleed_crop = arr[18:174, 33:83]
    reassembled = _reassemble_vertical_crop_upright(bleed_crop, page_y0=18)
    assert reassembled is not None
    _, tile_ranges, page_spans = reassembled
    assert len(tile_ranges) == 5
    assert len(page_spans) == 5

    # 4) End-to-end redraw with vertical bleed preserves the balloon wall and neighbor column
    buf = io.BytesIO()
    page.save(buf, format="PNG")
    det = Detection(((33.0, 20.0), (82.0, 20.0), (82.0, 170.0), (33.0, 170.0)), "對身體有益", 0.78)
    out_bytes, stats = StubOCRPipeline(det).process(buf.getvalue())
    assert stats.edits == 2
    assert stats.skipped_chars == 0
    with Image.open(io.BytesIO(out_bytes)) as out_im:
        out_arr = np.asarray(out_im)
        # Balloon wall at x=34 and neighbor column at x=76..100 remain intact
        assert int((out_arr[30:160, 33:36].mean(axis=2) < 120).sum()) >= 80
        assert int((out_arr[24:164, 76:102].mean(axis=2) < 120).sum()) >= int(
            (arr[24:164, 76:102].mean(axis=2) < 120).sum()
        ) * 0.90


def test_v4_midtone_white_caption_and_tight_banner_and_repairs():
    import numpy as np

    font_path = TranslationPipeline().font_path
    font = ImageFont.truetype(str(font_path), 28)

    # 1) Smooth slate-blue narration band with pure white lettering (1455591 pg=2 style)
    slate = Image.new("RGB", (420, 140), (156, 163, 186))
    sdraw = ImageDraw.Draw(slate)
    sdraw.text((28, 52), "本次計劃依舊失敗告終", font=font, fill=(253, 254, 255))
    sbuf = io.BytesIO()
    slate.save(sbuf, format="PNG")
    sdet = Detection(((20.0, 46.0), (380.0, 46.0), (380.0, 92.0), (20.0, 92.0)), "本次计畫依蕾失敢告煞", 0.76)
    out_bytes, sstats = StubOCRPipeline(sdet).process(sbuf.getvalue())
    assert sstats.edits >= 4
    assert sstats.skipped_chars == 0
    with Image.open(io.BytesIO(out_bytes)) as rendered:
        rarr = np.asarray(rendered)
        # Replacement glyphs remain bright white (>225), not inverted to dark ink
        assert int((rarr[48:90, 24:376].mean(axis=2) > 225).sum()) >= 180

    # 2) Tight white caption banner sandwiched between dark panels (2px margin)
    tight = Image.new("RGB", (360, 120), (24, 26, 32))
    tdraw = ImageDraw.Draw(tight)
    tdraw.rectangle((0, 42, 359, 80), fill=(252, 252, 252))
    tdraw.text((30, 45), "活動結束以後", font=font, fill=(20, 20, 20))
    tbuf = io.BytesIO()
    tight.save(tbuf, format="PNG")
    tdet = Detection(((24.0, 43.0), (240.0, 43.0), (240.0, 79.0), (24.0, 79.0)), "活勤喆束以俊", 0.81)
    _, tstats = StubOCRPipeline(tdet).process(tbuf.getvalue())
    assert tstats.edits == 3
    assert tstats.skipped_chars == 0


def test_v4_small_padded_tile_keeps_ndarray_boxes_for_rapidocr_sorter():
    import numpy as np

    class FakeOCR:
        use_angle_cls = False

        @staticmethod
        def text_detector(_bgr):
            boxes = np.array([[[12.0, 18.0], [92.0, 18.0], [92.0, 48.0], [12.0, 48.0]]], dtype=np.float32)
            return boxes, 0.01

        @staticmethod
        def sorted_boxes(dt_boxes):
            # RapidOCR's sorted_boxes accesses dt_boxes.shape[0] directly
            assert isinstance(dt_boxes, np.ndarray) and dt_boxes.shape[0] >= 1
            return dt_boxes

        @staticmethod
        def get_crop_img_list(bgr, dt_boxes):
            assert isinstance(dt_boxes, np.ndarray)
            return [bgr[18:48, 12:92] for _ in range(dt_boxes.shape[0])]

        @staticmethod
        def text_recognizer(img_list):
            return [("測試", 0.92) for _ in img_list], 0.01

    small_tile = np.full((280, 320, 3), 255, dtype=np.uint8)
    dets = TranslationPipeline()._detect_tile_locked(FakeOCR(), small_tile)
    assert len(dets) == 1
    assert dets[0].text == "測試"


def test_v5_prevents_partial_radical_and_low_conf_mistranslations():
    import numpy as np
    from pipeline import _is_watermark_noise, _strip_text_coords_confs

    pipeline = TranslationPipeline()
    # 1) Prefix-collision safety on real words
    assert pipeline._translate("難道是保護我的距離啊") == "难道是保护我的距离啊"
    assert pipeline._translate("嚴重性不逼你") == "严重性不逼你"

    # 2) Watermark noise filtering and glued suffix stripping with 1-to-1 coordinate alignment
    assert _is_watermark_noise("jmcomic") is True
    assert _is_watermark_noise("mcornic") is True
    assert _is_watermark_noise("理事長孫女") is False
    txt, xs, cs = _strip_text_coords_confs(
        "理事長孫女comi",
        tuple(float(i * 10) for i in range(9)),
        tuple(0.9 for _ in range(9)),
    )
    assert txt == "理事長孫女"
    assert len(xs) == 5 and len(cs) == 5

    # 3) Never overwrite Traditional 嗎 with 妈 or 託 with 记 when legacy OCR emits wrong Simplified token
    font = ImageFont.truetype(str(pipeline.font_path), 28)
    bubble = Image.new("RGB", (260, 80), (255, 255, 255))
    ImageDraw.Draw(bubble).text((24, 22), "進來搞嗎", font=font, fill=(20, 20, 20))
    buf = io.BytesIO()
    bubble.save(buf, format="PNG")
    # Simulate legacy OCR misreading 進->进, 來->来, 嗎->妈 (all Simplified tokens)
    det_misread = Detection(((20.0, 18.0), (150.0, 18.0), (150.0, 58.0), (20.0, 58.0)), "进来搞妈", 0.82)
    out_bytes, stats = StubOCRPipeline(det_misread).process(buf.getvalue())
    with Image.open(io.BytesIO(out_bytes)) as out_im:
        orig_ma = np.asarray(bubble)[20:58, 104:146]
        rend_ma = np.asarray(out_im)[20:58, 104:146]
        # 嗎 on the right is NOT overwritten by 妈
        assert float(np.abs(orig_ma.astype(float) - rend_ma.astype(float)).mean()) < 3.0

    # 4) Per-character CTC confidence gate skips uncertain hallucinated token while translating confident ones
    age_img = Image.new("RGB", (260, 80), (255, 255, 255))
    ImageDraw.Draw(age_img).text((24, 22), "這歲的男生", font=font, fill=(20, 20, 20))
    abuf = io.BytesIO()
    age_img.save(abuf, format="PNG")
    # Simulate 這 (conf=0.95) + 歲 hallucinated as 綫 (conf=0.35)
    det_low_c = Detection(
        ((20.0, 18.0), (185.0, 18.0), (185.0, 58.0), (20.0, 58.0)),
        "這綫的男生",
        0.82,
        char_confs=(0.95, 0.35, 0.96, 0.97, 0.96),
    )
    _, astats = StubOCRPipeline(det_low_c).process(abuf.getvalue())
    assert astats.edits == 1
    assert astats.skipped_chars == 1


def test_v6_large_title_tilted_box_closed_halo_serif_and_seam():
    import numpy as np
    from pipeline import _detect_serif_stroke_anisotropy, _extract_enclosed_halo_ink

    pipeline = TranslationPipeline()

    # 1) Large 118px-tall chapter title on 720x700 slice (e.g. pg=62 "男以稀為貴")
    title_img = Image.new("RGB", (720, 700), (252, 252, 250))
    title_font = ImageFont.truetype(str(pipeline.font_path), 98)
    ImageDraw.Draw(title_img).text((64, 18), "男以稀為貴", font=title_font, fill=(18, 18, 18))
    tbuf = io.BytesIO()
    title_img.save(tbuf, format="PNG")
    tdet = Detection(((54.0, 14.0), (620.0, 14.0), (620.0, 134.0), (54.0, 134.0)), "男以稀為貴", 0.78)
    _, tstats = StubOCRPipeline(tdet).process(tbuf.getvalue())
    assert tstats.eligible_detections == 1
    assert tstats.edits == 2
    assert tstats.skipped_chars == 0

    # 2) Vectorized Serif (Mingti thin-horizontal / thick-vertical) vs Sans (Heiti uniform) anisotropy
    serif_mask = np.zeros((44, 44), dtype=np.uint8)
    serif_mask[8:10, 6:38] = 255   # 2px thin horizontal bar
    serif_mask[24:26, 8:36] = 255  # 2px thin horizontal bar
    serif_mask[6:38, 14:18] = 255  # 4px thick vertical stem
    serif_mask[6:38, 28:32] = 255  # 4px thick vertical stem
    is_serif, sw_v = _detect_serif_stroke_anisotropy(serif_mask, 32.0)
    assert is_serif is True and sw_v >= 3.5

    sans_mask = np.zeros((44, 44), dtype=np.uint8)
    sans_mask[8:12, 6:38] = 255    # 4px horizontal bar
    sans_mask[24:28, 8:36] = 255   # 4px horizontal bar
    sans_mask[6:38, 14:18] = 255   # 4px vertical stem
    sans_mask[6:38, 28:32] = 255   # 4px vertical stem
    is_serif_sans, _ = _detect_serif_stroke_anisotropy(sans_mask, 32.0)
    assert is_serif_sans is False

    # 3) Closed white-halo floating text over textured saturated artwork (panel_colour == None)
    art = np.zeros((130, 280, 3), dtype=np.uint8)
    xs_grid = np.arange(280, dtype=np.int32)[None, :]
    ys_grid = np.arange(130, dtype=np.int32)[:, None]
    art[:, :, 0] = np.clip(90 + ((xs_grid * 5 + ys_grid * 3) % 130), 0, 200).astype(np.uint8)
    art[:, :, 1] = np.clip(45 + ((xs_grid * 3 + ys_grid * 7) % 110), 0, 170).astype(np.uint8)
    art[:, :, 2] = np.clip(110 + ((xs_grid * 7 + ys_grid * 2) % 120), 0, 210).astype(np.uint8)
    art_im = Image.fromarray(art)
    adraw = ImageDraw.Draw(art_im)
    hfont = ImageFont.truetype(str(pipeline.font_path), 34)
    adraw.text((38, 44), "這真是奇蹟", font=hfont, fill=(252, 252, 252), stroke_width=4, stroke_fill=(252, 252, 252))
    adraw.text((38, 44), "這真是奇蹟", font=hfont, fill=(18, 18, 18))
    halo_check = _extract_enclosed_halo_ink(np.asarray(art_im)[36:92, 30:236])
    assert halo_check is not None
    abuf = io.BytesIO()
    art_im.save(abuf, format="PNG")
    adet = Detection(((32.0, 38.0), (232.0, 38.0), (232.0, 90.0), (32.0, 90.0)), "這真是奇蹟", 0.90)
    a_out, astats = StubOCRPipeline(adet).process(abuf.getvalue())
    assert astats.edits == 2
    assert astats.skipped_chars == 0
    ref_wbuf = io.BytesIO()
    art_im.save(ref_wbuf, format="WEBP", quality=pipeline.webp_quality, method=pipeline.webp_method)
    with Image.open(io.BytesIO(a_out)) as a_rend, Image.open(io.BytesIO(ref_wbuf.getvalue())) as a_ref:
        # Artwork pixels outside the floating text box are untouched (<= 1.5 LSB WebP macroblock variance)
        assert float(np.abs(np.asarray(a_ref)[:20, :].astype(float) - np.asarray(a_rend)[:20, :].astype(float)).mean()) < 1.5

    # 4) Slanted 30-degree dialogue box deskew + rotated writeback
    layer = Image.new("RGBA", (260, 120), (255, 255, 255, 0))
    sfont = ImageFont.truetype(str(pipeline.font_path), 32)
    ImageDraw.Draw(layer).text((36, 40), "這裡好熱鬧", font=sfont, fill=(20, 20, 20, 255))
    rotated = layer.rotate(-30, resample=Image.Resampling.BICUBIC, expand=True)
    slanted_page = Image.new("RGB", (rotated.width + 40, rotated.height + 40), (255, 255, 255))
    slanted_page.paste(rotated, (20, 20), rotated)
    # Transform upright box corners ((32, 36) -> (210, 78)) by -30 deg in screen space (+30 deg down-right)
    import math

    cx0, cy0 = layer.width / 2.0, layer.height / 2.0
    cx1, cy1 = rotated.width / 2.0 + 20.0, rotated.height / 2.0 + 20.0
    rad = math.radians(30.0)
    rot_poly = tuple(
        (
            cx1 + (px - cx0) * math.cos(rad) - (py - cy0) * math.sin(rad),
            cy1 + (px - cx0) * math.sin(rad) + (py - cy0) * math.cos(rad),
        )
        for px, py in ((32.0, 36.0), (210.0, 36.0), (210.0, 78.0), (32.0, 78.0))
    )
    sl_buf = io.BytesIO()
    slanted_page.save(sl_buf, format="PNG")
    sl_det = Detection(rot_poly, "這裡好熱鬧", 0.88)
    sl_out, sl_stats = StubOCRPipeline(sl_det).process(sl_buf.getvalue())
    assert sl_stats.eligible_detections == 1
    assert sl_stats.edits == 4

    # 5) Webtoon cross-slice seam mode (seam_split_y=96) edits ONLY straddling boxes and records seam_rects
    seam_im = Image.new("RGB", (720, 192), (255, 255, 255))
    mfont = ImageFont.truetype(str(pipeline.font_path), 30)
    s_draw = ImageDraw.Draw(seam_im)
    s_draw.text((80, 16), "頂部不跨縫", font=mfont, fill=(20, 20, 20))
    s_draw.text((80, 76), "不是只剩歐吉桑", font=mfont, fill=(20, 20, 20))
    seam_buf = io.BytesIO()
    seam_im.save(seam_buf, format="PNG")

    class MultiStubPipeline(TranslationPipeline):
        def _detect(self, _arr, seam_split_y=0):
            _ = seam_split_y
            return [
                Detection(((76.0, 12.0), (250.0, 12.0), (250.0, 52.0), (76.0, 52.0)), "頂部不跨縫", 0.92),
                Detection(((76.0, 72.0), (320.0, 72.0), (320.0, 114.0), (76.0, 114.0)), "不是只剩歐吉桑", 0.92),
            ]

    seam_out, seam_stats = MultiStubPipeline().process(seam_buf.getvalue(), seam_split_y=96)
    assert seam_stats.eligible_detections == 1
    assert seam_stats.edits == 1
    assert len(seam_stats.seam_rects) == 1
    with Image.open(io.BytesIO(seam_out)) as seam_rend:
        # Non-straddling box at y=12..52 is untouched (within WebP q95 encoding tolerance)
        assert float(np.abs(np.asarray(seam_im)[10:56, :].astype(float) - np.asarray(seam_rend)[10:56, :].astype(float)).mean()) < 1.5
