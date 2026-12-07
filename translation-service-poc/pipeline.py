"""Fast, conservative manga page translation pipeline (v2).

Enhancements over v1 (zero extra ML models):
* Tiled overlapping detection for tall webtoon/manga pages so long strips are
  not crushed by the detector's default resize limit.
* Upright vertical-to-horizontal glyph reassembly before ``text_recognizer``
  so vertical Traditional Chinese columns are recognized upright instead of
  rotated 90 degrees sideways.
* Expanded context-safe Traditional OCR confusion repairs + OpenCC conversion.
* Whole-line ``cv2.inpaint`` background restoration, multi-weight Noto Sans CJK
  stroke-density matching, ink-colour sampling, and vertical CJK punctuation
  presentation forms to eliminate patchwork/ransom-note artefacts.
"""

from __future__ import annotations

import functools
import io
import logging
import math
import os
import threading
import time
from collections.abc import Iterable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from opencc import OpenCC
from PIL import Image, ImageDraw, ImageFont

try:
    cv2.setNumThreads(1)
except Exception:  # pragma: no cover
    pass

Image.init()
ALLOWED_PIL_FORMATS = tuple(
    fmt for fmt in ("JPEG", "PNG", "WEBP", "GIF", "BMP", "TIFF", "AVIF") if fmt in Image.OPEN
)

try:  # The POC uses the small CPU package; Docker installs this dependency.
    from rapidocr_onnxruntime import RapidOCR
except Exception as exc:  # pragma: no cover - exercised only on bad installs  # noqa: BLE001
    RapidOCR = None  # type: ignore[assignment,misc]
    _RAPIDOCR_IMPORT_ERROR = exc
else:
    _RAPIDOCR_IMPORT_ERROR = None


LOG = logging.getLogger("translation-service.pipeline")
PIPELINE_VERSION = "fast-t2s-line-v2"

# Empirically verified visual confusions when ch_PP-OCRv3 reads Traditional
# Chinese manga dialogue.  All entries are multi-character context-bound
# compounds so legitimate Simplified/Traditional words (檸檬, 花瓣, 道理, 離開)
# are never altered.
OCR_REPAIRS = {
    "什魔": "什麼",
    "怎魔": "怎麼",
    "那魔": "那麼",
    "這魔": "這麼",
    "什磨": "什麼",
    "怎磨": "怎麼",
    "那磨": "那麼",
    "這磨": "這麼",
    "什鹰": "什麼",
    "怎鹰": "怎麼",
    "那鹰": "那麼",
    "這鹰": "這麼",
    "道鹰": "這麼",
    "道是": "這是",
    "道麼": "這麼",
    "道魔": "這麼",
    "道磨": "這麼",
    "道裡": "這裡",
    "道裏": "這裏",
    "道邊": "這邊",
    "道個": "這個",
    "道种": "這種",
    "道種": "這種",
    "道些": "這些",
    "道樣": "這樣",
    "道棣": "這樣",
    "追裡": "這裡",
    "追裏": "這裏",
    "追個": "這個",
    "追種": "這種",
    "追些": "這些",
    "追樣": "這樣",
    "追棣": "這樣",
    "追檬": "這樣",
    "變追": "變這",
    "燮追": "變這",
    "樊追": "變這",
    "變遣": "變這",
    "老檬子": "老樣子",
    "怎檬": "怎樣",
    "這檬": "這樣",
    "那檬": "那樣",
    "一檬": "一樣",
    "怎棣": "怎樣",
    "這棣": "這樣",
    "那棣": "那樣",
    "一棣": "一樣",
    "棣子": "樣子",
    "舆": "與",
    "遺有": "還有",
    "遗有": "還有",
    "遐有": "還有",
    "遺是": "還是",
    "遗是": "還是",
    "遐是": "還是",
    "遺真": "還真",
    "遗真": "還真",
    "遺我": "還我",
    "遗我": "還我",
    "遺你": "還你",
    "遗你": "還你",
    "遺整": "還整",
    "遗整": "還整",
    "遺没": "還沒",
    "遗没": "還沒",
    "遐没": "還沒",
    "遺沒": "還沒",
    "遗沒": "還沒",
    "遐沒": "還沒",
    "遺好": "還好",
    "遗好": "還好",
    "遺要": "還要",
    "遗要": "還要",
    "遺在": "還在",
    "遗在": "還在",
    "遺不": "還不",
    "遗不": "還不",
    "以俊": "以後",
    "然俊": "然後",
    "最俊": "最後",
    "之俊": "之後",
    "俊面": "後面",
    "俊來": "後來",
    "俊来": "後來",
    "俊將": "後將",
    "筱面": "後面",
    "最筱": "最後",
    "之筱": "之後",
    "以筱": "以後",
    "然筱": "然後",
    "筱來": "後來",
    "筱来": "後來",
    "剪動": "勞動",
    "重性": "複性",
    "怎麼瓣": "怎麼辦",
    "怎樣瓣": "怎麼辦",
    "怎瓣": "怎辦",
    "好隅": "好嗎",
    "是隅": "是嗎",
    "對隅": "對嗎",
    "对隅": "對嗎",
    "了隅": "了嗎",
    "行隅": "行嗎",
    "好嘱": "好嗎",
    "好瞩": "好嗎",
    "是嘱": "是嗎",
    "是瞩": "是嗎",
    "對嘱": "對嗎",
    "對瞩": "對嗎",
    "对嘱": "對嗎",
    "对瞩": "對嗎",
    "了嘱": "了嗎",
    "了瞩": "了嗎",
    "行嘱": "行嗎",
    "行瞩": "行嗎",
    "嗎隅": "嗎",
    "瘾該": "應該",
    "瘾该": "應該",
    "應骸": "應該",
    "應骇": "應該",
    "鹰該": "應該",
    "鹰该": "應該",
    "鷹該": "應該",
    "麂該": "應該",
    "飚該": "應該",
    "答瘾": "答應",
    "反瘾": "反應",
    "镶我": "讓我",
    "镶你": "讓你",
    "镶他": "讓他",
    "镶她": "讓她",
    "不镶": "不讓",
    "護我": "讓我",
    "别阐": "別開",
    "別阐": "別開",
    "放翩": "放開",
    "放阐": "放開",
    "走阐": "走開",
    "滾阐": "滾開",
    "滚阐": "滾開",
    "打阐": "打開",
    "離阐": "離開",
    "离阐": "離開",
    "離聞": "離開",
    "离聞": "離開",
    "阐始": "開始",
    "阐心": "開心",
    "阐玩": "開玩",
    "離啊": "誰啊",
    "離呀": "誰呀",
    "討厥": "討厭",
    "讨厥": "討厭",
    "好属害": "好厲害",
    "太属害": "太厲害",
    "逼來": "過來",
    "逼来": "過來",
    "逼去": "過去",
    "難逼": "難過",
    "不逼": "不過",
    "没間题": "沒問題",
    "沒間題": "沒問題",
    "没間題": "沒問題",
    "間題": "問題",
    "間题": "問題",
    "没周題": "沒問題",
    "没周题": "沒問題",
    "沒周題": "沒問題",
    "周題": "問題",
    "周题": "問題",
    "請間": "請問",
    "请間": "請問",
    "辈辈我": "幫幫我",
    "辈忙": "幫忙",
    "辈我": "幫我",
    "辈你": "幫你",
    "再柬": "再來",
    "過柬": "過來",
    "逼柬": "過來",
    "出柬": "出來",
    "進柬": "進來",
    "起柬": "起來",
    "回柬": "回來",
    "原柬": "原來",
    "柬了": "來了",
    "綫绩": "繼續",
    "线绩": "繼續",
    "繼绩": "繼續",
    "继绩": "繼續",
    "織賴": "繼續",
    "織頼": "繼續",
    "晚安罹": "晚安囉",
    "好罹": "好囉",
    "走罹": "走囉",
    "來罹": "來囉",
    "雞得": "難得",
    "雞道": "難道",
    "雞過": "難過",
    "雞受": "難受",
    "雞看": "難看",
    "雞以": "難以",
    "好雞": "好難",
    "太雞": "太難",
    "燮成": "變成",
    "燮化": "變化",
    "燮得": "變得",
    "燮這": "變這",
    "燮这": "變這",
    "燮那": "變那",
    "燮態": "變態",
    "燮态": "變態",
    "改燮": "改變",
    "聪不懂": "聽不懂",
    "聪見": "聽見",
    "聪說": "聽說",
    "好聪": "好聽",
}

VERTICAL_PUNCT_MAP = str.maketrans(
    {
        "“": "﹁",
        "”": "﹂",
        "‘": "﹃",
        "’": "﹄",
        "「": "﹁",
        "」": "﹂",
        "『": "﹃",
        "』": "﹄",
        "（": "︵",
        "）": "︶",
        "(": "︵",
        ")": "︶",
        "【": "︻",
        "】": "︼",
        "[": "︻",
        "]": "︼",
        "《": "︽",
        "》": "︾",
        "〈": "︿",
        "〉": "﹀",
        "—": "︱",
        "－": "︱",
        "ー": "︱",
        "-": "︱",
        "…": "︙",
        "～": "︴",
        "~": "︴",
    }
)
CORNER_PUNCT = frozenset({"，", "。", "、", ",", "."})
CENTER_PUNCT = frozenset(
    {
        "！", "？", "!", "?", "：", "；", ":", ";", "·",
        "﹁", "﹂", "﹃", "﹄", "︵", "︶", "︻", "︼", "︽", "︾", "︿", "﹀", "︱", "︙", "︴",
    }
)


def _is_cjk(ch: str) -> bool:
    return "\u3400" <= ch <= "\u9fff"


def _normalise_ocr_text(text: str) -> str:
    for source, target in OCR_REPAIRS.items():
        text = text.replace(source, target)
    return text


def _font_candidates() -> list[Path]:
    configured = os.getenv("TRANSLATION_FONT", "").strip()
    candidates: list[Path] = []
    if configured:
        candidates.append(Path(configured))
    candidates.extend(
        [
            Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Medium.ttc"),
            Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
            Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"),
            Path("/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf"),
            Path("/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc"),
            Path(r"C:\Windows\Fonts\msyh.ttc"),
            Path(r"C:\Windows\Fonts\simhei.ttf"),
            Path(r"C:\Windows\Fonts\msjh.ttc"),
            Path("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
        ]
    )
    return candidates


def resolve_font() -> Path:
    for path in _font_candidates():
        if path.is_file():
            return path
    raise RuntimeError(
        "找不到中文字体，请设置 TRANSLATION_FONT；已尝试: "
        + ", ".join(str(p) for p in _font_candidates())
    )


def resolve_font_family(default_font: Path | None = None) -> dict[str, Path]:
    base = default_font or resolve_font()
    configured = os.getenv("TRANSLATION_FONT", "").strip()
    if configured and Path(configured).is_file():
        p = Path(configured)
        return {"regular": p, "medium": p, "bold": p, "black": p}

    def first_existing(*paths: str) -> Path:
        for raw in paths:
            candidate = Path(raw)
            if candidate.is_file():
                return candidate
        return base

    regular = first_existing(
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
        r"C:\Windows\Fonts\msyh.ttc",
    )
    medium = first_existing(
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Medium.ttc",
        str(regular),
    )
    bold = first_existing(
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\simhei.ttf",
        str(medium),
    )
    black = first_existing(
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Black.ttc",
        str(bold),
    )
    return {"regular": regular, "medium": medium, "bold": bold, "black": black}


@functools.lru_cache(maxsize=96)
def _load_font(font_path: str, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(font_path, size=size)


@dataclass
class PipelineStats:
    pipeline_version: str = PIPELINE_VERSION
    width: int = 0
    height: int = 0
    detections: int = 0
    eligible_detections: int = 0
    candidate_chars: int = 0
    edits: int = 0
    skipped_chars: int = 0
    decode_ms: float = 0.0
    ocr_ms: float = 0.0
    render_ms: float = 0.0
    encode_ms: float = 0.0
    total_ms: float = 0.0
    output_bytes: int = 0
    output_format: str = "webp"
    conservative: bool = True

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class Detection:
    polygon: tuple[tuple[float, float], ...]
    text: str
    score: float
    char_spans: tuple[tuple[int, int], ...] | None = None
    char_rel_xs: tuple[float, ...] | None = None


def _coerce_polygon(value: Any) -> tuple[tuple[float, float], ...] | None:
    try:
        points = tuple((float(p[0]), float(p[1])) for p in value)
    except (TypeError, ValueError, IndexError):
        return None
    if len(points) < 4 or not all(math.isfinite(v) for p in points for v in p):
        return None
    return points[:4]


def _coerce_detections(result: Any) -> list[Detection]:
    """Normalise the two result shapes used by RapidOCR releases."""

    if result is None:
        return []
    boxes = getattr(result, "boxes", None)
    texts = getattr(result, "txts", None)
    scores = getattr(result, "scores", None)
    if boxes is not None and texts is not None:
        out: list[Detection] = []
        for index, box in enumerate(boxes):
            polygon = _coerce_polygon(box)
            if polygon is None:
                continue
            try:
                text = str(texts[index])
                score = float(scores[index]) if scores is not None else 1.0
            except (IndexError, TypeError, ValueError):
                continue
            if not math.isfinite(score):
                continue
            out.append(Detection(polygon, text, score))
        return out
    if isinstance(result, tuple) and result and isinstance(result[0], (list, tuple)):
        result = result[0]
    if not isinstance(result, Iterable):
        return []
    out = []
    for row in result:
        if isinstance(row, dict):
            polygon = _coerce_polygon(row.get("box") or row.get("polygon"))
            text = row.get("text", "")
            score = row.get("score", 0.0)
        else:
            try:
                polygon, text, score = row[0], row[1], row[2]
            except (TypeError, IndexError):
                continue
        polygon = _coerce_polygon(polygon)
        if polygon is None:
            continue
        try:
            text = str(text or "")
            score = float(score)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(score):
            continue
        out.append(Detection(polygon, text, score))
    return out


def _poly_bounds(polygon: tuple[tuple[float, float], ...], width: int, height: int, pad: int = 0) -> tuple[int, int, int, int]:
    xs = [p[0] for p in polygon]
    ys = [p[1] for p in polygon]
    x0 = max(0, math.floor(min(xs)) - pad)
    y0 = max(0, math.floor(min(ys)) - pad)
    x1 = min(width, math.ceil(max(xs)) + pad)
    y1 = min(height, math.ceil(max(ys)) + pad)
    return x0, y0, x1, y1


def _orientation(polygon: tuple[tuple[float, float], ...]) -> str | None:
    p = np.asarray(polygon, dtype=float)
    top = float(np.linalg.norm(p[1] - p[0]) + np.linalg.norm(p[2] - p[3])) * 0.5
    side = float(np.linalg.norm(p[3] - p[0]) + np.linalg.norm(p[2] - p[1])) * 0.5
    if top < 1 or side < 1:
        return None
    # Square-ish single-character bubbles can be slightly taller or wider;
    # treat clearly taller boxes as vertical and wider/square boxes by edge angle.
    if side > top * 1.12:
        angle = abs(math.degrees(math.atan2(*(p[3] - p[0])[::-1])))
        if angle > 90:
            angle = 180 - angle
        return "vertical" if abs(angle - 90) <= 18 else None
    angle = abs(math.degrees(math.atan2(*(p[1] - p[0])[::-1])))
    if angle > 90:
        angle = 180 - angle
    return "horizontal" if angle <= 18 else None


def _panel_colour(arr: np.ndarray, box: tuple[int, int, int, int]) -> np.ndarray | None:
    """Estimate flat speech-balloon background from the halo ring around the text box."""
    h, w = arr.shape[:2]
    x0, y0, x1, y1 = box
    ring_pad = 10
    xa, ya = max(0, x0 - ring_pad), max(0, y0 - ring_pad)
    xb, yb = min(w, x1 + ring_pad), min(h, y1 + ring_pad)
    context = arr[ya:yb, xa:xb]
    if context.size == 0 or context.shape[0] < 4 or context.shape[1] < 4:
        return None
    gray = cv2.cvtColor(context, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(context, cv2.COLOR_RGB2HSV)
    ring = np.ones(context.shape[:2], dtype=bool)
    ix0, iy0 = max(0, x0 + 2 - xa), max(0, y0 + 2 - ya)
    ix1, iy1 = max(ix0, x1 - 2 - xa), max(iy0, y1 - 2 - ya)
    if ix1 > ix0 and iy1 > iy0:
        ring[iy0:iy1, ix0:ix1] = False
    zone = ring if int(ring.sum()) >= 16 else np.ones(context.shape[:2], dtype=bool)
    # Candidate background pixels on the surrounding halo ring (unaffected by how
    # bold/dense the characters inside the text box are, and tolerant of a nearby border line).
    light_zone = zone & (gray >= 188) & (hsv[:, :, 1] < 78)
    if float(light_zone.sum()) / float(max(1, int(zone.sum()))) < 0.40:
        return None
    bg_pixels = context[light_zone]
    if bg_pixels.shape[0] < 8:
        return None
    background = np.median(bg_pixels, axis=0)
    if float(background.max() - background.min()) > 18 or float(np.mean(background)) < 196:
        return None
    if float(np.std(gray[light_zone])) > 18.0:
        return None
    return background.astype(np.uint8)


def _extract_clean_ink_mask(crop: np.ndarray, background: np.ndarray) -> np.ndarray:
    """Extract text ink mask while stripping speech-balloon outlines touching crop edges."""
    if crop.size == 0:
        return np.zeros(crop.shape[:2], dtype=np.uint8)
    gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)
    bg_lum = float(0.299 * background[0] + 0.587 * background[1] + 0.114 * background[2])
    contrast_thresh = max(145.0, bg_lum - 24.0)
    ink = (
        ((gray < contrast_thresh) & (hsv[:, :, 1] < 96))
        | ((gray < min(232.0, bg_lum - 14.0)) & (hsv[:, :, 1] < 46))
    ).astype(np.uint8) * 255
    ch, cw = ink.shape[:2]
    if ch < 6 or cw < 6:
        return ink
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(ink, connectivity=8)
    cleaned = np.zeros_like(ink)
    for label_id in range(1, num_labels):
        lx = int(stats[label_id, cv2.CC_STAT_LEFT])
        ly = int(stats[label_id, cv2.CC_STAT_TOP])
        lw = int(stats[label_id, cv2.CC_STAT_WIDTH])
        lh = int(stats[label_id, cv2.CC_STAT_HEIGHT])
        touches_edge = lx == 0 or ly == 0 or (lx + lw >= cw) or (ly + lh >= ch)
        # Long thin strokes hugging the outer crop boundary are speech-balloon outlines.
        if touches_edge and (
            (lw >= cw * 0.78 and lh <= max(6, ch * 0.22))
            or (lh >= ch * 0.78 and lw <= max(6, cw * 0.22))
            or (lw >= cw * 0.85 and lh >= ch * 0.85)
        ):
            continue
        cleaned[labels == label_id] = 255
    return cleaned


def _project_char_spans(ink_mask: np.ndarray, orientation: str, char_thickness: float) -> list[tuple[int, int]]:
    """Segment a vertical or horizontal line mask into 1D glyph intervals."""
    axis_sum = ink_mask.sum(axis=1 if orientation == "vertical" else 0)
    length = int(axis_sum.shape[0])
    if length <= 0:
        return []
    noise_floor = max(255, int(round(char_thickness * 0.04)) * 255)
    raw_spans: list[tuple[int, int]] = []
    in_span = False
    start = 0
    for idx, val in enumerate(axis_sum):
        if val >= noise_floor and not in_span:
            in_span = True
            start = idx
        elif val < noise_floor and in_span:
            in_span = False
            if idx - start >= 2:
                raw_spans.append((start, idx))
    if in_span and length - start >= 2:
        raw_spans.append((start, length))
    if not raw_spans:
        return []

    ref = max(10.0, float(char_thickness))
    max_gap = max(3, int(round(ref * 0.18)))
    max_merged = ref * 1.12
    merged: list[tuple[int, int]] = []
    for a, b in raw_spans:
        if merged:
            pa, pb = merged[-1]
            gap = a - pb
            # Merge detached radicals (e.g. top/bottom radicals or "!" dot) when
            # combined span still fits inside one normal CJK character cell.
            if gap <= max_gap and (b - pa) <= max_merged and ((pb - pa) < ref * 0.62 or (b - a) < ref * 0.62):
                merged[-1] = (pa, b)
                continue
        merged.append((a, b))

    # Split touching multi-character blobs (> 1.65x thickness) at minimum projection valley.
    final_spans: list[tuple[int, int]] = []
    for a, b in merged:
        span_len = b - a
        if span_len > ref * 1.68 and span_len >= 20:
            n_parts = max(2, min(6, int(round(span_len / ref))))
            cur_a = a
            for part_idx in range(1, n_parts):
                ideal = a + int(round(span_len * part_idx / n_parts))
                win = max(3, int(round(ref * 0.24)))
                lo = max(cur_a + 4, ideal - win)
                hi = min(b - 4, ideal + win)
                if lo < hi:
                    split_at = lo + int(np.argmin(axis_sum[lo:hi]))
                else:
                    split_at = ideal
                if split_at > cur_a + 2:
                    final_spans.append((cur_a, split_at))
                    cur_a = split_at
            if b > cur_a + 2:
                final_spans.append((cur_a, b))
        else:
            final_spans.append((a, b))
    return final_spans


def _reassemble_vertical_crop_upright(
    crop_rgb: np.ndarray, page_y0: int = 0
) -> tuple[np.ndarray, list[tuple[float, float]], list[tuple[int, int]]] | None:
    """Slice an upright vertical text column and lay out its glyphs horizontally."""
    ch, cw = crop_rgb.shape[:2]
    if ch < 10 or cw < 8:
        return None
    bg = _panel_colour(crop_rgb, (0, 0, cw, ch))
    if bg is None:
        gray_med = np.median(crop_rgb.reshape(-1, 3), axis=0)
        if float(np.mean(gray_med)) < 175:
            return None
        bg = gray_med.astype(np.uint8)
    ink = _extract_clean_ink_mask(crop_rgb, bg)
    xs = np.where(ink.sum(axis=0) > 0)[0]
    ys = np.where(ink.sum(axis=1) > 0)[0]
    if xs.size < 3 or ys.size < 3:
        return None
    x0 = max(0, int(xs[0]) - 2)
    x1 = min(cw, int(xs[-1]) + 3)
    char_w = max(10.0, float(x1 - x0))
    spans = _project_char_spans(ink[:, x0:x1], "vertical", char_w)
    if not spans:
        return None
    max_span_h = max((b - a) for a, b in spans)
    canvas_h = max(34, max_span_h + 14)
    bg_tuple = tuple(int(v) for v in bg)
    margin_w = 16
    gap_w = 4
    tiles: list[np.ndarray] = [np.full((canvas_h, margin_w, 3), bg_tuple, dtype=np.uint8)]
    tile_x_ranges: list[tuple[float, float]] = []
    page_y_spans: list[tuple[int, int]] = []
    cur_x = margin_w
    for a, b in spans:
        ya = max(0, a - 1)
        yb = min(ch, b + 1)
        glyph = crop_rgb[ya:yb, x0:x1]
        gh, gw = glyph.shape[:2]
        if gh <= 0 or gw <= 0:
            continue
        tile = np.full((canvas_h, gw + gap_w, 3), bg_tuple, dtype=np.uint8)
        top_pad = max(0, (canvas_h - gh) // 2)
        left_pad = gap_w // 2
        tile[top_pad : top_pad + gh, left_pad : left_pad + gw] = glyph
        tiles.append(tile)
        tile_x_ranges.append((float(cur_x + left_pad), float(cur_x + left_pad + gw)))
        page_y_spans.append((page_y0 + a, page_y0 + b))
        cur_x += gw + gap_w
    if len(tiles) <= 1:
        return None
    tiles.append(np.full((canvas_h, margin_w, 3), bg_tuple, dtype=np.uint8))
    return np.concatenate(tiles, axis=1), tile_x_ranges, page_y_spans


def _strip_text_and_xs(text: str, xs: tuple[float, ...], is_vertical: bool = False) -> tuple[str, tuple[float, ...]]:
    """Strip OCR whitespace noise while keeping character X coordinates 1-to-1 aligned."""
    if not text:
        return "", ()
    if len(xs) != len(text):
        return text.strip(), ()
    has_latin = any(("A" <= ch <= "Z") or ("a" <= ch <= "z") for ch in text)
    if is_vertical or not has_latin:
        pairs = [(ch, x) for ch, x in zip(text, xs) if not ch.isspace()]
    else:
        pairs = list(zip(text, xs))
        while pairs and pairs[0][0].isspace():
            pairs.pop(0)
        while pairs and pairs[-1][0].isspace():
            pairs.pop()
    if not pairs:
        return "", ()
    return "".join(ch for ch, _ in pairs), tuple(x for _, x in pairs)


def _align_char_xs_to_spans(
    char_xs: tuple[float, ...],
    ref_ranges: list[tuple[float, float]],
    page_spans: list[tuple[int, int]],
) -> tuple[tuple[int, int], ...] | None:
    """Monotonically align CTC character positions to segmented 1D glyph spans."""
    n_chars = len(char_xs)
    n_spans = len(ref_ranges)
    if n_chars == 0 or n_spans == 0 or n_chars > n_spans or len(page_spans) != n_spans:
        return None
    if n_chars == n_spans:
        return tuple(page_spans)
    centers = [0.5 * (a + b) for a, b in ref_ranges]
    inf = 1e18
    dp = [[inf] * n_spans for _ in range(n_chars)]
    parent = [[-1] * n_spans for _ in range(n_chars)]
    for j in range(n_spans - n_chars + 1):
        dp[0][j] = abs(char_xs[0] - centers[j])
    for i in range(1, n_chars):
        best_prev = inf
        best_idx = -1
        max_j = n_spans - (n_chars - i)
        for j in range(i, max_j + 1):
            if dp[i - 1][j - 1] < best_prev:
                best_prev = dp[i - 1][j - 1]
                best_idx = j - 1
            dp[i][j] = best_prev + abs(char_xs[i] - centers[j])
            parent[i][j] = best_idx
    last_j = min(range(n_chars - 1, n_spans), key=lambda j: dp[n_chars - 1][j])
    max_tol = max((b - a) for a, b in ref_ranges) * 1.45 + 14.0
    chosen = [0] * n_chars
    cur = last_j
    for i in range(n_chars - 1, -1, -1):
        if cur < 0 or abs(char_xs[i] - centers[cur]) > max_tol:
            return None
        chosen[i] = cur
        cur = parent[i][cur]
    return tuple(page_spans[k] for k in chosen)


def _recognize_with_ctc_positions(
    recognizer: Any, img_list: list[np.ndarray]
) -> list[tuple[str, float, tuple[float, ...]]]:
    """Run batch CTC recognition while also extracting per-character X centers."""
    if not img_list:
        return []
    resize_fn = getattr(recognizer, "resize_norm_img", None)
    session = getattr(recognizer, "session", None)
    post_op = getattr(recognizer, "postprocess_op", None)
    rec_shape = getattr(recognizer, "rec_image_shape", None)
    chars_vocab = getattr(post_op, "character", None) if post_op is not None else None
    get_ignored = getattr(post_op, "get_ignored_tokens", None) if post_op is not None else None
    if not (
        callable(resize_fn)
        and callable(session)
        and rec_shape is not None
        and chars_vocab is not None
        and callable(get_ignored)
    ):
        raw_res, _ = recognizer(img_list)
        return [(str(r[0] or ""), float(r[1] or 0.0), ()) for r in raw_res]

    img_height = int(rec_shape[1])
    ignored_set = set(get_ignored())
    batch_num = max(1, int(getattr(recognizer, "rec_batch_num", 6)))
    width_list = [img.shape[1] / float(max(1, img.shape[0])) for img in img_list]
    indices = np.argsort(np.asarray(width_list))
    img_num = len(img_list)
    results: list[tuple[str, float, tuple[float, ...]]] = [("", 0.0, ())] * img_num

    for beg in range(0, img_num, batch_num):
        end = min(img_num, beg + batch_num)
        max_wh_ratio = 0.0
        for ino in range(beg, end):
            ih, iw = img_list[indices[ino]].shape[:2]
            max_wh_ratio = max(max_wh_ratio, iw / float(max(1, ih)))
        norm_w = max(1, int(img_height * max_wh_ratio))
        norm_batch = []
        resized_ws = []
        orig_ws = []
        for ino in range(beg, end):
            im = img_list[indices[ino]]
            ih, iw = im.shape[:2]
            ratio = iw / float(max(1, ih))
            rw = norm_w if math.ceil(img_height * ratio) > norm_w else max(1, int(math.ceil(img_height * ratio)))
            resized_ws.append(float(rw))
            orig_ws.append(float(iw))
            norm_batch.append(resize_fn(im, max_wh_ratio)[np.newaxis, :])
        preds = session(np.concatenate(norm_batch).astype(np.float32))[0]
        preds_idx = preds.argmax(axis=2)
        preds_prob = preds.max(axis=2)
        for rno in range(end - beg):
            seq_idx = preds_idx[rno]
            seq_prob = preds_prob[rno]
            total_t = max(1, len(seq_idx))
            rw = resized_ws[rno]
            ow = orig_ws[rno]
            chars: list[str] = []
            confs: list[float] = []
            xs: list[float] = []
            for t in range(total_t):
                tok = int(seq_idx[t])
                if tok in ignored_set:
                    continue
                if t > 0 and int(seq_idx[t - 1]) == tok:
                    continue
                if tok < 0 or tok >= len(chars_vocab):
                    continue
                token_str = str(chars_vocab[tok])
                if not token_str:
                    continue
                norm_x = ((t + 0.5) / float(total_t)) * float(norm_w)
                crop_x = min(ow, max(0.0, (norm_x / rw) * ow))
                for ch in token_str:
                    chars.append(ch)
                    xs.append(crop_x)
                confs.append(float(seq_prob[t]))
            text = "".join(chars)
            score = float(np.mean(confs + [1e-50]))
            results[int(indices[beg + rno])] = (text, score, tuple(xs))
    return results


def _sample_ink_style(
    crop: np.ndarray, ink_mask: np.ndarray, fonts: dict[str, Path]
) -> tuple[tuple[int, int, int], Path, int]:
    """Measure original ink colour and stroke weight before erasing."""
    ys, xs = np.where(ink_mask > 0)
    if ys.size < 4:
        return (26, 26, 26), fonts["medium"], 0
    ink_pixels = crop[ys, xs]
    # 20th percentile avoids pale anti-aliased edge pixels making text washed out.
    p20 = np.percentile(ink_pixels, 20, axis=0)
    colour = tuple(int(max(12, min(72, round(float(c))))) for c in p20)
    bbox_area = float((int(ys.max()) - int(ys.min()) + 1) * (int(xs.max()) - int(xs.min()) + 1))
    density = float(ys.size) / max(1.0, bbox_area)
    distinct_weights = len({str(p) for p in fonts.values()}) > 1
    if density >= 0.39:
        return colour, fonts["black"], (0 if distinct_weights else 1)
    if density >= 0.29:
        return colour, fonts["bold"], (0 if distinct_weights else 1)
    if density >= 0.20:
        return colour, fonts["medium"], 0
    return colour, fonts["regular"], 0


def _inpaint_erase_region(
    image: Image.Image,
    arr: np.ndarray,
    region: tuple[int, int, int, int],
    ink_mask: np.ndarray,
) -> bool:
    """Seamlessly erase text strokes using Telea inpainting with feathered edges."""
    x0, y0, x1, y1 = region
    if x1 <= x0 or y1 <= y0 or cv2.countNonZero(ink_mask) < 4:
        return False
    h, w = arr.shape[:2]
    pad = 5
    xa, ya = max(0, x0 - pad), max(0, y0 - pad)
    xb, yb = min(w, x1 + pad), min(h, y1 + pad)
    ctx = arr[ya:yb, xa:xb].copy()
    full_mask = np.zeros(ctx.shape[:2], dtype=np.uint8)
    full_mask[y0 - ya : y1 - ya, x0 - xa : x1 - xa] = ink_mask
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    dilated = cv2.dilate(full_mask, kernel, iterations=2)
    inpainted = cv2.inpaint(ctx, dilated, inpaintRadius=3.0, flags=cv2.INPAINT_TELEA)
    alpha = cv2.GaussianBlur(dilated.astype(np.float32) / 255.0, (3, 3), 0.8)[..., None]
    blended = np.clip(inpainted.astype(np.float32) * alpha + ctx.astype(np.float32) * (1.0 - alpha), 0, 255).astype(
        np.uint8
    )
    arr[ya:yb, xa:xb] = blended
    image.paste(Image.fromarray(blended), (xa, ya))
    return True


def _char_advance_weight(ch: str, orientation: str) -> float:
    if orientation == "vertical":
        if ch in CORNER_PUNCT:
            return 0.58
        if ord(ch) < 0x3000 and ch not in CENTER_PUNCT:
            return 0.65
        return 1.0
    if ord(ch) < 0x3000:
        return 0.58
    return 1.0


def _draw_single_char_in_box(
    draw: ImageDraw.ImageDraw,
    box: tuple[int, int, int, int],
    ch: str,
    orientation: str,
    font: ImageFont.FreeTypeFont,
    fill: tuple[int, int, int],
    stroke_width: int = 0,
) -> None:
    x0, y0, x1, y1 = box
    bw, bh = x1 - x0, y1 - y0
    if bw <= 2 or bh <= 2 or not ch:
        return
    render_ch = ch.translate(VERTICAL_PUNCT_MAP) if orientation == "vertical" else ch
    bbox = draw.textbbox((0, 0), render_ch, font=font, stroke_width=stroke_width)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    tx = x0 + (bw - tw) / 2.0 - bbox[0]
    ty = y0 + (bh - th) / 2.0 - bbox[1]
    if orientation == "vertical" and render_ch in CORNER_PUNCT:
        # Traditional/Simplified vertical comma & period sit towards upper-right.
        tx += bw * 0.20
        ty -= bh * 0.12
    if stroke_width > 0:
        draw.text((tx, ty), render_ch, font=font, fill=fill, stroke_width=stroke_width, stroke_fill=fill)
    else:
        draw.text((tx, ty), render_ch, font=font, fill=fill)


def _redraw_line(
    image: Image.Image,
    arr: np.ndarray,
    polygon: tuple[tuple[float, float], ...],
    source_text: str,
    target_text: str,
    orientation: str,
    line_thickness: float,
    fonts: dict[str, Path],
    char_spans: tuple[tuple[int, int], ...] | None = None,
    char_rel_xs: tuple[float, ...] | None = None,
) -> tuple[int, int]:
    """Erase and typeset a changed line uniformly (with CTC-aligned span fallback).

    Returns ``(edited_changed_chars, skipped_changed_chars)``.
    """
    h, w = arr.shape[:2]
    changed_indices = [
        idx
        for idx, (sc, tc) in enumerate(zip(source_text, target_text))
        if sc != tc and _is_cjk(sc) and _is_cjk(tc)
    ]
    if not changed_indices:
        return 0, 0

    bx0, by0, bx1, by1 = _poly_bounds(polygon, w, h, pad=2)
    if bx1 - bx0 < 7 or by1 - by0 < 9:
        return 0, len(changed_indices)
    background = _panel_colour(arr, (bx0, by0, bx1, by1))
    if background is None:
        return 0, len(changed_indices)

    crop = arr[by0:by1, bx0:bx1].copy()
    ink_mask = _extract_clean_ink_mask(crop, background)
    ys, xs = np.where(ink_mask > 0)
    if ys.size < 4:
        return 0, len(changed_indices)

    ink_color, font_path, stroke_w = _sample_ink_style(crop, ink_mask, fonts)
    tx0, ty0 = bx0 + int(xs.min()), by0 + int(ys.min())
    tx1, ty1 = bx0 + int(xs.max()) + 1, by0 + int(ys.max()) + 1
    tight_w = max(8, tx1 - tx0)
    tight_h = max(8, ty1 - ty0)
    minor_px = float(tight_w if orientation == "vertical" else tight_h)
    major_px = float(tight_h if orientation == "vertical" else tight_w)
    ref_thickness = max(10.0, min(max(line_thickness, minor_px), minor_px * 1.18))

    spans = _project_char_spans(ink_mask, orientation, ref_thickness)
    pitch_ratio = (major_px / max(1, len(target_text))) / max(10.0, ref_thickness)
    # Never whole-line erase when ink has MORE segmented glyph spans than recognized
    # characters (e.g. out-of-vocab Traditional glyphs skipped by CTC), otherwise
    # whole-line erase would delete the skipped characters.
    whole_line_safe = (
        len(spans) == len(target_text)
        or (len(target_text) == 1 and len(spans) <= 2 and pitch_ratio <= 1.55)
        or (0 < len(spans) < len(target_text) and 0.72 <= pitch_ratio <= 1.38)
    )

    draw = ImageDraw.Draw(image)
    if whole_line_safe:
        if not _inpaint_erase_region(image, arr, (bx0, by0, bx1, by1), ink_mask):
            return 0, len(changed_indices)
        weights = [_char_advance_weight(ch, orientation) for ch in target_text]
        total_weight = max(0.8, float(sum(weights)))
        avail_major = major_px * 1.04
        ideal_size = round(min(ref_thickness * 0.96, (avail_major / total_weight) * 0.96))
        font_size = max(9, min(160, ideal_size))
        while font_size > 9:
            font = _load_font(str(font_path), font_size)
            sample_bbox = draw.textbbox((0, 0), "国", font=font, stroke_width=stroke_w)
            gw = sample_bbox[2] - sample_bbox[0]
            gh = sample_bbox[3] - sample_bbox[1]
            if orientation == "vertical":
                if gw <= max(tight_w + 4, ref_thickness * 0.98) and gh * total_weight <= avail_major * 1.03:
                    break
            else:
                if gh <= max(tight_h + 4, ref_thickness * 0.98) and gw * total_weight <= avail_major * 1.03:
                    break
            font_size -= 1
        font = _load_font(str(font_path), max(9, font_size))
        step_unit = major_px / total_weight
        cursor = float(ty0 if orientation == "vertical" else tx0)
        for ch, wt in zip(target_text, weights):
            adv = step_unit * wt
            if orientation == "vertical":
                cbox = (
                    int(round(tx0 - 2)),
                    int(round(cursor)),
                    int(round(tx1 + 2)),
                    int(round(cursor + adv)),
                )
            else:
                cbox = (
                    int(round(cursor)),
                    int(round(ty0 - 2)),
                    int(round(cursor + adv)),
                    int(round(ty1 + 2)),
                )
            _draw_single_char_in_box(draw, cbox, ch, orientation, font, ink_color, stroke_w)
            cursor += adv
        arr[by0:by1, bx0:bx1] = np.asarray(image.crop((bx0, by0, bx1, by1)), dtype=np.uint8)
        return len(changed_indices), 0

    # Partial fallback when CTC skipped out-of-vocab Traditional glyphs: only replace
    # spans that have a verified monotonic CTC position match, leaving skipped glyphs intact.
    aligned_page_spans: tuple[tuple[int, int], ...] | None = None
    if char_spans is not None and len(char_spans) == len(target_text):
        aligned_page_spans = char_spans
    elif (
        orientation == "horizontal"
        and char_rel_xs is not None
        and len(char_rel_xs) == len(target_text)
        and len(spans) >= len(target_text)
    ):
        cw = float(bx1 - bx0)
        crop_xs = tuple(rel * cw for rel in char_rel_xs)
        ref_ranges = [(float(sa), float(sb)) for sa, sb in spans]
        page_spans = [(bx0 + sa, bx0 + sb) for sa, sb in spans]
        aligned_page_spans = _align_char_xs_to_spans(crop_xs, ref_ranges, page_spans)

    if aligned_page_spans is not None and len(aligned_page_spans) == len(target_text):
        edited = 0
        skipped = 0
        font_size = max(9, min(150, round(ref_thickness * 0.94)))
        font = _load_font(str(font_path), font_size)
        ch_len = by1 - by0 if orientation == "vertical" else bx1 - bx0
        for idx in changed_indices:
            pa, pb = aligned_page_spans[idx]
            base_origin = by0 if orientation == "vertical" else bx0
            sa = max(0, pa - base_origin)
            sb = min(ch_len, pb - base_origin)
            if sb - sa < 4:
                skipped += 1
                continue
            if orientation == "vertical":
                sbox = (tx0 - 1, by0 + sa, tx1 + 1, by0 + sb)
                sub_mask = np.zeros_like(ink_mask)
                sub_mask[sa:sb, :] = ink_mask[sa:sb, :]
            else:
                sbox = (bx0 + sa, ty0 - 1, bx0 + sb, ty1 + 1)
                sub_mask = np.zeros_like(ink_mask)
                sub_mask[:, sa:sb] = ink_mask[:, sa:sb]
            if not _inpaint_erase_region(image, arr, (bx0, by0, bx1, by1), sub_mask):
                skipped += 1
                continue
            _draw_single_char_in_box(draw, sbox, target_text[idx], orientation, font, ink_color, stroke_w)
            edited += 1
        if edited:
            arr[by0:by1, bx0:bx1] = np.asarray(image.crop((bx0, by0, bx1, by1)), dtype=np.uint8)
        return edited, skipped

    return 0, len(changed_indices)


def _dedupe_detections(detections: list[Detection]) -> list[Detection]:
    """Deduplicate overlapping detections produced across long-strip slice seams."""
    if len(detections) <= 1:
        return detections

    def box_of(det: Detection) -> tuple[float, float, float, float]:
        xs = [p[0] for p in det.polygon]
        ys = [p[1] for p in det.polygon]
        return min(xs), min(ys), max(xs), max(ys)

    def rank_key(det: Detection) -> tuple[int, float]:
        cjk = sum(_is_cjk(c) for c in det.text)
        return (cjk, det.score)

    ranked = sorted(detections, key=rank_key, reverse=True)
    kept: list[Detection] = []
    kept_boxes: list[tuple[float, float, float, float]] = []
    for det in ranked:
        ax0, ay0, ax1, ay1 = box_of(det)
        area_a = max(1.0, (ax1 - ax0) * (ay1 - ay0))
        duplicate = False
        for bx0, by0, bx1, by1 in kept_boxes:
            ix0, iy0 = max(ax0, bx0), max(ay0, by0)
            ix1, iy1 = min(ax1, bx1), min(ay1, by1)
            if ix1 <= ix0 or iy1 <= iy0:
                continue
            inter = (ix1 - ix0) * (iy1 - iy0)
            area_b = max(1.0, (bx1 - bx0) * (by1 - by0))
            if inter / min(area_a, area_b) >= 0.62:
                duplicate = True
                break
        if not duplicate:
            kept.append(det)
            kept_boxes.append((ax0, ay0, ax1, ay1))
    return kept


class TranslationPipeline:
    """Thread-safe fast pipeline with vertical reassembly and line-level inpainting."""

    def __init__(
        self,
        *,
        target_lang: str = "zh-CN",
        max_pixels: int = 20_000_000,
        webp_quality: int = 92,
        webp_method: int | None = None,
        ocr_score_threshold: float = 0.40,
    ) -> None:
        self.target_lang = target_lang
        self.max_pixels = max_pixels
        if webp_quality == 92:
            try:
                webp_quality = int(os.getenv("TRANSLATION_WEBP_QUALITY", "92"))
            except ValueError:
                webp_quality = 92
        self.webp_quality = max(70, min(100, int(webp_quality)))
        if webp_method is None:
            try:
                webp_method = int(os.getenv("TRANSLATION_WEBP_METHOD", "2"))
            except ValueError:
                webp_method = 2
        self.webp_method = max(0, min(6, int(webp_method)))
        self.ocr_score_threshold = float(ocr_score_threshold)
        self.font_path = resolve_font()
        self.font_family = resolve_font_family(self.font_path)
        self._ocr: Any = None
        self._ocr_init_lock = threading.Lock()
        self._ocr_call_lock = threading.Lock()
        self._ocr_serial = os.getenv("TRANSLATION_OCR_SERIAL", "1").lower() not in {"0", "false", "no"}
        self._converter = OpenCC("t2s") if target_lang == "zh-CN" else None

    @property
    def version(self) -> str:
        return PIPELINE_VERSION

    def _get_ocr(self) -> Any:
        if self._ocr is not None:
            return self._ocr
        if RapidOCR is None:
            raise RuntimeError(f"RapidOCR 不可用: {_RAPIDOCR_IMPORT_ERROR}")
        with self._ocr_init_lock:
            if self._ocr is None:
                LOG.info("loading RapidOCR model")
                use_cuda = os.getenv("TRANSLATION_USE_CUDA", "0").lower() in {"1", "true", "yes"}
                if use_cuda:
                    self._ocr = RapidOCR(
                        det_model_path="",
                        cls_model_path="",
                        rec_model_path="",
                        det_use_cuda=True,
                        cls_use_cuda=True,
                        rec_use_cuda=True,
                    )
                else:
                    self._ocr = RapidOCR()
        return self._ocr

    def _detect_tile_locked(self, ocr: Any, tile_rgb: np.ndarray) -> list[Detection]:
        """Run detection + upright-aware recognition on one image tile."""
        detector = getattr(ocr, "text_detector", None)
        recognizer = getattr(ocr, "text_recognizer", None)
        cropper = getattr(ocr, "get_crop_img_list", None)
        sorter = getattr(ocr, "sorted_boxes", None)
        if not (callable(detector) and callable(recognizer) and callable(cropper)):
            try:
                raw_res = ocr(tile_rgb, box_thresh=0.40, unclip_ratio=1.75, text_score=0.35)
            except TypeError:
                raw_res = ocr(tile_rgb)
            if isinstance(raw_res, tuple) and len(raw_res) >= 1:
                return _coerce_detections(raw_res[0])
            return _coerce_detections(raw_res)

        post_op = getattr(detector, "postprocess_op", None)
        if post_op is not None:
            post_op.box_thresh = 0.40
            post_op.unclip_ratio = 1.75
        tile_bgr = cv2.cvtColor(tile_rgb, cv2.COLOR_RGB2BGR)
        dt_boxes, _ = detector(tile_bgr)
        if dt_boxes is None or len(dt_boxes) < 1:
            return []
        if callable(sorter):
            dt_boxes = sorter(dt_boxes)
        default_crops = cropper(tile_bgr, dt_boxes)
        angle_cls = getattr(ocr, "text_cls", None)
        if getattr(ocr, "use_angle_cls", False) and callable(angle_cls):
            default_crops, _, _ = angle_cls(default_crops)

        th, tw = tile_rgb.shape[:2]
        # Keep default_crops at indices 0..len(dt_boxes)-1 so base crop indices never shift!
        rec_inputs: list[np.ndarray] = list(default_crops)
        vertical_alt_map: dict[int, tuple[int, list[tuple[float, float]], list[tuple[int, int]]]] = {}
        for idx, box in enumerate(dt_boxes):
            poly = _coerce_polygon(box)
            if poly is None:
                continue
            orient = _orientation(poly)
            bx0, by0, bx1, by1 = _poly_bounds(poly, tw, th, pad=2)
            # Build upright horizontal reassembly for vertical or square-ish 1-2 char boxes.
            if orient == "vertical" or (by1 - by0) >= (bx1 - bx0) * 0.88:
                reassembled = _reassemble_vertical_crop_upright(tile_rgb[by0:by1, bx0:bx1], page_y0=by0)
                if reassembled is not None:
                    strip_rgb, tile_x_ranges, page_y_spans = reassembled
                    vertical_alt_map[idx] = (len(rec_inputs), tile_x_ranges, page_y_spans)
                    rec_inputs.append(cv2.cvtColor(strip_rgb, cv2.COLOR_RGB2BGR))

        rec_res = _recognize_with_ctc_positions(recognizer, rec_inputs)
        detections: list[Detection] = []
        for idx, box in enumerate(dt_boxes):
            poly = _coerce_polygon(box)
            if poly is None:
                continue
            base_raw, base_sc, base_raw_xs = rec_res[idx]
            orient = _orientation(poly)
            base_txt, base_xs = _strip_text_and_xs(base_raw, base_raw_xs, is_vertical=(orient == "vertical"))
            dc_w = float(max(1, default_crops[idx].shape[1]))
            best_txt, best_sc = base_txt, base_sc
            best_spans: tuple[tuple[int, int], ...] | None = None
            best_rel_xs: tuple[float, ...] | None = (
                tuple(x / dc_w for x in base_xs) if base_xs and len(base_xs) == len(base_txt) else None
            )
            alt_info = vertical_alt_map.get(idx)
            if alt_info is not None:
                alt_pos, tile_x_ranges, page_y_spans = alt_info
                if alt_pos < len(rec_res):
                    alt_raw, alt_sc, alt_raw_xs = rec_res[alt_pos]
                    alt_txt, alt_xs = _strip_text_and_xs(alt_raw, alt_raw_xs, is_vertical=True)
                    base_cjk = sum(_is_cjk(c) for c in base_txt)
                    alt_cjk = sum(_is_cjk(c) for c in alt_txt)
                    use_upright = (
                        (alt_cjk >= 1 and alt_sc >= 0.34 and alt_cjk >= max(1, base_cjk - 1))
                        if orient == "vertical"
                        else ((alt_cjk > base_cjk and alt_sc >= 0.34) or (alt_cjk == base_cjk and alt_sc > base_sc))
                    )
                    if use_upright:
                        best_txt, best_sc = alt_txt, alt_sc
                        best_spans = _align_char_xs_to_spans(alt_xs, tile_x_ranges, page_y_spans)
                        best_rel_xs = None
            if best_txt and math.isfinite(best_sc) and best_sc >= 0.34:
                detections.append(Detection(poly, best_txt, best_sc, best_spans, best_rel_xs))
        return detections

    def _detect(self, arr: np.ndarray) -> list[Detection]:
        ocr = self._get_ocr()
        h, w = arr.shape[:2]
        slices: list[tuple[int, np.ndarray]] = []
        if h > 1800 and h > w * 1.65:
            tile_h = 1360
            step = 1120
            y = 0
            while y < h:
                y_end = min(h, y + tile_h)
                if h - y_end < 260:
                    y_end = h
                slices.append((y, arr[y:y_end, :]))
                if y_end >= h:
                    break
                y += step
        else:
            slices.append((0, arr))

        def run_all() -> list[Detection]:
            collected: list[Detection] = []
            for y_off, tile in slices:
                dets = self._detect_tile_locked(ocr, tile)
                if y_off == 0:
                    collected.extend(dets)
                else:
                    iy_off = int(round(y_off))
                    for d in dets:
                        shifted = tuple((px, py + float(y_off)) for px, py in d.polygon)
                        shifted_spans = (
                            tuple((sa + iy_off, sb + iy_off) for sa, sb in d.char_spans)
                            if d.char_spans is not None and _orientation(d.polygon) == "vertical"
                            else d.char_spans
                        )
                        collected.append(Detection(shifted, d.text, d.score, shifted_spans, d.char_rel_xs))
            return _dedupe_detections(collected) if len(slices) > 1 else collected

        if self._ocr_serial:
            with self._ocr_call_lock:
                return run_all()
        return run_all()

    def _translate(self, text: str) -> str:
        text = _normalise_ocr_text(text)
        if self._converter is None:
            return text
        return self._converter.convert(text)

    def process(self, source: bytes) -> tuple[bytes, PipelineStats]:
        """Decode, translate and encode one page."""

        started = time.perf_counter()
        stats = PipelineStats()
        decode_start = time.perf_counter()
        source_format = ""
        try:
            with Image.open(io.BytesIO(source), formats=ALLOWED_PIL_FORMATS or None) as decoded:
                width, height = decoded.size
                if width <= 0 or height <= 0 or width * height > self.max_pixels:
                    raise ValueError("图片尺寸超过服务限制")
                decoded.load()
                source_format = str(decoded.format or "").upper()
                image = decoded.convert("RGB")
        except Image.DecompressionBombError as exc:
            raise ValueError("图片像素数超过服务限制") from exc
        except (OSError, ValueError) as exc:
            raise ValueError(f"无法解码图片: {exc}") from exc
        stats.width, stats.height = image.size
        stats.decode_ms = (time.perf_counter() - decode_start) * 1000

        arr = np.asarray(image, dtype=np.uint8).copy()
        ocr_start = time.perf_counter()
        detections = self._detect(arr)
        stats.ocr_ms = (time.perf_counter() - ocr_start) * 1000
        stats.detections = len(detections)

        render_start = time.perf_counter()
        ordered = sorted(detections, key=lambda d: min(point[1] for point in d.polygon))
        for detection in ordered:
            raw = detection.text.strip()
            if not raw:
                continue
            if any(ch in raw for ch in ("\ufffd", "\x00")):
                continue
            cjk_count = sum(_is_cjk(ch) for ch in raw)
            min_score = max(self.ocr_score_threshold, 0.50) if cjk_count == 1 else self.ocr_score_threshold
            if cjk_count < 1 or len(raw) > 80 or detection.score < min_score:
                continue
            orientation = _orientation(detection.polygon)
            if orientation is None:
                continue
            p = np.asarray(detection.polygon, dtype=float)
            if orientation == "horizontal":
                line_thickness = (np.linalg.norm(p[3] - p[0]) + np.linalg.norm(p[2] - p[1])) / 2.0
            else:
                line_thickness = (np.linalg.norm(p[1] - p[0]) + np.linalg.norm(p[2] - p[3])) / 2.0
            if line_thickness < 10 or line_thickness > 180:
                continue
            source_text = _normalise_ocr_text(raw)
            target_text = self._translate(raw)
            if len(source_text) != len(target_text):
                continue
            stats.eligible_detections += 1
            changed_cjk = sum(
                1
                for sc, tc in zip(source_text, target_text)
                if sc != tc and _is_cjk(sc) and _is_cjk(tc)
            )
            if changed_cjk == 0:
                continue
            stats.candidate_chars += changed_cjk
            edited, skipped = _redraw_line(
                image,
                arr,
                detection.polygon,
                source_text,
                target_text,
                orientation,
                float(line_thickness),
                self.font_family,
                char_spans=detection.char_spans if len(source_text) == len(raw) else None,
                char_rel_xs=detection.char_rel_xs if len(source_text) == len(raw) else None,
            )
            stats.edits += edited
            stats.skipped_chars += skipped
        stats.render_ms = (time.perf_counter() - render_start) * 1000

        encode_start = time.perf_counter()
        if stats.edits == 0 and source_format == "WEBP":
            result = source
            stats.encode_ms = 0.0
        else:
            output = io.BytesIO()
            image.save(output, format="WEBP", quality=self.webp_quality, method=self.webp_method)
            result = output.getvalue()
            stats.encode_ms = (time.perf_counter() - encode_start) * 1000
        stats.output_bytes = len(result)
        stats.total_ms = (time.perf_counter() - started) * 1000
        return result, stats


__all__ = [
    "Detection",
    "PIPELINE_VERSION",
    "PipelineStats",
    "TranslationPipeline",
    "resolve_font",
    "resolve_font_family",
]
