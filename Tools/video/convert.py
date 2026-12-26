"""Format, codec, quality and resolution conversion for videos.

Adapted from PL2-G4 (UC-VID-011 / REQ-VID-CONVERT-*, with resolution presets
inspired by UC-VID-009) to the PictuRAS video worker architecture.

Supports smart stream copy (remux) when conversion is the only pipeline step,
resolution is kept as original, quality is not forcing transcoding, and input
codecs already match the target container/codec matrix.
"""
import os
import subprocess
import tempfile
import uuid
from pathlib import Path

# Container -> allowed codecs (first entry is the default).
FORMAT_MATRIX = {
    "mp4": {
        "ext": "mp4",
        "muxer": "mp4",
        "video": ["h264"],
        "audio": ["aac", "mp3", "none"],
        "browser_playable": True,
        "faststart": True,
    },
    "mov": {
        "ext": "mov",
        "muxer": "mov",
        "video": ["h264"],
        "audio": ["aac", "mp3", "none"],
        "browser_playable": False,
        "faststart": True,
    },
    "avi": {
        "ext": "avi",
        "muxer": "avi",
        "video": ["mpeg4", "h264"],
        "audio": ["mp3", "aac", "none"],
        "browser_playable": False,
        "faststart": False,
    },
    "webm": {
        "ext": "webm",
        "muxer": "webm",
        "video": ["vp9"],
        "audio": ["opus", "none"],
        "browser_playable": True,
        "faststart": False,
    },
    "mkv": {
        "ext": "mkv",
        "muxer": "matroska",
        "video": ["h264", "mpeg4", "vp9"],
        "audio": ["aac", "mp3", "opus", "none"],
        "browser_playable": False,
        "faststart": False,
    },
}

VIDEO_ENCODERS = {
    "h264": "libx264",
    "mpeg4": "mpeg4",
    "vp9": "libvpx-vp9",
}

AUDIO_ENCODERS = {
    "aac": "aac",
    "mp3": "libmp3lame",
    "opus": "libopus",
}

QUALITY_PRESETS = {
    "high": {"x264_crf": "18", "mpeg4_q": "3", "vp9_crf": "24", "audio_bitrate": "192k"},
    "medium": {"x264_crf": "23", "mpeg4_q": "5", "vp9_crf": "32", "audio_bitrate": "128k"},
    "low": {"x264_crf": "28", "mpeg4_q": "8", "vp9_crf": "40", "audio_bitrate": "96k"},
}

RESOLUTION_PRESETS = {
    "original": None,
    "1080p": (1920, 1080),
    "720p": (1280, 720),
    "480p": (854, 480),
    "360p": (640, 360),
}


class InvalidConvert(ValueError):
    """Invalid container, codec, quality or resolution conversion parameters."""


def validate_convert_params(params: dict) -> dict:
    """Validates and normalizes conversion parameters."""
    if not isinstance(params, dict):
        raise InvalidConvert("Conversion requires a parameters object")

    fmt = str(params.get("format", "")).lower().strip()
    if fmt not in FORMAT_MATRIX:
        supported = ", ".join(FORMAT_MATRIX.keys())
        raise InvalidConvert(f"Unsupported target format '{fmt}'. Supported: {supported}")

    spec = FORMAT_MATRIX[fmt]
    video_codec = str(params.get("videoCodec") or "auto").lower().strip()
    if video_codec == "auto":
        video_codec = spec["video"][0]
    elif video_codec not in spec["video"]:
        raise InvalidConvert(
            f"Video codec '{video_codec}' is not compatible with '{fmt}'. "
            f"Allowed: {', '.join(spec['video'])}"
        )

    audio_codec = str(params.get("audioCodec") or "auto").lower().strip()
    if audio_codec == "auto":
        audio_codec = spec["audio"][0]
    elif audio_codec not in spec["audio"]:
        raise InvalidConvert(
            f"Audio codec '{audio_codec}' is not compatible with '{fmt}'. "
            f"Allowed: {', '.join(spec['audio'])}"
        )

    quality = str(params.get("quality") or "medium").lower().strip()
    if quality not in QUALITY_PRESETS:
        raise InvalidConvert(
            f"Unsupported quality '{quality}'. Allowed: {', '.join(QUALITY_PRESETS.keys())}"
        )

    resolution = str(params.get("resolution") or "original").lower().strip()
    if resolution not in RESOLUTION_PRESETS:
        raise InvalidConvert(
            f"Unsupported resolution '{resolution}'. Allowed: {', '.join(RESOLUTION_PRESETS.keys())}"
        )

    return {
        "format": fmt,
        "videoCodec": video_codec,
        "audioCodec": audio_codec,
        "quality": quality,
        "resolution": resolution,
    }


def can_stream_copy(info: dict, normalized: dict, is_only_step: bool) -> bool:
    """Returns True when streams can be remuxed without re-encoding."""
    if not is_only_step:
        return False
    if normalized["resolution"] != "original":
        return False
    if normalized["quality"] != "medium":
        return False
    if info.get("video_codec") != normalized["videoCodec"]:
        return False
    if normalized["audioCodec"] == "none":
        return True
    if not info.get("has_audio"):
        return True
    return info.get("audio_codec") == normalized["audioCodec"]


def _scale_filter(resolution: str) -> str:
    """Aspect-preserving even-dimension scale filter (never crops or distorts)."""
    bounds = RESOLUTION_PRESETS.get(resolution)
    if bounds is None:
        return "pad=ceil(iw/2)*2:ceil(ih/2)*2"
    max_w, max_h = bounds
    return (
        f"scale='min({max_w},iw)':'min({max_h},ih)':"
        "force_original_aspect_ratio=decrease,"
        "pad=ceil(iw/2)*2:ceil(ih/2)*2"
    )


def _video_encode_args(video_codec: str, quality: str) -> list:
    preset = QUALITY_PRESETS[quality]
    if video_codec == "h264":
        return [
            "-c:v", VIDEO_ENCODERS["h264"],
            "-preset", "veryfast",
            "-crf", preset["x264_crf"],
            "-pix_fmt", "yuv420p",
        ]
    if video_codec == "mpeg4":
        return [
            "-c:v", VIDEO_ENCODERS["mpeg4"],
            "-q:v", preset["mpeg4_q"],
            "-pix_fmt", "yuv420p",
        ]
    if video_codec == "vp9":
        return [
            "-c:v", VIDEO_ENCODERS["vp9"],
            "-b:v", "0",
            "-crf", preset["vp9_crf"],
            "-deadline", "good",
            "-cpu-used", "4",
            "-pix_fmt", "yuv420p",
        ]
    raise InvalidConvert(f"Unsupported video codec '{video_codec}'")


def _audio_encode_args(audio_codec: str, quality: str) -> list:
    bitrate = QUALITY_PRESETS[quality]["audio_bitrate"]
    if audio_codec not in AUDIO_ENCODERS:
        raise InvalidConvert(f"Unsupported audio codec '{audio_codec}'")
    return ["-c:a", AUDIO_ENCODERS[audio_codec], "-b:a", bitrate]


def build_convert_command(
    input_path: str,
    out_path: str,
    info: dict,
    normalized: dict,
    *,
    is_only_step: bool = True,
    preview: bool = False,
    preview_seconds: float = 3.0,
) -> tuple[list, str]:
    """Builds an FFmpeg command and returns (cmd, mode) where mode is 'remux' or 'transcode'."""
    if preview:
        # Always produce a browser-playable MP4 preview showing resolution & quality.
        duration = min(float(info["duration"]), float(preview_seconds))
        cmd = [
            "ffmpeg", "-y", "-v", "error",
            "-t", f"{duration:.3f}",
            "-i", str(Path(input_path).resolve()),
            "-map", "0:v:0",
            "-vf", _scale_filter(normalized["resolution"]),
        ]
        cmd += _video_encode_args("h264", normalized["quality"])
        if info.get("has_audio") and normalized["audioCodec"] != "none":
            cmd += ["-map", "0:a:0"] + _audio_encode_args("aac", normalized["quality"])
        else:
            cmd += ["-an"]
        cmd += ["-sn", "-dn", "-movflags", "+faststart", "-f", "mp4", out_path]
        return cmd, "preview"

    spec = FORMAT_MATRIX[normalized["format"]]
    remux = can_stream_copy(info, normalized, is_only_step)

    cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(Path(input_path).resolve())]
    cmd += ["-map", "0:v:0"]

    keep_audio = bool(info.get("has_audio")) and normalized["audioCodec"] != "none"
    if keep_audio:
        cmd += ["-map", "0:a:0"]
    cmd += ["-sn", "-dn"]

    if remux:
        cmd += ["-c:v", "copy"]
        if keep_audio:
            cmd += ["-c:a", "copy"]
        else:
            cmd += ["-an"]
        mode = "remux"
    else:
        cmd += ["-vf", _scale_filter(normalized["resolution"])]
        cmd += _video_encode_args(normalized["videoCodec"], normalized["quality"])
        if keep_audio:
            cmd += _audio_encode_args(normalized["audioCodec"], normalized["quality"])
        else:
            cmd += ["-an"]
        mode = "transcode"

    if spec["faststart"]:
        cmd += ["-movflags", "+faststart"]
    cmd += ["-f", spec["muxer"], out_path]
    return cmd, mode


def convert_video(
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
    """Converts `input_path` according to `params` atomically and returns probe info."""
    from video_processor import ProcessingError, probe

    normalized = validate_convert_params(params)
    target = Path(output_path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)

    if preview:
        final_path = target.parent / f"{target.stem}-preview-{uuid.uuid4().hex[:8]}.mp4"
    else:
        ext = FORMAT_MATRIX[normalized["format"]]["ext"]
        final_path = target.with_suffix(f".{ext}")

    fd, tmp_path = tempfile.mkstemp(prefix=".convert-", suffix=final_path.suffix, dir=target.parent)
    os.close(fd)

    if progress_cb:
        progress_cb(5)

    try:
        cmd, mode = build_convert_command(
            input_path, tmp_path, info, normalized,
            is_only_step=is_only_step, preview=preview, preview_seconds=preview_seconds,
        )
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
        if res.returncode != 0 or not os.path.isfile(tmp_path) or os.path.getsize(tmp_path) == 0:
            raise ProcessingError(
                f"Video conversion failed: {(res.stderr or 'empty output').strip()[-500:]}"
            )
        os.replace(tmp_path, final_path)
    except BaseException:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise

    if progress_cb:
        progress_cb(100)

    out_info = probe(str(final_path))
    out_info["frames"] = max(1, round(out_info["duration"] * out_info["fps"]))
    out_info["output_type"] = "video"
    out_info["output_path"] = str(final_path)
    out_info["target_format"] = normalized["format"] if not preview else "mp4"
    out_info["convert_mode"] = mode
    return out_info
