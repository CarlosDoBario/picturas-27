"""Video concatenation (join) for the PictuRAS video worker.

Adapted from PL2-G4 (UC-VID-012 / REQ-VID-CONCAT-001..013, ops/concat.py and
composition_task.py). Normalizes all clips to the first clip's even display
resolution and frame rate (letterboxed with black bars when aspect ratios
differ), injects silence into silent clips when any clip has audio, and
concatenates everything into a single MP4 (H.264/AAC) atomically.
"""
import os
import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path

DEFAULT_MAX_CLIPS = int(os.getenv("VIDEO_MAX_CONCAT_CLIPS", "50"))
MIN_CLIPS = 2

AUDIO_FORMAT = "aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo"


class InvalidConcat(ValueError):
    """Invalid concatenation input list or parameters."""


def _even(n: int) -> int:
    n = int(n)
    return n if n % 2 == 0 else n + 1


def _fps_fraction(fps_str: str) -> str:
    try:
        frac = Fraction(fps_str).limit_denominator(1001)
        if frac <= 0:
            return "25/1"
        return f"{frac.numerator}/{frac.denominator}"
    except (ValueError, ZeroDivisionError):
        return "25/1"


def normalize_video_filter(width: int, height: int, fps_str: str) -> str:
    """Letterbox scale to target even WxH and fps without distortion."""
    w, h = _even(width), _even(height)
    fps = _fps_fraction(fps_str)
    return (
        f"scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
        f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,"
        f"fps={fps},setsar=1,format=yuv420p,setpts=PTS-STARTPTS"
    )


def silence_audio_filter(duration_s: float) -> str:
    """Synthesizes stereo silence matching a silent clip's duration."""
    dur = max(0.001, float(duration_s))
    return f"anullsrc=r=48000:cl=stereo,atrim=duration={dur:.3f},asetpts=PTS-STARTPTS,{AUDIO_FORMAT}"


def build_concat_command(
    clip_paths: list,
    clip_infos: list,
    out_path: str,
    *,
    preview: bool = False,
    preview_seconds: float = 3.0,
) -> tuple[list, bool]:
    """Builds the FFmpeg filter_complex command to join `clip_paths`.

    Returns (cmd, has_audio).
    """
    if len(clip_paths) < MIN_CLIPS:
        raise InvalidConcat(f"At least {MIN_CLIPS} clips are required to concatenate")
    if len(clip_paths) != len(clip_infos):
        raise InvalidConcat("Clip paths and metadata count mismatch")
    if len(clip_paths) > DEFAULT_MAX_CLIPS:
        raise InvalidConcat(f"Too many clips ({len(clip_paths)}); maximum is {DEFAULT_MAX_CLIPS}")

    first = clip_infos[0]
    target_w, target_h = _even(first["width"]), _even(first["height"])
    target_fps = first["fps_str"]
    norm_v = normalize_video_filter(target_w, target_h, target_fps)
    any_audio = any(info.get("has_audio") for info in clip_infos)

    cmd = ["ffmpeg", "-y", "-v", "error"]
    for p in clip_paths:
        cmd += ["-i", str(Path(p).resolve())]

    graph = []
    labels = []
    for idx, info in enumerate(clip_infos):
        graph.append(f"[{idx}:v:0]{norm_v}[cv{idx}]")
        labels.append(f"[cv{idx}]")
        if any_audio:
            if info.get("has_audio"):
                graph.append(f"[{idx}:a:0]asetpts=PTS-STARTPTS,{AUDIO_FORMAT}[ca{idx}]")
            else:
                graph.append(f"{silence_audio_filter(info['duration'])}[ca{idx}]")
            labels.append(f"[ca{idx}]")

    outputs = "[vc][ac]" if any_audio else "[vc]"
    graph.append(f"{''.join(labels)}concat=n={len(clip_paths)}:v=1:a={1 if any_audio else 0}{outputs}")

    cmd += ["-filter_complex", ";".join(graph), "-map", "[vc]"]
    if any_audio:
        cmd += ["-map", "[ac]", "-c:a", "aac", "-b:a", "128k"]
    else:
        cmd += ["-an"]

    if preview:
        cmd += ["-t", f"{float(preview_seconds):.3f}"]

    cmd += [
        "-sn", "-dn",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        "-f", "mp4", out_path,
    ]
    return cmd, any_audio


def concat_videos(
    clip_paths: list,
    clip_infos: list,
    output_path: str,
    progress_cb=None,
    *,
    preview: bool = False,
    preview_seconds: float = 3.0,
) -> dict:
    """Concatenates normalized clips into `output_path` atomically."""
    from video_processor import ProcessingError, probe

    target = Path(output_path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".concat-", suffix=".mp4", dir=target.parent)
    os.close(fd)

    if progress_cb:
        progress_cb(10)

    try:
        cmd, _ = build_concat_command(
            clip_paths, clip_infos, tmp_path,
            preview=preview, preview_seconds=preview_seconds,
        )
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
        if res.returncode != 0 or not os.path.isfile(tmp_path) or os.path.getsize(tmp_path) == 0:
            raise ProcessingError(
                f"Video concatenation failed: {(res.stderr or 'empty output').strip()[-500:]}"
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
    return out_info
