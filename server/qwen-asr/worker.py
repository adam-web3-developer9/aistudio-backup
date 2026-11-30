"""One-node Qwen3-ASR worker. Hailuo owns externally visible jobs."""

import asyncio
import hashlib
import hmac
import json
import logging
import os
import sqlite3
import tempfile
import time
from contextlib import asynccontextmanager, closing, suppress
from pathlib import Path
from typing import Annotated, Literal

from fastapi import FastAPI, Header, HTTPException, Path as RoutePath, Request
from pydantic import BaseModel, Field, StringConstraints

MODEL_NAME = "Qwen/Qwen3-ASR-0.6B"
MODEL_PATH = "/opt/qwen-asr/model"
MODEL_REVISION = "5eb144179a02acc5e5ba31e748d22b0cf3e303b0"
ALIGNER_MODEL_NAME = "Qwen/Qwen3-ForcedAligner-0.6B"
ALIGNER_MODEL_PATH = "/opt/qwen-asr/forced-aligner"
ALIGNER_MODEL_REVISION = "c7cbfc2048c462b0d63a45797104fc9db3ad62b7"
STATE_DIR = "/home/waas/qwen-asr"
MAX_AUDIO_BYTES = 32 * 1024 * 1024
MAX_INPUTS = 128
ID_PATTERN = r"^[a-zA-Z0-9_-]{1,128}$"
Id = Annotated[str, StringConstraints(pattern=ID_PATTERN)]
UrlId = Annotated[str, RoutePath(pattern=ID_PATTERN)]
Auth = Annotated[str | None, Header()]
LOG = logging.getLogger(__name__)


class Input(BaseModel):
    id: Id
    sha256: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]
    size: int = Field(ge=1, le=MAX_AUDIO_BYTES)
    durationMs: int = Field(gt=0)


class CreateJob(BaseModel):
    id: Id
    inputs: list[Input] = Field(min_length=1, max_length=MAX_INPUTS)
    language: Literal["Chinese", "Auto"] = "Chinese"


def fail(status, code, message):
    raise HTTPException(status, {"code": code, "message": message})


def stamp():
    return time.time_ns() // 1_000_000


class Jobs:
    def __init__(self, root):
        self.root = root
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.db = sqlite3.connect(root / "jobs.sqlite3")
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS jobs ("
            "id TEXT PRIMARY KEY, request TEXT NOT NULL, reply TEXT NOT NULL)"
        )
        self.db.commit()

    def read(self, job_id):
        row = self.db.execute(
            "SELECT request, reply FROM jobs WHERE id = ?", (job_id,)
        ).fetchone()
        if row is None:
            fail(404, "ASR_JOB_NOT_FOUND", "语音识别任务不存在")
        return CreateJob.model_validate_json(row[0]), json.loads(row[1])

    def create(self, job):
        reply = {"id": job.id, "status": "awaiting_upload"}
        spec = job.model_dump_json()
        with self.db:
            self.db.execute(
                "INSERT OR IGNORE INTO jobs VALUES (?, ?, ?)",
                (job.id, spec, json.dumps(reply)),
            )
        saved, reply = self.read(job.id)
        if saved != job:
            fail(409, "ASR_JOB_CONFLICT", "同一任务号已有不同的语音清单")
        return reply

    def save(self, reply):
        with self.db:
            self.db.execute(
                "UPDATE jobs SET reply = ? WHERE id = ?",
                (json.dumps(reply, ensure_ascii=False), reply["id"]),
            )

    def pending(self):
        for (job_id, raw) in self.db.execute("SELECT id, reply FROM jobs").fetchall():
            reply = json.loads(raw)
            if reply["status"] in ("queued", "running"):
                self.save({**reply, "status": "queued"})
                yield job_id

    def audio(self, job_id, input_id):
        return self.root / "audio" / job_id / (input_id + ".audio")

    def discard_audio(self, job):
        directory = self.root / "audio" / job.id
        for spec in job.inputs:
            try:
                self.audio(job.id, spec.id).unlink(missing_ok=True)
            except OSError:
                LOG.warning("Unable to delete completed ASR audio for job %s", job.id)
        with suppress(OSError):
            directory.rmdir()


def audio_duration(path):
    import soundfile

    audio = soundfile.info(path)
    if audio.format not in ("WAV", "WAVEX", "FLAC") or audio.frames <= 0:
        raise ValueError("Expected nonempty WAV or FLAC")
    return (1000 * audio.frames + audio.samplerate // 2) // audio.samplerate


def normalize_timestamps(items, duration_ms=None, tick_ms=80):
    if not items:
        return []
    stamps = []
    texts = []
    for item in items:
        text = str(getattr(item, "text", "") or "")
        if not text:
            continue
        start = max(0.0, float(getattr(item, "start_time", 0.0)) * 1000.0)
        end = max(start, float(getattr(item, "end_time", start / 1000.0)) * 1000.0)
        texts.append(text)
        stamps.append([start, end])
    # Several characters may share the same 80 ms prediction bin. Split only
    # the touching bin of a measured neighbor, never the pause between words.
    index = 0
    while index < len(stamps):
        start, end = stamps[index]
        if end != start:
            index += 1
            continue
        stop = index + 1
        while stop < len(stamps) and stamps[stop] == [start, start]:
            stop += 1
        count = stop - index
        if stop < len(stamps) and stamps[stop][0] == start and stamps[stop][1] > start:
            width = min(tick_ms, stamps[stop][1] - start) / (count + 1)
            stamps[stop][0] += count * width
        elif index and stamps[index - 1][1] == start and stamps[index - 1][0] < start:
            width = min(tick_ms, start - stamps[index - 1][0]) / (count + 1)
            start -= count * width
            stamps[index - 1][1] = start
        else:
            index = stop
            continue
        for offset in range(count):
            stamps[index + offset] = [start + offset * width, start + (offset + 1) * width]
        index = stop
    limit = float(duration_ms) if duration_ms is not None and duration_ms > 0 else None
    words = []
    for text, (start, end) in zip(texts, stamps):
        s_ms = max(0, int(round(start)))
        e_ms = max(s_ms, int(round(end)))
        if limit is not None:
            s_ms = min(s_ms, int(limit))
            e_ms = min(max(s_ms, e_ms), int(limit))
        words.append({"text": text, "startMs": s_ms, "endMs": e_ms})
    return words


def load_model():
    import torch
    from qwen_asr import Qwen3ASRModel

    if not torch.cuda.is_available():
        raise RuntimeError("Qwen ASR worker requires a CUDA GPU")
    dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    aligner_path = os.environ.get("QWEN_ASR_ALIGNER_PATH", ALIGNER_MODEL_PATH)
    use_aligner = (
        os.environ.get("QWEN_ASR_DISABLE_ALIGNER") != "1"
        and (Path(aligner_path) / "model.safetensors").is_file()
    )
    kwargs = dict(
        dtype=dtype,
        device_map="cuda:0",
        max_inference_batch_size=max(1, int(os.environ.get("QWEN_ASR_MAX_BATCH_SIZE", "16"))),
        max_new_tokens=512,
    )
    if use_aligner:
        kwargs["forced_aligner"] = aligner_path
        kwargs["forced_aligner_kwargs"] = dict(dtype=dtype, device_map="cuda:0")
        LOG.info("Loading Qwen3-ASR with forced aligner from %s", aligner_path)
    else:
        LOG.warning("Forced aligner weights not found at %s; running text-only ASR", aligner_path)
    model = Qwen3ASRModel.from_pretrained(
        os.environ.get("QWEN_ASR_MODEL_PATH", MODEL_PATH),
        **kwargs,
    )

    def transcribe(paths, language):
        lang = None if language == "Auto" else language
        audio_list = [str(path) for path in paths]
        if use_aligner:
            try:
                results = model.transcribe(
                    audio=audio_list,
                    language=lang,
                    return_time_stamps=True,
                )
                return [
                    {
                        "text": result.text,
                        "aligned": True,
                        "words": normalize_timestamps(getattr(result, "time_stamps", None)),
                    }
                    for result in results
                ]
            except Exception:
                LOG.exception("Forced alignment batch failed; falling back to text-only ASR")
        return [
            {"text": result.text, "aligned": False}
            for result in model.transcribe(audio=audio_list, language=lang)
        ]

    transcribe.aligner_enabled = use_aligner
    return transcribe


def create_app(*, load=load_model, root=None, token=None):
    @asynccontextmanager
    async def lifespan(app):
        app.state.token = token if token is not None else os.environ["QWEN_ASR_TOKEN"]
        if not app.state.token:
            raise RuntimeError("QWEN_ASR_TOKEN must be set")
        data = Path(root if root is not None else os.environ.get("QWEN_ASR_STATE", STATE_DIR))
        jobs = Jobs(data)
        with closing(jobs.db):
            app.state.jobs = jobs
            app.state.queue = asyncio.Queue()
            for job_id in jobs.pending():
                app.state.queue.put_nowait(job_id)
            transcribe = await asyncio.to_thread(load)
            app.state.aligner_enabled = bool(getattr(transcribe, "aligner_enabled", False))
            execution = asyncio.create_task(run_jobs(app.state, transcribe))
            try:
                yield
            finally:
                execution.cancel()
                with suppress(asyncio.CancelledError):
                    await execution

    app = FastAPI(lifespan=lifespan)

    def require_bearer(authorization, expected):
        if not hmac.compare_digest((authorization or "").encode(), ("Bearer " + expected).encode()):
            fail(401, "ASR_UNAUTHORIZED", "语音识别凭证无效")

    def upload_token(job_id):
        return hmac.digest(app.state.token.encode(), ("upload:" + job_id).encode(), "sha256").hex()

    @app.get("/health")
    async def health():
        return {
            "ready": True,
            "model": MODEL_NAME,
            "revision": MODEL_REVISION,
            "aligner": ALIGNER_MODEL_NAME if getattr(app.state, "aligner_enabled", False) else None,
            "alignerRevision": ALIGNER_MODEL_REVISION if getattr(app.state, "aligner_enabled", False) else None,
        }

    @app.post("/v1/jobs")
    async def create(job: CreateJob, authorization: Auth = None):
        require_bearer(authorization, app.state.token)
        if len({i.id for i in job.inputs}) != len(job.inputs):
            fail(422, "ASR_DUPLICATE_INPUT", "语音输入编号重复")
        return {**app.state.jobs.create(job), "uploadToken": upload_token(job.id)}

    @app.put("/v1/jobs/{job_id}/audio/{input_id}")
    async def upload(job_id: UrlId, input_id: UrlId, request: Request, authorization: Auth = None):
        require_bearer(authorization, upload_token(job_id))
        jobs = app.state.jobs
        job, _ = jobs.read(job_id)
        spec = next((item for item in job.inputs if item.id == input_id), None)
        if spec is None:
            fail(404, "ASR_INPUT_NOT_FOUND", "音频不在任务清单内")
        target = jobs.audio(job_id, input_id)
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temp = None
        try:
            with tempfile.NamedTemporaryFile(delete=False, dir=target.parent) as out:
                temp = Path(out.name)
                digest = hashlib.sha256()
                length = 0
                async for chunk in request.stream():
                    length += len(chunk)
                    if length > spec.size:
                        fail(413, "ASR_INPUT_SIZE_MISMATCH", "收到的音频超出清单大小")
                    digest.update(chunk)
                    out.write(chunk)
                if length != spec.size or digest.hexdigest() != spec.sha256:
                    fail(422, "ASR_INPUT_MISMATCH", "收到的音频与清单不符")
                out.flush()
            try:
                duration = await asyncio.to_thread(audio_duration, temp)
            except (RuntimeError, ValueError):
                fail(422, "ASR_AUDIO_INVALID", "音频须为可读取的 WAV 或 FLAC")
            if abs(duration - spec.durationMs) > 10:
                fail(422, "ASR_AUDIO_DURATION_MISMATCH", "实际音频时长与清单不符")
            _, reply = jobs.read(job_id)
            if reply["status"] == "awaiting_upload":
                os.replace(temp, target)
            return {**spec.model_dump(), "durationMs": duration}
        finally:
            if temp is not None:
                temp.unlink(missing_ok=True)

    @app.post("/v1/jobs/{job_id}/start")
    async def start(job_id: UrlId, authorization: Auth = None):
        require_bearer(authorization, app.state.token)
        jobs = app.state.jobs
        job, reply = jobs.read(job_id)
        if reply["status"] == "awaiting_upload":
            if any(not jobs.audio(job_id, spec.id).is_file() for spec in job.inputs):
                fail(409, "ASR_INPUTS_MISSING", "任务还有音频未上传")
            reply = {**reply, "status": "queued", "queuedAt": stamp()}
            jobs.save(reply)
            app.state.queue.put_nowait(job_id)
        return reply

    @app.get("/v1/jobs/{job_id}")
    async def query(job_id: UrlId, authorization: Auth = None):
        require_bearer(authorization, app.state.token)
        _, reply = app.state.jobs.read(job_id)
        return reply

    return app


async def run_jobs(state, transcribe):
    jobs = state.jobs
    while True:
        job_id = await state.queue.get()
        job, reply = jobs.read(job_id)
        reply = {**reply, "status": "running", "startedAt": stamp()}
        jobs.save(reply)
        try:
            audio = [jobs.audio(job_id, spec.id) for spec in job.inputs]
            durations = await asyncio.to_thread(lambda: [audio_duration(path) for path in audio])
            texts = await asyncio.to_thread(transcribe, audio, job.language)
            if len(texts) != len(audio):
                raise RuntimeError("Qwen ASR returned the wrong number of transcripts")
            results = []
            for spec, item, duration in zip(job.inputs, texts, durations):
                if isinstance(item, dict):
                    entry = {"id": spec.id, "text": str(item.get("text", "")), "durationMs": duration}
                    if item.get("aligned") is True:
                        entry["aligned"] = True
                        raw_words = item.get("words") or []
                        entry["words"] = [
                            {
                                "text": str(w["text"]),
                                "startMs": min(max(0, int(w["startMs"])), duration),
                                "endMs": min(max(int(w["startMs"]), int(w["endMs"])), duration),
                            }
                            for w in raw_words
                            if isinstance(w, dict) and w.get("text")
                        ]
                    results.append(entry)
                else:
                    results.append({"id": spec.id, "text": str(item), "durationMs": duration})
            reply.update(status="succeeded", results=results)
        except Exception:
            LOG.exception("Qwen ASR job %s failed", job_id)
            reply.update(
                status="failed",
                error={"code": "ASR_INFERENCE_FAILED", "message": "Qwen 语音识别执行失败"},
            )
        reply["finishedAt"] = stamp()
        jobs.save(reply)
        jobs.discard_audio(job)


app = create_app()
