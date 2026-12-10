"""Fast, span-exact manga & webtoon page translation pipeline.

Combines the unified 18,385-character ``PP-OCRv5`` mobile ONNX detector &
recognizer (99.92% Traditional Chinese daily character coverage on 2 CPU threads)
with pure-CPU computer-vision and typesetting operators:

* Auto-discovers SHA-256-verified ``PP-OCRv5`` mobile ONNX weights (falling back
  cleanly to built-in ``RapidOCR`` weights in lightweight test environments) with
  bounded 2-thread ORT sessions and ``allow_spinning="0"``.
* Per-character CTC token confidence gating + strict full-glyph complement
  verification plus automatic ``jmcomic`` watermark filtering.
* Large chapter-title & banner translation, affine deskewing & rotated compositing
  for slanted dialogue boxes (``18°..62°``), closed-halo floating text replacement
  over busy artwork, and cross-slice physical seam translation for webtoons.
* Automatic Mingti/Serif (``NotoSerifCJK``) vs Heiti/Sans (``NotoSansCJK``) font
  family matching via vectorized horizontal/vertical stroke-width anisotropy.
"""

from __future__ import annotations

import functools
import hashlib
import io
import logging
import math
import os
import re
import threading
import time
from collections.abc import Callable, Iterable
from dataclasses import asdict, dataclass, field
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from opencc import OpenCC
from PIL import Image, ImageChops, ImageDraw, ImageFont

try:
    cv2.setNumThreads(1)
except Exception:  # pragma: no cover
    pass

try:
    import onnxruntime as _ort
    if hasattr(_ort, "disable_telemetry_events"):
        _ort.disable_telemetry_events()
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
PIPELINE_VERSION = "fast-t2s-ppocrv5-v8"
TILT_DESKEW_THRESHOLD_DEG = 2.2
_GAUSSIAN_MAD_SCALE = 0.6744897501960817

PPOCRV5_DET_FILENAME = "ch_PP-OCRv5_det_mobile.onnx"
PPOCRV5_REC_FILENAME = "ch_PP-OCRv5_rec_mobile.onnx"
PPOCRV5_DET_SHA256 = "4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae"
PPOCRV5_REC_SHA256 = "5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5"

# Vertical CJK compatibility glyph mapping (adapted from manga-image-translator & prism-t)
CJK_H2V: dict[str, str] = {
    "‥": "︰",
    "—": "︱",
    "–": "︲",
    "ー": "丨",
    "(": "︵",
    ")": "︶",
    "（": "︵",
    "）": "︶",
    "{": "︷",
    "}": "︸",
    "〔": "︹",
    "〕": "︺",
    "【": "︻",
    "】": "︼",
    "《": "︽",
    "》": "︾",
    "〈": "︿",
    "〉": "﹀",
    "「": "﹁",
    "」": "﹂",
    "『": "﹃",
    "』": "﹄",
    "[": "﹇",
    "]": "﹈",
    "…": "⋮",
    "⋯": "︙",
    "~": "︴",
    "〜": "︴",
    "～": "︴",
}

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
    "道麼": "這麼",
    "道魔": "這麼",
    "道磨": "這麼",
    "道裡": "這裡",
    "道裏": "這裏",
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
    "時間嘱": "時間嗎",
    "時間瞩": "時間嗎",
    "間嘱": "間嗎",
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
    "討厥": "討厭",
    "讨厥": "討厭",
    "好属害": "好厲害",
    "太属害": "太厲害",
    "迥來": "過來",
    "迥来": "過來",
    "迥去": "過去",
    "難逼": "難過",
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
    "起乘": "起來",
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
    "困雞": "困難",
    "困魅": "困難",
    "實的起": "買的起",
    "實得起": "買得起",
    "實不起": "買不起",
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
    # Real webtoon & vertical manga Traditional homoglyph confusions verified on live corpus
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
    "计畫": "計劃",
    "企割": "企劃",
    "規割": "規劃",
    "失敢": "失敗",
    "依蕾": "依舊",
    "依售": "依舊",
    "告絲": "告終",
    "告煞": "告終",
    "告悠": "告終",
    "活勤": "活動",
    "喆束": "結束",
    "牯束": "結束",
    "結東": "結束",
    "上遇": "上週",
    "下遇": "下週",
    "這遇": "這週",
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
    "依": ("舊",),
    "新": ("聞",),
    "做": ("愛",),
    "戀": ("愛",),
    "恋": ("愛",),
    "可": ("愛",),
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
    "告": ("敗",),
    "終": ("告",),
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

# High-precision non-word homoglyph repairs safe even when full-vocab PP-OCRv5 is active
PPOCRV5_SAFE_REPAIRS: dict[str, str] = {
    "什魔": "什麼",
    "怎魔": "怎麼",
    "那魔": "那麼",
    "這魔": "這麼",
    "什磨": "什麼",
    "怎磨": "怎麼",
    "這檬": "這樣",
    "那檬": "那樣",
    "怎檬": "怎樣",
    "老檬子": "老樣子",
    "這棣": "這樣",
    "那棣": "那樣",
    "怎棣": "怎樣",
    "怎麼瓣": "怎麼辦",
    "沒間題": "沒問題",
    "没間題": "沒問題",
    "没間题": "沒問題",
    "沒周題": "沒問題",
    "新台警": "新台幣",
    "新臺警": "新台幣",
    "計割": "計劃",
    "计割": "計劃",
    "計书": "計劃",
    "计书": "計劃",
    "依蕾": "依舊",
    "告煞": "告終",
    "告悠": "告終",
    "活勤": "活動",
    "喆束": "結束",
    "牯束": "結束",
    "實的起": "買的起",
    "實得起": "買得起",
    "實不起": "買不起",
}

_LEGACY_CONTEXT_REPAIRS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(?<![難难知味管軌轨頻频街渠河霸])道是"), "這是"),
    (re.compile(r"(?<![保護护守護救擁拥愛爱看掩袒庇醫医辯辩維维])護我"), "讓我"),
    (re.compile(r"(?<![距別别分逃脫脱偏遠远隔流背撤])離([啊呀])"), r"誰\1"),
)

_WATERMARK_TOKENS = ("jmcom", "jmco", "mcomi", "mcorn", "mcmic", "imcom", "ncmi", "jmcy")
_WATERMARK_EDGE_RE = re.compile(
    r"^(?:j?m?c+o+m+i*c*|m?c+o+r?n?i+c*)|(?:j?m?c+o+m+i*c*|c+o+m+i+c*|m+c+o+m+i*)$",
    re.IGNORECASE,
)

# ASCII separator artefacts hallucinated by horizontal PP-OCRv3 when reading
# reassembled vertical CJK tiles with tiny edge/serif remnants.
_VERTICAL_HALLUCINATED_SEPARATORS = frozenset({"|", "{", "}", "[", "]"})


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


def _is_watermark_noise(text: str) -> bool:
    """Detect semi-transparent ``jmcomic`` watermark boxes so they are never processed."""
    cjk_n = sum(_is_cjk(c) for c in text)
    ascii_letters = "".join(c.lower() for c in text if c.isascii() and c.isalpha())
    if len(ascii_letters) < 3:
        return False
    if any(tok in ascii_letters for tok in _WATERMARK_TOKENS) and cjk_n <= 1:
        return True
    return False


def _normalise_ocr_text(text: str, *, full_cjk_vocab: bool = False) -> str:
    table = PPOCRV5_SAFE_REPAIRS if full_cjk_vocab else OCR_REPAIRS
    for source, target in table.items():
        text = text.replace(source, target)
    if not full_cjk_vocab:
        for pat, repl in _LEGACY_CONTEXT_REPAIRS:
            text = pat.sub(repl, text)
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


def resolve_serif_font_family(default_font: Path | None = None) -> dict[str, Path]:
    """Resolve Mingti/Songti (NotoSerifCJK) weight ladder when available on host."""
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
        "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSerifCJK-Regular.ttc",
        r"C:\Windows\Fonts\simsun.ttc",
        r"C:\Windows\Fonts\STSONG.TTF",
    )
    medium = first_existing(
        "/usr/share/fonts/opentype/noto/NotoSerifCJK-Medium.ttc",
        "/usr/share/fonts/opentype/noto/NotoSerifCJK-SemiBold.ttc",
        str(regular),
    )
    bold = first_existing(
        "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
        "/usr/share/fonts/opentype/noto/NotoSerifCJK-SemiBold.ttc",
        str(medium),
    )
    black = first_existing(
        "/usr/share/fonts/opentype/noto/NotoSerifCJK-Black.ttc",
        str(bold),
    )
    return {"regular": regular, "medium": medium, "bold": bold, "black": black}


@functools.lru_cache(maxsize=128)
def _load_font(font_path: str, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(font_path, size=size)


@functools.lru_cache(maxsize=256)
def _glyph_template_24_unit(font_path: str, ch: str) -> np.ndarray:
    """Render a [0, 1] peak-normalized 24x24 glyph density map for radical comparison."""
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
    blurred = cv2.GaussianBlur(resized, (3, 3), 0.85)
    peak = float(blurred.max())
    return (blurred / peak) if peak > 1e-6 else blurred


@functools.lru_cache(maxsize=256)
def _glyph_template_24(font_path: str, ch: str) -> np.ndarray:
    """Render a blurred L2-normalized 24x24 glyph template for OOV verification."""
    unit = _glyph_template_24_unit(font_path, ch)
    norm = float(np.linalg.norm(unit))
    return unit / norm if norm > 1e-6 else unit


def _mask_similarity_to_char(sub_mask: np.ndarray, font_path: str, ch: str) -> float:
    ys, xs = np.where(sub_mask > 0)
    if ys.size < 8:
        return 0.0
    crop = sub_mask[int(ys.min()) : int(ys.max()) + 1, int(xs.min()) : int(xs.max()) + 1]
    ch_h, ch_w = crop.shape[:2]
    if ch_h < 6 or ch_w < 6 or max(ch_h, ch_w) > min(ch_h, ch_w) * 2.2:
        return 0.0
    resized = cv2.resize(crop, (24, 24), interpolation=cv2.INTER_AREA).astype(np.float32)
    blurred = cv2.GaussianBlur(resized, (3, 3), 0.85)
    norm = float(np.linalg.norm(blurred))
    if norm <= 1e-6:
        return 0.0
    tmpl = _glyph_template_24(font_path, ch)
    return float(np.sum((blurred / norm) * tmpl))


def _complement_trad_error(sub_mask: np.ndarray, font_path: str, trad_ch: str, simp_ch: str) -> float:
    """Measure MSE on the SHARED (non-differing) region of ``trad_ch`` and ``simp_ch``.

    Prevents false overwrites such as ``嗎 (口+馬)`` misread as ``妈 (女+马)`` or
    ``託 (言+仛)`` misread as ``记 (讠+己)``: even if the radical side matches, a
    mismatch on the shared phonetic/semantic side produces a large complement error.
    """
    ys, xs = np.where(sub_mask > 0)
    if ys.size < 8:
        return 1.0
    crop = sub_mask[int(ys.min()) : int(ys.max()) + 1, int(xs.min()) : int(xs.max()) + 1]
    ch_h, ch_w = crop.shape[:2]
    if ch_h < 6 or ch_w < 6 or max(ch_h, ch_w) > min(ch_h, ch_w) * 2.2:
        return 1.0
    resized = cv2.resize(crop, (24, 24), interpolation=cv2.INTER_AREA).astype(np.float32)
    blurred = cv2.GaussianBlur(resized, (3, 3), 0.85)
    peak = float(blurred.max())
    if peak <= 1e-6:
        return 1.0
    obs = blurred / peak
    t_unit = _glyph_template_24_unit(font_path, trad_ch)
    s_unit = _glyph_template_24_unit(font_path, simp_ch)
    comp_w = np.maximum(0.0, 1.0 - np.abs(t_unit - s_unit) * 1.6) * np.maximum(t_unit, obs)
    w_sum = float(comp_w.sum())
    if w_sum <= 1.0:
        return 0.0
    return float(np.sum(comp_w * np.square(obs - t_unit))) / w_sum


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
    seam_rects: list[list[int]] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class Detection:
    polygon: tuple[tuple[float, float], ...]
    text: str
    score: float
    char_spans: tuple[tuple[int, int], ...] | None = None
    char_page_xs: tuple[float, ...] | None = None
    char_page_ys: tuple[float, ...] | None = None
    char_confs: tuple[float, ...] | None = None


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


def _poly_bounds(
    polygon: tuple[tuple[float, float], ...], width: int, height: int, pad: int = 0
) -> tuple[int, int, int, int]:
    xs = [p[0] for p in polygon]
    ys = [p[1] for p in polygon]
    x0 = max(0, math.floor(min(xs)) - pad)
    y0 = max(0, math.floor(min(ys)) - pad)
    x1 = min(width, math.ceil(max(xs)) + pad)
    y1 = min(height, math.ceil(max(ys)) + pad)
    return x0, y0, x1, y1


def _rect_to_poly(x0: float, y0: float, x1: float, y1: float) -> np.ndarray:
    return np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], dtype=np.float32)


def _orientation_and_angle(polygon: tuple[tuple[float, float], ...]) -> tuple[str | None, float]:
    """Return ``(orientation, tilt_deg)`` where ``tilt_deg`` deskews the box via ``getRotationMatrix2D``."""
    p = np.asarray(polygon, dtype=float)
    v_top = ((p[1] - p[0]) + (p[2] - p[3])) * 0.5
    v_side = ((p[3] - p[0]) + (p[2] - p[1])) * 0.5
    top = float(np.linalg.norm(v_top))
    side = float(np.linalg.norm(v_side))
    if top < 1.0 or side < 1.0:
        return None, 0.0
    if side > top * 1.15:
        if v_side[1] < 0 or (abs(v_side[1]) < 1e-6 and v_side[0] < 0):
            v_side = -v_side
        tilt = math.degrees(math.atan2(float(v_side[1]), float(v_side[0]))) - 90.0
        while tilt > 90.0:
            tilt -= 180.0
        while tilt < -90.0:
            tilt += 180.0
        if abs(tilt) <= 18.0:
            return "vertical", tilt
        if abs(tilt) <= 62.0 and side >= top * 1.45:
            return "vertical", tilt
        return None, 0.0
    if v_top[0] < 0 or (abs(v_top[0]) < 1e-6 and v_top[1] < 0):
        v_top = -v_top
    tilt = math.degrees(math.atan2(float(v_top[1]), float(v_top[0])))
    while tilt > 90.0:
        tilt -= 180.0
    while tilt < -90.0:
        tilt += 180.0
    if abs(tilt) <= 18.0:
        return "horizontal", tilt
    if abs(tilt) <= 62.0 and top >= side * 1.45:
        return "horizontal", tilt
    return None, 0.0


def _orientation(polygon: tuple[tuple[float, float], ...]) -> str | None:
    orient, _ = _orientation_and_angle(polygon)
    return orient


def _deskew_patch(
    rgb_or_bgr: np.ndarray,
    polygon: tuple[tuple[float, float], ...],
    tilt_deg: float,
    pad: int = 20,
) -> tuple[np.ndarray, tuple[tuple[float, float], ...], np.ndarray, tuple[int, int, int, int]] | None:
    """Extract and affine-deskew a local ROI around a slanted polygon."""
    th, tw = rgb_or_bgr.shape[:2]
    bx0, by0, bx1, by1 = _poly_bounds(polygon, tw, th, pad=max(12, pad))
    if bx1 - bx0 < 10 or by1 - by0 < 10:
        return None
    patch = rgb_or_bgr[by0:by1, bx0:bx1]
    ph, pw = patch.shape[:2]
    local_pts = np.array([[pt[0] - bx0, pt[1] - by0] for pt in polygon], dtype=np.float32)
    cx = float(np.mean(local_pts[:, 0]))
    cy = float(np.mean(local_pts[:, 1]))
    rot_m = cv2.getRotationMatrix2D((cx, cy), float(tilt_deg), 1.0)
    cos_a = abs(float(rot_m[0, 0]))
    sin_a = abs(float(rot_m[0, 1]))
    new_w = max(pw, int(math.ceil(ph * sin_a + pw * cos_a)) + 8)
    new_h = max(ph, int(math.ceil(ph * cos_a + pw * sin_a)) + 8)
    rot_m[0, 2] += (new_w * 0.5) - cx
    rot_m[1, 2] += (new_h * 0.5) - cy
    rect_patch = cv2.warpAffine(
        patch,
        rot_m,
        (new_w, new_h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )
    ones = np.ones((local_pts.shape[0], 1), dtype=np.float32)
    rot_pts = (rot_m @ np.hstack([local_pts, ones]).T).T
    rx0, ry0 = float(np.min(rot_pts[:, 0])), float(np.min(rot_pts[:, 1]))
    rx1, ry1 = float(np.max(rot_pts[:, 0])), float(np.max(rot_pts[:, 1]))
    rect_poly = ((rx0, ry0), (rx1, ry0), (rx1, ry1), (rx0, ry1))
    return rect_patch, rect_poly, rot_m, (bx0, by0, bx1, by1)


def _estimate_noise_sigma(crop: np.ndarray) -> float:
    """Estimate local JPEG/scanner noise floor via 2D Haar wavelet HH MAD (prism-t)."""
    eh = (crop.shape[0] // 2) * 2
    ew = (crop.shape[1] // 2) * 2
    if eh < 4 or ew < 4:
        return 1.5
    gray = cv2.cvtColor(crop[:eh, :ew], cv2.COLOR_RGB2GRAY).astype(np.int16)
    hh = np.abs(
        gray[0:eh:2, 0:ew:2]
        - gray[0:eh:2, 1:ew:2]
        - gray[1:eh:2, 0:ew:2]
        + gray[1:eh:2, 1:ew:2]
    )
    med = 0.5 * float(np.median(hh))
    sigma = med / _GAUSSIAN_MAD_SCALE
    return float(max(0.8, min(14.0, sigma)))


def _panel_colour(arr: np.ndarray, box: tuple[int, int, int, int]) -> np.ndarray | None:
    """Estimate uniform speech-balloon or narration-band background RGB.

    Supports:
    1. White, ivory, and soft pastel manhwa balloons (pink/peach/blue/grey).
    2. Dark/black narration boxes with light text.
    3. Tightly framed full-width or boxed caption banners whose outer 10px halo
       falls on dark panel borders (prism-t ``recover_scanned_caption``).
    4. Smooth, low-saturation mid-tone narration bands (e.g. slate/sepia sky
       captions with high-contrast white or black text) while rejecting strongly
       saturated or busy/screentone artwork panels.
    """
    h, w = arr.shape[:2]
    x0, y0, x1, y1 = box
    bw, bh = x1 - x0, y1 - y0
    if bw < 4 or bh < 4:
        return None
    ring_pad = 10
    xa, ya = max(0, x0 - ring_pad), max(0, y0 - ring_pad)
    xb, yb = min(w, x1 + ring_pad), min(h, y1 + ring_pad)
    context = arr[ya:yb, xa:xb]
    if context.size == 0 or context.shape[0] < 4 or context.shape[1] < 4:
        return None
    sigma = _estimate_noise_sigma(context)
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

    tol_light = max(22.0, min(30.0, 3.0 * sigma))

    inner = arr[y0:y1, x0:x1]
    trim_y = 3 if bh >= 16 else (2 if bh >= 12 else 0)
    trim_x = 3 if bw >= 20 else (2 if bw >= 14 else 0)
    core = inner[trim_y : bh - trim_y, trim_x : bw - trim_x]
    core_gray = cv2.cvtColor(core, cv2.COLOR_RGB2GRAY) if core.size >= 24 else None
    core_predominantly_light = (
        core_gray is not None and float((core_gray >= 180).mean()) >= 0.48
    )
    core_predominantly_dark = (
        core_gray is not None and float((core_gray <= 72).mean()) >= 0.54
    )

    # 1. Light / pastel speech balloon candidate (reject if interior is a tight dark box)
    light_mask = zone_gray >= 176
    if not core_predominantly_dark and float(light_mask.sum()) / float(zone_gray.size) >= 0.40:
        seed = np.median(zone_pixels[light_mask], axis=0)
        if float(seed.max() - seed.min()) <= 56.0 and float(np.mean(seed)) >= 180.0:
            cluster = zone & (np.max(np.abs(context.astype(np.float32) - seed), axis=2) <= tol_light)
            if float(cluster.sum()) / float(zone_gray.size) >= 0.38:
                if float(np.std(gray[cluster])) <= max(16.5, 2.2 * sigma):
                    return np.median(context[cluster], axis=0).astype(np.uint8)

    # 2. Dark / black narration box candidate with light text (reject if interior is a tight light banner!)
    dark_mask = zone_gray <= 70
    if not core_predominantly_light and float(dark_mask.sum()) / float(zone_gray.size) >= 0.48:
        seed = np.median(zone_pixels[dark_mask], axis=0)
        if float(seed.max() - seed.min()) <= 30.0 and float(np.mean(seed)) <= 65.0:
            cluster = zone & (np.max(np.abs(context.astype(np.float32) - seed), axis=2) <= 19.0)
            if float(cluster.sum()) / float(zone_gray.size) >= 0.46:
                if float(np.std(gray[cluster])) <= 12.5:
                    return np.median(context[cluster], axis=0).astype(np.uint8)

    # 3. Tight enclosed caption banner / box (outer halo touched dark panel border)
    if core_gray is not None and core.size >= 48:
        core_light = core_gray >= 182
        if float(core_light.sum()) / float(core_gray.size) >= 0.46:
            seed = np.median(core[core_light], axis=0)
            if float(seed.max() - seed.min()) <= 50.0 and float(np.mean(seed)) >= 184.0:
                c_cluster = np.max(np.abs(core.astype(np.float32) - seed), axis=2) <= 20.0
                has_dark_ink = float((core_gray <= float(np.mean(seed)) - 52.0).mean()) >= 0.03
                if (
                    has_dark_ink
                    and float(c_cluster.mean()) >= 0.44
                    and float(np.std(core_gray[c_cluster])) <= 13.0
                ):
                    return np.median(core[c_cluster], axis=0).astype(np.uint8)

        # 4. Uniform low-saturation mid-tone narration band (e.g. slate-blue caption band
        # with crisp white or black lettering; rejects saturated colour panels like [240,150,170])
        med_zg = float(np.median(zone_gray))
        band_mask = np.abs(zone_gray.astype(np.float32) - med_zg) <= 18.0
        if float(band_mask.mean()) >= 0.46:
            seed = np.median(zone_pixels[band_mask], axis=0)
            # Keep saturation bounded (<= 56, matching pastel balloons) so saturated panels stay untouched
            if float(seed.max() - seed.min()) <= 56.0:
                cluster = zone & (np.max(np.abs(context.astype(np.float32) - seed), axis=2) <= 20.0)
                if float(cluster.sum()) / float(zone_gray.size) >= 0.45 and float(np.std(gray[cluster])) <= 11.5:
                    seed_lum = float(0.299 * seed[0] + 0.587 * seed[1] + 0.114 * seed[2])
                    p08, p92 = np.percentile(core_gray, [8, 92])
                    if (p92 - seed_lum >= 56.0) or (seed_lum - p08 >= 56.0):
                        return np.median(context[cluster], axis=0).astype(np.uint8)

    return None


def _dominant_ink_is_light(crop: np.ndarray, background: np.ndarray) -> bool:
    """Auto-detect whether text strokes are lighter or darker than ``background``."""
    bg_f = background.astype(np.float32)
    bg_lum = float(0.299 * bg_f[0] + 0.587 * bg_f[1] + 0.114 * bg_f[2])
    if bg_lum >= 192.0:
        return False
    if bg_lum <= 68.0:
        return True
    ch, cw = crop.shape[:2]
    my = max(0, ch // 6)
    mx = max(0, min(cw // 8, 12))
    sub = crop[my : max(my + 1, ch - my), mx : max(mx + 1, cw - mx)]
    gray = cv2.cvtColor(sub if sub.size else crop, cv2.COLOR_RGB2GRAY).astype(np.float32)
    light_support = float(np.sum(np.maximum(0.0, gray - (bg_lum + 34.0))))
    dark_support = float(np.sum(np.maximum(0.0, (bg_lum - 34.0) - gray)))
    return light_support > dark_support * 1.15


def _extract_clean_ink_mask(crop: np.ndarray, background: np.ndarray) -> np.ndarray:
    """Extract text ink mask using multi-channel contrast + Haar-calibrated hysteresis fringe."""
    if crop.size == 0:
        return np.zeros(crop.shape[:2], dtype=np.uint8)
    sigma = _estimate_noise_sigma(crop)
    bg_f = background.astype(np.float32)
    bg_lum = float(0.299 * bg_f[0] + 0.587 * bg_f[1] + 0.114 * bg_f[2])
    crop_f = crop.astype(np.float32)
    diff = crop_f - bg_f[None, None, :]
    rgb_dist = np.linalg.norm(diff, axis=2)
    gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY).astype(np.float32)
    light_ink = _dominant_ink_is_light(crop, background)

    if not light_ink:
        signed_luma = bg_lum - gray
        signed_chan = np.max(-diff, axis=2)
        dist_cut = max(32.0, min(46.0, 4.2 * sigma))
        luma_cut = 18.0
    else:
        signed_luma = gray - bg_lum
        signed_chan = np.max(diff, axis=2)
        dist_cut = max(40.0, min(54.0, 4.8 * sigma))
        luma_cut = 28.0

    # BallonsTranslator single-channel contrast boost for coloured ink on pastel balloons
    primary_bool = ((rgb_dist >= dist_cut) & (signed_luma >= luma_cut)) | (
        (rgb_dist >= dist_cut * 1.08) & (signed_chan >= dist_cut * 0.92) & (signed_luma >= 10.0)
    )
    ink = primary_bool.astype(np.uint8) * 255

    ch, cw = ink.shape[:2]
    if ch < 6 or cw < 6:
        return ink

    # Strip speech-balloon border lines hugging the crop boundary BEFORE fringe expansion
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
        touches_top_bot = ly == 0 or (ly + lh >= ch)
        touches_left_right = lx == 0 or (lx + lw >= cw)
        is_horiz_border = touches_top_bot and lw >= cw * 0.76 and lh <= min(8, max(4, int(ch * 0.16)))
        is_vert_border = touches_left_right and lh >= ch * 0.78 and lw <= min(8, max(4, int(cw * 0.16)))
        is_frame_box = (touches_top_bot and touches_left_right) and lw >= cw * 0.88 and lh >= ch * 0.88
        if is_horiz_border or is_vert_border or is_frame_box:
            continue
        cleaned[labels == label_id] = 255

    ys, xs = np.where(cleaned > 0)
    if ys.size < 4 or float(np.median(rgb_dist[ys, xs])) < 50.0:
        return np.zeros_like(cleaned)

    # prism-t EDT hysteresis fringe recovery: captures anti-aliased & JPEG mosquito halo
    # pixels within 1.5px of verified primary strokes without grabbing flat paper noise.
    dist_to_ink = cv2.distanceTransform((cleaned == 0).astype(np.uint8), cv2.DIST_L2, 3)
    fringe = (
        (dist_to_ink <= 1.5)
        & (rgb_dist >= max(15.0, 2.2 * sigma))
        & ((signed_luma >= max(7.0, 1.1 * sigma)) | (signed_chan >= max(16.0, 2.4 * sigma)))
    )
    cleaned[fringe] = 255
    return cleaned


def _extract_enclosed_halo_ink(crop: np.ndarray) -> tuple[np.ndarray, np.ndarray, int] | None:
    """Detect floating text over textured artwork when strokes have a closed solid halo ring.

    Returns ``(enclosed_core_ink_mask, halo_rgb_u8, halo_px)`` only when core text strokes
    are topologically enclosed (>=78% of their immediate outer perimeter) by a uniform
    opposite-polarity neutral outline (e.g. dark ink in a bright white outline, or bright
    white ink in a dark black outline). Un-outlined text and bare saturated panels return ``None``.
    """
    if crop.size == 0 or crop.shape[0] < 12 or crop.shape[1] < 12:
        return None
    ch, cw = crop.shape[:2]
    gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY).astype(np.float32)
    ptp = (crop.max(axis=2).astype(np.int16) - crop.min(axis=2).astype(np.int16)).astype(np.float32)
    k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))

    candidates = (
        (gray <= 86.0, (gray >= 208.0) & (ptp <= 42.0), True),
        ((gray >= 214.0) & (ptp <= 40.0), (gray <= 70.0) & (ptp <= 38.0), False),
    )
    for core_cand, halo_cand, dark_core in candidates:
        core_u8 = (core_cand.astype(np.uint8)) * 255
        if int(cv2.countNonZero(core_u8)) < 12 or float(halo_cand.mean()) < 0.12:
            continue
        num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(core_u8, connectivity=8)
        verified = np.zeros_like(core_u8)
        comp_count = 0
        for lid in range(1, num_labels):
            lx = int(stats[lid, cv2.CC_STAT_LEFT])
            ly = int(stats[lid, cv2.CC_STAT_TOP])
            lw = int(stats[lid, cv2.CC_STAT_WIDTH])
            lh = int(stats[lid, cv2.CC_STAT_HEIGHT])
            area = int(stats[lid, cv2.CC_STAT_AREA])
            if area < 4:
                continue
            if (lx == 0 and lx + lw >= cw) or (ly == 0 and ly + lh >= ch):
                continue
            comp = (labels == lid).astype(np.uint8) * 255
            d1 = cv2.dilate(comp, k3, iterations=1)
            d3 = cv2.dilate(comp, k3, iterations=3)
            ring = (d3 > 0) & (d1 == 0)
            ring_non_core = ring & (~core_cand)
            ring_total = int(ring_non_core.sum())
            if ring_total < 8:
                continue
            halo_hits = int((ring_non_core & halo_cand).sum())
            if float(halo_hits) / float(ring_total) >= 0.78:
                verified[labels == lid] = 255
                comp_count += 1

        if comp_count < 1 or int(cv2.countNonZero(verified)) < 12:
            continue

        v_d1 = cv2.dilate(verified, k3, iterations=1)
        v_d3 = cv2.dilate(verified, k3, iterations=3)
        agg_ring = (v_d3 > 0) & (v_d1 == 0) & halo_cand
        if int(agg_ring.sum()) < 20:
            continue
        halo_px_rgb = crop[agg_ring].astype(np.float32)
        halo_med = np.median(halo_px_rgb, axis=0)
        if float(np.mean(np.std(halo_px_rgb, axis=0))) > 21.0:
            continue
        core_med = np.median(crop[verified > 0].astype(np.float32), axis=0)
        if float(np.linalg.norm(halo_med - core_med)) < 115.0:
            continue

        aa_ring = (v_d1 > 0) & (verified == 0)
        halo_dist = np.linalg.norm(crop.astype(np.float32) - halo_med[None, None, :], axis=2)
        if dark_core:
            aa_take = aa_ring & (halo_dist >= 30.0) & (gray < float(np.mean(halo_med)) - 22.0)
        else:
            aa_take = aa_ring & (halo_dist >= 30.0) & (gray > float(np.mean(halo_med)) + 22.0)
        verified[aa_take] = 255

        halo_width = 2
        prev_d = cv2.dilate(verified, k3, iterations=1)
        for radius in (2, 3, 4, 5):
            cur_d = cv2.dilate(verified, k3, iterations=radius)
            shell = (cur_d > 0) & (prev_d == 0) & (verified == 0)
            sh_n = int(shell.sum())
            if sh_n >= 12 and float((shell & halo_cand).sum()) / float(sh_n) >= 0.50:
                halo_width = radius
            else:
                break
            prev_d = cur_d

        return verified, np.clip(np.round(halo_med), 0, 255).astype(np.uint8), max(2, min(5, halo_width))

    return None


def _isolate_vertical_column_ink(ink_mask: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Strip vertical balloon walls and adjacent-column edge bleed (prism-t Vertical Fence).

    Returns ``(owned_column_ink, foreign_bleed_mask)``.
    """
    ch, cw = ink_mask.shape[:2]
    if ch < 10 or cw < 10 or not np.any(ink_mask):
        return ink_mask, np.zeros_like(ink_mask)

    work = ink_mask.copy()
    foreign = np.zeros_like(ink_mask)

    # 1. Estimate central column X anchor from the interior [18%..82%] band
    x_lo = max(1, int(round(cw * 0.18)))
    x_hi = min(cw - 1, max(x_lo + 2, int(round(cw * 0.82))))
    col_mass = cv2.GaussianBlur(work.sum(axis=0).astype(np.float32)[None, :], (1, 5), 1.1)[0]
    inner_mass = col_mass[x_lo:x_hi]
    if float(inner_mass.max()) > 0:
        cx = float(x_lo + int(np.argmax(inner_mass)))
    else:
        cx = 0.5 * float(cw)

    # 2. Morphological Vertical Fence: continuous vertical rules (balloon/panel walls)
    fence_h = max(16, int(round(ch * 0.58)))
    if ch >= fence_h + 2:
        vert_rule = cv2.morphologyEx(work, cv2.MORPH_OPEN, np.ones((fence_h, 1), np.uint8)) > 0
        fence_cols = np.flatnonzero(vert_rule.any(axis=0))
        left_fences = fence_cols[fence_cols <= int(cx - max(5.0, cw * 0.14))]
        right_fences = fence_cols[fence_cols >= int(cx + max(5.0, cw * 0.14))]
        if left_fences.size > 0:
            cut_l = min(cw, int(left_fences[-1]) + 2)
            foreign[:, :cut_l] |= work[:, :cut_l]
            work[:, :cut_l] = 0
        if right_fences.size > 0:
            cut_r = max(0, int(right_fences[0]) - 1)
            foreign[:, cut_r:] |= work[:, cut_r:]
            work[:, cut_r:] = 0

    # 3. Connected-component core-band ownership voting: purge clipped neighbor-column slivers
    # hugging x == 0 or x == cw - 1 whose mass sits outside the main column band.
    num_labels, labels, stats, centroids = cv2.connectedComponentsWithStats(work, connectivity=8)
    max_edge_sliver_w = max(8, int(round(cw * 0.25)))
    core_half = max(6.0, cw * 0.29)
    for lid in range(1, num_labels):
        lx = int(stats[lid, cv2.CC_STAT_LEFT])
        lw = int(stats[lid, cv2.CC_STAT_WIDTH])
        lh = int(stats[lid, cv2.CC_STAT_HEIGHT])
        cc_cx = float(centroids[lid][0])
        touches_left = lx <= 1
        touches_right = (lx + lw) >= cw - 1
        if not (touches_left or touches_right):
            continue
        # Long border fragment or outer neighbor-column character sliver
        if (lw <= max_edge_sliver_w and abs(cc_cx - cx) > core_half) or (
            lh >= ch * 0.52 and lw <= max(6, int(cw * 0.16))
        ):
            comp = labels == lid
            foreign[comp] = 255
            work[comp] = 0

    if cv2.countNonZero(work) < 6:
        return ink_mask, np.zeros_like(ink_mask)
    return work, foreign


def _isolate_horizontal_line_ink(ink_mask: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Strip horizontal border rules and intruding upper/lower neighbor-line stroke bleed.

    Returns ``(owned_line_ink, foreign_bleed_mask)`` so clipped strokes from adjacent lines
    (e.g. bottom of line 1 intruding into top of line 2's box) are preserved untouched and
    never pull replacement characters off the primary baseline.
    """
    ch, cw = ink_mask.shape[:2]
    if ch < 12 or cw < 12 or not np.any(ink_mask):
        return ink_mask, np.zeros_like(ink_mask)

    work = ink_mask.copy()
    foreign = np.zeros_like(ink_mask)

    # 1. Strip outer horizontal panel borders / box walls FIRST so solid 100%-wide panel edges
    # (e.g. tight caption banners with 2px margin) never skew primary row center estimation.
    fence_w = max(18, int(round(cw * 0.58)))
    if cw >= fence_w + 2:
        horiz_rule = cv2.morphologyEx(work, cv2.MORPH_OPEN, np.ones((1, fence_w), np.uint8)) > 0
        fence_rows = np.flatnonzero(horiz_rule.any(axis=1))
        top_edge_lim = max(3, int(round(ch * 0.24)))
        bot_edge_lim = min(ch - 3, int(round(ch * 0.76)))
        top_fences = fence_rows[fence_rows <= top_edge_lim]
        bot_fences = fence_rows[fence_rows >= bot_edge_lim]
        if top_fences.size > 0:
            cut_t = min(ch, int(top_fences[-1]) + 2)
            foreign[:cut_t, :] |= work[:cut_t, :]
            work[:cut_t, :] = 0
        if bot_fences.size > 0:
            cut_b = max(0, int(bot_fences[0]) - 1)
            foreign[cut_b:, :] |= work[cut_b:, :]
            work[cut_b:, :] = 0

    # 2. Locate primary horizontal text row center using band-integrated mass + gentle center prior
    y_lo = max(1, int(round(ch * 0.18)))
    y_hi = min(ch - 1, max(y_lo + 2, int(round(ch * 0.82))))
    band_k = max(5, (int(round(ch * 0.30)) // 2) * 2 + 1)
    row_raw = (work > 0).sum(axis=1).astype(np.float32)
    row_mass = cv2.blur(row_raw[:, None], (1, band_k))[:, 0]
    ys_idx = np.arange(ch, dtype=np.float32)
    center_prior = 1.0 - 0.35 * np.square((ys_idx - 0.5 * float(ch)) / max(1.0, 0.5 * float(ch)))
    weighted_mass = row_mass * center_prior
    inner_mass = weighted_mass[y_lo:y_hi]
    peak_val = float(inner_mass.max()) if inner_mass.size else 0.0
    cy = float(y_lo + int(np.argmax(inner_mass))) if peak_val > 0 else 0.5 * float(ch)

    # Also strip any remaining horizontal rule outside cy +/- 0.16*ch (e.g. underline inside box)
    if cw >= fence_w + 2:
        horiz_rule2 = cv2.morphologyEx(work, cv2.MORPH_OPEN, np.ones((1, fence_w), np.uint8)) > 0
        fence_rows2 = np.flatnonzero(horiz_rule2.any(axis=1))
        top_fences2 = fence_rows2[fence_rows2 <= int(cy - max(5.0, ch * 0.16))]
        bot_fences2 = fence_rows2[fence_rows2 >= int(cy + max(5.0, ch * 0.16))]
        if top_fences2.size > 0:
            cut_t = min(ch, int(top_fences2[-1]) + 2)
            foreign[:cut_t, :] |= work[:cut_t, :]
            work[:cut_t, :] = 0
        if bot_fences2.size > 0:
            cut_b = max(0, int(bot_fences2[0]) - 1)
            foreign[cut_b:, :] |= work[cut_b:, :]
            work[cut_b:, :] = 0

    # 3. Expand primary row band [band_top, band_bot] from cy until hitting a clear row valley
    row_mass2 = cv2.GaussianBlur((work > 0).sum(axis=1).astype(np.float32)[:, None], (1, 3), 0.85)[:, 0]
    peak2 = max(1.0, float(row_mass2[max(0, int(cy) - 4) : min(ch, int(cy) + 5)].max()))
    valley_thresh = max(1.2, peak2 * 0.075)
    min_half_band = max(4, int(round(ch * 0.14)))
    icy = int(round(cy))

    band_top = 0
    for y in range(max(0, icy - min_half_band), -1, -1):
        if float(row_mass2[y]) <= valley_thresh:
            band_top = y + 1
            break
    band_bot = ch
    for y in range(min(ch - 1, icy + min_half_band), ch):
        if float(row_mass2[y]) <= valley_thresh:
            band_bot = y
            break

    # Anything separated by a valley and reaching near the crop's top/bottom edge is neighbor-line bleed
    edge_reach = max(6, int(round(ch * 0.15)))
    min_primary_h = max(8, int(round(ch * 0.24)))
    if (
        2 <= band_top <= int(ch * 0.62)
        and (band_bot - band_top) >= min_primary_h
        and np.any(work[: min(band_top, edge_reach), :] > 0)
    ):
        foreign[:band_top, :] |= work[:band_top, :]
        work[:band_top, :] = 0
    if (
        int(ch * 0.38) <= band_bot <= ch - 2
        and (band_bot - band_top) >= min_primary_h
        and np.any(work[max(band_bot, ch - edge_reach) :, :] > 0)
    ):
        foreign[band_bot:, :] |= work[band_bot:, :]
        work[band_bot:, :] = 0

    # 4. Connected-component check for edge-hugging neighbor-line slivers & rotated panel frames
    num_labels, labels, stats, centroids = cv2.connectedComponentsWithStats(work, connectivity=8)
    max_sliver_h = max(7, int(round(ch * 0.26)))
    core_half_y = max(5.0, min(float(ch) * 0.31, (band_bot - band_top) * 0.34))
    band_mid = 0.5 * float(band_top + band_bot)
    top_clear_limit = int(cy - max(2.5, ch * 0.05))
    bot_clear_limit = int(cy + max(2.5, ch * 0.05))
    for lid in range(1, num_labels):
        ly = int(stats[lid, cv2.CC_STAT_TOP])
        lw = int(stats[lid, cv2.CC_STAT_WIDTH])
        lh = int(stats[lid, cv2.CC_STAT_HEIGHT])
        cc_cy = float(centroids[lid][1])
        touches_top = ly <= 1
        touches_bot = (ly + lh) >= ch - 1
        if not (touches_top or touches_bot):
            continue
        # External rotated panel border or neighbor-line component clipped by crop top/bottom
        # that never even reaches the primary text line centerline cy:
        clipped_above_center = (ly == 0) and not touches_bot and (ly + lh) <= top_clear_limit
        clipped_below_center = ((ly + lh) >= ch) and not touches_top and ly >= bot_clear_limit
        if (
            clipped_above_center
            or clipped_below_center
            or (lh <= max_sliver_h and abs(cc_cy - band_mid) > core_half_y)
            or (lw >= cw * 0.55 and lh <= max(5, int(ch * 0.14)))
        ):
            comp = labels == lid
            foreign[comp] = 255
            work[comp] = 0

    if cv2.countNonZero(work) < 6:
        return ink_mask, np.zeros_like(ink_mask)
    return work, foreign


def _project_char_spans(ink_mask: np.ndarray, orientation: str, char_thickness: float) -> list[tuple[int, int]]:
    """Segment a vertical or horizontal line mask into 1D glyph intervals via smoothed valleys."""
    raw_axis = ink_mask.sum(axis=1 if orientation == "vertical" else 0).astype(np.float32)
    length = int(raw_axis.shape[0])
    if length <= 0:
        return []
    noise_floor = float(max(255, int(round(char_thickness * 0.04)) * 255))
    raw_spans: list[tuple[int, int]] = []
    in_span = False
    start = 0
    for idx, val in enumerate(raw_axis):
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
    # Refine vertical single-glyph pitch from well-separated single characters in the same column
    if orientation == "vertical":
        single_lengths = [b - a for a, b in raw_spans if ref * 0.55 <= (b - a) <= ref * 1.25]
        if len(single_lengths) >= 2:
            med_single = float(np.median(single_lengths))
            ref = max(10.0, min(ref, med_single * 1.06))

    max_gap = max(2, int(round(ref * (0.14 if orientation == "vertical" else 0.18))))
    max_merged = ref * (1.06 if orientation == "vertical" else 1.12)
    merged: list[tuple[int, int]] = []
    for a, b in raw_spans:
        if merged:
            pa, pb = merged[-1]
            gap = a - pb
            if gap <= max_gap and (b - pa) <= max_merged and ((pb - pa) < ref * 0.58 or (b - a) < ref * 0.58):
                merged[-1] = (pa, b)
                continue
        merged.append((a, b))

    # Smoothed projection profile for contrast-valley splitting (prism-t)
    smooth_axis = cv2.GaussianBlur(raw_axis[None, :], (1, 5), 1.0)[0] if length >= 5 else raw_axis
    # Upright CJK vertical glyphs are square (~0.90..1.15x width); two touching stacked glyphs
    # are ~1.7..2.1x width.  A 1.40x threshold cleanly splits touching vertical pairs!
    split_mult = 1.40 if orientation == "vertical" else 1.62
    final_spans: list[tuple[int, int]] = []
    for a, b in merged:
        span_len = b - a
        if span_len > ref * split_mult and span_len >= 16:
            n_parts = max(2, min(10, int(round(span_len / ref))))
            cur_a = a
            for part_idx in range(1, n_parts):
                ideal = a + int(round(span_len * part_idx / n_parts))
                win = max(3, int(round(ref * 0.26)))
                lo = max(cur_a + 4, ideal - win)
                hi = min(b - 4, ideal + win)
                split_at = (lo + int(np.argmin(smooth_axis[lo:hi]))) if lo < hi else ideal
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
    """Isolate single vertical column, scrub neighbor bleed, and lay out glyphs horizontally."""
    ch, cw = crop_rgb.shape[:2]
    if ch < 10 or cw < 8:
        return None
    bg = _panel_colour(crop_rgb, (0, 0, cw, ch))
    if bg is None:
        gray_med = np.median(crop_rgb.reshape(-1, 3), axis=0)
        if 70.0 < float(np.mean(gray_med)) < 175.0:
            return None
        bg = gray_med.astype(np.uint8)
    raw_ink = _extract_clean_ink_mask(crop_rgb, bg)
    ink, foreign = _isolate_vertical_column_ink(raw_ink)
    xs = np.where(ink.sum(axis=0) > 0)[0]
    ys = np.where(ink.sum(axis=1) > 0)[0]
    if xs.size < 3 or ys.size < 3:
        return None

    # Scrub isolated foreign bleed / balloon walls with balloon background before slicing tiles
    clean_rgb = crop_rgb.copy()
    if np.any(foreign):
        scrub_mask = cv2.dilate(foreign, np.ones((3, 3), np.uint8), iterations=1) & (ink == 0)
        clean_rgb[scrub_mask > 0] = bg

    # Invert light-on-dark/midtone columns to dark-on-white for much higher PP-OCRv3 accuracy
    if _dominant_ink_is_light(clean_rgb, bg):
        gray_f = cv2.cvtColor(clean_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
        bg_lum = float(0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2])
        denom = max(35.0, 255.0 - bg_lum)
        norm_inv = np.clip(255.0 - np.maximum(0.0, gray_f - bg_lum) * (235.0 / denom), 0.0, 255.0).astype(np.uint8)
        clean_rgb = np.stack([norm_inv, norm_inv, norm_inv], axis=2)
        bg_tuple = (255, 255, 255)
    else:
        bg_tuple = tuple(int(v) for v in bg)

    # Measure per-row active ink width (80th percentile) rather than column-wide envelope
    # (xs[-1] - xs[0]) so slight column tilt never inflates single-glyph reference size!
    active_rows = np.where(ink.sum(axis=1) > 0)[0]
    row_widths: list[int] = []
    for ry in active_rows[:: max(1, len(active_rows) // 48)]:
        rxs = np.where(ink[ry] > 0)[0]
        if rxs.size >= 2:
            row_widths.append(int(rxs[-1] - rxs[0] + 1))
    core_w = float(np.percentile(row_widths, 82)) if len(row_widths) >= 4 else float(int(xs[-1]) - int(xs[0]) + 1)
    x0 = max(0, int(xs[0]) - 2)
    x1 = min(cw, int(xs[-1]) + 3)
    char_w = max(10.0, min(float(int(xs[-1]) - int(xs[0]) + 1), core_w * 1.05))
    spans = _project_char_spans(ink[:, x0:x1], "vertical", char_w)
    if not spans:
        return None
    max_span_h = max((b - a) for a, b in spans)
    canvas_h = max(36, max_span_h + 14)
    margin_w = 16
    gap_w = 6
    tiles: list[np.ndarray] = [np.full((canvas_h, margin_w, 3), bg_tuple, dtype=np.uint8)]
    tile_x_ranges: list[tuple[float, float]] = []
    page_y_spans: list[tuple[int, int]] = []
    cur_x = margin_w
    for a, b in spans:
        ya = max(0, a - 1)
        yb = min(ch, b + 1)
        glyph = clean_rgb[ya:yb, x0:x1]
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
    strip = np.concatenate(tiles, axis=1)
    # prism-t small-line 2x cubic supersampling when vertical glyph height is tiny (< 28px)
    if strip.shape[0] < 42:
        strip = cv2.resize(strip, None, fx=2.0, fy=2.0, interpolation=cv2.INTER_CUBIC)
        tile_x_ranges = [(ta * 2.0, tb * 2.0) for ta, tb in tile_x_ranges]
    return strip, tile_x_ranges, page_y_spans


def _map_strip_xs_to_page_ys(
    char_xs: tuple[float, ...],
    tile_x_ranges: list[tuple[float, float]],
    page_y_spans: list[tuple[int, int]],
) -> tuple[float, ...] | None:
    """Piecewise-linearly map horizontal strip CTC X positions back to vertical page Y centers."""
    if not char_xs or not tile_x_ranges or len(tile_x_ranges) != len(page_y_spans):
        return None
    n = len(tile_x_ranges)
    mapped: list[float] = []
    for x in char_xs:
        best_k = 0
        best_dist = 1e18
        for k, (ta, tb) in enumerate(tile_x_ranges):
            if ta <= x <= tb:
                best_k = k
                best_dist = 0.0
                break
            d = (ta - x) if x < ta else (x - tb)
            if d < best_dist:
                best_dist = d
                best_k = k
        ta, tb = tile_x_ranges[best_k]
        py0, py1 = page_y_spans[best_k]
        t = max(0.08, min(0.92, (x - ta) / max(1.0, tb - ta)))
        mapped.append(float(py0) + t * float(py1 - py0))
    return tuple(mapped)


def _strip_text_coords_confs(
    text: str,
    xs: tuple[float, ...],
    confs: tuple[float, ...],
    *,
    is_vertical: bool = False,
) -> tuple[str, tuple[float, ...], tuple[float, ...]]:
    """Strip whitespace, vertical seam noise, and trailing/leading ``jmcomic`` watermark
    fragments while keeping character coordinates and confidences 1-to-1 aligned."""
    if not text:
        return "", (), ()
    n = len(text)
    has_xs = len(xs) == n
    has_cs = len(confs) == n
    xs_in = xs if has_xs else (0.0,) * n
    cs_in = confs if has_cs else (1.0,) * n

    has_latin = any(("A" <= ch <= "Z") or ("a" <= ch <= "z") for ch in text)
    has_cjk = any(_is_cjk(ch) for ch in text)
    if is_vertical:
        triples = [
            (ch, x, c)
            for ch, x, c in zip(text, xs_in, cs_in)
            if not ch.isspace() and not (has_cjk and ch in _VERTICAL_HALLUCINATED_SEPARATORS)
        ]
    elif not has_latin:
        triples = [(ch, x, c) for ch, x, c in zip(text, xs_in, cs_in) if not ch.isspace()]
    else:
        triples = list(zip(text, xs_in, cs_in))
        while triples and triples[0][0].isspace():
            triples.pop(0)
        while triples and triples[-1][0].isspace():
            triples.pop()
    if not triples:
        return "", (), ()

    # Strip glued leading/trailing ASCII watermark fragments (e.g. "理事長孫女comi" -> "理事長孫女")
    cur_str = "".join(t[0] for t in triples)
    if any(_is_cjk(c) for c in cur_str):
        m_tail = re.search(
            r"(?:j?m?c+o+m*i*c*|c+o+m+i*c*|m+c+o+m*i*|m+c+o+r+n+i*c*)$", cur_str, re.IGNORECASE
        )
        if m_tail and m_tail.start() >= 1 and len(m_tail.group(0)) >= 3:
            triples = triples[: m_tail.start()]
            cur_str = cur_str[: m_tail.start()]
        m_head = re.match(r"^(?:j?m?c+o+m+i*c*|m+c+o+m+i*|m+c+o+r+n+i*c*)", cur_str, re.IGNORECASE)
        if m_head and m_head.end() < len(cur_str) and len(m_head.group(0)) >= 3:
            triples = triples[m_head.end() :]
        while triples and triples[0][0].isspace():
            triples.pop(0)
        while triples and triples[-1][0].isspace():
            triples.pop()
    if not triples:
        return "", (), ()

    out_txt = "".join(t[0] for t in triples)
    out_xs = tuple(t[1] for t in triples) if has_xs else ()
    out_cs = tuple(t[2] for t in triples) if has_cs else ()
    return out_txt, out_xs, out_cs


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
    max_tol = max((b - a) for a, b in ref_ranges) * 1.55 + 18.0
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
) -> list[tuple[str, float, tuple[float, ...], tuple[float, ...]]]:
    """Run batch CTC recognition while extracting per-character X centers and token confidences."""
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
        return [(str(r[0] or ""), float(r[1] or 0.0), (), ()) for r in raw_res]

    img_height = int(rec_shape[1])
    ignored_set = set(get_ignored())
    batch_num = max(1, int(getattr(recognizer, "rec_batch_num", 6)))
    width_list = [img.shape[1] / float(max(1, img.shape[0])) for img in img_list]
    indices = np.argsort(np.asarray(width_list))
    img_num = len(img_list)
    results: list[tuple[str, float, tuple[float, ...], tuple[float, ...]]] = [("", 0.0, (), ())] * img_num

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
            char_confs: list[float] = []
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
                prob_t = float(seq_prob[t])
                for ch in token_str:
                    chars.append(ch)
                    xs.append(crop_x)
                    char_confs.append(prob_t)
                confs.append(prob_t)
            text = "".join(chars)
            score = sum(confs) / len(confs) if confs else 0.0
            results[int(indices[beg + rno])] = (text, score, tuple(xs), tuple(char_confs))
    return results


def _split_and_trim_vertical_boxes(tile_rgb: np.ndarray, dt_boxes: Any) -> list[np.ndarray]:
    """Split multi-column merged vertical DBNet boxes and trim inter-column neighbor overlaps."""
    th, tw = tile_rgb.shape[:2]
    gray_full = cv2.cvtColor(tile_rgb, cv2.COLOR_RGB2GRAY)
    expanded_boxes: list[np.ndarray] = []

    # Step 1: Split merged 2- or 3-column vertical speech-bubble boxes at clear paper valleys
    for raw_box in dt_boxes:
        poly = _coerce_polygon(raw_box)
        if poly is None:
            continue
        bx0, by0, bx1, by1 = _poly_bounds(poly, tw, th, pad=0)
        bw, bh = bx1 - bx0, by1 - by0
        # Multi-column vertical bubbles can appear roughly square (e.g. 3 cols x 3 chars) or tall
        p = np.asarray(poly, dtype=np.float32)
        top_angle = abs(math.degrees(math.atan2(float(p[1][1] - p[0][1]), float(p[1][0] - p[0][0]))))
        if top_angle > 90:
            top_angle = 180 - top_angle
        is_axis_aligned = top_angle <= 15.0 or abs(top_angle - 90.0) <= 15.0
        if is_axis_aligned and bh >= 44 and 46 <= bw <= 150 and bh >= bw * 0.68:
            bg = _panel_colour(tile_rgb, (bx0, by0, bx1, by1))
            if bg is not None:
                crop = tile_rgb[by0:by1, bx0:bx1]
                ink = _extract_clean_ink_mask(crop, bg)
                if bh >= 24:
                    fence = cv2.morphologyEx(ink, cv2.MORPH_OPEN, np.ones((max(16, int(bh * 0.65)), 1), np.uint8))
                    ink = cv2.bitwise_and(ink, cv2.bitwise_not(fence))
                col_prof = cv2.GaussianBlur((ink > 0).sum(axis=0).astype(np.float32)[None, :], (1, 5), 1.0)[0]
                active = col_prof >= max(1.5, bh * 0.045)
                runs: list[tuple[int, int]] = []
                in_r = False
                rs = 0
                for xi, flag in enumerate(active):
                    if flag and not in_r:
                        in_r = True
                        rs = xi
                    elif not flag and in_r:
                        in_r = False
                        if xi - rs >= 3:
                            runs.append((rs, xi))
                if in_r and bw - rs >= 3:
                    runs.append((rs, bw))
                # Merge left/right radicals of a single vertical column (gap <= 3px, merged width <= 34px)
                col_runs: list[tuple[int, int]] = []
                for ra, rb in runs:
                    if col_runs and (ra - col_runs[-1][1]) <= 3 and (rb - col_runs[-1][0]) <= min(34, int(bh * 0.36)):
                        col_runs[-1] = (col_runs[-1][0], rb)
                    else:
                        col_runs.append((ra, rb))
                valid_cols = [
                    (ra, rb)
                    for ra, rb in col_runs
                    if 10 <= (rb - ra) <= 44 and float(col_prof[ra:rb].sum()) >= max(28.0, bh * 1.1)
                ]
                if 2 <= len(valid_cols) <= 3:
                    # Verify clean whitespace valley between every adjacent column pair
                    valleys_ok = True
                    cuts: list[int] = [0]
                    for ci in range(len(valid_cols) - 1):
                        la, lb = valid_cols[ci]
                        ra, rb = valid_cols[ci + 1]
                        if ra - lb < 2:
                            valleys_ok = False
                            break
                        peak_min = min(float(col_prof[la:lb].max()), float(col_prof[ra:rb].max()))
                        v_slice = col_prof[lb : ra + 1]
                        v_min = float(v_slice.min()) if v_slice.size else peak_min
                        if v_min > max(1.2, peak_min * 0.14):
                            valleys_ok = False
                            break
                        cuts.append(lb + int(np.argmin(v_slice)))
                    cuts.append(bw)
                    if valleys_ok:
                        for ci in range(len(valid_cols)):
                            ca = max(0, valid_cols[ci][0] - 3, cuts[ci])
                            cb = min(bw, valid_cols[ci][1] + 3, cuts[ci + 1])
                            if cb - ca >= 12:
                                expanded_boxes.append(_rect_to_poly(bx0 + ca, by0, bx0 + cb, by1))
                        continue
        expanded_boxes.append(np.asarray(poly, dtype=np.float32))

    # Step 2: Trim horizontal X overlap between detected side-by-side vertical columns
    n = len(expanded_boxes)
    if n <= 1:
        return np.asarray(expanded_boxes, dtype=np.float32) if expanded_boxes else np.empty((0, 4, 2), dtype=np.float32)
    bounds = [_poly_bounds(_coerce_polygon(b) or (), tw, th, pad=0) for b in expanded_boxes]
    is_vert = [_orientation(_coerce_polygon(b) or ()) == "vertical" for b in expanded_boxes]
    trim_x0 = [float(b[0]) for b in bounds]
    trim_x1 = [float(b[2]) for b in bounds]

    for i in range(n):
        if not is_vert[i]:
            continue
        ax0, ay0, ax1, ay1 = bounds[i]
        aw, ah = ax1 - ax0, ay1 - ay0
        if aw < 10 or ah < 20:
            continue
        for j in range(i + 1, n):
            if not is_vert[j]:
                continue
            bx0, by0, bx1, by1 = bounds[j]
            bw, bh = bx1 - bx0, by1 - by0
            if bw < 10 or bh < 20:
                continue
            y_ov = min(ay1, by1) - max(ay0, by0)
            if y_ov < 0.38 * min(ah, bh):
                continue
            acx = 0.5 * (ax0 + ax1)
            bcx = 0.5 * (bx0 + bx1)
            if abs(acx - bcx) < 12.0:
                continue
            left_i = acx < bcx
            lx1 = ax1 if left_i else bx1
            rx0 = bx0 if left_i else ax0
            x_ov = lx1 - rx0
            if x_ov <= -2 or x_ov >= 0.58 * min(aw, bw):
                continue
            lcx, rcx = (acx, bcx) if left_i else (bcx, acx)
            search_lo = max(0, int(round(lcx + 0.22 * (rcx - lcx))))
            search_hi = min(tw, int(round(lcx + 0.78 * (rcx - lcx))))
            ya = max(ay0, by0)
            yb = min(ay1, by1)
            if search_hi > search_lo + 2 and yb > ya + 4:
                band_g = gray_full[ya:yb, search_lo:search_hi]
                med_paper = float(np.median(band_g))
                # Works for both dark ink on light paper and light ink on dark paper
                contrast_col = np.abs(band_g.astype(np.float32) - med_paper).sum(axis=0)
                split_x = float(search_lo + int(np.argmin(contrast_col)))
            else:
                split_x = 0.5 * (lcx + rcx)
            if left_i:
                trim_x1[i] = min(trim_x1[i], split_x + 1.0)
                trim_x0[j] = max(trim_x0[j], split_x - 1.0)
            else:
                trim_x1[j] = min(trim_x1[j], split_x + 1.0)
                trim_x0[i] = max(trim_x0[i], split_x - 1.0)

    out_boxes: list[np.ndarray] = []
    for i, b in enumerate(expanded_boxes):
        if is_vert[i] and (trim_x1[i] - trim_x0[i]) >= 10.0:
            _, ay0, _, ay1 = bounds[i]
            if trim_x0[i] > bounds[i][0] + 0.5 or trim_x1[i] < bounds[i][2] - 0.5:
                out_boxes.append(_rect_to_poly(trim_x0[i], float(ay0), trim_x1[i], float(ay1)))
                continue
        out_boxes.append(b)
    return np.asarray(out_boxes, dtype=np.float32) if out_boxes else np.empty((0, 4, 2), dtype=np.float32)


def _horizontal_run_lengths(mask_bool: np.ndarray) -> np.ndarray:
    """Vectorized 1D contiguous True run length at each True pixel along rows."""
    _, w = mask_bool.shape
    padded = np.pad(mask_bool, ((0, 0), (1, 1)), constant_values=False)
    cols = np.arange(w + 2, dtype=np.int32)[None, :]
    left_zero = np.maximum.accumulate(np.where(padded, 0, cols), axis=1)[:, 1:-1]
    cols_rev = cols[:, ::-1]
    right_zero = np.minimum.accumulate(np.where(padded[:, ::-1], w + 1, cols_rev), axis=1)[:, ::-1][:, 1:-1]
    return np.where(mask_bool, right_zero - left_zero - 1, 0)


def _detect_serif_stroke_anisotropy(
    fwhm_mask: np.ndarray,
    minor_span: float,
    rgb_contrast: np.ndarray | None = None,
    ink_mask: np.ndarray | None = None,
    half_max: float = 0.0,
) -> tuple[bool, float]:
    """Detect genuine Mingti/Songti (NotoSerifCJK) without integer-quantization false positives.

    Uses 2x sub-pixel cubic upsampling when ``rgb_contrast`` is supplied so 2.6px Sans-Serif
    strokes never quantize to 2px/3px (=0.67) and falsely trigger thin Mingti hairlines.
    """
    if minor_span < 20.0 or fwhm_mask.size == 0:
        return False, 0.0
    if rgb_contrast is not None and ink_mask is not None and half_max > 0.0:
        ch, cw = rgb_contrast.shape[:2]
        up_c = cv2.resize(rgb_contrast, (cw * 2, ch * 2), interpolation=cv2.INTER_CUBIC)
        up_i = cv2.resize(ink_mask, (cw * 2, ch * 2), interpolation=cv2.INTER_LINEAR)
        m = (up_i >= 96) & (up_c >= half_max)
        scale = 0.5
        min_run = 9
        ratio_cut = 0.62
        min_diff_px = 1.20
    else:
        m = fwhm_mask > 0
        scale = 1.0
        min_run = 5
        ratio_cut = 0.65
        min_diff_px = 1.25
    if int(m.sum()) < int(28 / (scale * scale)):
        return False, 0.0
    dist_h = _horizontal_run_lengths(m)
    dist_v = _horizontal_run_lengths(m.T).T
    horiz_strokes = dist_v[m & (dist_h >= np.maximum(min_run, (2.25 * dist_v).astype(np.int32))) & (dist_v >= 1)]
    vert_strokes = dist_h[m & (dist_v >= np.maximum(min_run, (2.25 * dist_h).astype(np.int32))) & (dist_h >= 1)]
    min_pts = int(12 / scale)
    if horiz_strokes.size < min_pts or vert_strokes.size < min_pts:
        return False, 0.0
    sw_h = float(np.median(horiz_strokes)) * scale
    sw_v = float(np.median(vert_strokes)) * scale
    if sw_v >= 2.6 and (sw_h / sw_v) <= ratio_cut and (sw_v - sw_h) >= min_diff_px:
        return True, sw_v
    return False, sw_v


def _measure_fwhm_stroke_px(fwhm_mask: np.ndarray) -> float:
    """Measure physical stroke thickness in pixels via FWHM L2 EDT ridge median."""
    if int(fwhm_mask.sum()) < 6:
        return 1.8
    fwhm_edt = cv2.distanceTransform(fwhm_mask, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    dil_fwhm = cv2.dilate(fwhm_edt, np.ones((3, 3), np.uint8))
    ridge = (fwhm_mask > 0) & (fwhm_edt >= dil_fwhm - 1e-4)
    if np.any(ridge):
        return 2.0 * float(np.median(fwhm_edt[ridge]))
    return 2.0 * float(np.median(fwhm_edt[fwhm_mask > 0]))


@functools.lru_cache(maxsize=128)
def _cached_font_stroke_ratio(font_path: str, synthetic_stroke_w: int) -> float:
    """Self-calibrate a font file's rendered FWHM stroke-width-to-height ratio at 42px."""
    canvas = Image.new("L", (260, 80), 255)
    draw = ImageDraw.Draw(canvas)
    font = _load_font(font_path, 42)
    sample = "国永東學鬱"
    if synthetic_stroke_w > 0:
        draw.text((12, 14), sample, font=font, fill=0, stroke_width=synthetic_stroke_w, stroke_fill=0)
    else:
        draw.text((12, 14), sample, font=font, fill=0)
    arr = np.asarray(canvas, dtype=np.uint8)
    fwhm = (arr <= 132).astype(np.uint8)
    ys, _ = np.where(fwhm > 0)
    if ys.size < 16:
        return 0.08
    gh = float(int(ys.max()) - int(ys.min()) + 1)
    return _measure_fwhm_stroke_px(fwhm) / max(12.0, gh)


def _sample_ink_style(
    crop: np.ndarray,
    ink_mask: np.ndarray,
    background: np.ndarray,
    fonts: dict[str, Path],
    spans: list[tuple[int, int]] | None = None,
    orientation: str = "horizontal",
    serif_fonts: dict[str, Path] | None = None,
) -> tuple[tuple[int, int, int], Path, int, tuple[int, int, int] | None, int]:
    """Closed-loop ink RGB, Serif/Sans family, self-calibrated stroke weight, and halo outline."""
    ys, xs = np.where(ink_mask > 0)
    light_ink = _dominant_ink_is_light(crop, background)
    if ys.size < 4:
        fallback = (248, 248, 248) if light_ink else (22, 22, 22)
        return fallback, fonts["medium"], 0, None, 0

    edt = cv2.distanceTransform((ink_mask > 0).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    edt_vals = edt[ys, xs]
    core_cut = max(0.95, float(np.percentile(edt_vals, 55)))
    core_mask = (ink_mask > 0) & (edt >= core_cut)
    ink_pixels = crop[core_mask] if int(core_mask.sum()) >= 4 else crop[ys, xs]

    if not light_ink:
        sampled = np.percentile(ink_pixels, 12, axis=0)
        colour = tuple(int(max(4, min(245, round(float(c))))) for c in sampled)
    else:
        sampled = np.percentile(ink_pixels, 90, axis=0)
        colour = tuple(int(max(15, min(254, round(float(c))))) for c in sampled)

    # Measure per-glyph minor & major spans so slight baseline drift or condensed tall fonts
    # (e.g. 54x114 banner characters) calibrate stroke weight against actual glyph geometry!
    line_minor = float(
        (int(xs.max()) - int(xs.min()) + 1) if orientation == "vertical" else (int(ys.max()) - int(ys.min()) + 1)
    )
    glyph_minors: list[float] = []
    glyph_majors: list[float] = []
    if spans:
        for sa, sb in spans:
            if sb - sa < 5:
                continue
            sub = ink_mask[sa:sb, :] if orientation == "vertical" else ink_mask[:, sa:sb]
            sys_y, sxs_x = np.where(sub > 0)
            if sys_y.size < 6:
                continue
            if orientation == "vertical":
                gm = float(int(sxs_x.max()) - int(sxs_x.min()) + 1)
            else:
                gm = float(int(sys_y.max()) - int(sys_y.min()) + 1)
            if gm >= 8.0:
                glyph_minors.append(gm)
                glyph_majors.append(float(sb - sa))
    minor_span = float(np.percentile(glyph_minors, 70)) if glyph_minors else line_minor
    ref_dim = minor_span
    if glyph_majors:
        med_major = float(np.median(glyph_majors))
        # Condensed display fonts (narrower than tall) need proportionally heavier base strokes
        # because anisotropic horizontal compression thins vertical stems proportionally.
        if med_major < minor_span * 0.82:
            ref_dim = max(10.0, math.sqrt(minor_span * max(8.0, med_major)))

    rgb_contrast = np.linalg.norm(crop.astype(np.float32) - background.astype(np.float32)[None, None, :], axis=2)
    half_max = 0.52 * float(np.percentile(rgb_contrast[ys, xs], 90))
    fwhm_mask = ((ink_mask > 0) & (rgb_contrast >= half_max)).astype(np.uint8)
    stroke_px = _measure_fwhm_stroke_px(fwhm_mask)

    has_distinct_serif = (
        serif_fonts is not None
        and str(serif_fonts.get("regular", "")) != str(fonts.get("regular", ""))
    )
    is_serif, serif_vert_px = (
        _detect_serif_stroke_anisotropy(
            fwhm_mask,
            minor_span,
            rgb_contrast=rgb_contrast,
            ink_mask=ink_mask,
            half_max=half_max,
        )
        if has_distinct_serif
        else (False, 0.0)
    )
    active_fonts = serif_fonts if (is_serif and serif_fonts is not None) else fonts
    effective_stroke_px = max(stroke_px, serif_vert_px) if is_serif else stroke_px
    # +7% optical density compensation so anti-aliased FreeType strokes match raster manga ink weight
    target_sw_ratio = (effective_stroke_px / max(10.0, ref_dim)) * 1.07

    outline_color: tuple[int, int, int] | None = None
    outline_px = 0
    k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    ring_inner = cv2.dilate(ink_mask, k3, iterations=1)
    ring_outer = cv2.dilate(ink_mask, k3, iterations=2)
    halo_ring = (ring_outer > 0) & (ring_inner == 0)
    if int(halo_ring.sum()) >= 14:
        halo_px = crop[halo_ring]
        halo_med = np.median(halo_px, axis=0)
        halo_gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)[halo_ring]
        bg_dist = float(np.linalg.norm(halo_med - background.astype(np.float32)))
        ink_dist = float(np.linalg.norm(halo_med - np.asarray(colour, dtype=np.float32)))
        if bg_dist >= 48.0 and ink_dist >= 68.0 and float(np.std(halo_gray)) <= 20.0:
            outline_color = tuple(int(max(0, min(255, round(float(c))))) for c in halo_med)
            outline_px = max(1, min(4, int(round(minor_span * 0.06))))

    distinct_weights = len({str(p) for p in active_fonts.values()}) > 1
    if distinct_weights:
        candidates: list[tuple[Path, int]] = [
            (active_fonts["regular"], 0),
            (active_fonts["medium"], 0),
            (active_fonts["bold"], 0),
            (active_fonts["black"], 0),
            (active_fonts["black"], 1),
        ]
    else:
        candidates = [
            (active_fonts["regular"], 0),
            (active_fonts["regular"], 1),
        ]
    best_font, best_sw = min(
        candidates,
        key=lambda item: abs(_cached_font_stroke_ratio(str(item[0]), item[1]) - target_sw_ratio),
    )
    return colour, best_font, best_sw, outline_color, outline_px


_LAPLACE_KERNEL = np.array([[0.0, 0.25, 0.0], [0.25, 0.0, 0.25], [0.0, 0.25, 0.0]], dtype=np.float32)


def _solve_clean_plate(
    ctx: np.ndarray,
    erase_mask: np.ndarray,
    preserved_ink_mask: np.ndarray,
    sigma: float,
) -> np.ndarray:
    """Restore clean balloon substrate inside ``erase_mask`` without neighbor-ink bleed.

    Combines BallonsTranslator's background-variance flat-fill gate with prism-t's
    two-level coarse-to-fine discrete Laplace Dirichlet solver (``Delta u = 0``),
    treating ``preserved_ink_mask`` as non-observable during boundary interpolation
    and writing back strictly inside ``erase_mask`` (``L_inf == 0`` elsewhere).
    """
    unk = erase_mask > 0
    if not np.any(unk):
        return ctx.copy()

    # Exclude preserved adjacent glyphs from Dirichlet boundary conditions so dark
    # neighbor strokes never bleed gray shadows into the erased character cell!
    non_paper = unk | (preserved_ink_mask > 0)
    k5 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    obs_ring = (cv2.dilate(unk.astype(np.uint8) * 255, k5, iterations=1) > 0) & (~non_paper)
    if int(obs_ring.sum()) < 6:
        obs_ring = ~non_paper
    if int(obs_ring.sum()) < 6:
        return cv2.inpaint(ctx, erase_mask, inpaintRadius=3.0, flags=cv2.INPAINT_TELEA)

    ring_px = ctx[obs_ring].astype(np.float32)
    ring_med = np.median(ring_px, axis=0)
    ring_std = float(np.mean(np.std(ring_px, axis=0)))

    # Residue self-audit (prism-t): catch any un-erased mosquito pixels within 2px of erase_mask
    k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    audit_zone = (cv2.dilate(unk.astype(np.uint8) * 255, k3, iterations=1) > 0) & (~non_paper)
    if np.any(audit_zone) and ring_std <= 18.0:
        dev = np.linalg.norm(ctx.astype(np.float32) - ring_med[None, None, :], axis=2)
        residue = audit_zone & (dev > max(28.0, 3.8 * sigma + 1.6 * ring_std))
        if np.any(residue):
            unk = unk | residue
            non_paper = unk | (preserved_ink_mask > 0)

    ys, xs = np.nonzero(unk)
    ch, cw = ctx.shape[:2]
    y0, y1 = max(0, int(ys.min()) - 2), min(ch, int(ys.max()) + 3)
    x0, x1 = max(0, int(xs.min()) - 2), min(cw, int(xs.max()) + 3)

    sub_orig = ctx[y0:y1, x0:x1].astype(np.float32)
    sub_solve = non_paper[y0:y1, x0:x1]
    sub_unk = unk[y0:y1, x0:x1]

    if ring_std > 28.0:
        # High-variance textured region fallback (still protecting preserved neighbor ink!)
        telea_in = ctx[y0:y1, x0:x1].copy()
        telea_in[preserved_ink_mask[y0:y1, x0:x1] > 0] = ring_med.astype(np.uint8)
        solved_u8 = cv2.inpaint(telea_in, sub_unk.astype(np.uint8) * 255, inpaintRadius=3.0, flags=cv2.INPAINT_TELEA)
        out = ctx.copy()
        out_sub = out[y0:y1, x0:x1]
        out_sub[sub_unk] = solved_u8[sub_unk]
        return out

    work = sub_orig.copy()
    work[sub_solve] = ring_med

    if ring_std <= 3.6:
        # Flat solid balloon fast path: 10 harmonic boundary-smoothing steps
        for _ in range(10):
            nxt = cv2.filter2D(work, cv2.CV_32F, _LAPLACE_KERNEL, borderType=cv2.BORDER_REPLICATE)
            work[sub_solve] = nxt[sub_solve]
    else:
        # Smooth gradient / shaded balloon: 2-level coarse-to-fine Laplace Dirichlet solver
        sh, sw = work.shape[:2]
        if sh >= 12 and sw >= 12 and int(sub_solve.sum()) >= 48:
            ch2, cw2 = max(4, sh // 2), max(4, sw // 2)
            coarse = cv2.resize(work, (cw2, ch2), interpolation=cv2.INTER_AREA)
            coarse_orig = coarse.copy()
            coarse_mask = cv2.resize(sub_solve.astype(np.uint8), (cw2, ch2), interpolation=cv2.INTER_NEAREST) > 0
            for _ in range(32):
                coarse = cv2.filter2D(coarse, cv2.CV_32F, _LAPLACE_KERNEL, borderType=cv2.BORDER_REPLICATE)
                coarse[~coarse_mask] = coarse_orig[~coarse_mask]
            up = cv2.resize(coarse, (sw, sh), interpolation=cv2.INTER_LINEAR)
            work[sub_solve] = up[sub_solve]
        for _ in range(24):
            nxt = cv2.filter2D(work, cv2.CV_32F, _LAPLACE_KERNEL, borderType=cv2.BORDER_REPLICATE)
            work[sub_solve] = nxt[sub_solve]

    # Strict mask-only writeback: untouched pixels outside sub_unk have L_inf == 0!
    out = ctx.copy()
    out_sub = out[y0:y1, x0:x1]
    out_sub[sub_unk] = np.clip(np.round(work[sub_unk]), 0, 255).astype(np.uint8)
    return out


def _fit_font_for_ink_size(
    font_path: str,
    ch: str,
    target_ink_minor: float,
    max_major_span: float,
    orientation: str,
    stroke_width: int = 0,
) -> ImageFont.FreeTypeFont:
    """Select FreeType em-size so rendered CJK tight ink bbox matches original ink dimensions."""
    start_size = max(10, min(260, int(round(target_ink_minor * 1.26))))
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
    outline_color: tuple[int, int, int] | None = None,
    outline_width: int = 0,
    target_ink_major: float = 0.0,
) -> None:
    """Render a glyph fitted to exact ``(target_w, target_h)`` tight ink dimensions with gamma-aware blending.

    Supports condensed tall titles (e.g. 54x115 banners) and wide squat display fonts via
    anisotropic tight-bbox Lanczos fitting while generating uniform-width outer halos after
    aspect scaling.
    """
    x0, y0, x1, y1 = box
    bw, bh = x1 - x0, y1 - y0
    if bw <= 3 or bh <= 3 or not ch:
        return
    draw_ch = CJK_H2V.get(ch, ch) if orientation == "vertical" else ch
    if orientation == "vertical":
        want_w = max(4.0, float(target_ink_minor))
        want_h = max(4.0, float(target_ink_major if target_ink_major > 0 else bh))
    else:
        want_h = max(4.0, float(target_ink_minor))
        want_w = max(4.0, float(target_ink_major if target_ink_major > 0 else bw))

    # Clamp CJK aspect ratio safely to [0.42, 1.36]; non-CJK punctuation stays isotropic
    if _is_cjk(draw_ch):
        want_w = max(want_h * 0.42, min(want_h * 1.36, want_w))
    else:
        iso = min(want_w, want_h)
        want_w, want_h = iso, iso

    ss_em = max(44, min(320, int(round(max(want_w, want_h) * 2.15))))
    ss_font = _load_font(font_path, ss_em)
    ss_stroke = max(0, int(round(stroke_width * (ss_em / max(14.0, max(want_w, want_h))))))

    probe = Image.new("L", (8, 8), 0)
    pdraw = ImageDraw.Draw(probe)
    tb = pdraw.textbbox((0, 0), draw_ch, font=ss_font, stroke_width=ss_stroke)
    raw_w = max(4, tb[2] - tb[0])
    raw_h = max(4, tb[3] - tb[1])
    glyph_mask_hi = Image.new("L", (raw_w + 16, raw_h + 16), 0)
    gdraw = ImageDraw.Draw(glyph_mask_hi)
    if ss_stroke > 0:
        gdraw.text((8 - tb[0], 8 - tb[1]), draw_ch, font=ss_font, fill=255, stroke_width=ss_stroke, stroke_fill=255)
    else:
        gdraw.text((8 - tb[0], 8 - tb[1]), draw_ch, font=ss_font, fill=255)

    g_arr = np.asarray(glyph_mask_hi, dtype=np.uint8)
    gys, gxs = np.where(g_arr >= 16)
    if gys.size < 4:
        return
    tight_hi = g_arr[int(gys.min()) : int(gys.max()) + 1, int(gxs.min()) : int(gxs.max()) + 1]

    # Scale tight glyph core to 2x target dimensions first so outer halo dilation is isotropic
    tw2 = max(6, int(round(want_w * 2.0)))
    th2 = max(6, int(round(want_h * 2.0)))
    if not _is_cjk(draw_ch):
        # Preserve intrinsic aspect ratio for punctuation marks
        p_scale = min(tw2 / max(1.0, float(tight_hi.shape[1])), th2 / max(1.0, float(tight_hi.shape[0])))
        tw2 = max(4, int(round(tight_hi.shape[1] * p_scale)))
        th2 = max(4, int(round(tight_hi.shape[0] * p_scale)))

    scaled_core_2x = cv2.resize(tight_hi, (tw2, th2), interpolation=cv2.INTER_AREA if tight_hi.shape[0] >= th2 else cv2.INTER_CUBIC)

    pad = 4 + max(0, outline_width)
    cw2 = (bw + pad * 2) * 2
    ch2 = (bh + pad * 2) * 2
    core_canvas_2x = np.zeros((ch2, cw2), dtype=np.uint8)
    ox2 = (cw2 - tw2) // 2
    oy2 = (ch2 - th2) // 2
    dx0 = max(0, ox2)
    dy0 = max(0, oy2)
    dx1 = min(cw2, ox2 + tw2)
    dy1 = min(ch2, oy2 + th2)
    if dx1 <= dx0 or dy1 <= dy0:
        return
    core_canvas_2x[dy0:dy1, dx0:dx1] = scaled_core_2x[dy0 - oy2 : dy1 - oy2, dx0 - ox2 : dx1 - ox2]

    out_w = bw + pad * 2
    out_h = bh + pad * 2
    core_alpha = cv2.resize(core_canvas_2x, (out_w, out_h), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    # Slight perceptual edge crispness boost so anti-aliased strokes match native comic ink weight
    core_alpha = np.clip(np.power(np.clip(core_alpha, 0.0, 1.0), 0.86), 0.0, 1.0)

    px0 = max(0, x0 - pad)
    py0 = max(0, y0 - pad)
    px1 = min(image.width, x1 + pad)
    py1 = min(image.height, y1 + pad)
    if px1 <= px0 or py1 <= py0:
        return
    sx0 = px0 - (x0 - pad)
    sy0 = py0 - (y0 - pad)
    sx1 = px1 - (x0 - pad)
    sy1 = py1 - (y0 - pad)

    base_rgb = np.asarray(image.crop((px0, py0, px1, py1)).convert("RGB"), dtype=np.float32)

    if outline_color is not None and outline_width > 0:
        rad2 = max(2, int(round(outline_width * 2.0)))
        k_out = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (rad2 * 2 + 1, rad2 * 2 + 1))
        halo_2x = cv2.dilate(core_canvas_2x, k_out, iterations=1)
        halo_2x = cv2.GaussianBlur(halo_2x, (3, 3), 0.65)
        halo_alpha = cv2.resize(halo_2x, (out_w, out_h), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        ha = np.clip(halo_alpha[sy0:sy1, sx0:sx1, None], 0.0, 1.0)
        h_col = np.array([outline_color[0], outline_color[1], outline_color[2]], dtype=np.float32)[None, None, :]
        base_rgb = base_rgb * (1.0 - ha) + h_col * ha

    ca = np.clip(core_alpha[sy0:sy1, sx0:sx1, None], 0.0, 1.0)
    f_col = np.array([fill[0], fill[1], fill[2]], dtype=np.float32)[None, None, :]
    # Gamma-1.8 perceptual compositing prevents sRGB mid-tone thinning on black-on-white & white-on-black text
    gamma = 1.8
    inv_gamma = 1.0 / gamma
    lin_base = np.power(np.clip(base_rgb / 255.0, 0.0, 1.0), gamma)
    lin_fill = np.power(np.clip(f_col / 255.0, 0.0, 1.0), gamma)
    blended = np.power(np.clip(lin_base * (1.0 - ca) + lin_fill * ca, 0.0, 1.0), inv_gamma) * 255.0
    out_u8 = np.clip(np.round(blended), 0, 255).astype(np.uint8)
    image.paste(Image.fromarray(out_u8), (px0, py0))


def _resolve_char_intervals_from_centers(
    ink_mask: np.ndarray,
    orientation: str,
    centers: list[float],
    ref_thickness: float,
) -> list[tuple[int, int]]:
    """Carve exact non-overlapping [sa, sb] intervals around character centers at ink valleys."""
    raw_axis = ink_mask.sum(axis=1 if orientation == "vertical" else 0).astype(np.float32)
    length = int(raw_axis.shape[0])
    axis_sum = cv2.GaussianBlur(raw_axis[None, :], (1, 5), 1.0)[0] if length >= 5 else raw_axis
    n = len(centers)
    half = max(5.0, ref_thickness * 0.52)
    win = max(2, int(round(ref_thickness * 0.22)))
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


def _looks_like_panel_fill(mask: np.ndarray, orientation: str, n_chars: int) -> bool:
    """Reject a connected panel interior mistaken for ink across several glyphs."""
    if n_chars < 2 or not mask.size:
        return False
    line = mask.T if orientation == "vertical" else mask
    h, w = line.shape
    # Real glyphs can be bold, clipped, or touching. Require all three forms
    # of evidence: substantial fill, a clipped long edge, and one solid slab.
    if cv2.countNonZero(mask) < 0.40 * h * w or max(
        np.count_nonzero(line[0]), np.count_nonzero(line[-1])
    ) < 0.55 * w:
        return False
    stats = cv2.connectedComponentsWithStats(mask, connectivity=8)[2][1:]
    for x, y, cw, ch, area in stats:
        major, pos, minor = (ch, x, cw) if orientation == "vertical" else (cw, y, ch)
        if (pos == 0 or pos + minor == h) and major >= 0.75 * w and area >= 0.72 * cw * ch:
            return True
    return False


def _dominant_clipped_ink(raw: np.ndarray, owned: np.ndarray, orientation: str, n_chars: int) -> bool:
    """A single edge-connected object dominates what should be several separate glyphs."""
    if n_chars < 3 or not raw.size:
        return False
    line = raw.T if orientation == "vertical" else raw
    h, w = line.shape
    if max(np.count_nonzero(line[0]), np.count_nonzero(line[-1])) < max(4, 0.05 * w):
        return False
    total = cv2.countNonZero(owned)
    if total == 0:
        return False
    _, labels, stats, _ = cv2.connectedComponentsWithStats(raw, connectivity=8)
    for label, (x, y, cw, ch, area) in enumerate(stats[1:], 1):
        major, pos, minor = (ch, x, cw) if orientation == "vertical" else (cw, y, ch)
        if ((pos == 0 or pos + minor == h) and major >= 3 * w / n_chars
                and area >= max(0.36 * cw * ch, 0.75 * total)):
            roi = np.s_[y:y + ch, x:x + cw]
            if np.count_nonzero((labels[roi] == label) & (owned[roi] != 0)) >= 0.75 * total:
                return True
    return False


def _anchor_misses_narrow_box(
    index: int, centers: tuple[float, ...], confidence: float, lo: float, hi: float,
) -> bool:
    """Reject a narrow paint box far from a confident CTC center on the same axis."""
    if confidence < 0.90 or len(centers) < 2:
        return False
    center = centers[index]
    neighbors = centers[max(0, index - 1):index] + centers[index + 1:index + 2]
    pitch = min(abs(center - neighbor) for neighbor in neighbors)
    miss = max(lo - center, center - hi, 0.0)
    return pitch > 0 and hi - lo < 0.70 * pitch and miss > max(4.0, 0.20 * pitch)


def _exclamation_ink(crop: np.ndarray, previous: float, center: float,
                     erase_end: int, height: float) -> tuple[int, np.ndarray] | None:
    """Find a unique detached stem and dot; never interpret a cut component as punctuation."""
    if not (0 <= previous < center <= crop.shape[1] and height >= 6):
        return None
    left = max(0, math.floor(center - height))
    right = min(crop.shape[1], math.ceil(center + height) + 1)
    gray = cv2.cvtColor(crop[:, left:right], cv2.COLOR_RGB2GRAY)
    _, labels, boxes, centers = cv2.connectedComponentsWithStats((gray < 160).astype(np.uint8))
    # Ignore components touching the ROI edge: they may be part of an adjacent glyph.
    inside = [(i, tuple(map(int, box))) for i, box in enumerate(boxes[1:], 1)
              if box[0] > 0 and box[0] + box[2] < gray.shape[1]
              and box[1] > 0 and box[1] + box[3] < gray.shape[0]]
    pair = None
    for stem, (x, y, w, h, area) in inside:
        cx = left + centers[stem, 0]
        if not (.28 * height <= h <= height and w <= .35 * h and area >= .4 * w * h
                and previous < cx and abs(cx - center) <= .36 * height and left + x <= erase_end + 1):
            continue
        for dot, (_, dy, dw, dh, pixels) in inside:
            if not (0 < dy - y - h <= .5 * h and 1 <= dh <= .42 * h
                    and .45 * dh <= dw <= 2 * dh and pixels >= .45 * dw * dh
                    and abs(centers[dot, 0] - centers[stem, 0]) <= max(1.5, .65 * w)):
                continue
            if pair is not None:
                return None
            pair = stem, dot
    if pair is None:
        return None
    bits = ((labels == pair[0]) | (labels == pair[1])).astype(np.uint8)
    return left, (cv2.dilate(bits, np.ones((3, 3), np.uint8)) > 0) & (gray < 237)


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
    char_page_ys: tuple[float, ...] | None = None,
    char_confs: tuple[float, ...] | None = None,
    page_has_traditional: bool = False,
    full_cjk_vocab: bool = False,
    serif_fonts: dict[str, Path] | None = None,
    seam_strip: bool = False,
    halo_veto: Callable[[np.ndarray, np.ndarray, str], bool] | None = None,
) -> tuple[int, int, int]:
    """Erase and redraw ONLY changed Traditional->Simplified characters.

    Returns ``(candidate_chars, edited_chars, skipped_chars)``.
    """
    h, w = arr.shape[:2]
    direct_changed_set = {
        idx
        for idx, (sc, tc) in enumerate(zip(source_text, target_text))
        if sc != tc and _is_cjk(sc) and _is_cjk(tc)
    }
    direct_changed = sorted(direct_changed_set)
    has_potential_hidden_trad = converter is not None and any(
        idx not in direct_changed_set and bool(_traditional_candidates_for_simp(tc))
        for idx, tc in enumerate(target_text)
    )
    if not direct_changed and not has_potential_hidden_trad:
        return 0, 0, 0

    pad_box = 2 if orientation == "vertical" else 4
    bx0, by0, bx1, by1 = _poly_bounds(polygon, w, h, pad=pad_box)
    if orientation == "horizontal":
        if bx0 <= 4:
            bx0 = 0
        if w - bx1 <= 4:
            bx1 = w
    if bx1 - bx0 < 7 or by1 - by0 < 9:
        return len(direct_changed), 0, len(direct_changed)

    crop = arr[by0:by1, bx0:bx1].copy()
    sigma = _estimate_noise_sigma(crop)
    background = _panel_colour(arr, (bx0, by0, bx1, by1))
    forced_halo_color: tuple[int, int, int] | None = None
    forced_halo_w = 0
    if background is not None:
        raw_ink = _extract_clean_ink_mask(crop, background)
    else:
        halo_floating = _extract_enclosed_halo_ink(crop)
        if halo_floating is None:
            return len(direct_changed), 0, len(direct_changed)
        raw_ink, background, forced_halo_w = halo_floating
        forced_halo_color = (int(background[0]), int(background[1]), int(background[2]))

    if orientation == "vertical":
        ink_mask, _ = _isolate_vertical_column_ink(raw_ink)
    else:
        ink_mask, _ = _isolate_horizontal_line_ink(raw_ink)
    if (_looks_like_panel_fill(ink_mask, orientation, len(target_text))
            or (seam_strip and _dominant_clipped_ink(raw_ink, ink_mask, orientation, len(target_text)))):
        return len(direct_changed), 0, len(direct_changed)
    ys, xs = np.where(ink_mask > 0)
    if ys.size < 4:
        return len(direct_changed), 0, len(direct_changed)

    tx0, ty0 = bx0 + int(xs.min()), by0 + int(ys.min())
    tx1, ty1 = bx0 + int(xs.max()) + 1, by0 + int(ys.max()) + 1
    tight_w = max(8, tx1 - tx0)
    tight_h = max(8, ty1 - ty0)
    line_minor_px = float(tight_w if orientation == "vertical" else tight_h)
    init_ref_thickness = max(10.0, min(max(line_thickness * 0.85, line_minor_px), line_minor_px * 1.12))

    spans = _project_char_spans(ink_mask, orientation, init_ref_thickness)

    # Measure robust per-span minor envelope (immune to single stray punctuation or slight tilt)
    span_minors: list[float] = []
    span_lows: list[float] = []
    span_highs: list[float] = []
    for s_a, s_b in spans:
        if s_b - s_a < 5:
            continue
        sub_s = ink_mask[s_a:s_b, :] if orientation == "vertical" else ink_mask[:, s_a:s_b]
        sy_s, sx_s = np.where(sub_s > 0)
        if sy_s.size < 5:
            continue
        if orientation == "vertical":
            lo_v, hi_v = float(bx0 + int(sx_s.min())), float(bx0 + int(sx_s.max()) + 1)
        else:
            lo_v, hi_v = float(by0 + int(sy_s.min())), float(by0 + int(sy_s.max()) + 1)
        if hi_v - lo_v >= 7.0:
            span_minors.append(hi_v - lo_v)
            span_lows.append(lo_v)
            span_highs.append(hi_v)

    if span_minors:
        minor_px = float(np.percentile(span_minors, 72))
        env_lo = float(np.percentile(span_lows, 28))
        env_hi = float(np.percentile(span_highs, 72))
        if env_hi - env_lo < minor_px * 0.85:
            mid_e = 0.5 * (env_lo + env_hi)
            env_lo, env_hi = mid_e - 0.5 * minor_px, mid_e + 0.5 * minor_px
    else:
        minor_px = line_minor_px
        env_lo = float(tx0 if orientation == "vertical" else ty0)
        env_hi = float(tx1 if orientation == "vertical" else ty1)

    ref_thickness = max(10.0, min(max(line_thickness * 0.82, minor_px), minor_px * 1.15))

    ink_color, font_path, stroke_w, outline_color, outline_w = _sample_ink_style(
        crop,
        ink_mask,
        background,
        fonts,
        spans=spans,
        orientation=orientation,
        serif_fonts=serif_fonts,
    )
    if forced_halo_color is not None:
        outline_color = forced_halo_color
        outline_w = max(outline_w, forced_halo_w)
    if (halo_veto and forced_halo_color is not None and orientation == "horizontal"
            and len(source_text) >= 2 and direct_changed and min(forced_halo_color) >= 200
            and max(ink_color) < 135 and halo_veto(crop, raw_ink, source_text)):
        return len(direct_changed), 0, len(direct_changed)
    ch_len = by1 - by0 if orientation == "vertical" else bx1 - bx0
    base_origin = by0 if orientation == "vertical" else bx0
    char_page_pos = char_page_ys if orientation == "vertical" else char_page_xs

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
    elif char_page_pos is not None and len(char_page_pos) == len(target_text):
        local_pos = tuple(max(0.0, min(float(ch_len), ppos - float(base_origin))) for ppos in char_page_pos)
        valley_spans = _resolve_char_intervals_from_centers(
            ink_mask, orientation, list(local_pos), ref_thickness
        )
        if len(spans) >= len(target_text):
            ref_ranges = [(float(sa), float(sb)) for sa, sb in spans]
            matched_span_indices = _align_char_xs_to_span_indices(local_pos, ref_ranges)
            if matched_span_indices is not None:
                hybrid: list[tuple[int, int]] = []
                for idx_c, sp_k in enumerate(matched_span_indices):
                    psa, psb = spans[sp_k]
                    vsa, vsb = valley_spans[idx_c]
                    plen = psb - psa
                    # Only trust projection span if it is un-fused (<= 1.26x ref_thickness) and close to CTC center;
                    # otherwise carve cleanly at the ink valley (fixes fused "因為..." and panel-split "我們")!
                    if (
                        ref_thickness * 0.38 <= plen <= ref_thickness * 1.26
                        and abs(0.5 * (psa + psb) - local_pos[idx_c]) <= ref_thickness * 0.48
                    ):
                        hybrid.append((psa, psb))
                    else:
                        hybrid.append((vsa, vsb))
                char_local_spans = hybrid
        if char_local_spans is None:
            char_local_spans = valley_spans
    elif len(spans) == len(target_text):
        char_local_spans = list(spans)
        matched_span_indices = tuple(range(len(spans)))
    elif len(target_text) == 1 and len(spans) <= 2:
        char_local_spans = [(spans[0][0], spans[-1][1])] if spans else [(0, ch_len)]
    elif len(target_text) >= 2 and spans:
        # Uniform-pitch valley fallback when vertical/horizontal span count differs only slightly
        # (e.g. a split radical or attached punctuation mark when CTC positions were unavailable).
        active_start = spans[0][0]
        active_end = spans[-1][1]
        active_span = active_end - active_start
        n_t = len(target_text)
        if ref_thickness * 0.65 * n_t <= active_span <= ref_thickness * 1.48 * n_t:
            est_centers = [active_start + (active_span * (i + 0.5) / n_t) for i in range(n_t)]
            if len(spans) >= n_t:
                matched_span_indices = _align_char_xs_to_span_indices(
                    tuple(est_centers), [(float(sa), float(sb)) for sa, sb in spans]
                )
                if matched_span_indices is not None:
                    char_local_spans = [spans[k] for k in matched_span_indices]
            if char_local_spans is None:
                char_local_spans = _resolve_char_intervals_from_centers(
                    ink_mask, orientation, est_centers, ref_thickness
                )

    tasks: list[tuple[int, int, str, int | None]] = []
    gated_low_conf = 0
    has_char_confs = char_confs is not None and len(char_confs) == len(target_text)
    min_char_conf = 0.65 if full_cjk_vocab else 0.46
    if forced_halo_color is not None:
        min_char_conf = max(min_char_conf, 0.70 if full_cjk_vocab else 0.56)
    tmpl_font = str(font_path)

    if char_local_spans is not None and len(char_local_spans) == len(target_text):
        for idx in direct_changed:
            sa, sb = char_local_spans[idx]
            if has_char_confs and char_confs[idx] < min_char_conf:  # type: ignore[index]
                # Rescue punctuation-adjacent Traditional tokens (e.g. "因為…." where ellipsis
                # lowers CTC token confidence to ~0.55) ONLY if pixel template strongly confirms
                # the Traditional glyph over the Simplified glyph (rejects "薑" on already-"姜"!).
                rescued = False
                if (
                    forced_halo_color is None
                    and char_confs[idx] >= 0.46  # type: ignore[index]
                    and (sb - sa) >= 8
                ):
                    sub_m = ink_mask[sa:sb, :] if orientation == "vertical" else ink_mask[:, sa:sb]
                    sim_src = _mask_similarity_to_char(sub_m, tmpl_font, source_text[idx])
                    sim_tgt = _mask_similarity_to_char(sub_m, tmpl_font, target_text[idx])
                    if sim_src >= 0.40 and (sim_src - sim_tgt) >= 0.025:
                        rescued = True
                if not rescued:
                    gated_low_conf += 1
                    continue
            # When token confidence is moderate (< 0.82), verify observed pixels are not
            # completely incompatible with the recognized Traditional character.
            if has_char_confs and char_confs[idx] < 0.82 and (sb - sa) >= 10:  # type: ignore[index]
                sub_m = ink_mask[sa:sb, :] if orientation == "vertical" else ink_mask[:, sa:sb]
                if _mask_similarity_to_char(sub_m, tmpl_font, source_text[idx]) < 0.28:
                    gated_low_conf += 1
                    continue
            tasks.append((sa, sb, target_text[idx], idx))

        # Strict full-glyph + shared-complement verification for cases where OCR emitted a
        # Simplified token directly (never allows partial-radical false matches like 嗎->妈 or 託->记).
        if has_potential_hidden_trad and (not full_cjk_vocab or bool(direct_changed) or page_has_traditional):
            for idx, tc in enumerate(target_text):
                if idx in direct_changed_set:
                    continue
                trad_cands = _traditional_candidates_for_simp(tc)
                if not trad_cands:
                    continue
                sa, sb = char_local_spans[idx]
                if sb - sa < 6:
                    continue
                sub_m = ink_mask[sa:sb, :] if orientation == "vertical" else ink_mask[:, sa:sb]
                sim_simp = _mask_similarity_to_char(sub_m, tmpl_font, tc)
                best_tr = ""
                best_sim = 0.0
                for tr in trad_cands:
                    s_tr = _mask_similarity_to_char(sub_m, tmpl_font, tr)
                    if s_tr > best_sim:
                        best_sim = s_tr
                        best_tr = tr
                if not best_tr:
                    continue
                diff = best_sim - sim_simp
                comp_err = _complement_trad_error(sub_m, tmpl_font, best_tr, tc)
                if best_sim >= 0.78 and diff >= 0.052 and comp_err <= 0.105:
                    tasks.append((sa, sb, tc, idx))

    # Contextual OOV bigram recovery is ONLY needed for legacy 6,625-char PP-OCRv3;
    # PP-OCRv5 natively covers 99.92% of Traditional Chinese characters.
    if (
        not full_cjk_vocab
        and converter is not None
        and matched_span_indices is not None
        and len(spans) > len(source_text)
        and len(matched_span_indices) == len(source_text)
    ):
        span_to_char_idx = {sp_i: ch_i for ch_i, sp_i in enumerate(matched_span_indices)}
        oov_font = str(fonts["medium"])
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
                sim = _mask_similarity_to_char(sub_m, oov_font, cand_ch)
                if sim > best_sim:
                    best_sim = sim
                    best_cand = cand_ch
            if best_cand and best_sim >= 0.58:
                simp_ch = converter.convert(best_cand)
                if len(simp_ch) == 1 and simp_ch != best_cand and _is_cjk(simp_ch):
                    tasks.append((sa, sb, simp_ch, None))

    total_candidates = len(direct_changed) + max(0, len(tasks) - (len(direct_changed) - gated_low_conf))
    if not tasks:
        return len(direct_changed), 0, len(direct_changed)

    skipped = gated_low_conf
    pad = 5 + outline_w
    xa, ya = max(0, bx0 - pad), max(0, by0 - pad)
    xb, yb = min(w, bx1 + pad), min(h, by1 + pad)
    ctx = arr[ya:yb, xa:xb].copy()
    union_erase = np.zeros(ctx.shape[:2], dtype=np.uint8)
    target_raw_union = np.zeros_like(ink_mask)

    if forced_halo_color is not None:
        dil_diam = 3
        dil_iters = 1
    else:
        dil_diam = max(3, min(13, (int(round(minor_px * 0.16)) // 2) * 2 + 1))
        dil_iters = 2 if outline_w > 0 else 1
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (dil_diam, dil_diam))
    draw_ops: list[tuple[tuple[int, int, int, int], str, float, float]] = []

    shields: list[tuple[int, np.ndarray]] = []
    for sa, sb, repl_ch, token_idx in tasks:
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
            gx0 = float(bx0 + int(sub_xs.min()))
            gx1 = float(bx0 + int(sub_xs.max()) + 1)
            gy0_tight = int(by0 + int(sub_ys.min()))
            gy1_tight = int(by0 + int(sub_ys.max()) + 1)
            obs_w = gx1 - gx0
            obs_h = float(max(4, gy1_tight - gy0_tight))
            # Follow local character X-center while keeping stable column glyph width
            char_ink_minor = min(minor_px * 1.08, max(minor_px * 0.92, obs_w))
            local_cx = 0.5 * (gx0 + gx1)
            env_cx = 0.5 * (env_lo + env_hi)
            if abs(local_cx - env_cx) <= minor_px * 0.35:
                use_cx = 0.65 * local_cx + 0.35 * env_cx
            else:
                use_cx = local_cx
            cx0_i = int(round(use_cx - 0.5 * char_ink_minor)) - 1
            cx1_i = int(round(use_cx + 0.5 * char_ink_minor)) + 1
            char_ink_major = min(float(sb - sa), max(obs_h, min(float(sb - sa) - 1.0, char_ink_minor * 0.92)))
            cy_mid = 0.5 * float(gy0_tight + gy1_tight)
            cy0_i = max(by0 + sa, int(round(cy_mid - 0.5 * char_ink_major)))
            cy1_i = min(by0 + sb, max(cy0_i + 4, int(round(cy_mid + 0.5 * char_ink_major))))
            cbox = (cx0_i, cy0_i, cx1_i, cy1_i)
        else:
            sub_mask[:, sa:sb] = ink_mask[:, sa:sb]
            sub_ys, sub_xs = np.where(sub_mask > 0)
            if sub_ys.size < 4:
                skipped += 1
                continue
            gy0 = float(by0 + int(sub_ys.min()))
            gy1 = float(by0 + int(sub_ys.max()) + 1)
            gx0_tight = int(bx0 + int(sub_xs.min()))
            gx1_tight = int(bx0 + int(sub_xs.max()) + 1)
            obs_h = gy1 - gy0
            obs_w = float(max(4, gx1_tight - gx0_tight))
            # Align vertical position & height to the clean line baseline envelope (env_lo..env_hi),
            # never pulled off-baseline by neighbor-line remnants or short radicals!
            if minor_px * 0.74 <= obs_h <= minor_px * 1.16:
                use_y0 = 0.65 * gy0 + 0.35 * env_lo
                use_y1 = 0.65 * gy1 + 0.35 * env_hi
            else:
                use_y0, use_y1 = env_lo, env_hi
            char_ink_minor = max(8.0, use_y1 - use_y0)
            # Match original character horizontal width (supports condensed tall titles like 54x115!)
            if obs_w < char_ink_minor * 0.86:
                char_ink_major = max(char_ink_minor * 0.44, min(float(sb - sa) - 1.0, obs_w * 1.03))
            else:
                char_ink_major = min(float(sb - sa), max(obs_w, min(float(sb - sa) - 1.0, char_ink_minor * 0.96)))
            cx_mid = 0.5 * float(gx0_tight + gx1_tight)
            cx0_i = max(bx0 + sa, int(round(cx_mid - 0.5 * char_ink_major)))
            cx1_i = min(bx0 + sb, max(cx0_i + 4, int(round(cx_mid + 0.5 * char_ink_major))))
            cbox = (cx0_i, int(round(use_y0)) - 1, cx1_i, int(round(use_y1)) + 1)

        # A small ink fragment inside a square single-character detection is
        # not enough evidence to erase and redraw the whole character.
        if len(source_text) == len(target_text) == 1 and direct_changed:
            points = np.asarray(polygon)
            box_w, box_h = np.ptp(points, axis=0)
            if box_w > 0 and box_h > 0 and 0.75 <= box_w / box_h <= 1.33:
                small, large = sorted((obs_w / box_w, obs_h / box_h))
                if small < 0.40 and large < 0.65:
                    skipped += 1
                    continue

        if (token_idx is not None and char_page_pos is not None and char_confs is not None
                and len(char_page_pos) == len(char_confs) == len(target_text)):
            axis = 1 if orientation == "vertical" else 0
            if _anchor_misses_narrow_box(token_idx, char_page_pos, char_confs[token_idx],
                                         cbox[axis], cbox[axis + 2]):
                # Do not erase this glyph. Other tasks on the same line remain eligible.
                skipped += 1
                continue

        if (orientation == 'horizontal' and forced_halo_color is None and min(background) >= 205
                and token_idx is not None and token_idx + 1 < len(target_text)
                and source_text[token_idx+1] == target_text[token_idx+1] in ('!', '！')
                and char_page_xs is not None and len(char_page_xs)==len(target_text)):
            shield = _exclamation_ink(crop, char_page_xs[token_idx] - bx0,
                                     char_page_xs[token_idx + 1] - bx0, sb, minor_px)
            if shield is not None:
                offset, bits = shield
                shields.append((offset, bits))
                # Keep the replacement out of the verified punctuation column.
                # Reserve space only if the preceding glyph remains legible.
                cols = np.flatnonzero(bits.any(axis=0))
                if cols.size:
                    right = bx0 + offset + int(cols[0]) - 2
                    width = right - cbox[0]
                    if (right < cbox[2] and width >= max(4, 0.42 * char_ink_minor,
                                                          0.72 * char_ink_major)):
                        cbox = (cbox[0], cbox[1], right, cbox[3])
                        char_ink_major = min(char_ink_major, float(width))
        target_raw_union = np.maximum(target_raw_union, sub_mask)
        full_sub = np.zeros(ctx.shape[:2], dtype=np.uint8)
        full_sub[by0 - ya : by1 - ya, bx0 - xa : bx1 - xa] = sub_mask
        dilated = cv2.dilate(full_sub, kernel, iterations=dil_iters)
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
        union_erase = np.maximum(union_erase, dilated)
        draw_ops.append((cbox, repl_ch, char_ink_minor, char_ink_major))

    if not draw_ops:
        return total_candidates, 0, skipped

    # Build preserved-ink shield: unchanged glyphs + foreign edge ink are NEVER erased
    # AND are excluded from Laplace boundary interpolation so they cannot bleed!
    preserved_crop = cv2.bitwise_and(raw_ink, cv2.bitwise_not(target_raw_union))
    preserved_full = np.zeros(ctx.shape[:2], dtype=np.uint8)
    preserved_full[by0 - ya : by1 - ya, bx0 - xa : bx1 - xa] = preserved_crop
    union_erase[preserved_full > 0] = 0

    # Phase 1: Harmonic / variance-gated clean-plate restoration (strict mask-only writeback)
    restored = _solve_clean_plate(ctx, union_erase, preserved_full, sigma)
    arr[ya:yb, xa:xb] = restored
    image.paste(Image.fromarray(restored), (xa, ya))

    # Phase 2: Composite all supersampled replacement glyphs onto the clean plate
    for cbox, repl_ch, char_ink_minor, char_ink_major in draw_ops:
        _draw_supersampled_glyph(
            image,
            cbox,
            repl_ch,
            str(font_path),
            char_ink_minor,
            orientation,
            ink_color,
            stroke_w,
            outline_color=outline_color,
            outline_width=outline_w,
            target_ink_major=char_ink_major,
        )
    for offset, bits in shields:
        region = (bx0 + offset, by0, bx0 + offset + bits.shape[1], by1)
        restored_mark = np.array(image.crop(region))
        restored_mark[bits] = crop[:, offset:offset + bits.shape[1]][bits]
        image.paste(Image.fromarray(restored_mark), region[:2])
    arr[ya:yb, xa:xb] = np.asarray(image.crop((xa, ya, xb, yb)), dtype=np.uint8)
    return total_candidates, len(draw_ops), skipped


def _redraw_changed_glyphs_tilted(
    image: Image.Image,
    arr: np.ndarray,
    polygon: tuple[tuple[float, float], ...],
    tilt_deg: float,
    source_text: str,
    target_text: str,
    orientation: str,
    line_thickness: float,
    fonts: dict[str, Path],
    converter: OpenCC | None,
    char_spans_rel: tuple[tuple[int, int], ...] | None = None,
    char_rel_xs: tuple[float, ...] | None = None,
    char_rel_ys: tuple[float, ...] | None = None,
    char_confs: tuple[float, ...] | None = None,
    page_has_traditional: bool = False,
    full_cjk_vocab: bool = False,
    serif_fonts: dict[str, Path] | None = None,
    seam_strip: bool = False,
    halo_veto: Callable[[np.ndarray, np.ndarray, str], bool] | None = None,
) -> tuple[int, int, int]:
    """Deskew any slanted text box (2.2°..62°), redraw changed glyphs with exact CTC anchors, and warp back.

    Pixels outside edited glyph cells keep ``L_inf == 0`` (zero resample blur on unchanged art).
    """
    deskewed = _deskew_patch(arr, polygon, tilt_deg, pad=max(18, int(round(line_thickness * 0.65))))
    if deskewed is None:
        return 0, 0, 0
    rect_arr, rect_poly, rot_m, (bx0, by0, bx1, by1) = deskewed
    rx0, ry0 = rect_poly[0]
    rect_spans = (
        tuple((int(round(ry0)) + sa, int(round(ry0)) + sb) for sa, sb in char_spans_rel)
        if char_spans_rel is not None and orientation == "vertical"
        else None
    )
    rect_xs = tuple(rx0 + x for x in char_rel_xs) if char_rel_xs is not None else None
    rect_ys = tuple(ry0 + y for y in char_rel_ys) if char_rel_ys is not None else None

    rect_before = rect_arr.copy()
    rect_work = rect_arr.copy()
    rect_img = Image.fromarray(rect_work)

    cand_cnt, edited, skipped = _redraw_changed_glyphs(
        rect_img,
        rect_work,
        rect_poly,
        source_text,
        target_text,
        orientation,
        line_thickness,
        fonts,
        converter,
        char_spans=rect_spans,
        char_page_xs=rect_xs,
        char_page_ys=rect_ys,
        char_confs=char_confs,
        page_has_traditional=page_has_traditional,
        full_cjk_vocab=full_cjk_vocab,
        serif_fonts=serif_fonts,
        seam_strip=seam_strip,
        halo_veto=halo_veto,
    )
    if edited <= 0:
        return cand_cnt, 0, skipped

    changed_u8 = (np.any(rect_work != rect_before, axis=2).astype(np.uint8)) * 255
    if int(cv2.countNonZero(changed_u8)) < 4:
        return cand_cnt, 0, skipped
    k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    alpha_rect = cv2.GaussianBlur(cv2.dilate(changed_u8, k3, iterations=1).astype(np.float32) / 255.0, (3, 3), 0.7)

    ph, pw = by1 - by0, bx1 - bx0
    warped_rgb = cv2.warpAffine(
        rect_work,
        rot_m,
        (pw, ph),
        flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP,
        borderMode=cv2.BORDER_REPLICATE,
    )
    warped_alpha = cv2.warpAffine(
        alpha_rect,
        rot_m,
        (pw, ph),
        flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=0.0,
    )
    active = warped_alpha > 0.02
    if not np.any(active):
        return cand_cnt, 0, skipped
    orig_patch = arr[by0:by1, bx0:bx1].astype(np.float32)
    a3 = np.clip(warped_alpha[:, :, None], 0.0, 1.0)
    blended = np.clip(np.round(orig_patch * (1.0 - a3) + warped_rgb.astype(np.float32) * a3), 0, 255).astype(np.uint8)
    out_patch = arr[by0:by1, bx0:bx1].copy()
    out_patch[active] = blended[active]
    arr[by0:by1, bx0:bx1] = out_patch
    image.paste(Image.fromarray(out_patch), (bx0, by0))
    return cand_cnt, edited, skipped


def _dedupe_detections(detections: list[Detection], tile_ids: list[int]) -> list[Detection]:
    """Merge overlapping observations in neighboring tiles, not rows within one tile."""
    ranked = sorted(zip(tile_ids, detections, strict=True),
                    key=lambda item: (sum(_is_cjk(c) for c in item[1].text), item[1].score),
                    reverse=True)
    kept: list[Detection] = []
    by_tile: dict[int, list] = {}
    for tile, det in ranked:
        hull = cv2.convexHull(np.asarray(det.polygon, dtype=np.float32))
        area = cv2.contourArea(hull)
        x, y, w, h = cv2.boundingRect(hull)
        duplicate = False
        for neighbor in (tile - 1, tile + 1):
            for nx, ny, nw, nh, other, other_area in by_tile.get(neighbor, ()):
                if x >= nx + nw or nx >= x + w or y >= ny + nh or ny >= y + h:
                    continue
                smaller = min(area, other_area)
                if smaller > 0 and cv2.intersectConvexConvex(hull, other)[0] >= 0.62 * smaller:
                    duplicate = True
                    break
            if duplicate:
                break
        if not duplicate:
            kept.append(det)
            by_tile.setdefault(tile, []).append((x, y, w, h, hull, area))
    return kept


def _configure_ort_threads(ocr: Any, intra_threads: int) -> None:
    """Pin ONNX Runtime threads & disable busy-wait spinning under container CFS quotas."""
    if _ort is None or intra_threads <= 0:
        return
    for sub in (
        getattr(ocr, "text_detector", None),
        getattr(ocr, "text_cls", None),
        getattr(ocr, "text_recognizer", None),
    ):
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
        try:
            so.add_session_config_entry("session.intra_op.allow_spinning", "0")
            so.add_session_config_entry("session.inter_op.allow_spinning", "0")
        except Exception:  # pragma: no cover
            pass
        holder.session = _ort.InferenceSession(model_path, sess_options=so, providers=["CPUExecutionProvider"])


def _configure_detector_for_tile(detector: Any, tw: int, th: int) -> None:
    """Adapt DBNet resize limit & postprocess thresholds to tile resolution."""
    post_op = getattr(detector, "postprocess_op", None)
    if post_op is not None:
        post_op.thresh = 0.25
        post_op.box_thresh = 0.33
        post_op.unclip_ratio = 1.58

    pre_ops = getattr(detector, "preprocess_op", None)
    if isinstance(pre_ops, list) and pre_ops:
        resize_op = pre_ops[0]
        if hasattr(resize_op, "limit_side_len") and getattr(resize_op, "limit_type", "") == "min":
            short_side = min(tw, th)
            long_side = max(tw, th)
            # Gently upsample 800..1150px manga pages so 14..18px vertical glyphs
            # resolve cleanly in DBNet while capping tensor area <= 1.55M pixels.
            if 760 <= short_side <= 1150 and long_side <= 1850:
                max_scale = math.sqrt(1_550_000.0 / float(max(1, tw * th)))
                target_short = int(round(min(992.0, short_side * min(1.09, max_scale)) / 32.0) * 32)
                resize_op.limit_side_len = max(736, target_short)
            else:
                resize_op.limit_side_len = 736


def _prepare_small_or_inverted_rec_crop(crop_bgr: np.ndarray) -> tuple[np.ndarray | None, float]:
    """Build an optional contrast-normalized / 2x-cubic-upsampled crop for difficult lines."""
    ch, cw = crop_bgr.shape[:2]
    if ch < 6 or cw < 6:
        return None, 1.0
    gray = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)
    p10, p50, p90 = np.percentile(gray, [10, 50, 90])
    # Light/white lettering on darker or mid-tone background (MIT inversion + contrast stretch)
    is_inverted = (p90 - p50) > (p50 - p10) * 1.35 and (p90 - p50) >= 34.0 and p50 < 210.0
    work = crop_bgr
    if is_inverted:
        denom = max(35.0, float(p90 - p50) * 1.15)
        norm_inv = np.clip(255.0 - np.maximum(0.0, gray.astype(np.float32) - float(p50)) * (235.0 / denom), 0, 255).astype(
            np.uint8
        )
        work = cv2.cvtColor(norm_inv, cv2.COLOR_GRAY2BGR)
    if ch < 36:
        work = cv2.resize(work, None, fx=2.0, fy=2.0, interpolation=cv2.INTER_CUBIC)
        return work, 2.0
    if is_inverted:
        return work, 1.0
    return None, 1.0


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(256 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _resolve_ppocrv5_models() -> tuple[str | None, str | None]:
    """Locate optional read-only mounted PP-OCRv5 ONNX weights and verify integrity."""
    env_det = os.getenv("TRANSLATION_DET_MODEL_PATH", "").strip()
    env_rec = os.getenv("TRANSLATION_REC_MODEL_PATH", "").strip()
    skip_hash = os.getenv("TRANSLATION_SKIP_MODEL_HASH_CHECK", "0").lower() in {"1", "true", "yes"}

    if env_det or env_rec:
        det_p = Path(env_det) if env_det and Path(env_det).is_file() else None
        rec_p = Path(env_rec) if env_rec and Path(env_rec).is_file() else None
        return (str(det_p) if det_p else None), (str(rec_p) if rec_p else None)

    search_dirs = (
        Path("/app/models/ppocrv5"),
        Path("/home/shixian/project/jm-web/shared/models/ppocrv5"),
    )
    for d in search_dirs:
        det_c = d / PPOCRV5_DET_FILENAME
        rec_c = d / PPOCRV5_REC_FILENAME
        if rec_c.is_file():
            if not skip_hash and _sha256_file(rec_c) != PPOCRV5_REC_SHA256:
                raise RuntimeError(f"PP-OCRv5 识别模型 SHA-256 校验失败: {rec_c}")
            det_str: str | None = None
            if det_c.is_file():
                if not skip_hash and _sha256_file(det_c) != PPOCRV5_DET_SHA256:
                    raise RuntimeError(f"PP-OCRv5 检测模型 SHA-256 校验失败: {det_c}")
                det_str = str(det_c)
            return det_str, str(rec_c)
    return None, None


class TranslationPipeline:
    """Thread-safe v5 pipeline powered by PP-OCRv5 full-CJK recognition and Laplace restoration."""

    def __init__(
        self,
        *,
        target_lang: str = "zh-CN",
        max_pixels: int = 20_000_000,
        webp_quality: int = 95,
        webp_method: int | None = None,
        ocr_score_threshold: float = 0.45,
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
        self.serif_font_family = resolve_serif_font_family(self.font_path)
        self._ocr: Any = None
        self._full_cjk_vocab: bool = False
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
                det_path, rec_path = _resolve_ppocrv5_models()
                use_cuda = os.getenv("TRANSLATION_USE_CUDA", "0").lower() in {"1", "true", "yes"}
                kwargs: dict[str, Any] = {}
                if det_path:
                    kwargs["det_model_path"] = det_path
                if rec_path:
                    kwargs["rec_model_path"] = rec_path
                if use_cuda:
                    kwargs.update({"det_use_cuda": True, "cls_use_cuda": True, "rec_use_cuda": True})
                LOG.info(
                    "loading RapidOCR model (ort_threads=%d, custom_det=%s, custom_rec=%s)",
                    self._ort_threads,
                    bool(det_path),
                    bool(rec_path),
                )
                ocr = RapidOCR(**kwargs)
                if not use_cuda:
                    _configure_ort_threads(ocr, self._ort_threads)
                rec_op = getattr(getattr(ocr, "text_recognizer", None), "postprocess_op", None)
                vocab = getattr(rec_op, "character", None)
                self._full_cjk_vocab = bool(vocab is not None and len(vocab) >= 12000)
                self._ocr = ocr
        return self._ocr

    def _detect_tile_locked(self, ocr: Any, tile_rgb: np.ndarray, seam_split_y: int = 0) -> list[Detection]:
        """Run adaptive detection, vertical de-overlap, and multi-variant recognition on one tile."""
        detector = getattr(ocr, "text_detector", None)
        recognizer = getattr(ocr, "text_recognizer", None)
        cropper = getattr(ocr, "get_crop_img_list", None)
        sorter = getattr(ocr, "sorted_boxes", None)
        if not (callable(detector) and callable(recognizer) and callable(cropper)):
            try:
                raw_res = ocr(tile_rgb, box_thresh=0.33, unclip_ratio=1.58, text_score=0.35)
            except TypeError:
                raw_res = ocr(tile_rgb)
            if isinstance(raw_res, tuple) and len(raw_res) >= 1:
                return _coerce_detections(raw_res[0])
            return _coerce_detections(raw_res)

        th, tw = tile_rgb.shape[:2]
        # MIT small-image border padding: avoid stretching large title glyphs on tiny cuts
        pad_b, pad_r = (max(0, 400 - th), max(0, 400 - tw)) if min(tw, th) < 400 else (0, 0)
        det_rgb = (
            cv2.copyMakeBorder(tile_rgb, 0, pad_b, 0, pad_r, cv2.BORDER_REPLICATE)
            if (pad_b > 0 or pad_r > 0)
            else tile_rgb
        )
        _configure_detector_for_tile(detector, det_rgb.shape[1], det_rgb.shape[0])

        det_bgr = cv2.cvtColor(det_rgb, cv2.COLOR_RGB2BGR)
        dt_boxes, _ = detector(det_bgr)
        if dt_boxes is None or len(dt_boxes) < 1:
            return []
        if pad_b > 0 or pad_r > 0:
            clamped_boxes = []
            for box in dt_boxes:
                b_arr = np.asarray(box, dtype=np.float32).copy()
                if float(b_arr[:, 0].min()) >= tw - 2 or float(b_arr[:, 1].min()) >= th - 2:
                    continue
                b_arr[:, 0] = np.clip(b_arr[:, 0], 0, tw)
                b_arr[:, 1] = np.clip(b_arr[:, 1], 0, th)
                clamped_boxes.append(b_arr)
            if not clamped_boxes:
                return []
            dt_boxes = np.asarray(clamped_boxes, dtype=np.float32)

        if callable(sorter):
            dt_boxes = sorter(np.asarray(dt_boxes, dtype=np.float32))
        dt_boxes = _split_and_trim_vertical_boxes(tile_rgb, dt_boxes)
        if seam_split_y > 0 and len(dt_boxes) > 0:
            seam_boxes = []
            for box in dt_boxes:
                b_arr = np.asarray(box, dtype=np.float32)
                if float(b_arr[:, 1].min()) <= seam_split_y + 10.0 and float(b_arr[:, 1].max()) >= seam_split_y - 10.0:
                    seam_boxes.append(b_arr)
            if not seam_boxes:
                return []
            dt_boxes = np.asarray(seam_boxes, dtype=np.float32)
        if len(dt_boxes) == 0:
            return []

        tile_bgr = cv2.cvtColor(tile_rgb, cv2.COLOR_RGB2BGR)
        default_crops = cropper(tile_bgr, dt_boxes)
        angle_cls = getattr(ocr, "text_cls", None)
        if getattr(ocr, "use_angle_cls", False) and callable(angle_cls):
            default_crops, _, _ = angle_cls(default_crops)

        # Single-pass primary crops per box (padded horizontal, upright vertical, or deskewed tilted)
        rec_inputs: list[np.ndarray] = list(default_crops)
        horiz_direct_ex0: dict[int, int] = {}
        horiz_enh_map: dict[int, tuple[int, int, float]] = {}
        vertical_inplace_map: dict[int, tuple[list[tuple[float, float]], list[tuple[int, int]]]] = {}
        tilted_horiz_offset: dict[int, float] = {}
        tilted_vert_map: dict[int, tuple[float, list[tuple[float, float]], list[tuple[int, int]]]] = {}

        for idx, box in enumerate(dt_boxes):
            poly = _coerce_polygon(box)
            if poly is None:
                continue
            orient, tilt_deg = _orientation_and_angle(poly)
            bx0, by0, bx1, by1 = _poly_bounds(poly, tw, th, pad=0)
            bw, bh = max(1, bx1 - bx0), max(1, by1 - by0)
            if orient is not None and abs(tilt_deg) >= TILT_DESKEW_THRESHOLD_DEG:
                deskewed = _deskew_patch(tile_rgb, poly, tilt_deg, pad=20)
                if deskewed is not None:
                    rect_rgb, rect_poly, _, _ = deskewed
                    rx0_f, ry0_f = rect_poly[0]
                    rx0, ry0, rx1, ry1 = _poly_bounds(rect_poly, rect_rgb.shape[1], rect_rgb.shape[0], pad=4)
                    rcrop_rgb = rect_rgb[ry0:ry1, rx0:rx1]
                    if rcrop_rgb.shape[0] >= 8 and rcrop_rgb.shape[1] >= 8:
                        if orient == "vertical":
                            reassembled = _reassemble_vertical_crop_upright(rcrop_rgb, page_y0=ry0)
                            if reassembled is not None:
                                strip_rgb, tile_x_ranges, rect_y_spans = reassembled
                                rec_inputs[idx] = cv2.cvtColor(strip_rgb, cv2.COLOR_RGB2BGR)
                                tilted_vert_map[idx] = (ry0_f, tile_x_ranges, rect_y_spans)
                        else:
                            rec_inputs[idx] = cv2.cvtColor(rcrop_rgb, cv2.COLOR_RGB2BGR)
                            tilted_horiz_offset[idx] = float(rx0) - float(rx0_f)
                            enh_crop, enh_scale = _prepare_small_or_inverted_rec_crop(rec_inputs[idx])
                            if enh_crop is not None:
                                horiz_enh_map[idx] = (len(rec_inputs), 0, enh_scale)
                                rec_inputs.append(enh_crop)
            elif orient == "horizontal" and bh <= max(164, int(min(tw, th) * 0.28)):
                px = max(6, int(round(bh * 0.24)))
                py = max(3, int(round(bh * 0.12)))
                ex0, ey0 = max(0, bx0 - px), max(0, by0 - py)
                ex1, ey1 = min(tw, bx1 + px), min(th, by1 + py)
                pad_crop = tile_bgr[ey0:ey1, ex0:ex1]
                if pad_crop.shape[0] >= 8 and pad_crop.shape[1] >= 8:
                    rec_inputs[idx] = pad_crop
                    horiz_direct_ex0[idx] = ex0
                    enh_crop, enh_scale = _prepare_small_or_inverted_rec_crop(pad_crop)
                    if enh_crop is not None:
                        horiz_enh_map[idx] = (len(rec_inputs), ex0, enh_scale)
                        rec_inputs.append(enh_crop)
            elif orient == "vertical" or (bh >= bw * 0.88 and bw <= 110):
                vy0 = max(0, by0 - max(4, int(round(bw * 0.16))))
                vy1 = min(th, by1 + max(4, int(round(bw * 0.16))))
                vx0 = max(0, bx0 - 1)
                vx1 = min(tw, bx1 + 1)
                reassembled = _reassemble_vertical_crop_upright(tile_rgb[vy0:vy1, vx0:vx1], page_y0=vy0)
                if reassembled is not None:
                    strip_rgb, tile_x_ranges, page_y_spans = reassembled
                    rec_inputs[idx] = cv2.cvtColor(strip_rgb, cv2.COLOR_RGB2BGR)
                    vertical_inplace_map[idx] = (tile_x_ranges, page_y_spans)

        rec_res = _recognize_with_ctc_positions(recognizer, rec_inputs)
        detections: list[Detection] = []
        for idx, box in enumerate(dt_boxes):
            poly = _coerce_polygon(box)
            if poly is None:
                continue
            orient = _orientation(poly)
            bx0, _, bx1, _ = _poly_bounds(poly, tw, th, pad=0)

            base_raw, base_sc, base_raw_xs, base_raw_cs = rec_res[idx]
            is_vert_rec = idx in vertical_inplace_map or orient == "vertical"
            best_txt, best_xs, best_cs = _strip_text_coords_confs(
                base_raw, base_raw_xs, base_raw_cs, is_vertical=is_vert_rec
            )
            best_sc = base_sc
            best_spans: tuple[tuple[int, int], ...] | None = None
            best_page_xs: tuple[float, ...] | None = None
            best_page_ys: tuple[float, ...] | None = None

            if idx in tilted_vert_map:
                ry0_f, tile_x_ranges, rect_y_spans = tilted_vert_map[idx]
                iry0 = int(round(ry0_f))
                aligned_sp = _align_char_xs_to_spans(best_xs, tile_x_ranges, rect_y_spans)
                if aligned_sp is not None:
                    best_spans = tuple((sa - iry0, sb - iry0) for sa, sb in aligned_sp)
                if best_xs and len(best_xs) == len(best_txt):
                    mapped_ys = _map_strip_xs_to_page_ys(best_xs, tile_x_ranges, rect_y_spans)
                    if mapped_ys is not None:
                        best_page_ys = tuple(y - ry0_f for y in mapped_ys)
            elif idx in tilted_horiz_offset:
                rel_off = tilted_horiz_offset[idx]
                if best_xs and len(best_xs) == len(best_txt):
                    best_page_xs = tuple(rel_off + x for x in best_xs)
                enh_info = horiz_enh_map.get(idx)
                if enh_info is not None:
                    c_pos, _, c_scale = enh_info
                    if c_pos < len(rec_res):
                        c_raw, c_sc, c_raw_xs, c_raw_cs = rec_res[c_pos]
                        c_txt, c_xs, c_cs = _strip_text_coords_confs(
                            c_raw, c_raw_xs, c_raw_cs, is_vertical=False
                        )
                        base_cjk = sum(_is_cjk(c) for c in best_txt)
                        cand_cjk = sum(_is_cjk(c) for c in c_txt)
                        if (cand_cjk > base_cjk and c_sc >= max(0.48, best_sc - 0.08)) or (
                            cand_cjk == base_cjk and cand_cjk >= 1 and c_sc > best_sc + 0.015
                        ):
                            best_txt, best_sc, best_cs = c_txt, c_sc, c_cs
                            best_page_xs = (
                                tuple(rel_off + (x / c_scale) for x in c_xs)
                                if c_xs and len(c_xs) == len(c_txt)
                                else None
                            )
            elif idx in vertical_inplace_map:
                tile_x_ranges, page_y_spans = vertical_inplace_map[idx]
                best_spans = _align_char_xs_to_spans(best_xs, tile_x_ranges, page_y_spans)
                best_page_ys = (
                    _map_strip_xs_to_page_ys(best_xs, tile_x_ranges, page_y_spans)
                    if best_xs and len(best_xs) == len(best_txt)
                    else None
                )
            elif orient == "horizontal":
                if idx in horiz_direct_ex0 and best_xs and len(best_xs) == len(best_txt):
                    ex0_base = float(horiz_direct_ex0[idx])
                    best_page_xs = tuple(ex0_base + x for x in best_xs)
                elif best_xs and len(best_xs) == len(best_txt):
                    dc_w = float(max(1, default_crops[idx].shape[1]))
                    poly_w = float(max(1, bx1 - bx0))
                    best_page_xs = tuple(float(bx0) + (x / dc_w) * poly_w for x in best_xs)

                enh_info = horiz_enh_map.get(idx)
                if enh_info is not None:
                    c_pos, ex0, c_scale = enh_info
                    if c_pos < len(rec_res):
                        c_raw, c_sc, c_raw_xs, c_raw_cs = rec_res[c_pos]
                        c_txt, c_xs, c_cs = _strip_text_coords_confs(
                            c_raw, c_raw_xs, c_raw_cs, is_vertical=False
                        )
                        base_cjk = sum(_is_cjk(c) for c in best_txt)
                        cand_cjk = sum(_is_cjk(c) for c in c_txt)
                        if (cand_cjk > base_cjk and c_sc >= max(0.48, best_sc - 0.08)) or (
                            cand_cjk == base_cjk and cand_cjk >= 1 and c_sc > best_sc + 0.015
                        ):
                            best_txt, best_sc, best_cs = c_txt, c_sc, c_cs
                            best_page_xs = (
                                tuple(float(ex0) + (x / c_scale) for x in c_xs)
                                if c_xs and len(c_xs) == len(c_txt)
                                else None
                            )

            if best_txt and not _is_watermark_noise(best_txt) and math.isfinite(best_sc) and best_sc >= 0.36:
                detections.append(
                    Detection(
                        poly,
                        best_txt,
                        best_sc,
                        best_spans,
                        best_page_xs,
                        best_page_ys,
                        best_cs if len(best_cs) == len(best_txt) else None,
                    )
                )
        return detections

    def _detect(self, arr: np.ndarray, seam_split_y: int = 0) -> list[Detection]:
        ocr = self._get_ocr()
        h, w = arr.shape[:2]
        slices: list[tuple[int, np.ndarray]] = []
        # Aspect-preserving long-strip slicing (Saber image_rearrange principle)
        if seam_split_y <= 0 and h > 1750 and h > w * 1.62:
            tile_h = min(1360, max(960, int(round(w * 1.65))))
            overlap = 240
            step = max(480, tile_h - overlap)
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
            tile_ids: list[int] = []
            for tile_idx, (y_off, tile) in enumerate(slices):
                dets = self._detect_tile_locked(ocr, tile, seam_split_y=seam_split_y if y_off == 0 else 0)
                tile_ids.extend([tile_idx] * len(dets))
                if y_off == 0:
                    collected.extend(dets)
                else:
                    iy_off = int(round(y_off))
                    fy_off = float(y_off)
                    for d in dets:
                        shifted = tuple((px, py + fy_off) for px, py in d.polygon)
                        d_ori, d_tilt = _orientation_and_angle(d.polygon)
                        is_tilted = d_ori is not None and abs(d_tilt) >= TILT_DESKEW_THRESHOLD_DEG
                        shifted_spans = (
                            tuple((sa + iy_off, sb + iy_off) for sa, sb in d.char_spans)
                            if (not is_tilted) and d.char_spans is not None and d_ori == "vertical"
                            else d.char_spans
                        )
                        shifted_ys = (
                            tuple(py + fy_off for py in d.char_page_ys)
                            if (not is_tilted) and d.char_page_ys is not None
                            else d.char_page_ys
                        )
                        collected.append(
                            Detection(
                                shifted,
                                d.text,
                                d.score,
                                shifted_spans,
                                d.char_page_xs,
                                shifted_ys,
                                d.char_confs,
                            )
                        )
            return _dedupe_detections(collected, tile_ids) if len(slices) > 1 else collected

        if self._ocr_serial:
            with self._ocr_call_lock:
                return run_all()
        return run_all()

    def _halo_veto(self, crop: np.ndarray, mask: np.ndarray, text: str) -> bool:
        """Keep the original if only the supposed outline reads as the full phrase."""
        gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
        bright = (gray >= 208) & (np.ptp(crop.astype(np.int16), axis=2) <= 42)
        inputs = [cv2.cvtColor(np.pad(np.where(bits, 0, 255).astype(np.uint8), 4, constant_values=255),
                               cv2.COLOR_GRAY2BGR) for bits in (mask > 0, bright)]
        rec = getattr(self._ocr, "text_recognizer", None)
        if rec is None:
            return False  # Custom detection backends may not expose a recognizer.
        if self._ocr_serial:
            with self._ocr_call_lock:
                results = _recognize_with_ctc_positions(rec, inputs)
        else:
            results = _recognize_with_ctc_positions(rec, inputs)
        return (len(results) == 2 and results[1][0] == text and float(results[1][1]) >= 0.80
                and not any(_is_cjk(c) for c in results[0][0])
                and SequenceMatcher(None, text, results[0][0], autojunk=False).ratio() <= 0.65)

    def _translate(self, text: str) -> str:
        text = _normalise_ocr_text(text, full_cjk_vocab=self._full_cjk_vocab)
        if self._converter is None:
            return text
        return self._converter.convert(text)

    def process(self, source: bytes, *, seam_split_y: int = 0) -> tuple[bytes, PipelineStats]:
        """Decode, translate and encode one page (or a stitched webtoon seam strip)."""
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
        if seam_split_y > 0:
            detections = self._detect(arr, seam_split_y=seam_split_y)
        else:
            detections = self._detect(arr)
        stats.ocr_ms = (time.perf_counter() - ocr_start) * 1000
        stats.detections = len(detections)

        render_start = time.perf_counter()
        normal_max_thickness = max(82.0, min(width, height) * 0.125)
        title_max_thickness = max(164.0, min(width, height) * 0.30)
        ordered = sorted(detections, key=lambda d: min(point[1] for point in d.polygon))
        page_has_traditional = any(
            _normalise_ocr_text(d.text.strip(), full_cjk_vocab=self._full_cjk_vocab) != self._translate(d.text.strip())
            for d in ordered
            if d.text.strip()
        )
        base_min_score = max(self.ocr_score_threshold, 0.58 if self._full_cjk_vocab else 0.40)
        for detection in ordered:
            if seam_split_y > 0:
                pys = [pt[1] for pt in detection.polygon]
                if max(pys) < seam_split_y - 10.0 or min(pys) > seam_split_y + 10.0:
                    continue
            raw = detection.text.strip()
            if not raw or _is_watermark_noise(raw):
                continue
            if any(ch in raw for ch in ("\ufffd", "\x00")):
                continue
            cjk_count = sum(_is_cjk(ch) for ch in raw)
            min_score = max(base_min_score, 0.56) if cjk_count == 1 else base_min_score
            if cjk_count < 1 or len(raw) > 80 or detection.score < min_score:
                continue
            orientation, tilt_deg = _orientation_and_angle(detection.polygon)
            if orientation is None:
                continue
            p = np.asarray(detection.polygon, dtype=float)
            if orientation == "horizontal":
                line_thickness = (np.linalg.norm(p[3] - p[0]) + np.linalg.norm(p[2] - p[1])) / 2.0
                major_span = (np.linalg.norm(p[1] - p[0]) + np.linalg.norm(p[2] - p[3])) / 2.0
            else:
                line_thickness = (np.linalg.norm(p[1] - p[0]) + np.linalg.norm(p[2] - p[3])) / 2.0
                major_span = (np.linalg.norm(p[3] - p[0]) + np.linalg.norm(p[2] - p[1])) / 2.0
            if line_thickness < 10 or line_thickness > title_max_thickness:
                continue
            if line_thickness > normal_max_thickness:
                per_char = float(major_span) / float(max(1, len(raw)))
                if detection.score < 0.64 or not (line_thickness * 0.40 <= per_char <= line_thickness * 2.6):
                    continue
            source_text = _normalise_ocr_text(raw, full_cjk_vocab=self._full_cjk_vocab)
            target_text = self._translate(raw)
            if len(source_text) != len(target_text):
                continue
            stats.eligible_detections += 1
            same_len = len(source_text) == len(raw)
            # Only a seam result is pasted back over independently translated pages.
            # Measure the actual paint, not the entire OCR line (or codec noise).
            if seam_split_y > 0:
                seam_box = _poly_bounds(detection.polygon, width, height, pad=10)
                seam_before = image.crop(seam_box)
            if abs(tilt_deg) >= TILT_DESKEW_THRESHOLD_DEG:
                cand_cnt, edited, skipped = _redraw_changed_glyphs_tilted(
                    image,
                    arr,
                    detection.polygon,
                    tilt_deg,
                    source_text,
                    target_text,
                    orientation,
                    float(line_thickness),
                    self.font_family,
                    self._converter,
                    char_spans_rel=detection.char_spans if same_len else None,
                    char_rel_xs=detection.char_page_xs if same_len else None,
                    char_rel_ys=detection.char_page_ys if same_len else None,
                    char_confs=detection.char_confs if same_len else None,
                    page_has_traditional=page_has_traditional,
                    full_cjk_vocab=self._full_cjk_vocab,
                    serif_fonts=self.serif_font_family,
                    seam_strip=seam_split_y > 0,
                    halo_veto=self._halo_veto,
                )
            else:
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
                    char_spans=detection.char_spans if same_len else None,
                    char_page_xs=detection.char_page_xs if same_len else None,
                    char_page_ys=detection.char_page_ys if same_len else None,
                    char_confs=detection.char_confs if same_len else None,
                    page_has_traditional=page_has_traditional,
                    full_cjk_vocab=self._full_cjk_vocab,
                    serif_fonts=self.serif_font_family,
                    seam_strip=seam_split_y > 0,
                    halo_veto=self._halo_veto,
                )
            if edited > 0:
                page_has_traditional = True
                if seam_split_y > 0:
                    delta = ImageChops.difference(seam_before, image.crop(seam_box)).getbbox()
                    if delta:
                        x, y = seam_box[:2]
                        stats.seam_rects.append([x + delta[0], y + delta[1], x + delta[2], y + delta[3]])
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
    "resolve_serif_font_family",
]
