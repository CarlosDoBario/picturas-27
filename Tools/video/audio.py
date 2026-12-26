"""Audio management (remove, extract, replace) for the PictuRAS video worker.

Core audio removal follows PL2-G4 (UC-VID-002 / REQ-VID-AUDIO-001..006),
using stream copy (-c:v copy -an) whenever the input video is H.264 and no
other visual edits precede it. Extended with audio extraction (MP3/M4A/WAV)
and replacement with an uploaded project audio track (shortest/loop/pad and
volume control).
"""
import math
import os
import subprocess
import tempfile
import uuid
from pathlib import Path

AUDIO_MODES = ("remove", "extract", "replace")

EXTRACT_FORMATS = {
    "mp3": {"ext": "mp3", "muxer": "mp3", "codec": "libmp3lame", "bitrate": "192k"},
    "aac": {"ext": "m4a", "muxer": "ipod", "codec": "aac", "bitrate": "192k"},
    "wav": {"ext": "wav", "muxer": "wav", "codec": "pcm_s16le", "bitrate": None},
}

FIT_MODES = ("shortest", "loop", "pad")
MIN_VOLUME = 0.0
MAX_VOLUME = 2.0


class InvalidAudio(ValueError):
    """Invalid audio management parameters or replacement audio file."""


class NoAudioStream(ValueError):
    """The video has no audio stream for an operation that requires one."""


def validate_audio_params(params: dict) -> dict:
    if not isinstance(params, dict):
        raise InvalidAudio("Audio tool requires a parameters object")

    mode = str(params.get("mode") or "").lower().strip()
    if mode not in AUDIO_MODES:
        raise InvalidAudio(f"Invalid audio mode '{mode}'. Allowed: {', '.join(AUDIO_MODES)}")

    if mode == "remove":
        return {"mode": "remove"}

    if mode == "extract":
        fmt = str(params.get("format") or "mp3").lower().strip()
        if fmt not in EXTRACT_FORMATS:
            raise InvalidAudio(
                f"Invalid audio extract format '{fmt}'. Allowed: {', '.join(EXTRACT_FORMATS.keys())}"
            )
        return {"mode": "extract", "format": fmt}

    # replace
    fit_mode = str(params.get("fitMode") or "shortest").lower().strip()
    if fit_mode not in FIT_MODES:
        raise InvalidAudio(
            f"Invalid audio fit mode '{fit_mode}'. Allowed: {', '.join(FIT_MODES)}"
        )
    volume_raw = params.get("volume", 1.0)
    if isinstance(volume_raw, bool) or not isinstance(volume_raw, (int, float)) or not math.isfinite(volume_raw):
        raise InvalidAudio("Audio volume must be a finite number")
    volume = float(volume_raw)
    if not MIN_VOLUME <= volume <= MAX_VOLUME:
        raise InvalidAudio(f"Audio volume must be between {MIN_VOLUME} and {MAX_VOLUME}")

    audio_uri = params.get("audioURI") or params.get("audioPath")
    audio_key = params.get("audioKey")
    if not audio_uri and not audio_key:
        raise InvalidAudio("Audio replacement requires an uploaded audio track")

    return {
        "mode": "replace",
        "fitMode": fit_mode,
        "volume": volume,
        "audioURI": audio_uri,
        "audioKey": audio_key,
    }


def _probe_audio(path: str) -> dict:
    import json

    cmd = [
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", str(Path(path).resolve()),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise InvalidAudio(f"Unreadable audio file: {res.stderr.strip()[:200]}")
    data = json.loads(res.stdout or "{}")
    audio = next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), None)
    if audio is None:
        raise InvalidAudio("The replacement file has no audio stream")
    fmt = data.get("format", {})
    duration = float(fmt.get("duration") or audio.get("duration") or 0)
    return {
        "duration": duration,
        "audio_codec": audio.get("codec_name"),
        "format_name": fmt.get("format_name"),
        "size_bytes": int(fmt.get("size") or os.path.getsize(path)),
    }


def _can_copy_video(info: dict, is_only_step: bool) -> bool:
    return bool(is_only_step and info.get("video_codec") == "h264")


def remove_audio(
    input_path: str,
    output_path: str,
    info: dict,
    progress_cb=None,
    *,
    is_only_step: bool = True,
    preview: bool = False,
    preview_seconds: float = 3.0,
) -> dict:
    """Produces a silent MP4 video, using stream copy when video is H.264."""
    from video_processor import ProcessingError, probe

    if not info.get("has_audio"):
        raise NoAudioStream("The video has no audio stream to remove")

    target = Path(output_path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".mute-", suffix=".mp4", dir=target.parent)
    os.close(fd)

    if progress_cb:
        progress_cb(10)

    copy_v = _can_copy_video(info, is_only_step) and not preview
    cmd = ["ffmpeg", "-y", "-v", "error"]
    if preview:
        cmd += ["-t", f"{min(float(info['duration']), float(preview_seconds)):.3f}"]
    cmd += ["-i", str(Path(input_path).resolve()), "-map", "0:v:0", "-an", "-sn", "-dn"]
    if copy_v:
        cmd += ["-c:v", "copy"]
        mode = "copy"
    else:
        cmd += [
            "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
            "-pix_fmt", "yuv420p",
        ]
        mode = "encode"
    cmd += ["-movflags", "+faststart", "-f", "mp4", tmp_path]

    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
        if res.returncode != 0 or not os.path.isfile(tmp_path) or os.path.getsize(tmp_path) == 0:
            raise ProcessingError(
                f"Failed to remove audio: {(res.stderr or 'empty output').strip()[-500:]}"
            )
        os.replace(tmp_path, target)
    except BaseException:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise

    if progress_cb:
        progress_cb(100)

    out_info = probe(str(target))
    out_info["frames"] = max(1, round(out_info["duration"] * out_info["fps"]))
    out_info["output_type"] = "video"
    out_info["output_path"] = str(target)
    out_info["audio_mode"] = f"remove:{mode}"
    return out_info


def extract_audio(
    input_path: str,
    output_path: str,
    info: dict,
    params: dict,
    progress_cb=None,
    *,
    preview: bool = False,
    preview_seconds: float = 3.0,
) -> dict:
    """Extracts the video's audio track into MP3, M4A (AAC) or WAV."""
    from video_processor import ProcessingError

    if not info.get("has_audio"):
        raise NoAudioStream("The video has no audio stream to extract")

    normalized = validate_audio_params({**params, "mode": "extract"})
    fmt = normalized["format"]
    spec = EXTRACT_FORMATS[fmt]

    target = Path(output_path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    if preview:
        # Always produce a browser-playable short audio snippet for preview.
        ext = "mp3"
        muxer = "mp3"
        codec = "libmp3lame"
        bitrate = "128k"
        final_path = target.parent / f"{target.stem}-audio-preview-{uuid.uuid4().hex[:8]}.{ext}"
    else:
        ext = spec["ext"]
        muxer = spec["muxer"]
        codec = spec["codec"]
        bitrate = spec["bitrate"]
        final_path = target.with_suffix(f".{ext}")

    fd, tmp_path = tempfile.mkstemp(prefix=".extract-audio-", suffix=f".{ext}", dir=target.parent)
    os.close(fd)

    if progress_cb:
        progress_cb(10)

    cmd = ["ffmpeg", "-y", "-v", "error"]
    if preview:
        cmd += ["-t", f"{min(float(info['duration']), float(preview_seconds)):.3f}"]
    cmd += [
        "-i", str(Path(input_path).resolve()),
        "-map", "0:a:0", "-vn", "-sn", "-dn",
        "-c:a", codec,
    ]
    if bitrate:
        cmd += ["-b:a", bitrate]
    cmd += ["-f", muxer, tmp_path]

    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
        if res.returncode != 0 or not os.path.isfile(tmp_path) or os.path.getsize(tmp_path) == 0:
            raise ProcessingError(
                f"Failed to extract audio: {(res.stderr or 'empty output').strip()[-500:]}"
            )
        os.replace(tmp_path, final_path)
    except BaseException:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise

    if progress_cb:
        progress_cb(100)

    audio_info = _probe_audio(str(final_path))
    return {
        **audio_info,
        "width": info["width"],
        "height": info["height"],
        "fps": info["fps"],
        "frames": 1,
        "has_audio": True,
        "output_type": "audio",
        "output_path": str(final_path),
        "audio_format": ext,
        "audio_mode": "extract",
    }


def replace_audio(
    input_path: str,
    output_path: str,
    info: dict,
    params: dict,
    progress_cb=None,
    *,
    is_only_step: bool = True,
    preview: bool = False,
    preview_seconds: float = 3.0,
) -> dict:
    """Replaces the video's audio track with the file at `params['audioURI']`."""
    from video_processor import ProcessingError, probe

    normalized = validate_audio_params({**params, "mode": "replace"})
    audio_path = normalized.get("audioURI")
    if not audio_path or not os.path.isfile(audio_path):
        raise InvalidAudio("Replacement audio file not found")
    _probe_audio(audio_path)

    target = Path(output_path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".replace-audio-", suffix=".mp4", dir=target.parent)
    os.close(fd)

    if progress_cb:
        progress_cb(10)

    target_duration = (
        min(float(info["duration"]), float(preview_seconds))
        if preview else float(info["duration"])
    )
    copy_v = _can_copy_video(info, is_only_step) and not preview
    fit_mode = normalized["fitMode"]
    volume = normalized["volume"]

    cmd = ["ffmpeg", "-y", "-v", "error"]
    if preview:
        cmd += ["-t", f"{target_duration:.3f}"]
    cmd += ["-i", str(Path(input_path).resolve())]

    if fit_mode == "loop":
        cmd += ["-stream_loop", "-1"]
    cmd += ["-i", str(Path(audio_path).resolve())]

    af_parts = [
        "asetpts=PTS-STARTPTS",
        "aresample=48000",
        "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo",
        f"volume={volume:.3f}",
    ]
    if fit_mode == "pad":
        af_parts.append(f"apad=whole_dur={target_duration:.3f}")
    af_parts.append(f"atrim=duration={target_duration:.3f}")

    cmd += [
        "-map", "0:v:0", "-map", "1:a:0", "-sn", "-dn",
        "-af", ",".join(af_parts),
        "-c:a", "aac", "-b:a", "128k",
    ]
    if copy_v:
        cmd += ["-c:v", "copy"]
        mode = "copy"
    else:
        cmd += [
            "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
            "-pix_fmt", "yuv420p",
        ]
        mode = "encode"

    if fit_mode == "shortest":
        cmd += ["-shortest"]
    else:
        cmd += ["-t", f"{target_duration:.3f}"]

    cmd += ["-movflags", "+faststart", "-f", "mp4", tmp_path]

    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
        if res.returncode != 0 or not os.path.isfile(tmp_path) or os.path.getsize(tmp_path) == 0:
            raise ProcessingError(
                f"Failed to replace audio: {(res.stderr or 'empty output').strip()[-500:]}"
            )
        os.replace(tmp_path, target)
    except BaseException:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise

    if progress_cb:
        progress_cb(100)

    out_info = probe(str(target))
    out_info["frames"] = max(1, round(out_info["duration"] * out_info["fps"]))
    out_info["output_type"] = "video"
    out_info["output_path"] = str(target)
    out_info["audio_mode"] = f"replace:{mode}"
    return out_info
