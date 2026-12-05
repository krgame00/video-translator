#!/usr/bin/env python3
"""
Local GPU/CPU Speech-to-Text worker powered by faster-whisper (CTranslate2 + Silero VAD).
Emits line-delimited JSON (NDJSON) events to stdout so the Node.js server can stream
real-time progress and receive millisecond-accurate segments + optional word timings.
"""

import argparse
import json
import os
import sys
import traceback


def setup_windows_cuda_dlls() -> None:
    """Register pip-installed NVIDIA CUDA 12 / cuDNN 9 DLL folders on Windows."""
    if sys.platform != "win32":
        return

    site_packages_candidates = [
        os.path.join(sys.prefix, "Lib", "site-packages"),
        os.path.join(os.path.dirname(sys.executable), "..", "Lib", "site-packages"),
    ]
    dll_subdirs = [
        os.path.join("nvidia", "cublas", "bin"),
        os.path.join("nvidia", "cudnn", "bin"),
        os.path.join("nvidia", "cuda_runtime", "bin"),
    ]
    added = []
    for sp in site_packages_candidates:
        sp_abs = os.path.abspath(sp)
        for sub in dll_subdirs:
            dll_dir = os.path.join(sp_abs, sub)
            if os.path.isdir(dll_dir) and dll_dir not in added:
                try:
                    os.add_dll_directory(dll_dir)
                except OSError:
                    pass
                added.append(dll_dir)
    if added:
        os.environ["PATH"] = os.pathsep.join(added) + os.pathsep + os.environ.get("PATH", "")


os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
setup_windows_cuda_dlls()


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def resolve_device_and_compute(requested_device: str) -> tuple[str, str]:
    import ctranslate2

    cuda_count = 0
    try:
        cuda_count = ctranslate2.get_cuda_device_count()
    except Exception:
        cuda_count = 0

    if requested_device == "cpu":
        return "cpu", "int8"

    if cuda_count > 0:
        # Use float16 on CUDA — required for NVIDIA Blackwell (RTX 50xx sm_120)
        # where int8 quantization is disabled in CTranslate2.
        return "cuda", "float16"

    if requested_device == "cuda":
        raise RuntimeError("CUDA requested but no compatible NVIDIA GPU was detected by CTranslate2.")

    return "cpu", "int8"


def split_segment_by_words(
    seg_start: float,
    seg_end: float,
    seg_text: str,
    raw_words: list,
    include_words: bool,
    max_duration: float = 6.5,
    max_chars: int = 50,
    pause_threshold: float = 0.65,
) -> list[dict]:
    """
    Splits overly long Whisper segments at natural word pauses so every cue stays
    readable (1.5-6.5s) and tightly synced to spoken audio.
    """
    text_clean = (seg_text or "").strip()
    if not text_clean:
        return []

    parsed_words = []
    for w in raw_words or []:
        wt = (getattr(w, "word", "") or "").strip()
        if not wt:
            continue
        ws = float(getattr(w, "start", seg_start))
        we = float(getattr(w, "end", ws))
        parsed_words.append({"text": wt, "start": round(max(0.0, ws), 3), "end": round(max(ws, we), 3)})

    duration = seg_end - seg_start
    if not parsed_words or (duration <= max_duration and len(text_clean) <= max_chars):
        item = {
            "startTime": round(max(0.0, seg_start), 3),
            "endTime": round(max(seg_start + 0.2, seg_end), 3),
            "originalText": text_clean,
        }
        if include_words and parsed_words:
            item["words"] = parsed_words
        return [item]

    # Decide whether language uses spaces between words (heuristic on raw text)
    uses_spaces = " " in text_clean

    groups: list[list[dict]] = []
    current: list[dict] = []

    for w in parsed_words:
        if not current:
            current.append(w)
            continue

        prev = current[-1]
        gap = w["start"] - prev["end"]
        cur_dur = w["end"] - current[0]["start"]
        cur_chars = sum(len(x["text"]) for x in current) + (len(current) if uses_spaces else 0) + len(w["text"])

        should_split = (
            gap >= pause_threshold
            or cur_dur > max_duration
            or (cur_chars > max_chars and (w["start"] - current[0]["start"]) >= 1.2)
        )
        if should_split:
            groups.append(current)
            current = [w]
        else:
            current.append(w)

    if current:
        groups.append(current)

    joiner = " " if uses_spaces else ""
    out: list[dict] = []
    for g in groups:
        g_start = g[0]["start"]
        g_end = max(g_start + 0.2, g[-1]["end"])
        g_text = joiner.join(x["text"] for x in g).strip()
        if not g_text:
            continue
        item = {
            "startTime": round(g_start, 3),
            "endTime": round(g_end, 3),
            "originalText": g_text,
        }
        if include_words:
            item["words"] = g
        out.append(item)

    return out


def cmd_check(args: argparse.Namespace) -> int:
    try:
        import ctranslate2
        import faster_whisper

        device, compute_type = resolve_device_and_compute(args.device)
        emit(
            {
                "available": True,
                "device": device,
                "computeType": compute_type,
                "model": args.model,
                "ctranslate2": getattr(ctranslate2, "__version__", "unknown"),
                "fasterWhisper": getattr(faster_whisper, "__version__", "unknown"),
            }
        )
        return 0
    except Exception as exc:
        emit({"available": False, "error": str(exc)})
        return 1


def cmd_transcribe(args: argparse.Namespace) -> int:
    from faster_whisper import WhisperModel

    if not args.input or not os.path.isfile(args.input):
        emit({"type": "error", "message": f"Input audio file not found: {args.input}"})
        return 1

    device, compute_type = resolve_device_and_compute(args.device)
    emit(
        {
            "type": "progress",
            "step": "whisper_load",
            "progress": 5,
            "message": f"กำลังโหลดโมเดล Whisper ({args.model} · {device.upper()} {compute_type})...",
        }
    )

    try:
        model = WhisperModel(args.model, device=device, compute_type=compute_type)
    except Exception as load_err:
        if device == "cuda" and args.device == "auto":
            device, compute_type = "cpu", "int8"
            emit(
                {
                    "type": "progress",
                    "step": "whisper_load",
                    "progress": 5,
                    "message": f"สลับไปใช้ Whisper CPU ({load_err})...",
                }
            )
            model = WhisperModel(args.model, device=device, compute_type=compute_type)
        else:
            raise

    emit(
        {
            "type": "progress",
            "step": "whisper_transcribe",
            "progress": 10,
            "message": f"กำลังถอดเสียงด้วย Whisper {device.upper()} + Silero VAD...",
        }
    )

    vad_enabled = args.vad == 1
    include_words = args.word_timestamps == 1

    segments_gen, info = model.transcribe(
        args.input,
        beam_size=5,
        vad_filter=vad_enabled,
        vad_parameters={
            "threshold": 0.35,
            "min_speech_duration_ms": 180,
            "min_silence_duration_ms": 400,
            "speech_pad_ms": 250,
        },
        word_timestamps=True,
        condition_on_previous_text=False,
        no_speech_threshold=0.6,
        compression_ratio_threshold=2.4,
        log_prob_threshold=-1.0,
    )

    total_duration = float(getattr(info, "duration", 0.0) or 0.0)
    detected_lang = str(getattr(info, "language", "") or "")
    lang_prob = float(getattr(info, "language_probability", 0.0) or 0.0)

    out_segments: list[dict] = []
    last_pct = 10
    cue_counter = 0

    for seg in segments_gen:
        pieces = split_segment_by_words(
            seg_start=float(seg.start),
            seg_end=float(seg.end),
            seg_text=seg.text,
            raw_words=getattr(seg, "words", None) or [],
            include_words=include_words,
        )
        for piece in pieces:
            cue_counter += 1
            piece["id"] = str(cue_counter)
            out_segments.append(piece)

        if total_duration > 0:
            pct = min(98, max(10, int(10 + (float(seg.end) / total_duration) * 88)))
            if pct >= last_pct + 4:
                last_pct = pct
                emit(
                    {
                        "type": "progress",
                        "step": "whisper_transcribe",
                        "progress": pct,
                        "message": f"Whisper {device.upper()} กำลังถอดเสียง... {pct}% ({len(out_segments)} ประโยค)",
                    }
                )

    emit(
        {
            "type": "result",
            "language": detected_lang,
            "languageProbability": round(lang_prob, 3),
            "duration": round(total_duration, 3),
            "device": device,
            "model": args.model,
            "segments": out_segments,
        }
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Local faster-whisper ASR worker")
    parser.add_argument("--check", action="store_true", help="Check availability and GPU support")
    parser.add_argument("--input", type=str, default="", help="Path to audio/video file")
    parser.add_argument("--model", type=str, default="large-v3-turbo", help="Whisper model size/name")
    parser.add_argument("--device", type=str, default="auto", choices=["auto", "cuda", "cpu"])
    parser.add_argument("--word-timestamps", type=int, default=0, choices=[0, 1])
    parser.add_argument("--vad", type=int, default=1, choices=[0, 1])
    args = parser.parse_args()

    try:
        if args.check:
            return cmd_check(args)
        return cmd_transcribe(args)
    except Exception as exc:
        emit({"type": "error", "message": str(exc), "trace": traceback.format_exc()[-800:]})
        return 1


if __name__ == "__main__":
    sys.exit(main())
