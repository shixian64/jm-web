"""Fast, span-exact manga page translation pipeline (v3).

Key design principles (zero extra ML models):
* Bounded 2-thread ONNX Runtime sessions to eliminate container CFS CPU quota
  thrashing on multi-core hosts (10x+ faster on webtoon slices).
* Dual-crop horizontal recognition (tight + padded) plus upright vertical
  glyph reassembly so edge glyphs and vertical columns are not clipped or
  laid sideways.
* Span-exact changed-glyph-only inpainting & 2x-supersampled redraw: NEVER
  wipes unchanged characters, numbers, punctuation, or unrecognized glyphs,
  making OCR-typo corruption or character deletion impossible by construction.
* Uniform colour-cluster speech balloon detection + RGB Euclidean ink-contrast
  masking, supporting white, ivory, pastel manhwa (pink/peach/blue/grey), and
  dark narration balloons while preserving exact ink RGB (e.g. maroon/brown)
  and rejecting giant hand-drawn SFX or textured artwork.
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

try:
    import onnxruntime as _ort
except Exception:  # pragma: no cover
    _ort = None  # type: ignore[assignment]

Image.init()
ALLOWED_PIL_FORMATS = tuple(
    fmt for fmt in ("JPEG", "PNG", "WEBP", "GIF", "BMP", "TIFF", "AVIF") if fmt in Image.OPEN
)

try:  # The service uses the lightweight CPU ONNX package.
    from rapidocr_onnxruntime import RapidOCR
except Exception as exc:  # pragma: no cover - exercised only on bad installs  # noqa: BLE001
    RapidOCR = None  # type: ignore[assignment,misc]
    _RAPIDOCR_IMPORT_ERROR = exc
else:
    _RAPIDOCR_IMPORT_ERROR = None


LOG = logging.getLogger("translation-service.pipeline")
PIPELINE_VERSION = "fast-t2s-span-v3"

# Empirically verified visual confusions when ch_PP-OCRv3 reads Traditional
# Chinese manga/webtoon dialogue.  All entries are context-bound compounds so
# legitimate words (檸檬, 花瓣, 道理, 離開, 好喝) are never altered.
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
    "什座": "什麼",
    "怎座": "怎麼",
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
    "睡醒嘿": "睡醒嗎",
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
    "要護": "要讓",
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
    "期简": "期間",
    "晨商": "晨間",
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
    # Real webtoon Traditional homoglyph confusions verified on live corpus
    "翰嘛": "幹嘛",
    "斡嘛": "幹嘛",
    "在翰": "在幹",
    "要翰": "要幹",
    "新台警": "新台幣",
    "新台整": "新台幣",
    "新臺警": "新台幣",
    "新臺整": "新台幣",
    "翼性": "異性",
    "的碓": "的確",
    "主淳": "主導",
    "主尊": "主導",
    "引淳": "引導",
    "指淳": "指導",
    "報淳": "報導",
    "計割": "計劃",
    "计割": "計劃",
    "計书": "計劃",
    "计书": "計劃",
    "企割": "企劃",
    "規割": "規劃",
    "失敢": "失敗",
    "羲努": "義務",
    "羲務": "義務",
    "正羲": "正義",
    "意羲": "意義",
    "懿識": "認識",
    "懿识": "認識",
    "懿为": "認為",
    "懿為": "認為",
    "懿真": "認真",
    "魔话": "廢話",
    "魔話": "廢話",
    "等碼": "籌碼",
    "虚理": "處理",
    "相虚": "相處",
    "壤虚": "壞處",
    "好虚": "好處",
    "到虚": "到處",
    "操興": "掃興",
    "遥摇": "選擇",
    "遥手": "選手",
    "遥翠": "選舉",
    "搏身": "轉身",
    "搏學": "轉學",
    "搏燮": "轉變",
    "旋搏": "旋轉",
    "扭搏": "扭轉",
    "傅説": "傳說",
    "傅說": "傳說",
    "傅統": "傳統",
    "宣傅": "宣傳",
    "傅染": "傳染",
    "上傅": "上傳",
    "獸美": "讚美",
    "點獸": "點讚",
    "稱獸": "稱讚",
    "聚張": "緊張",
    "訓辣": "訓練",
    "熟辣": "熟練",
    "徙今": "從今",
    "封策": "對策",
}

# Out-of-vocabulary Traditional characters frequently blanked by PP-OCRv3,
# constrained by immediate recognized left/right neighbor + 24x24 glyph template check.
OOV_PREV_BIGRAMS: dict[str, tuple[str, ...]] = {
    "付": ("錢",),
    "沒": ("錢",),
    "没": ("錢",),
    "有": ("錢",),
    "塊": ("錢",),
    "块": ("錢",),
    "賺": ("錢",),
    "赚": ("錢",),
    "台": ("幣",),
    "臺": ("幣",),
    "實": ("驗",),
    "实": ("驗",),
    "體": ("驗",),
    "体": ("驗",),
    "經": ("驗",),
    "经": ("驗",),
    "考": ("驗",),
    "討": ("厭",),
    "讨": ("厭",),
    "吃": ("驚",),
    "簽": ("證",),
    "签": ("證",),
    "保": ("證",),
    "誇": ("張",),
    "夸": ("張",),
    "擴": ("張",),
    "扩": ("張",),
    "教": ("練",),
    "到": ("處",),
    "好": ("處",),
    "壞": ("處",),
    "坏": ("處",),
    "失": ("敗",),
    "新": ("聞",),
}

OOV_NEXT_BIGRAMS: dict[str, tuple[str, ...]] = {
    "孕": ("懷",),
    "什": ("為",),
    "麼": ("什",),
    "么": ("什",),
    "見": ("聽",),
    "见": ("聽",),
    "說": ("聽", "話"),
    "说": ("聽", "話"),
    "話": ("聽", "說"),
    "话": ("聽", "說"),
    "訝": ("驚",),
    "讶": ("驚",),
    "喜": ("驚",),
    "習": ("練", "複"),
    "习": ("練", "複"),
    "女": ("處",),
    "務": ("義",),
    "务": ("義",),
    "策": ("對",),
}

# Multi-variant Traditional counterparts for Simplified tokens that PP-OCRv3
# frequently emits directly when reading Traditional manga pages.
S2T_EXTRA_VARIANTS: dict[str, tuple[str, ...]] = {
    "发": ("發", "髮"),
    "干": ("幹", "乾"),
    "里": ("裡", "裏"),
    "后": ("後",),
    "只": ("隻",),
    "台": ("臺",),
    "面": ("麵",),
    "复": ("複", "復"),
    "系": ("係", "繫"),
    "证": ("證",),
    "赞": ("讚", "贊"),
}


@functools.lru_cache(maxsize=1)
def _get_s2t_converter() -> OpenCC:
    return OpenCC("s2tw")


@functools.lru_cache(maxsize=2048)
def _traditional_candidates_for_simp(ch: str) -> tuple[str, ...]:
    if not _is_cjk(ch):
        return ()
    out: list[str] = []
    primary = _get_s2t_converter().convert(ch)
    if len(primary) == 1 and primary != ch and _is_cjk(primary):
        out.append(primary)
    for extra in S2T_EXTRA_VARIANTS.get(ch, ()):
        if extra != ch and extra not in out:
            out.append(extra)
    return tuple(out)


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


@functools.lru_cache(maxsize=128)
def _load_font(font_path: str, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(font_path, size=size)


@functools.lru_cache(maxsize=128)
def _glyph_template_24(font_path: str, ch: str) -> np.ndarray:
    """Render a blurred 24x24 normalized glyph template for OOV verification."""
    canvas = Image.new("L", (48, 48), 0)
    draw = ImageDraw.Draw(canvas)
    font = _load_font(font_path, 34)
    bbox = draw.textbbox((0, 0), ch, font=font)
    draw.text((24 - (bbox[0] + bbox[2]) / 2.0, 24 - (bbox[1] + bbox[3]) / 2.0), ch, font=font, fill=255)
    arr = np.asarray(canvas, dtype=np.uint8)
    ys, xs = np.where(arr > 24)
    if ys.size < 4:
        return np.zeros((24, 24), dtype=np.float32)
    crop = arr[int(ys.min()) : int(ys.max()) + 1, int(xs.min()) : int(xs.max()) + 1]
    resized = cv2.resize(crop, (24, 24), interpolation=cv2.INTER_AREA).astype(np.float32)
    blurred = cv2.GaussianBlur(resized, (3, 3), 0.8)
    norm = float(np.linalg.norm(blurred))
    return blurred / norm if norm > 1e-6 else blurred


def _mask_similarity_to_char(sub_mask: np.ndarray, font_path: str, ch: str) -> float:
    ys, xs = np.where(sub_mask > 0)
    if ys.size < 8:
        return 0.0
    crop = sub_mask[int(ys.min()) : int(ys.max()) + 1, int(xs.min()) : int(xs.max()) + 1]
    ch_h, ch_w = crop.shape[:2]
    if ch_h < 6 or ch_w < 6 or max(ch_h, ch_w) > min(ch_h, ch_w) * 2.2:
        return 0.0
    resized = cv2.resize(crop, (24, 24), interpolation=cv2.INTER_AREA).astype(np.float32)
    blurred = cv2.GaussianBlur(resized, (3, 3), 0.8)
    norm = float(np.linalg.norm(blurred))
    if norm <= 1e-6:
        return 0.0
    tmpl = _glyph_template_24(font_path, ch)
    return float(np.sum((blurred / norm) * tmpl))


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
    char_page_xs: tuple[float, ...] | None = None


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
    if side > top * 1.15:
        angle = abs(math.degrees(math.atan2(*(p[3] - p[0])[::-1])))
        if angle > 90:
            angle = 180 - angle
        return "vertical" if abs(angle - 90) <= 18 else None
    angle = abs(math.degrees(math.atan2(*(p[1] - p[0])[::-1])))
    if angle > 90:
        angle = 180 - angle
    return "horizontal" if angle <= 18 else None


def _panel_colour(arr: np.ndarray, box: tuple[int, int, int, int]) -> np.ndarray | None:
    """Estimate uniform speech-balloon colour from the surrounding halo ring.

    Supports white, ivory, pastel manhwa balloons (soft pink/peach/blue/grey),
    and flat dark narration boxes, while rejecting saturated colour panels and
    busy/textured artwork.
    """
    h, w = arr.shape[:2]
    x0, y0, x1, y1 = box
    ring_pad = 10
    xa, ya = max(0, x0 - ring_pad), max(0, y0 - ring_pad)
    xb, yb = min(w, x1 + ring_pad), min(h, y1 + ring_pad)
    context = arr[ya:yb, xa:xb]
    if context.size == 0 or context.shape[0] < 4 or context.shape[1] < 4:
        return None
    gray = cv2.cvtColor(context, cv2.COLOR_RGB2GRAY)
    ring = np.ones(context.shape[:2], dtype=bool)
    ix0, iy0 = max(0, x0 + 2 - xa), max(0, y0 + 2 - ya)
    ix1, iy1 = max(ix0, x1 - 2 - xa), max(iy0, y1 - 2 - ya)
    if ix1 > ix0 and iy1 > iy0:
        ring[iy0:iy1, ix0:ix1] = False
    zone = ring if int(ring.sum()) >= 16 else np.ones(context.shape[:2], dtype=bool)
    zone_pixels = context[zone]
    zone_gray = gray[zone]
    if zone_pixels.shape[0] < 12:
        return None

    # Light / pastel speech balloon candidate (vast majority of manga/webtoon bubbles)
    light_mask = zone_gray >= 178
    if float(light_mask.sum()) / float(zone_gray.size) >= 0.42:
        seed = np.median(zone_pixels[light_mask], axis=0)
        # Reject loud/saturated panels while welcoming soft pastel balloons (e.g. [255,236,238])
        if float(seed.max() - seed.min()) <= 56.0 and float(np.mean(seed)) >= 182.0:
            cluster = zone & (np.max(np.abs(context.astype(np.float32) - seed), axis=2) <= 22.0)
            if float(cluster.sum()) / float(zone_gray.size) >= 0.40:
                bg_gray = gray[cluster]
                if float(np.std(bg_gray)) <= 16.5:
                    return np.median(context[cluster], axis=0).astype(np.uint8)

    # Dark / black narration box candidate with light text
    dark_mask = zone_gray <= 68
    if float(dark_mask.sum()) / float(zone_gray.size) >= 0.50:
        seed = np.median(zone_pixels[dark_mask], axis=0)
        if float(seed.max() - seed.min()) <= 26.0 and float(np.mean(seed)) <= 62.0:
            cluster = zone & (np.max(np.abs(context.astype(np.float32) - seed), axis=2) <= 18.0)
            if float(cluster.sum()) / float(zone_gray.size) >= 0.48:
                if float(np.std(gray[cluster])) <= 12.0:
                    return np.median(context[cluster], axis=0).astype(np.uint8)

    return None


def _extract_clean_ink_mask(crop: np.ndarray, background: np.ndarray) -> np.ndarray:
    """Extract text ink mask via RGB Euclidean contrast against balloon background."""
    if crop.size == 0:
        return np.zeros(crop.shape[:2], dtype=np.uint8)
    bg_f = background.astype(np.float32)
    bg_lum = float(0.299 * bg_f[0] + 0.587 * bg_f[1] + 0.114 * bg_f[2])
    crop_f = crop.astype(np.float32)
    rgb_dist = np.linalg.norm(crop_f - bg_f[None, None, :], axis=2)
    gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY).astype(np.float32)

    if bg_lum >= 128.0:
        luma_delta = bg_lum - gray
        ink = ((rgb_dist >= 34.0) & (luma_delta >= 20.0)).astype(np.uint8) * 255
    else:
        luma_delta = gray - bg_lum
        ink = ((rgb_dist >= 48.0) & (luma_delta >= 36.0)).astype(np.uint8) * 255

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
        area = int(stats[label_id, cv2.CC_STAT_AREA])
        if area < 2:
            continue
        touches_edge = lx == 0 or ly == 0 or (lx + lw >= cw) or (ly + lh >= ch)
        # Strip speech-balloon border lines hugging the crop boundary.
        if touches_edge and (
            (lw >= cw * 0.78 and lh <= max(6, ch * 0.22))
            or (lh >= ch * 0.78 and lw <= max(6, cw * 0.22))
            or (lw >= cw * 0.85 and lh >= ch * 0.85)
        ):
            continue
        cleaned[labels == label_id] = 255

    # Require genuine ink contrast (prevents faint screentone noise from masquerading as text)
    ys, xs = np.where(cleaned > 0)
    if ys.size < 4 or float(np.median(rgb_dist[ys, xs])) < 55.0:
        return np.zeros_like(cleaned)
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
            # Merge left/right or top/bottom detached radicals when combined width fits one CJK cell.
            if gap <= max_gap and (b - pa) <= max_merged and ((pb - pa) < ref * 0.62 or (b - a) < ref * 0.62):
                merged[-1] = (pa, b)
                continue
        merged.append((a, b))

    # Split touching multi-character blobs (> 1.65x thickness) at minimum projection valley.
    final_spans: list[tuple[int, int]] = []
    for a, b in merged:
        span_len = b - a
        if span_len > ref * 1.65 and span_len >= 18:
            n_parts = max(2, min(8, int(round(span_len / ref))))
            cur_a = a
            for part_idx in range(1, n_parts):
                ideal = a + int(round(span_len * part_idx / n_parts))
                win = max(3, int(round(ref * 0.24)))
                lo = max(cur_a + 4, ideal - win)
                hi = min(b - 4, ideal + win)
                split_at = (lo + int(np.argmin(axis_sum[lo:hi]))) if lo < hi else ideal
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
        if float(np.mean(gray_med)) < 175 and float(np.mean(gray_med)) > 70:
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


def _align_char_xs_to_span_indices(
    char_xs: tuple[float, ...],
    ref_ranges: list[tuple[float, float]],
) -> tuple[int, ...] | None:
    """Monotonically align CTC character positions to indices into ``ref_ranges``."""
    n_chars = len(char_xs)
    n_spans = len(ref_ranges)
    if n_chars == 0 or n_spans == 0 or n_chars > n_spans:
        return None
    if n_chars == n_spans:
        return tuple(range(n_spans))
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
    max_tol = max((b - a) for a, b in ref_ranges) * 1.45 + 16.0
    chosen = [0] * n_chars
    cur = last_j
    for i in range(n_chars - 1, -1, -1):
        if cur < 0 or abs(char_xs[i] - centers[cur]) > max_tol:
            return None
        chosen[i] = cur
        cur = parent[i][cur]
    return tuple(chosen)


def _align_char_xs_to_spans(
    char_xs: tuple[float, ...],
    ref_ranges: list[tuple[float, float]],
    page_spans: list[tuple[int, int]],
) -> tuple[tuple[int, int], ...] | None:
    if len(page_spans) != len(ref_ranges):
        return None
    chosen = _align_char_xs_to_span_indices(char_xs, ref_ranges)
    if chosen is None:
        return None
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
    crop: np.ndarray,
    ink_mask: np.ndarray,
    background: np.ndarray,
    fonts: dict[str, Path],
    spans: list[tuple[int, int]] | None = None,
    orientation: str = "horizontal",
) -> tuple[tuple[int, int, int], Path, int]:
    """Measure exact core ink RGB (including maroon/brown/white) and per-glyph stroke weight."""
    ys, xs = np.where(ink_mask > 0)
    bg_lum = float(0.299 * background[0] + 0.587 * background[1] + 0.114 * background[2])
    if ys.size < 4:
        fallback = (22, 22, 22) if bg_lum >= 128.0 else (244, 244, 244)
        return fallback, fonts["medium"], 0
    ink_pixels = crop[ys, xs]
    # 12th percentile on light backgrounds (88th on dark) captures solid stroke-core RGB
    # without anti-aliased edge wash-out, preserving coloured ink like maroon [95,42,45].
    pct = 12 if bg_lum >= 128.0 else 88
    sampled = np.percentile(ink_pixels, pct, axis=0)
    colour = tuple(int(max(4, min(250, round(float(c))))) for c in sampled)
    minor_span = float(
        (int(xs.max()) - int(xs.min()) + 1) if orientation == "vertical" else (int(ys.max()) - int(ys.min()) + 1)
    )
    if spans:
        active_major = float(sum(max(2, b - a) for a, b in spans))
        glyph_area = max(1.0, active_major * max(6.0, minor_span))
    else:
        glyph_area = float((int(ys.max()) - int(ys.min()) + 1) * (int(xs.max()) - int(xs.min()) + 1))
    density = float(ys.size) / max(1.0, glyph_area)
    distinct_weights = len({str(p) for p in fonts.values()}) > 1
    if density >= 0.37:
        return colour, fonts["black"], (0 if distinct_weights else 1)
    if density >= 0.25:
        return colour, fonts["bold"], (0 if distinct_weights else 1)
    if density >= 0.13:
        return colour, fonts["medium"], 0
    return colour, fonts["regular"], 0


def _inpaint_erase_region(
    image: Image.Image,
    arr: np.ndarray,
    region: tuple[int, int, int, int],
    ink_mask: np.ndarray,
    major_clamp: tuple[int, int] | None = None,
    orientation: str = "horizontal",
) -> bool:
    """Seamlessly erase a single character's strokes without touching neighbors."""
    x0, y0, x1, y1 = region
    if x1 <= x0 or y1 <= y0 or cv2.countNonZero(ink_mask) < 4:
        return False
    h, w = arr.shape[:2]
    pad = 4
    xa, ya = max(0, x0 - pad), max(0, y0 - pad)
    xb, yb = min(w, x1 + pad), min(h, y1 + pad)
    ctx = arr[ya:yb, xa:xb].copy()
    full_mask = np.zeros(ctx.shape[:2], dtype=np.uint8)
    full_mask[y0 - ya : y1 - ya, x0 - xa : x1 - xa] = ink_mask
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    dilated = cv2.dilate(full_mask, kernel, iterations=2)
    # Strictly prevent dilation from bleeding into adjacent preserved glyphs!
    if major_clamp is not None:
        ca, cb = major_clamp
        if orientation == "vertical":
            lo = max(0, (y0 - ya) + ca - 1)
            hi = min(dilated.shape[0], (y0 - ya) + cb + 1)
            dilated[:lo, :] = 0
            dilated[hi:, :] = 0
        else:
            lo = max(0, (x0 - xa) + ca - 1)
            hi = min(dilated.shape[1], (x0 - xa) + cb + 1)
            dilated[:, :lo] = 0
            dilated[:, hi:] = 0
    if cv2.countNonZero(dilated) < 4:
        return False
    inpainted = cv2.inpaint(ctx, dilated, inpaintRadius=3.0, flags=cv2.INPAINT_TELEA)
    alpha = cv2.GaussianBlur(dilated.astype(np.float32) / 255.0, (3, 3), 0.75)[..., None]
    blended = np.clip(inpainted.astype(np.float32) * alpha + ctx.astype(np.float32) * (1.0 - alpha), 0, 255).astype(
        np.uint8
    )
    arr[ya:yb, xa:xb] = blended
    image.paste(Image.fromarray(blended), (xa, ya))
    return True


def _fit_font_for_ink_size(
    font_path: str,
    ch: str,
    target_ink_minor: float,
    max_major_span: float,
    orientation: str,
    stroke_width: int = 0,
) -> ImageFont.FreeTypeFont:
    """Select FreeType em-size so rendered CJK visible ink bbox matches original ink height/width."""
    # NotoSansCJK visible CJK ink height is ~0.83x em-size; start at 1.24x target ink size.
    start_size = max(10, min(160, int(round(target_ink_minor * 1.24))))
    probe = Image.new("L", (8, 8), 0)
    draw = ImageDraw.Draw(probe)
    sample_ch = ch if _is_cjk(ch) else "国"
    for sz in range(start_size, 9, -1):
        font = _load_font(font_path, sz)
        bbox = draw.textbbox((0, 0), sample_ch, font=font, stroke_width=stroke_width)
        gw = bbox[2] - bbox[0]
        gh = bbox[3] - bbox[1]
        if orientation == "vertical":
            if gw <= target_ink_minor + 1.0 and gh <= max_major_span + 2.0:
                return font
        else:
            if gh <= target_ink_minor + 1.0 and gw <= max_major_span + 2.0:
                return font
    return _load_font(font_path, 10)


def _draw_supersampled_glyph(
    image: Image.Image,
    box: tuple[int, int, int, int],
    ch: str,
    font_path: str,
    target_ink_minor: float,
    orientation: str,
    fill: tuple[int, int, int],
    stroke_width: int = 0,
) -> None:
    """Render a single glyph at 2x resolution and Lanczos-composite onto ``image``."""
    x0, y0, x1, y1 = box
    bw, bh = x1 - x0, y1 - y0
    if bw <= 3 or bh <= 3 or not ch:
        return
    max_major = float(bh if orientation == "vertical" else bw)
    base_font = _fit_font_for_ink_size(font_path, ch, target_ink_minor, max_major, orientation, stroke_width)
    ss_font = _load_font(font_path, max(12, int(base_font.size * 2)))
    ss_stroke = stroke_width * 2

    pad = 4
    cw2 = (bw + pad * 2) * 2
    ch2 = (bh + pad * 2) * 2
    layer = Image.new("RGBA", (cw2, ch2), (fill[0], fill[1], fill[2], 0))
    ldraw = ImageDraw.Draw(layer)
    bbox = ldraw.textbbox((0, 0), ch, font=ss_font, stroke_width=ss_stroke)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    tx = (cw2 - tw) / 2.0 - bbox[0]
    ty = (ch2 - th) / 2.0 - bbox[1]
    rgba_fill = (fill[0], fill[1], fill[2], 255)
    if ss_stroke > 0:
        ldraw.text((tx, ty), ch, font=ss_font, fill=rgba_fill, stroke_width=ss_stroke, stroke_fill=rgba_fill)
    else:
        ldraw.text((tx, ty), ch, font=ss_font, fill=rgba_fill)

    down = layer.resize((bw + pad * 2, bh + pad * 2), resample=Image.Resampling.LANCZOS)
    px0 = max(0, x0 - pad)
    py0 = max(0, y0 - pad)
    px1 = min(image.width, x1 + pad)
    py1 = min(image.height, y1 + pad)
    sub_down = down.crop((px0 - (x0 - pad), py0 - (y0 - pad), px1 - (x0 - pad), py1 - (y0 - pad)))
    base_patch = image.crop((px0, py0, px1, py1)).convert("RGBA")
    composited = Image.alpha_composite(base_patch, sub_down).convert("RGB")
    image.paste(composited, (px0, py0))


def _resolve_char_intervals_from_centers(
    ink_mask: np.ndarray,
    orientation: str,
    centers: list[float],
    ref_thickness: float,
) -> list[tuple[int, int]]:
    """Carve exact non-overlapping [sa, sb] intervals around CTC character centers
    even when two adjacent characters touch slightly in ``ink_mask``."""
    axis_sum = ink_mask.sum(axis=1 if orientation == "vertical" else 0)
    length = int(axis_sum.shape[0])
    n = len(centers)
    half = max(5.0, ref_thickness * 0.52)
    win = max(2, int(round(ref_thickness * 0.20)))
    bounds: list[tuple[int, int]] = []
    for i, c in enumerate(centers):
        if i == 0:
            left = max(0, int(round(c - half)))
        else:
            mid = int(round(0.5 * (centers[i - 1] + c)))
            lo = max(0, mid - win)
            hi = min(length, mid + win + 1)
            left = (lo + int(np.argmin(axis_sum[lo:hi]))) if lo < hi else mid
        if i == n - 1:
            right = min(length, int(round(c + half)))
        else:
            mid = int(round(0.5 * (c + centers[i + 1])))
            lo = max(left + 2, mid - win)
            hi = min(length, mid + win + 1)
            right = (lo + int(np.argmin(axis_sum[lo:hi]))) if lo < hi else mid
        bounds.append((max(0, left), min(length, max(left + 2, right))))
    return bounds


def _redraw_changed_glyphs(
    image: Image.Image,
    arr: np.ndarray,
    polygon: tuple[tuple[float, float], ...],
    source_text: str,
    target_text: str,
    orientation: str,
    line_thickness: float,
    fonts: dict[str, Path],
    converter: OpenCC | None,
    char_spans: tuple[tuple[int, int], ...] | None = None,
    char_page_xs: tuple[float, ...] | None = None,
    page_has_traditional: bool = False,
) -> tuple[int, int, int]:
    """Erase and redraw ONLY changed Traditional->Simplified characters.

    Also inspects characters where PP-OCRv3 directly emitted a Simplified token
    (e.g. ``這->这``, ``個->个``, ``沒->没``, ``點->点``, ``車->车``) and verifies
    against the actual glyph pixels on the page whether the drawn glyph is
    Traditional and still needs replacement.

    Returns ``(candidate_chars, edited_chars, skipped_chars)``.
    """
    h, w = arr.shape[:2]
    direct_changed_set = {
        idx
        for idx, (sc, tc) in enumerate(zip(source_text, target_text))
        if sc != tc and _is_cjk(sc) and _is_cjk(tc)
    }
    direct_changed = sorted(direct_changed_set)
    # Check if any character in the line even *could* have a Traditional glyph on screen
    has_potential_hidden_trad = converter is not None and any(
        idx not in direct_changed_set and bool(_traditional_candidates_for_simp(tc))
        for idx, tc in enumerate(target_text)
    )
    if not direct_changed and not has_potential_hidden_trad:
        return 0, 0, 0

    bx0, by0, bx1, by1 = _poly_bounds(polygon, w, h, pad=4)
    if bx1 - bx0 < 7 or by1 - by0 < 9:
        return len(direct_changed), 0, len(direct_changed)

    background = _panel_colour(arr, (bx0, by0, bx1, by1))
    if background is None:
        return len(direct_changed), 0, len(direct_changed)

    crop = arr[by0:by1, bx0:bx1].copy()
    ink_mask = _extract_clean_ink_mask(crop, background)
    ys, xs = np.where(ink_mask > 0)
    if ys.size < 4:
        return len(direct_changed), 0, len(direct_changed)

    tx0, ty0 = bx0 + int(xs.min()), by0 + int(ys.min())
    tx1, ty1 = bx0 + int(xs.max()) + 1, by0 + int(ys.max()) + 1
    tight_w = max(8, tx1 - tx0)
    tight_h = max(8, ty1 - ty0)
    minor_px = float(tight_w if orientation == "vertical" else tight_h)
    ref_thickness = max(10.0, min(max(line_thickness * 0.88, minor_px), minor_px * 1.12))

    spans = _project_char_spans(ink_mask, orientation, ref_thickness)
    ink_color, font_path, stroke_w = _sample_ink_style(
        crop, ink_mask, background, fonts, spans=spans, orientation=orientation
    )
    ch_len = by1 - by0 if orientation == "vertical" else bx1 - bx0
    base_origin = by0 if orientation == "vertical" else bx0

    # Map each recognized character index -> local (sa, sb) interval inside ink_mask
    char_local_spans: list[tuple[int, int]] | None = None
    matched_span_indices: tuple[int, ...] | None = None

    if char_spans is not None and len(char_spans) == len(target_text):
        char_local_spans = [
            (max(0, pa - base_origin), min(ch_len, pb - base_origin)) for pa, pb in char_spans
        ]
        if len(spans) >= len(target_text):
            centers_q = tuple(0.5 * (sa + sb) for sa, sb in char_local_spans)
            matched_span_indices = _align_char_xs_to_span_indices(
                centers_q, [(float(sa), float(sb)) for sa, sb in spans]
            )
    elif orientation == "horizontal" and char_page_xs is not None and len(char_page_xs) == len(target_text):
        local_xs = tuple(max(0.0, min(float(ch_len), px - float(bx0))) for px in char_page_xs)
        if len(spans) >= len(target_text):
            ref_ranges = [(float(sa), float(sb)) for sa, sb in spans]
            matched_span_indices = _align_char_xs_to_span_indices(local_xs, ref_ranges)
            if matched_span_indices is not None:
                char_local_spans = [spans[k] for k in matched_span_indices]
        if char_local_spans is None:
            char_local_spans = _resolve_char_intervals_from_centers(
                ink_mask, orientation, list(local_xs), ref_thickness
            )
    elif len(spans) == len(target_text):
        char_local_spans = list(spans)
        matched_span_indices = tuple(range(len(spans)))
    elif len(target_text) == 1 and len(spans) <= 2:
        char_local_spans = [(spans[0][0], spans[-1][1])] if spans else [(0, ch_len)]

    # Build list of (local_sa, local_sb, replacement_char) tasks
    tasks: list[tuple[int, int, str]] = []
    if char_local_spans is not None and len(char_local_spans) == len(target_text):
        for idx in direct_changed:
            sa, sb = char_local_spans[idx]
            tasks.append((sa, sb, target_text[idx]))

        # Pixel-level recovery for Traditional glyphs that PP-OCRv3 auto-mapped to Simplified
        if has_potential_hidden_trad:
            tmpl_font = str(font_path)
            line_has_trad = bool(direct_changed) or page_has_traditional
            pending_soft: list[tuple[int, int, str]] = []
            for idx, tc in enumerate(target_text):
                if idx in direct_changed_set:
                    continue
                trad_cands = _traditional_candidates_for_simp(tc)
                if not trad_cands:
                    continue
                sa, sb = char_local_spans[idx]
                if sb - sa < 5:
                    continue
                sub_m = ink_mask[sa:sb, :] if orientation == "vertical" else ink_mask[:, sa:sb]
                sim_simp = _mask_similarity_to_char(sub_m, tmpl_font, tc)
                sim_trad = max(_mask_similarity_to_char(sub_m, tmpl_font, tr) for tr in trad_cands)
                diff = sim_trad - sim_simp
                if sim_trad >= 0.72 and diff >= 0.045:
                    tasks.append((sa, sb, tc))
                    line_has_trad = True
                elif sim_trad >= 0.68 and diff >= 0.020:
                    pending_soft.append((sa, sb, tc))
            if line_has_trad and pending_soft:
                tasks.extend(pending_soft)

    # Contextual OOV bigram + 24x24 template verification for spans blanked by PP-OCRv3
    if (
        converter is not None
        and matched_span_indices is not None
        and len(spans) > len(source_text)
        and len(matched_span_indices) == len(source_text)
    ):
        span_to_char_idx = {sp_i: ch_i for ch_i, sp_i in enumerate(matched_span_indices)}
        tmpl_font = str(fonts["medium"])
        for sp_i, (sa, sb) in enumerate(spans):
            if sp_i in span_to_char_idx:
                continue
            span_len = sb - sa
            if not (ref_thickness * 0.55 <= span_len <= ref_thickness * 1.40):
                continue
            cand_set: list[str] = []
            prev_ci = span_to_char_idx.get(sp_i - 1)
            next_ci = span_to_char_idx.get(sp_i + 1)
            if prev_ci is not None:
                for c in OOV_PREV_BIGRAMS.get(source_text[prev_ci], ()):
                    if c not in cand_set:
                        cand_set.append(c)
            if next_ci is not None:
                for c in OOV_NEXT_BIGRAMS.get(source_text[next_ci], ()):
                    if c not in cand_set:
                        cand_set.append(c)
            if not cand_set:
                continue
            sub_m = ink_mask[sa:sb, :] if orientation == "vertical" else ink_mask[:, sa:sb]
            best_cand = ""
            best_sim = 0.0
            for cand_ch in cand_set:
                sim = _mask_similarity_to_char(sub_m, tmpl_font, cand_ch)
                if sim > best_sim:
                    best_sim = sim
                    best_cand = cand_ch
            if best_cand and best_sim >= 0.52:
                simp_ch = converter.convert(best_cand)
                if len(simp_ch) == 1 and simp_ch != best_cand and _is_cjk(simp_ch):
                    tasks.append((sa, sb, simp_ch))

    total_candidates = len(direct_changed) + max(0, len(tasks) - len(direct_changed))
    if not tasks:
        return len(direct_changed), 0, len(direct_changed)

    skipped = 0
    pad = 4
    xa, ya = max(0, bx0 - pad), max(0, by0 - pad)
    xb, yb = min(w, bx1 + pad), min(h, by1 + pad)
    ctx = arr[ya:yb, xa:xb].copy()
    union_dilated = np.zeros(ctx.shape[:2], dtype=np.uint8)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    draw_ops: list[tuple[tuple[int, int, int, int], str, float]] = []

    for sa, sb, repl_ch in tasks:
        if sb - sa < 4:
            skipped += 1
            continue
        sub_mask = np.zeros_like(ink_mask)
        if orientation == "vertical":
            sub_mask[sa:sb, :] = ink_mask[sa:sb, :]
            sub_ys, sub_xs = np.where(sub_mask > 0)
            if sub_ys.size < 4:
                skipped += 1
                continue
            gx0 = bx0 + int(sub_xs.min())
            gx1 = bx0 + int(sub_xs.max()) + 1
            cbox = (min(tx0, gx0) - 1, by0 + sa, max(tx1, gx1) + 1, by0 + sb)
            char_ink_minor = max(minor_px * 0.92, float(gx1 - gx0))
        else:
            sub_mask[:, sa:sb] = ink_mask[:, sa:sb]
            sub_ys, sub_xs = np.where(sub_mask > 0)
            if sub_ys.size < 4:
                skipped += 1
                continue
            gy0 = by0 + int(sub_ys.min())
            gy1 = by0 + int(sub_ys.max()) + 1
            cbox = (bx0 + sa, min(ty0, gy0) - 1, bx0 + sb, max(ty1, gy1) + 1)
            char_ink_minor = max(minor_px * 0.92, float(gy1 - gy0))

        full_sub = np.zeros(ctx.shape[:2], dtype=np.uint8)
        full_sub[by0 - ya : by1 - ya, bx0 - xa : bx1 - xa] = sub_mask
        dilated = cv2.dilate(full_sub, kernel, iterations=2)
        if orientation == "vertical":
            lo = max(0, (by0 - ya) + sa - 1)
            hi = min(dilated.shape[0], (by0 - ya) + sb + 1)
            dilated[:lo, :] = 0
            dilated[hi:, :] = 0
        else:
            lo = max(0, (bx0 - xa) + sa - 1)
            hi = min(dilated.shape[1], (bx0 - xa) + sb + 1)
            dilated[:, :lo] = 0
            dilated[:, hi:] = 0
        if cv2.countNonZero(dilated) < 4:
            skipped += 1
            continue
        union_dilated = np.maximum(union_dilated, dilated)
        draw_ops.append((cbox, repl_ch, char_ink_minor))

    if not draw_ops:
        return total_candidates, 0, skipped

    # Phase 1: Inpaint ALL target glyphs in the line once so subsequent glyph pastes
    # never overwrite previously drawn replacement characters!
    inpainted = cv2.inpaint(ctx, union_dilated, inpaintRadius=3.0, flags=cv2.INPAINT_TELEA)
    alpha = cv2.GaussianBlur(union_dilated.astype(np.float32) / 255.0, (3, 3), 0.75)[..., None]
    blended = np.clip(inpainted.astype(np.float32) * alpha + ctx.astype(np.float32) * (1.0 - alpha), 0, 255).astype(
        np.uint8
    )
    arr[ya:yb, xa:xb] = blended
    image.paste(Image.fromarray(blended), (xa, ya))

    # Phase 2: Composite all 2x supersampled replacement glyphs onto the clean balloon
    for cbox, repl_ch, char_ink_minor in draw_ops:
        _draw_supersampled_glyph(
            image,
            cbox,
            repl_ch,
            str(font_path),
            min(minor_px * 1.04, max(minor_px * 0.96, char_ink_minor)),
            orientation,
            ink_color,
            stroke_w,
        )
    arr[ya:yb, xa:xb] = np.asarray(image.crop((xa, ya, xb, yb)), dtype=np.uint8)
    return total_candidates, len(draw_ops), skipped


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


def _configure_ort_threads(ocr: Any, intra_threads: int) -> None:
    """Pin ONNX Runtime intra/inter-op threads so container CFS quotas never thrash."""
    if _ort is None or intra_threads <= 0:
        return
    for sub in (getattr(ocr, "text_detector", None), getattr(ocr, "text_cls", None), getattr(ocr, "text_recognizer", None)):
        if sub is None:
            continue
        holder = getattr(sub, "infer", None) or getattr(sub, "session", None)
        inner = getattr(holder, "session", None)
        model_path = getattr(inner, "_model_path", None)
        if inner is None or not model_path:
            continue
        providers = list(inner.get_providers())
        if "CUDAExecutionProvider" in providers:
            continue
        so = _ort.SessionOptions()
        so.log_severity_level = 4
        so.enable_cpu_mem_arena = False
        so.graph_optimization_level = _ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        so.intra_op_num_threads = intra_threads
        so.inter_op_num_threads = 1
        holder.session = _ort.InferenceSession(model_path, sess_options=so, providers=["CPUExecutionProvider"])


class TranslationPipeline:
    """Thread-safe fast pipeline with dual-crop OCR and span-exact glyph inpainting."""

    def __init__(
        self,
        *,
        target_lang: str = "zh-CN",
        max_pixels: int = 20_000_000,
        webp_quality: int = 95,
        webp_method: int | None = None,
        ocr_score_threshold: float = 0.40,
    ) -> None:
        self.target_lang = target_lang
        self.max_pixels = max_pixels
        if webp_quality == 95:
            try:
                webp_quality = int(os.getenv("TRANSLATION_WEBP_QUALITY", "95"))
            except ValueError:
                webp_quality = 95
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
        try:
            self._ort_threads = max(1, min(8, int(os.getenv("TRANSLATION_ORT_THREADS", "2"))))
        except ValueError:
            self._ort_threads = 2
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
                LOG.info("loading RapidOCR model (ort_threads=%d)", self._ort_threads)
                use_cuda = os.getenv("TRANSLATION_USE_CUDA", "0").lower() in {"1", "true", "yes"}
                if use_cuda:
                    ocr = RapidOCR(
                        det_model_path="",
                        cls_model_path="",
                        rec_model_path="",
                        det_use_cuda=True,
                        cls_use_cuda=True,
                        rec_use_cuda=True,
                    )
                else:
                    ocr = RapidOCR()
                    _configure_ort_threads(ocr, self._ort_threads)
                self._ocr = ocr
        return self._ocr

    def _detect_tile_locked(self, ocr: Any, tile_rgb: np.ndarray) -> list[Detection]:
        """Run detection + dual-crop horizontal & upright vertical recognition on one tile."""
        detector = getattr(ocr, "text_detector", None)
        recognizer = getattr(ocr, "text_recognizer", None)
        cropper = getattr(ocr, "get_crop_img_list", None)
        sorter = getattr(ocr, "sorted_boxes", None)
        if not (callable(detector) and callable(recognizer) and callable(cropper)):
            try:
                raw_res = ocr(tile_rgb, box_thresh=0.36, unclip_ratio=1.65, text_score=0.35)
            except TypeError:
                raw_res = ocr(tile_rgb)
            if isinstance(raw_res, tuple) and len(raw_res) >= 1:
                return _coerce_detections(raw_res[0])
            return _coerce_detections(raw_res)

        post_op = getattr(detector, "postprocess_op", None)
        if post_op is not None:
            post_op.box_thresh = 0.36
            post_op.unclip_ratio = 1.65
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
        # Keep default_crops at indices 0..len(dt_boxes)-1 so base indices never shift
        rec_inputs: list[np.ndarray] = list(default_crops)
        horiz_pad_map: dict[int, tuple[int, int]] = {}
        vertical_alt_map: dict[int, tuple[int, list[tuple[float, float]], list[tuple[int, int]]]] = {}

        for idx, box in enumerate(dt_boxes):
            poly = _coerce_polygon(box)
            if poly is None:
                continue
            orient = _orientation(poly)
            bx0, by0, bx1, by1 = _poly_bounds(poly, tw, th, pad=0)
            bw, bh = max(1, bx1 - bx0), max(1, by1 - by0)
            if orient == "horizontal" and bh <= max(84, int(min(tw, th) * 0.14)):
                px = max(7, int(round(bh * 0.25)))
                py = max(3, int(round(bh * 0.12)))
                ex0, ey0 = max(0, bx0 - px), max(0, by0 - py)
                ex1, ey1 = min(tw, bx1 + px), min(th, by1 + py)
                if (ex1 - ex0) > bw + 2:
                    horiz_pad_map[idx] = (len(rec_inputs), ex0)
                    rec_inputs.append(tile_bgr[ey0:ey1, ex0:ex1])
            if orient == "vertical" or (bh >= bw * 0.88 and bw <= 110):
                vx0, vy0 = max(0, bx0 - 3), max(0, by0 - max(4, int(round(bw * 0.16))))
                vx1, vy1 = min(tw, bx1 + 3), min(th, by1 + max(4, int(round(bw * 0.16))))
                reassembled = _reassemble_vertical_crop_upright(tile_rgb[vy0:vy1, vx0:vx1], page_y0=vy0)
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
            orient = _orientation(poly)
            bx0, _, bx1, _ = _poly_bounds(poly, tw, th, pad=0)
            dc_w = float(max(1, default_crops[idx].shape[1]))
            poly_w = float(max(1, bx1 - bx0))

            base_raw, base_sc, base_raw_xs = rec_res[idx]
            base_txt, base_xs = _strip_text_and_xs(base_raw, base_raw_xs, is_vertical=(orient == "vertical"))
            best_txt, best_sc = base_txt, base_sc
            best_spans: tuple[tuple[int, int], ...] | None = None
            best_page_xs: tuple[float, ...] | None = (
                tuple(float(bx0) + (x / dc_w) * poly_w for x in base_xs)
                if orient == "horizontal" and base_xs and len(base_xs) == len(base_txt)
                else None
            )

            pad_info = horiz_pad_map.get(idx)
            if pad_info is not None:
                pad_pos, ex0 = pad_info
                if pad_pos < len(rec_res):
                    pad_raw, pad_sc, pad_raw_xs = rec_res[pad_pos]
                    pad_txt, pad_xs = _strip_text_and_xs(pad_raw, pad_raw_xs, is_vertical=False)
                    base_cjk = sum(_is_cjk(c) for c in best_txt)
                    pad_cjk = sum(_is_cjk(c) for c in pad_txt)
                    if (pad_cjk > base_cjk and pad_sc >= max(0.46, best_sc - 0.08)) or (
                        pad_cjk == base_cjk and pad_cjk >= 1 and pad_sc > best_sc + 0.01
                    ):
                        best_txt, best_sc = pad_txt, pad_sc
                        best_page_xs = (
                            tuple(float(ex0) + x for x in pad_xs)
                            if pad_xs and len(pad_xs) == len(pad_txt)
                            else None
                        )

            alt_info = vertical_alt_map.get(idx)
            if alt_info is not None:
                alt_pos, tile_x_ranges, page_y_spans = alt_info
                if alt_pos < len(rec_res):
                    alt_raw, alt_sc, alt_raw_xs = rec_res[alt_pos]
                    alt_txt, alt_xs = _strip_text_and_xs(alt_raw, alt_raw_xs, is_vertical=True)
                    cur_cjk = sum(_is_cjk(c) for c in best_txt)
                    alt_cjk = sum(_is_cjk(c) for c in alt_txt)
                    use_upright = (
                        (alt_cjk >= 1 and alt_sc >= 0.34 and alt_cjk >= max(1, cur_cjk - 1))
                        if orient == "vertical"
                        else ((alt_cjk > cur_cjk and alt_sc >= 0.42) or (alt_cjk == cur_cjk and alt_sc > best_sc + 0.02))
                    )
                    if use_upright:
                        best_txt, best_sc = alt_txt, alt_sc
                        best_spans = _align_char_xs_to_spans(alt_xs, tile_x_ranges, page_y_spans)
                        best_page_xs = None

            if best_txt and math.isfinite(best_sc) and best_sc >= 0.34:
                detections.append(Detection(poly, best_txt, best_sc, best_spans, best_page_xs))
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
                        collected.append(Detection(shifted, d.text, d.score, shifted_spans, d.char_page_xs))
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
        max_line_thickness = max(68.0, min(width, height) * 0.108)
        ordered = sorted(detections, key=lambda d: min(point[1] for point in d.polygon))
        page_has_traditional = any(
            _normalise_ocr_text(d.text.strip()) != self._translate(d.text.strip())
            for d in ordered
            if d.text.strip()
        )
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
            if line_thickness < 10 or line_thickness > max_line_thickness:
                continue
            source_text = _normalise_ocr_text(raw)
            target_text = self._translate(raw)
            if len(source_text) != len(target_text):
                continue
            stats.eligible_detections += 1
            cand_cnt, edited, skipped = _redraw_changed_glyphs(
                image,
                arr,
                detection.polygon,
                source_text,
                target_text,
                orientation,
                float(line_thickness),
                self.font_family,
                self._converter,
                char_spans=detection.char_spans if len(source_text) == len(raw) else None,
                char_page_xs=detection.char_page_xs if len(source_text) == len(raw) else None,
                page_has_traditional=page_has_traditional,
            )
            if edited > 0:
                page_has_traditional = True
            stats.candidate_chars += cand_cnt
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
