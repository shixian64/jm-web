"""HTTP API and bounded asynchronous job manager for the translation POC."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import stat
import tempfile
import threading
import time
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse

try:  # Works both as ``uvicorn service:app`` and as a package import in tests.
    from .pipeline import PIPELINE_VERSION, PipelineStats, TranslationPipeline
except ImportError:  # pragma: no cover - direct script/module execution path
    from pipeline import PIPELINE_VERSION, PipelineStats, TranslationPipeline

LOG = logging.getLogger("translation-service")


class ProbeAccessFilter(logging.Filter):
    """丢弃健康检查探针的访问日志。

    Compose 每 15 秒探测一次 /readyz，否则访问日志几乎全是探针行，
    真实翻译请求和错误会被挤出有限的 json-file 轮转窗口。
    """

    PROBE_PATHS = frozenset({"/healthz", "/readyz"})

    def filter(self, record: logging.LogRecord) -> bool:
        # uvicorn.access 的参数为 (client, method, path_with_query, http_version, status)。
        args = record.args
        if isinstance(args, tuple) and len(args) >= 3 and isinstance(args[2], str):
            return args[2].split("?", 1)[0] not in self.PROBE_PATHS
        return True


logging.getLogger("uvicorn.access").addFilter(ProbeAccessFilter())
KEY_RE = re.compile(r"^[0-9a-f]{64}$")
SAFE_META_RE = re.compile(r"^[\w.:-]{1,128}$", re.UNICODE)
RASTER_MIMES = frozenset(
    {
        "image/jpeg",
        "image/jpg",
        "image/png",
        "image/webp",
        "image/gif",
        "image/bmp",
        "image/tiff",
        "image/avif",
    }
)


class QueueFullError(RuntimeError):
    """Raised when the bounded service queue cannot accept another page."""


class SourceDigestMismatch(ValueError):
    """Caller-supplied digest does not match the uploaded bytes."""


class UploadAdmissionGate:
    """Bound both active uploads and requests waiting to start an upload."""

    def __init__(self, capacity: int, max_waiters: int, wait_seconds: float) -> None:
        self._semaphore = asyncio.Semaphore(max(1, capacity))
        self.max_waiters = max(0, max_waiters)
        self.wait_seconds = wait_seconds
        self.waiting = 0

    async def acquire(self) -> None:
        if not self._semaphore.locked():
            # Semaphore.acquire() has no suspension on this fast path, so the
            # availability test and acquisition are atomic in this event loop.
            await self._semaphore.acquire()
            return
        if self.wait_seconds <= 0 or self.waiting >= self.max_waiters:
            raise QueueFullError("upload queue is full")
        self.waiting += 1
        try:
            await asyncio.wait_for(self._semaphore.acquire(), timeout=self.wait_seconds)
        except asyncio.TimeoutError as exc:
            raise QueueFullError("upload queue wait timed out") from exc
        finally:
            self.waiting -= 1

    def release(self) -> None:
        self._semaphore.release()


@dataclass(frozen=True)
class ServiceConfig:
    cache_dir: Path
    workers: int = 2
    max_inflight: int = 8
    max_upload_bytes: int = 25 * 1024 * 1024
    max_pixels: int = 20_000_000
    inline_wait_ms: int = 1800
    job_ttl_seconds: int = 3600
    result_max_age_seconds: int = 86400
    max_cache_bytes: int = 2 * 1024 * 1024 * 1024
    service_token: str = ""
    # 连接级准入在上传之前：max_inflight 只统计已提交任务，无法阻止大量
    # 并发慢速上传占满内存；上传闸门先于读取请求体获取。
    max_upload_connections: int = 8
    max_upload_waiters: int = 16
    upload_wait_seconds: float = 5.0
    upload_timeout_seconds: float = 60.0

    @classmethod
    def from_env(cls, cache_dir: str | Path | None = None) -> ServiceConfig:
        def integer(name: str, default: int, minimum: int, maximum: int) -> int:
            try:
                value = int(os.getenv(name, str(default)))
            except (TypeError, ValueError):
                value = default
            return max(minimum, min(maximum, value))

        def number(name: str, default: float, minimum: float, maximum: float) -> float:
            try:
                value = float(os.getenv(name, str(default)))
            except (TypeError, ValueError):
                value = default
            return max(minimum, min(maximum, value))

        root = Path(cache_dir or os.getenv("TRANSLATION_CACHE_DIR", "./cache")).expanduser()
        workers = integer("TRANSLATION_WORKERS", 2, 1, 8)
        # max_inflight includes running and executor-queued jobs.  It is a
        # hard admission limit; ThreadPoolExecutor itself has an unbounded
        # internal queue, so we must enforce this before submit().
        max_inflight = integer("TRANSLATION_MAX_INFLIGHT", workers + 6, workers, 64)
        return cls(
            cache_dir=root,
            workers=workers,
            max_inflight=max_inflight,
            max_upload_bytes=integer("TRANSLATION_MAX_UPLOAD_BYTES", 25 * 1024 * 1024, 64 * 1024, 100 * 1024 * 1024),
            max_pixels=integer("TRANSLATION_MAX_PIXELS", 20_000_000, 100_000, 100_000_000),
            inline_wait_ms=integer("TRANSLATION_INLINE_WAIT_MS", 1800, 0, 5000),
            job_ttl_seconds=integer("TRANSLATION_JOB_TTL_SECONDS", 3600, 60, 7 * 24 * 3600),
            result_max_age_seconds=integer("TRANSLATION_RESULT_MAX_AGE_SECONDS", 86400, 60, 30 * 24 * 3600),
            max_cache_bytes=integer("TRANSLATION_MAX_CACHE_BYTES", 2 * 1024 * 1024 * 1024, 1024 * 1024, 100 * 1024 * 1024 * 1024),
            service_token=os.getenv("TRANSLATION_SERVICE_TOKEN", "").strip(),
            max_upload_connections=integer("TRANSLATION_MAX_UPLOAD_CONNECTIONS", 8, 1, 64),
            max_upload_waiters=integer("TRANSLATION_MAX_UPLOAD_WAITERS", 16, 0, 128),
            upload_wait_seconds=number("TRANSLATION_UPLOAD_WAIT_SECONDS", 5.0, 0.0, 60.0),
            upload_timeout_seconds=number("TRANSLATION_UPLOAD_TIMEOUT_SECONDS", 60.0, 1.0, 300.0),
        )


@dataclass
class JobRecord:
    job_id: str
    cache_key: str
    source_sha256: str
    metadata: dict[str, str]
    source: bytes
    status: str = "queued"
    created_at: float = 0.0
    updated_at: float = 0.0
    stats: dict[str, Any] | None = None
    error: str | None = None
    future: Future[Any] | None = None
    waiters: int = 0


class TranslationJobManager:
    """Deduplicating, bounded, in-process job manager.

    The POC deliberately keeps the queue in one process.  It is enough for a
    single translation worker and makes the first deployment easy to operate.
    Redis/Celery can replace this class later while preserving the HTTP shape.
    """

    def __init__(self, config: ServiceConfig, pipeline: TranslationPipeline | Any | None = None) -> None:
        self.config = config
        self.config.cache_dir.mkdir(parents=True, exist_ok=True)
        self.results_dir = self.config.cache_dir / "results"
        self.manifests_dir = self.config.cache_dir / "manifests"
        self.results_dir.mkdir(parents=True, exist_ok=True)
        self.manifests_dir.mkdir(parents=True, exist_ok=True)
        self.pipeline = pipeline or TranslationPipeline(max_pixels=config.max_pixels)
        self.executor = ThreadPoolExecutor(max_workers=config.workers, thread_name_prefix="translation")
        self._lock = threading.RLock()
        self._prune_lock = threading.Lock()
        self._jobs: dict[str, JobRecord] = {}
        self._inflight: dict[str, JobRecord] = {}
        self._cache_writes = 0
        self._closed = False
        self._warmup_error: str | None = None
        try:
            self.prune_disk_cache()
        except Exception:
            LOG.warning("initial translation cache prune failed", exc_info=True)

    @property
    def pipeline_version(self) -> str:
        return str(getattr(self.pipeline, "version", PIPELINE_VERSION))

    def result_path(self, cache_key: str) -> Path:
        if not KEY_RE.fullmatch(cache_key):
            raise ValueError("invalid cache key")
        return self.results_dir / f"{cache_key}.webp"

    def manifest_path(self, cache_key: str) -> Path:
        if not KEY_RE.fullmatch(cache_key):
            raise ValueError("invalid cache key")
        return self.manifests_dir / f"{cache_key}.json"

    def _cache_key_for_sha(self, source_sha: str, target_lang: str, seam_split_y: int = 0) -> str:
        identity: dict[str, Any] = {
            "sourceSha256": source_sha,
            "targetLang": target_lang,
            "pipelineVersion": self.pipeline_version,
        }
        if seam_split_y > 0:
            identity["seamSplitY"] = int(seam_split_y)
        encoded = json.dumps(identity, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()

    def lookup(self, source_sha: str, metadata: dict[str, str]) -> dict[str, Any] | None:
        """Probe disk cache or active in-flight job by source SHA-256 without uploading image bytes."""
        normalized_sha = str(source_sha or "").strip().lower()
        if not KEY_RE.fullmatch(normalized_sha):
            return None
        target_lang = metadata.get("targetLang", "zh-CN")
        seam_split_y = int(metadata.get("seamSplitY") or "0")
        cache_key = self._cache_key_for_sha(normalized_sha, target_lang, seam_split_y)
        with self._lock:
            cached = self._read_cached(cache_key, normalized_sha, metadata)
            if cached is not None:
                return cached
            existing = self._inflight.get(cache_key)
            if existing is not None:
                return self.snapshot(existing)
        return None

    def cached_result_info(self, cache_key: str) -> tuple[dict[str, Any], os.stat_result] | None:
        """Validate the manifest/result pair without loading the WebP on a cache probe."""
        try:
            result_stat = self.result_path(cache_key).stat()
            if not stat.S_ISREG(result_stat.st_mode) or result_stat.st_size <= 0:
                return None
            manifest = json.loads(self.manifest_path(cache_key).read_text(encoding="utf-8"))
            if not isinstance(manifest, dict) or manifest.get("status") != "ready" or manifest.get("cacheKey") != cache_key:
                return None
            expected = manifest.get("outputBytes")
            if "outputBytes" not in manifest:
                # Manifests predating outputBytes record the encoder size in PipelineStats.
                stats = manifest.get("stats")
                expected = stats.get("output_bytes") if isinstance(stats, dict) else None
            if type(expected) is not int or expected != result_stat.st_size:
                return None
            return manifest, result_stat
        except (OSError, ValueError, TypeError):
            return None

    def _read_cached(self, cache_key: str, source_sha: str, metadata: dict[str, str]) -> dict[str, Any] | None:
        entry = self.cached_result_info(cache_key)
        if entry is None:
            return None
        manifest, _ = entry
        if manifest.get("sourceSha256") != source_sha or manifest.get("pipelineVersion") != self.pipeline_version:
            return None
        stats = manifest.get("stats") if isinstance(manifest.get("stats"), dict) else None
        return {
            "status": "ready",
            "cacheKey": cache_key,
            "sourceSha256": source_sha,
            "imageUrl": f"/v1/results/{cache_key}.webp",
            "cacheHit": True,
            "stats": stats,
            "metadata": metadata,
        }

    def submit(self, source: bytes, metadata: dict[str, str]) -> dict[str, Any]:
        target_lang = metadata.get("targetLang", "zh-CN")
        seam_split_y = int(metadata.get("seamSplitY") or "0")
        source_sha = hashlib.sha256(source).hexdigest()
        supplied_sha = metadata.get("sourceSha256")
        if supplied_sha and supplied_sha != source_sha:
            raise SourceDigestMismatch
        cache_key = self._cache_key_for_sha(source_sha, target_lang, seam_split_y)
        with self._lock:
            cached = self._read_cached(cache_key, source_sha, metadata)
            if cached is not None:
                return cached
            existing = self._inflight.get(cache_key)
            if existing is not None:
                return self.snapshot(existing)
            if self._closed or len(self._inflight) >= self.config.max_inflight:
                raise QueueFullError("translation queue is full")
            now = time.time()
            job = JobRecord(
                job_id=uuid.uuid4().hex,
                cache_key=cache_key,
                source_sha256=source_sha,
                metadata=dict(metadata),
                source=source,
                created_at=now,
                updated_at=now,
            )
            self._jobs[job.job_id] = job
            self._inflight[cache_key] = job
            try:
                job.future = self.executor.submit(self._run, job)
            except Exception:
                self._jobs.pop(job.job_id, None)
                self._inflight.pop(cache_key, None)
                raise
            self._prune_jobs_locked()
            return self.snapshot(job)

    def _run(self, job: JobRecord) -> None:
        with self._lock:
            if self._closed:
                job.status = "error"
                job.error = "service_shutting_down"
                job.updated_at = time.time()
                job.source = b""
                self._inflight.pop(job.cache_key, None)
                return
            job.status = "processing"
            job.updated_at = time.time()
        try:
            seam_split_y = int(job.metadata.get("seamSplitY") or "0")
            if seam_split_y > 0:
                output, stats = self.pipeline.process(job.source, seam_split_y=seam_split_y)
            else:
                output, stats = self.pipeline.process(job.source)
            self._write_cache(job, output, stats)
            stats_dict = stats.as_dict() if isinstance(stats, PipelineStats) else dict(stats or {})
            with self._lock:
                job.stats = stats_dict
                job.status = "ready"
                job.updated_at = time.time()
                job.source = b""  # release the queued upload as soon as it is cached
        except Exception:  # never expose traceback or source bytes to clients
            LOG.exception("translation job failed id=%s key=%s", job.job_id, job.cache_key)
            with self._lock:
                job.status = "error"
                job.error = "translation_failed"
                job.updated_at = time.time()
                job.source = b""
        finally:
            with self._lock:
                self._inflight.pop(job.cache_key, None)

    def _write_cache(self, job: JobRecord, output: bytes, stats: PipelineStats | dict[str, Any]) -> None:
        output_path = self.result_path(job.cache_key)
        manifest_path = self.manifest_path(job.cache_key)
        stats_dict = stats.as_dict() if isinstance(stats, PipelineStats) else dict(stats or {})
        manifest = {
            "status": "ready",
            "cacheKey": job.cache_key,
            "sourceSha256": job.source_sha256,
            "pipelineVersion": self.pipeline_version,
            "targetLang": job.metadata.get("targetLang", "zh-CN"),
            "metadata": job.metadata,
            "stats": stats_dict,
            "outputBytes": len(output),
            "completedAt": time.time(),
        }
        # os.replace is atomic on the same filesystem.  Separate temporary
        # names prevent a client from ever seeing a partial WebP or JSON file.
        output_tmp: str | None = None
        manifest_tmp: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb", prefix=f".{job.cache_key}.", suffix=".tmp", dir=self.results_dir, delete=False
            ) as handle:
                output_tmp = handle.name
                handle.write(output)
                handle.flush()
                os.fsync(handle.fileno())
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", prefix=f".{job.cache_key}.", suffix=".tmp", dir=self.manifests_dir, delete=False
            ) as handle:
                manifest_tmp = handle.name
                json.dump(manifest, handle, ensure_ascii=False, separators=(",", ":"))
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(output_tmp, output_path)
            output_tmp = None
            os.replace(manifest_tmp, manifest_path)
            manifest_tmp = None
            with self._lock:
                self._cache_writes += 1
                writes = self._cache_writes
            if writes == 1 or writes % 16 == 0 or len(output) >= max(1, self.config.max_cache_bytes // 8):
                self.prune_disk_cache()
        finally:
            for temporary in (output_tmp, manifest_tmp):
                if temporary:
                    try:
                        os.unlink(temporary)
                    except OSError:
                        pass

    def prune_disk_cache(self, now: float | None = None) -> int:
        current_time = time.time() if now is None else float(now)
        max_age = self.config.result_max_age_seconds
        max_bytes = self.config.max_cache_bytes
        evicted = 0
        with self._prune_lock:
            with self._lock:
                protected = set(self._inflight)
            results_meta: dict[str, tuple[Path, int, float]] = {}
            manifests_meta: dict[str, tuple[Path, int, float]] = {}
            for directory, suffix, bucket in (
                (self.results_dir, ".webp", results_meta),
                (self.manifests_dir, ".json", manifests_meta),
            ):
                try:
                    iterator = list(directory.iterdir())
                except OSError:
                    continue
                for entry in iterator:
                    name = entry.name
                    try:
                        st = entry.stat()
                    except OSError:
                        continue
                    if name.endswith(".tmp"):
                        if current_time - st.st_mtime > 600:
                            try:
                                entry.unlink()
                            except OSError:
                                pass
                        continue
                    if name.endswith(suffix):
                        key = name[: -len(suffix)]
                        if KEY_RE.fullmatch(key):
                            bucket[key] = (entry, st.st_size, st.st_mtime)
            all_keys = set(results_meta) | set(manifests_meta)
            live_entries: list[tuple[float, str, Path, Path, int]] = []
            total_bytes = 0
            for key in all_keys:
                res_item = results_meta.get(key)
                man_item = manifests_meta.get(key)
                if res_item is None or man_item is None:
                    orphan = res_item or man_item
                    if orphan is not None and key not in protected and current_time - orphan[2] > 60:
                        try:
                            orphan[0].unlink()
                            evicted += 1
                        except OSError:
                            pass
                    continue
                mtime = max(res_item[2], man_item[2])
                pair_bytes = res_item[1] + man_item[1]
                if key not in protected and max_age > 0 and current_time - mtime > max_age:
                    for path in (man_item[0], res_item[0]):
                        try:
                            path.unlink()
                        except OSError:
                            pass
                    evicted += 1
                    continue
                total_bytes += pair_bytes
                live_entries.append((mtime, key, res_item[0], man_item[0], pair_bytes))
            if max_bytes > 0 and total_bytes > max_bytes:
                live_entries.sort(key=lambda item: item[0])
                for _mtime, key, res_path, man_path, pair_bytes in live_entries:
                    if total_bytes <= max_bytes:
                        break
                    if key in protected:
                        continue
                    for path in (man_path, res_path):
                        try:
                            path.unlink()
                        except OSError:
                            pass
                    total_bytes = max(0, total_bytes - pair_bytes)
                    evicted += 1
        return evicted

    def register_waiter(self, job_id: str) -> Future[Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None or job.future is None:
                return None
            job.waiters += 1
            return job.future

    def unregister_waiter(self, job_id: str, *, cancelled: bool = False) -> bool:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return False
            job.waiters = max(0, job.waiters - 1)
            if (
                cancelled
                and job.waiters == 0
                and job.status == "queued"
                and job.future is not None
                and job.future.cancel()
            ):
                job.status = "error"
                job.error = "cancelled"
                job.updated_at = time.time()
                job.source = b""
                self._inflight.pop(job.cache_key, None)
                self._jobs.pop(job_id, None)
                return True
            return False

    def snapshot(self, job: JobRecord) -> dict[str, Any]:
        with self._lock:
            result: dict[str, Any] = {
                "status": job.status,
                "jobId": job.job_id,
                "cacheKey": job.cache_key,
                "sourceSha256": job.source_sha256,
                "metadata": dict(job.metadata),
                "createdAt": job.created_at,
                "updatedAt": job.updated_at,
            }
            if job.status == "ready":
                result["imageUrl"] = f"/v1/results/{job.cache_key}.webp"
                result["cacheHit"] = False
                if job.stats is not None:
                    result["stats"] = job.stats
            elif job.status in {"queued", "processing"}:
                result["pollAfterMs"] = 250
            elif job.status == "error":
                result["error"] = job.error or "translation_failed"
            return result

    def get(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            return self.snapshot(job)

    def health(self) -> dict[str, Any]:
        with self._lock:
            queued = sum(1 for job in self._inflight.values() if job.status == "queued")
            processing = sum(1 for job in self._inflight.values() if job.status == "processing")
            return {
                "ok": not self._closed,
                "ready": not self._closed and self._warmup_error is None,
                "pipelineVersion": self.pipeline_version,
                "workers": self.config.workers,
                "inflight": len(self._inflight),
                "queued": queued,
                "processing": processing,
                "capacity": self.config.max_inflight,
                "ocrLoaded": bool(getattr(self.pipeline, "_ocr", None)),
                "warmupError": self._warmup_error,
            }

    def warmup(self) -> None:
        """Load the OCR model once during service startup when supported."""
        loader = getattr(self.pipeline, "_get_ocr", None)
        if callable(loader):
            try:
                loader()
                with self._lock:
                    self._warmup_error = None
            except Exception as exc:
                with self._lock:
                    self._warmup_error = type(exc).__name__
                raise

    def _prune_jobs_locked(self) -> None:
        now = time.time()
        ttl = self.config.job_ttl_seconds
        expired = [
            key
            for key, job in self._jobs.items()
            if job.cache_key not in self._inflight
            and now - job.updated_at > ttl
        ]
        for key in expired:
            self._jobs.pop(key, None)
        # Keep memory bounded even if a busy process completes many unique
        # pages inside the TTL window.
        if len(self._jobs) > 4096:
            completed = [job for job in self._jobs.values() if job.cache_key not in self._inflight]
            completed.sort(key=lambda item: item.updated_at)
            for job in completed[: max(0, len(self._jobs) - 4096)]:
                self._jobs.pop(job.job_id, None)

    def shutdown(self) -> None:
        with self._lock:
            self._closed = True
        self.executor.shutdown(wait=True, cancel_futures=False)


def _authorised(request: Request, token: str) -> bool:
    if not token:
        return True
    supplied = request.headers.get("authorization", "")
    if supplied.lower().startswith("bearer "):
        supplied = supplied[7:].strip()
    else:
        supplied = request.headers.get("x-translation-token", "")
    # HTTP header bytes may decode to non-ASCII; compare_digest(str, str)
    # raises TypeError for those inputs instead of denying authentication.
    return bool(supplied) and hmac.compare_digest(supplied.encode("utf-8"), token.encode("utf-8"))


async def _read_limited(request: Request, limit: int, timeout_seconds: float | None = None) -> bytes:
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            length = int(content_length)
            if length < 0:
                raise ValueError
            if length > limit:
                raise HTTPException(status_code=413, detail="图片文件超过大小限制")
        except ValueError:
            raise HTTPException(status_code=400, detail="Content-Length 无效")

    async def read_all() -> bytes:
        chunks: list[bytes] = []
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > limit:
                raise HTTPException(status_code=413, detail="图片文件超过大小限制")
            chunks.append(chunk)
        if total == 0:
            raise HTTPException(status_code=400, detail="请求体为空")
        return b"".join(chunks)

    if timeout_seconds is None:
        return await read_all()
    # 期限必须覆盖整个读取过程：客户端停传（不再发任何块）时逐块检查永远
    # 不会触发，wait_for 会取消读取任务并归还上传闸门，连接不会无限占用。
    try:
        return await asyncio.wait_for(read_all(), timeout=timeout_seconds)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=408, detail="上传超时")


def _metadata(request: Request) -> dict[str, str]:
    query = request.query_params

    def value(name: str, header: str | None = None) -> str:
        raw = query.get(name)
        if raw is None and header:
            raw = request.headers.get(header)
        return str(raw or "").strip()

    target_lang = value("targetLang", "x-target-language") or "zh-CN"
    if target_lang != "zh-CN":
        raise HTTPException(status_code=400, detail="当前快速服务仅支持 targetLang=zh-CN")
    metadata = {
        "targetLang": target_lang,
        "aid": value("aid", "x-aid"),
        "photoId": value("photoId", "x-photo-id"),
        "pageIndex": value("pageIndex", "x-page-index"),
        "pipeline": value("pipeline", "x-pipeline") or "fast",
    }
    for key in ("aid", "photoId", "pageIndex", "pipeline"):
        if metadata[key] and not SAFE_META_RE.fullmatch(metadata[key]):
            raise HTTPException(status_code=400, detail=f"{key} 参数格式无效")
    if metadata["pipeline"] != "fast":
        raise HTTPException(status_code=400, detail="当前仅支持 pipeline=fast")
    expected_sha = value("sourceSha256", "x-source-sha256")
    if expected_sha:
        if not re.fullmatch(r"[0-9a-fA-F]{64}", expected_sha):
            raise HTTPException(status_code=400, detail="sourceSha256 参数格式无效")
        metadata["sourceSha256"] = expected_sha.lower()
    seam_raw = value("seamSplitY", "x-seam-split-y")
    if seam_raw:
        try:
            seam_val = int(seam_raw)
        except ValueError:
            raise HTTPException(status_code=400, detail="seamSplitY 参数格式无效")
        if seam_val < 16 or seam_val > 1024:
            raise HTTPException(status_code=400, detail="seamSplitY 超出允许范围")
        metadata["seamSplitY"] = str(seam_val)
    return metadata


def create_app(
    *, config: ServiceConfig | None = None, manager: TranslationJobManager | None = None
) -> FastAPI:
    service_config = config or (manager.config if manager is not None else ServiceConfig.from_env())
    service_manager = manager or TranslationJobManager(service_config)

    # 空 token 契约：默认部署（未配置令牌）禁用全部翻译能力并明确提示，
    # 不再默认放行；TRANSLATION_REQUIRE_TOKEN=1 时进一步拒绝启动，供严格
    # 部署模式选用。两种模式都不生成或猜测令牌。
    token_disabled = not service_config.service_token
    strict_token = os.getenv("TRANSLATION_REQUIRE_TOKEN", "0").lower() in {"1", "true", "yes"}
    # 上传阶段准入：先于读取请求体的有界闸门（等待有期限，超时返回 busy）。
    upload_gate = UploadAdmissionGate(
        service_config.max_upload_connections, service_config.max_upload_waiters, service_config.upload_wait_seconds
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        if strict_token and token_disabled:
            raise RuntimeError(
                "TRANSLATION_REQUIRE_TOKEN=1 但 TRANSLATION_SERVICE_TOKEN 为空；拒绝启动。"
                "请配置令牌，或去掉 TRANSLATION_REQUIRE_TOKEN 以空令牌禁用翻译能力。"
            )
        # 空令牌 = 翻译能力整体禁用：跳过 OCR warmup。否则禁用状态下的一次
        # warmup 失败会让 /readyz 长期返回 503、容器显示 unhealthy，
        # 与“空 token 禁用翻译、不影响整站”的契约冲突。
        if not token_disabled and os.getenv("TRANSLATION_WARMUP", "1").lower() not in {"0", "false", "no"}:
            try:
                await asyncio.to_thread(service_manager.warmup)
            except Exception:
                # Keep /healthz (liveness) available even if an optional OCR
                # model is unavailable; /readyz reports the failure so
                # orchestrators can hold traffic back.
                LOG.exception("OCR warmup failed")
        yield
        service_manager.shutdown()

    app = FastAPI(title="JM Translation Service", version=PIPELINE_VERSION, lifespan=lifespan)
    app.state.translation_manager = service_manager
    app.state.translation_upload_gate = upload_gate

    def guard(request: Request) -> None:
        if token_disabled:
            # 能力禁用与认证失败必须可区分：禁用是部署选择，不是凭据错误。
            raise HTTPException(status_code=503, detail="翻译服务未配置访问令牌，能力已禁用")
        if not _authorised(request, service_config.service_token):
            raise HTTPException(status_code=401, detail="未授权")

    def ensure_ready() -> None:
        with service_manager._lock:  # noqa: SLF001 - small read of own manager state
            warmup_error = service_manager._warmup_error
        if warmup_error is not None:
            raise HTTPException(status_code=503, detail="翻译服务未就绪（OCR 初始化失败）")

    @app.get("/healthz")
    async def healthz() -> dict[str, Any]:
        info = service_manager.health()
        info["auth"] = "disabled" if token_disabled else "token"
        return info

    @app.get("/readyz")
    async def readyz() -> JSONResponse:
        info = service_manager.health()
        ready = bool(info["ready"])
        return JSONResponse(
            status_code=200 if ready else 503,
            content={"ready": ready, "reason": info["warmupError"] or ""},
        )

    @app.post("/v1/translate/page")
    async def translate_page(request: Request) -> JSONResponse:
        guard(request)
        ensure_ready()
        content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if not (content_type in RASTER_MIMES or content_type == "application/octet-stream"):
            raise HTTPException(status_code=415, detail="请以 image/* 二进制上传图片")
        metadata = _metadata(request)
        try:
            await upload_gate.acquire()
        except QueueFullError:
            return JSONResponse(
                status_code=429,
                content={"status": "busy", "error": "upload_queue_full", "retryAfterMs": 1000},
                headers={"Retry-After": "1"},
            )
        try:
            source = await _read_limited(request, service_config.max_upload_bytes, service_config.upload_timeout_seconds)
        finally:
            upload_gate.release()
        wait_ms_raw = request.query_params.get("waitMs")
        try:
            wait_ms = service_config.inline_wait_ms if wait_ms_raw is None else max(0, min(5000, int(wait_ms_raw)))
        except ValueError:
            raise HTTPException(status_code=400, detail="waitMs 参数无效")
        try:
            submission = service_manager.submit(source, metadata)
        except SourceDigestMismatch:
            raise HTTPException(status_code=400, detail="sourceSha256 与请求体不一致")
        except QueueFullError:
            return JSONResponse(
                status_code=429,
                content={"status": "busy", "error": "translation_queue_full", "retryAfterMs": 2000},
                headers={"Retry-After": "2"},
            )
        # The job manager owns the accepted source now (or reused an existing
        # job).  Duplicate inline waiters must not each retain a full upload.
        source = b""
        job_id = submission.get("jobId")
        if job_id and submission.get("status") in {"queued", "processing"} and wait_ms:
            fut = service_manager.register_waiter(job_id)
            if fut is not None:
                cancelled = False
                try:
                    await asyncio.wait_for(asyncio.shield(asyncio.wrap_future(fut)), timeout=wait_ms / 1000)
                except asyncio.TimeoutError:
                    pass
                except asyncio.CancelledError:
                    cancelled = True
                    raise
                except Exception:
                    pass
                finally:
                    service_manager.unregister_waiter(job_id, cancelled=cancelled)
                current = service_manager.get(job_id)
                if current is not None:
                    submission = current
            else:
                deadline = time.monotonic() + wait_ms / 1000
                while time.monotonic() < deadline:
                    await asyncio.sleep(0.05)
                    current = service_manager.get(job_id)
                    if current is None:
                        break
                    submission = current
                    if current.get("status") in {"ready", "error"}:
                        break
        if submission.get("status") == "ready":
            status_code = 200
        elif submission.get("status") == "error":
            status_code = 502
        else:
            status_code = 202
        headers = {"Retry-After": "1"} if status_code == 202 else {}
        return JSONResponse(status_code=status_code, content=submission, headers=headers)

    @app.get("/v1/cache/{source_sha}")
    async def get_cache(source_sha: str, request: Request) -> JSONResponse:
        guard(request)
        ensure_ready()
        clean_sha = str(source_sha or "").strip().lower()
        if not KEY_RE.fullmatch(clean_sha):
            raise HTTPException(status_code=400, detail="sourceSha256 参数格式无效")
        metadata = _metadata(request)
        found = service_manager.lookup(clean_sha, metadata)
        if found is None:
            return JSONResponse(status_code=404, content={"status": "miss"})
        if found.get("status") == "ready":
            return JSONResponse(status_code=200, content=found)
        if found.get("status") == "error":
            return JSONResponse(status_code=502, content=found)
        return JSONResponse(status_code=202, content=found, headers={"Retry-After": "1"})

    @app.get("/v1/jobs/{job_id}")
    async def get_job(job_id: str, request: Request) -> dict[str, Any]:
        guard(request)
        if not re.fullmatch(r"[0-9a-f]{32}", job_id):
            raise HTTPException(status_code=404, detail="任务不存在")
        snapshot = service_manager.get(job_id)
        if snapshot is None:
            raise HTTPException(status_code=404, detail="任务不存在")
        return snapshot

    @app.get("/v1/results/{cache_key}.webp")
    async def get_result(cache_key: str, request: Request) -> FileResponse:
        guard(request)
        if not KEY_RE.fullmatch(cache_key):
            raise HTTPException(status_code=404, detail="结果不存在")
        entry = service_manager.cached_result_info(cache_key)
        if entry is None:
            raise HTTPException(status_code=404, detail="结果不存在", headers={"Cache-Control": "no-store"})
        return FileResponse(
            service_manager.result_path(cache_key),
            stat_result=entry[1],
            media_type="image/webp",
            headers={
                "Cache-Control": f"private, max-age={service_config.result_max_age_seconds}, immutable",
                "ETag": f'"{cache_key}"',
                "X-Translation-Pipeline": service_manager.pipeline_version,
            },
        )

    return app


app = create_app()


__all__ = ["ServiceConfig", "TranslationJobManager", "app", "create_app"]
