"""Unit and FFmpeg integration tests for format/codec/quality/resolution conversion."""
import shutil
from pathlib import Path

import pytest

from convert import (
    InvalidConvert,
    build_convert_command,
    can_stream_copy,
    validate_convert_params,
)
from video_processor import probe, process_video

HAS_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def test_validate_convert_matrix_and_defaults():
    norm = validate_convert_params({"format": "mp4"})
    assert norm == {
        "format": "mp4",
        "videoCodec": "h264",
        "audioCodec": "aac",
        "quality": "medium",
        "resolution": "original",
    }
    avi = validate_convert_params({"format": "avi", "quality": "low", "resolution": "480p"})
    assert avi["videoCodec"] == "mpeg4" and avi["audioCodec"] == "mp3"

    webm = validate_convert_params({"format": "webm", "videoCodec": "vp9", "audioCodec": "opus"})
    assert webm["format"] == "webm"


@pytest.mark.parametrize("params", [
    None,
    {"format": "wmv"},
    {"format": "mp4", "videoCodec": "vp9"},
    {"format": "webm", "audioCodec": "aac"},
    {"format": "avi", "quality": "insane"},
    {"format": "mov", "resolution": "8k"},
])
def test_validate_convert_rejects_invalid(params):
    with pytest.raises(InvalidConvert):
        validate_convert_params(params)


def test_stream_copy_decision_and_command():
    info = {"duration": 5.0, "video_codec": "h264", "audio_codec": "aac", "has_audio": True}
    norm = validate_convert_params({"format": "mov"})
    assert can_stream_copy(info, norm, is_only_step=True) is True
    assert can_stream_copy(info, norm, is_only_step=False) is False

    cmd, mode = build_convert_command("/tmp/in.mp4", "/tmp/out.mov", info, norm, is_only_step=True)
    assert mode == "remux"
    assert "-c:v" in cmd and cmd[cmd.index("-c:v") + 1] == "copy"

    reencode = validate_convert_params({"format": "mov", "quality": "high"})
    assert can_stream_copy(info, reencode, is_only_step=True) is False
    cmd2, mode2 = build_convert_command("/tmp/in.mp4", "/tmp/out.mov", info, reencode, is_only_step=True)
    assert mode2 == "transcode"
    assert "libx264" in cmd2


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed on host")
def test_convert_mp4_to_mov_remux_and_avi_transcode(sample_video, tmp_path):
    mov_res = process_video(
        sample_video,
        str(tmp_path / "out.mp4"),
        [{"procedure": "convert", "params": {"format": "mov"}}],
    )
    assert mov_res["output_path"].endswith(".mov")
    assert mov_res["convert_mode"] == "remux"
    assert mov_res["video_codec"] == "h264"
    assert mov_res["duration"] == pytest.approx(4, abs=0.2)

    avi_res = process_video(
        sample_video,
        str(tmp_path / "out2.mp4"),
        [{"procedure": "convert", "params": {"format": "avi", "quality": "medium", "resolution": "360p"}}],
    )
    assert avi_res["output_path"].endswith(".avi")
    assert avi_res["convert_mode"] == "transcode"
    assert avi_res["video_codec"] == "mpeg4"
    assert avi_res["audio_codec"] == "mp3"
    assert probe(avi_res["output_path"])["has_audio"] is True

    # Preview of non-browser format produces MP4
    prev = process_video(
        sample_video,
        str(tmp_path / "prev.mp4"),
        [{"procedure": "convert", "params": {"format": "avi"}}],
        preview=True,
    )
    assert prev["output_path"].endswith(".mp4")
    assert prev["duration"] <= 3.3
