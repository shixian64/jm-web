"""Regression inputs start before CTC decoding / long-strip deduplication."""
import sys
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pipeline import Detection, TranslationPipeline, _recognize_with_ctc_positions


@pytest.mark.parametrize("tokens,expected,score", [
    ([0, 1, 1, 0], "誰", .99),
    ([0, 1, 2, 0], "誰嗎", .91),
    ([0, 0, 0, 0], "", 0.0),
])
def test_ctc_confidence_averages_only_emitted_tokens(tokens, expected, score):
    preds = np.zeros((1, len(tokens), 3), dtype=np.float32)
    for t, token in enumerate(tokens):
        preds[0, t, token] = [1., .99, .83][token]
    rec = SimpleNamespace(
        rec_image_shape=[3, 48, 320], postprocess_op=SimpleNamespace(
            character=["", "誰", "嗎"], get_ignored_tokens=lambda: [0]),
        resize_norm_img=lambda *_: np.zeros((3, 48, 48), dtype=np.float32),
        session=lambda _: [preds],
    )
    [(text, confidence, xs, cs)] = _recognize_with_ctc_positions(rec, [np.zeros((48, 48, 3))])
    assert text == expected and len(xs) == len(cs) == len(expected)
    assert confidence == pytest.approx(score)


def test_tiled_detection_keeps_separate_slanted_lines_and_merges_true_duplicate():
    def line(x, y, text, score):
        points = cv2.boxPoints(((x, y), (150, 14), 40))
        return Detection(tuple(map(tuple, points)), text, score)

    # For width=640 the tile height is 1056 and stride is 816.
    # A/B are parallel but physically separated; only A is detected in both tiles.
    a = line(250, 930, "甲乙", .9)
    b = line(237, 945, "丙丁", .92)
    echo = line(250, 930-816, "甲乙", .96)
    assert cv2.intersectConvexConvex(np.float32(a.polygon), np.float32(b.polygon))[0] == 0
    class SyntheticPipeline(TranslationPipeline):
        def _get_ocr(self):
            return None
        def _detect_tile_locked(self, ocr, tile, seam_split_y=0):
            return next(self.outputs)
    p = SyntheticPipeline.__new__(SyntheticPipeline)
    p._ocr_serial = False
    p.outputs = iter([[a, b], [echo], []])
    rows = p._detect(np.zeros((1900, 640, 3), np.uint8))
    assert sorted((r.text, r.score) for r in rows) == [("丙丁", .92), ("甲乙", .96)]
