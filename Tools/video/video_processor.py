"""PictuRAS video processing.

Decodes the video once with ffmpeg, applies the effect pipeline to every
frame with the same PIL operations as the image tools, and encodes once to
MP4/H.264 + AAC, keeping the audio.

Trim (time cut) is resolved before decoding: only the [start, end] window is
read, and the audio is cut on the same window so it stays in sync with the
picture.

Speed changes the playback rate (0.25x to 5x): frame timestamps are rescaled
while decoding and the audio tempo is changed by the same factor, so both stay
in sync. Trim times always refer to the original video.
"""
import json
import os
import subprocess
import tempfile
from pathlib import Path
from fractions import Fraction

from PIL import Image

from effects import SUPPORTED, UnsupportedEffect, apply_frame_effects

# Preview: only the first seconds
PREVIEW_SECONDS = float(os.getenv("VIDEO_PREVIEW_SECONDS", "3"))

# Allowed playback speed factors
MIN_SPEED = 0.25
MAX_SPEED = 5.0


class InvalidVideo(Exception):
    """File is not a readable video (corrupted, no video stream, ...)."""


class InvalidTrim(Exception):
    """Trim parameters outside the video duration or with end before start."""


class InvalidSpeed(Exception):
    """Speed factor outside the allowed range or not numeric."""


class ProcessingError(Exception):
    """ffmpeg failure while decoding or encoding."""


def probe(path: str, prefer_video_duration: bool = False) -> dict:
    """Reads the video characteristics with ffprobe."""
    cmd = [
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", path,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise InvalidVideo(f"Unreadable video file: {res.stderr.strip()[:200]}")

    data = json.loads(res.stdout or "{}")
    streams = data.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if video is None:
        raise InvalidVideo("The file has no video stream")

    fmt = data.get("format", {})
    duration = float(
        (video.get("duration") if prefer_video_duration else None)
        or fmt.get("duration") or video.get("duration") or 0
    )
    if duration <= 0:
        raise InvalidVideo("Could not determine the video duration")

    fps_str = video.get("avg_frame_rate") or video.get("r_frame_rate") or "0/1"
    try:
        fps = float(Fraction(fps_str))
    except (ZeroDivisionError, ValueError):
        fps = 0.0
    if fps <= 0:
        fps_str, fps = "25/1", 25.0

    return {
        "duration": duration,
        "width": int(video["width"]),
        "height": int(video["height"]),
        "fps": fps,
        "fps_str": fps_str,
        "video_codec": video.get("codec_name"),
        "audio_codec": audio.get("codec_name") if audio else None,
        "has_audio": audio is not None,
        "format_name": fmt.get("format_name"),
        "size_bytes": int(fmt.get("size") or os.path.getsize(path)),
    }


def resolve_trim(tools: list, duration: float) -> tuple:
    """Composes the pipeline trims, in order, into one [start, end] window in seconds.

    Each trim's times are relative to the video as it is at that point of the
    pipeline (after the previous trims).
    """
    start, end = 0.0, float(duration)
    for tool in tools:
        if tool.get("procedure") != "trim":
            continue
        params = tool.get("params") or {}
        try:
            t_start = float(params.get("start", 0))
            t_end = float(params.get("end"))
        except (TypeError, ValueError):
            raise InvalidTrim("Trim requires numeric start and end (seconds)")
        length = end - start
        if t_start < 0 or t_end <= t_start:
            raise InvalidTrim("Trim end must be after its start")
        if t_start >= length or t_end > length + 1e-3:
            raise InvalidTrim(
                f"Trim [{t_start}, {t_end}] s is outside the video duration ({length:.2f} s)"
            )
        start, end = start + t_start, start + min(t_end, length)
    return start, end


def resolve_speed(tools: list) -> float:
    """Combined playback speed of the pipeline (several speed effects multiply)."""
    factor = 1.0
    for tool in tools:
        if tool.get("procedure") != "speed":
            continue
        try:
            f = float((tool.get("params") or {}).get("factor"))
        except (TypeError, ValueError):
            raise InvalidSpeed("Speed requires a numeric factor")
        if not MIN_SPEED <= f <= MAX_SPEED:
            raise InvalidSpeed(f"Speed must be between {MIN_SPEED}x and {MAX_SPEED}x (got {f}x)")
        factor *= f
    return factor


def atempo_chain(factor: float) -> str:
    """ffmpeg atempo filters for `factor` (each atempo stage must be in [0.5, 2])."""
    stages = []
    while factor > 2.0:
        stages.append(2.0)
        factor /= 2.0
    while factor < 0.5:
        stages.append(0.5)
        factor /= 0.5
    stages.append(factor)
    return ",".join(f"atempo={s:.6f}" for s in stages)


def is_terminal_tool(tool: dict) -> bool:
    proc = tool.get("procedure")
    if proc in {"extract_frames", "convert"}:
        return True
    if proc == "audio" and (tool.get("params") or {}).get("mode") == "extract":
        return True
    return False


def validate_tools(tools: list) -> None:
    terminals = [i for i, tool in enumerate(tools) if is_terminal_tool(tool)]
    if terminals:
        from frame_extraction import InvalidExtraction, validate_params
        from convert import InvalidConvert, validate_convert_params
        from audio import InvalidAudio, validate_audio_params

        if len(terminals) > 1:
            if all(tools[i].get("procedure") == "extract_frames" for i in terminals):
                raise InvalidExtraction("Frame extraction must appear once, at the end of the pipeline")
            if all(tools[i].get("procedure") == "convert" for i in terminals):
                raise InvalidConvert("Format conversion must appear once, at the end of the pipeline")
            if all(tools[i].get("procedure") == "audio" for i in terminals):
                raise InvalidAudio("Audio extraction must appear once, at the end of the pipeline")
            raise UnsupportedEffect(
                "Only one terminal operation (extract_frames, convert, or audio extract) is allowed"
            )
        if terminals[0] != len(tools) - 1:
            term_name = tools[terminals[0]].get("procedure")
            if term_name == "extract_frames":
                raise InvalidExtraction("Frame extraction must appear once, at the end of the pipeline")
            if term_name == "convert":
                raise InvalidConvert("Format conversion must appear once, at the end of the pipeline")
            raise InvalidAudio("Audio extraction must appear once, at the end of the pipeline")

        term = tools[-1]
        if term.get("procedure") == "extract_frames":
            validate_params(term.get("params", {}))
        elif term.get("procedure") == "convert":
            validate_convert_params(term.get("params", {}))
        elif term.get("procedure") == "audio":
            validate_audio_params(term.get("params", {}))

    allowed = SUPPORTED | {"subtitles", "extract_frames", "convert", "audio"}
    for tool in tools:
        proc = tool.get("procedure")
        if proc not in allowed:
            raise UnsupportedEffect(
                f"Effect '{proc}' is not available for video"
            )
        if proc == "audio":
            from audio import validate_audio_params
            validate_audio_params(tool.get("params", {}))
        if proc == "convert":
            from convert import validate_convert_params
            validate_convert_params(tool.get("params", {}))


def _process_video(input_path: str, output_path: str, tools: list,
                  progress_cb=None, preview: bool = False) -> dict:
    """Applies `tools` (ordered) to the video at `input_path` and writes MP4 to `output_path`.

    `progress_cb(percent: int)` is called as frames are processed.
    On failure no partial file is left at `output_path`.
    The original is never modified.
    """
    validate_tools(tools)
    speed = resolve_speed(tools)
    info = probe(input_path)
    start, end = resolve_trim(tools, info["duration"])
    if preview:
        # the preview shows PREVIEW_SECONDS of output, i.e. PREVIEW_SECONDS * speed of source
        end = min(end, start + PREVIEW_SECONDS * speed)
    duration = end - start

    w, h = info["width"], info["height"]
    frame_bytes = w * h * 3
    expected_frames = max(1, round(duration / speed * info["fps"]))

    # rescale timestamps by the speed factor, then resample to the original frame rate
    # (frames are dropped when speeding up and duplicated when slowing down)
    decode_cmd = [
        "ffmpeg", "-v", "error", "-ss", f"{start:.3f}", "-t", f"{duration:.3f}",
        "-i", input_path, "-map", "0:v:0", "-an",
        "-vf", f"setpts=PTS/{speed:.6f},fps={info['fps_str']}",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ]

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    tmp_out = output_path + ".part.mp4"
    dec_err = tempfile.TemporaryFile()
    enc_err = tempfile.TemporaryFile()
    decoder = subprocess.Popen(decode_cmd, stdout=subprocess.PIPE, stderr=dec_err)
    encoder = None
    frames = 0
    last_pct = -1

    try:
        while True:
            raw = decoder.stdout.read(frame_bytes)
            if len(raw) < frame_bytes:
                break
            frame = Image.frombytes("RGB", (w, h), raw)
            out = apply_frame_effects(frame, tools)

            if encoder is None:
                encoder = _start_encoder(input_path, tmp_out, out.size, info,
                                         start, duration, speed, enc_err)
            encoder.stdin.write(out.tobytes())
            frames += 1

            pct = min(99, int(frames * 100 / expected_frames))
            if progress_cb and pct != last_pct and (pct - last_pct >= 2 or pct == 99):
                last_pct = pct
                progress_cb(pct)

        decoder.stdout.close()
        if decoder.wait() != 0:
            raise ProcessingError(_read(dec_err) or "Failed to decode the video")
        if encoder is None:
            raise InvalidVideo("The video has no readable frames in the requested window")
        encoder.stdin.close()
        if encoder.wait() != 0:
            raise ProcessingError(_read(enc_err) or "Failed to encode the video")

        os.replace(tmp_out, output_path)
    except BaseException:
        for p in (decoder, encoder):
            if p and p.poll() is None:
                p.kill()
                p.wait()
        if os.path.exists(tmp_out):
            os.remove(tmp_out)
        raise
    finally:
        dec_err.close()
        enc_err.close()

    if progress_cb:
        progress_cb(100)

    result = probe(output_path)
    result["frames"] = frames
    return result


def _start_encoder(input_path, out_path, size, info, start, duration, speed, err_file):
    ow, oh = size
    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{ow}x{oh}",
        "-r", info["fps_str"], "-i", "-",
    ]
    if info["has_audio"]:
        # same time window as the video => audio in sync with the picture
        cmd += ["-ss", f"{start:.3f}", "-t", f"{duration:.3f}", "-i", input_path,
                "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "128k"]
        if abs(speed - 1.0) > 1e-6:
            # same speed factor on the audio => still in sync with the picture
            cmd += ["-af", atempo_chain(speed)]
    else:
        cmd += ["-map", "0:v:0"]
    cmd += [
        # H.264/yuv420p requires even dimensions
        "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        "-shortest", "-f", "mp4", out_path,
    ]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=err_file)


def _read(f) -> str:
    f.seek(0)
    return f.read().decode(errors="replace").strip()[-500:]


def process_video(input_path: str, output_path: str, tools: list,
                  progress_cb=None, preview: bool = False) -> dict:
    """Run ordered video stages, keeping fast paths for single operations.

    Stage-breaking operations (subtitles, audio remove/replace) and terminal
    operations (extract_frames, convert, audio extract) run in order. Contiguous
    ordinary frame/trim/speed effects share one decode/encode pass. Work stays
    temporary until the entire pipeline succeeds.
    """
    validate_tools(tools)
    cb = progress_cb or (lambda _: None)

    # Terminal operations (must be last in the pipeline).
    if tools and is_terminal_tool(tools[-1]):
        terminal = tools[-1]
        term_proc = terminal.get("procedure")
        term_params = terminal.get("params") or {}
        preceding = tools[:-1]

        def run_terminal(src_path, src_info, is_only, prog):
            if term_proc == "extract_frames":
                from frame_extraction import extract_frames
                return extract_frames(src_path, output_path, src_info, term_params, prog, preview=preview)
            if term_proc == "convert":
                from convert import convert_video
                return convert_video(
                    src_path, output_path, src_info, term_params, prog,
                    is_only_step=is_only, preview=preview, preview_seconds=PREVIEW_SECONDS,
                )
            from audio import extract_audio
            return extract_audio(
                src_path, output_path, src_info, term_params, prog,
                preview=preview, preview_seconds=PREVIEW_SECONDS,
            )

        if not preceding:
            return run_terminal(
                input_path,
                probe(input_path, prefer_video_duration=(term_proc == "extract_frames")),
                is_only=True,
                prog=cb,
            )

        target = Path(output_path).resolve()
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="terminal-source-", dir=target.parent) as work:
            edited = str(Path(work) / "edited.mp4")
            # Extraction samples the full edited timeline; convert/audio extract preview can stay short.
            edited_preview = preview and term_proc != "extract_frames"
            info = process_video(
                input_path, edited, preceding,
                lambda pct: cb(int(pct * 0.75)),
                preview=edited_preview,
            )
            return run_terminal(
                edited, info, is_only=False,
                prog=lambda pct: cb(75 + int(pct * 0.25)),
            )

    # Single-step fast paths for audio remove/replace (enables H.264 stream copy).
    if len(tools) == 1 and tools[0].get("procedure") == "audio":
        from audio import remove_audio, replace_audio
        params = tools[0].get("params") or {}
        info = probe(input_path)
        if params.get("mode") == "remove":
            return remove_audio(
                input_path, output_path, info, cb,
                is_only_step=True, preview=preview, preview_seconds=PREVIEW_SECONDS,
            )
        if params.get("mode") == "replace":
            return replace_audio(
                input_path, output_path, info, params, cb,
                is_only_step=True, preview=preview, preview_seconds=PREVIEW_SECONDS,
            )

    # Fast path: only ordinary frame/trim/speed effects (single decode/encode pass).
    if not any(t.get("procedure") in {"subtitles", "audio"} for t in tools):
        return _process_video(input_path, output_path, tools, progress_cb, preview)

    from subtitles import caption_video
    from audio import remove_audio, replace_audio

    stages, pending = [], []
    for tool in tools:
        proc = tool.get("procedure")
        if proc in {"subtitles", "audio"}:
            # Normalize the first input to MP4/H.264 before captions/audio stages.
            if pending or not stages:
                stages.append(pending)
                pending = []
            stages.append(tool)
        else:
            pending.append(tool)
    if pending:
        stages.append(pending)

    # A preview is the first seconds of the final timeline. Cutting the initial
    # input before a later trim/speed would discard needed frames or produce the
    # wrong preview length. Keep preceding stages complete until the final
    # temporal stage; ordinary pipelines still limit input before recognition.
    preview_stage = max(
        (index for index, stage in enumerate(stages)
         if isinstance(stage, list) and any(
             tool.get("procedure") in {"trim", "speed"} for tool in stage)),
        default=0,
    )

    target = Path(output_path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="stages-", dir=target.parent) as work:
        current = input_path
        for index, stage in enumerate(stages):
            next_path = str(Path(work) / f"stage-{index}.mp4")

            def progress(percent, _idx=index):
                cb(min(99, int((_idx + percent / 100) * 100 / len(stages))))

            progress(0)
            if isinstance(stage, dict) and stage.get("procedure") == "subtitles":
                caption_video(current, next_path, probe(current), progress)
            elif isinstance(stage, dict) and stage.get("procedure") == "audio":
                params = stage.get("params") or {}
                cur_info = probe(current)
                if params.get("mode") == "remove":
                    remove_audio(
                        current, next_path, cur_info, progress,
                        is_only_step=False, preview=False,
                    )
                elif params.get("mode") == "replace":
                    replace_audio(
                        current, next_path, cur_info, params, progress,
                        is_only_step=False, preview=False,
                    )
            else:
                _process_video(current, next_path, stage, progress,
                               preview=preview and index == preview_stage)
            current = next_path
        result = probe(current)
        result["frames"] = max(1, round(result["duration"] * result["fps"]))
        result["output_type"] = "video"
        result["output_path"] = str(target)
        os.replace(current, target)
    cb(100)
    return result


def process_concat(concat_spec: dict, output_path: str,
                   progress_cb=None, preview: bool = False) -> dict:
    """Processes per-clip pipelines, concatenates them, and runs post-concat tools."""
    from concat import InvalidConcat, MIN_CLIPS, concat_videos

    if not isinstance(concat_spec, dict):
        raise InvalidConcat("Concat specification must be an object")
    inputs = concat_spec.get("inputs") or []
    post_tools = concat_spec.get("postTools") or []
    source_video_ids = concat_spec.get("sourceVideoIds") or []

    if len(inputs) < MIN_CLIPS:
        raise InvalidConcat(f"At least {MIN_CLIPS} videos are required to concatenate")
    if post_tools:
        validate_tools(post_tools)

    cb = progress_cb or (lambda _: None)
    target = Path(output_path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    has_post = len(post_tools) > 0
    has_extract = has_post and post_tools[-1].get("procedure") == "extract_frames"

    with tempfile.TemporaryDirectory(prefix="concat-work-", dir=target.parent) as work:
        clip_paths = []
        clip_infos = []
        total_inputs = len(inputs)
        for idx, item in enumerate(inputs):
            src_uri = item.get("inputImageURI")
            if not src_uri or not os.path.isfile(src_uri):
                raise InvalidVideo(f"Input clip {idx + 1} not found")
            clip_tools = item.get("tools") or []
            base_pct = int(idx * 50 / total_inputs)
            next_pct = int((idx + 1) * 50 / total_inputs)
            if clip_tools:
                clip_out = str(Path(work) / f"clip-{idx}.mp4")
                info = process_video(
                    src_uri, clip_out, clip_tools,
                    progress_cb=lambda p, b=base_pct, n=next_pct: cb(b + int(p * (n - b) / 100)),
                    preview=False,
                )
                clip_paths.append(clip_out)
                clip_infos.append(info)
            else:
                clip_paths.append(src_uri)
                clip_infos.append(probe(src_uri))
                cb(next_pct)

        joined_path = str(Path(work) / "joined.mp4") if has_post else str(target)
        join_end = 75 if has_post else 100
        join_result = concat_videos(
            clip_paths, clip_infos, joined_path,
            progress_cb=lambda p: cb(50 + int(p * (join_end - 50) / 100)),
            preview=preview and not has_post,
            preview_seconds=PREVIEW_SECONDS,
        )

        if has_post:
            final_result = process_video(
                joined_path, str(target), post_tools,
                progress_cb=lambda p: cb(75 + int(p * 25 / 100)),
                preview=preview,
            )
            final_result["source_video_ids"] = source_video_ids
            return final_result

        join_result["source_video_ids"] = source_video_ids
        return join_result
