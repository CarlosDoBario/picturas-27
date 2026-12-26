"""Unit and FFmpeg integration tests for video concatenation."""
import shutil

import pytest

from concat import InvalidConcat, build_concat_command, normalize_video_filter, silence_audio_filter
from video_processor import process_concat

HAS_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def test_concat_command_normalizes_resolution_and_inserts_silence():
    infos = [
        {"width": 1280, "height": 720, "fps_str": "30/1", "duration": 4.0, "has_audio": True},
        {"width": 640, "height": 480, "fps_str": "25/1", "duration": 2.5, "has_audio": False},
    ]
    cmd, has_audio = build_concat_command(["a.mp4", "b.mp4"], infos, "out.mp4")
    assert has_audio is True
    fc = cmd[cmd.index("-filter_complex") + 1]
    assert "scale=1280:720:force_original_aspect_ratio=decrease" in fc
    assert "pad=1280:720:(ow-iw)/2:(oh-ih)/2" in fc
    assert "setpts=PTS-STARTPTS" in fc
    assert "asetpts=PTS-STARTPTS" in fc
    assert "anullsrc=r=48000:cl=stereo,atrim=duration=2.500" in fc
    assert "concat=n=2:v=1:a=1[vc][ac]" in fc


def test_concat_validation_rejects_fewer_than_two():
    with pytest.raises(InvalidConcat, match="At least 2"):
        build_concat_command(["only.mp4"], [{"width": 320, "height": 240, "fps_str": "25/1", "duration": 2.0}], "out.mp4")
    assert "pad=320:240" in normalize_video_filter(319, 239, "25/1")
    assert "duration=1.500" in silence_audio_filter(1.5)


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed on host")
def test_concat_heterogeneous_clips_and_silent_clip(sample_video, silent_video, tmp_path):
    res = process_concat(
        {
            "inputs": [
                {"inputImageURI": sample_video, "tools": [{"procedure": "trim", "params": {"start": 0, "end": 2}}]},
                {"inputImageURI": silent_video, "tools": []},
                {"inputImageURI": sample_video, "tools": [{"procedure": "trim", "params": {"start": 0, "end": 1}}]},
            ],
            "postTools": [],
            "sourceVideoIds": ["v1", "v2", "v1"],
        },
        str(tmp_path / "joined.mp4"),
    )
    assert res["output_type"] == "video"
    assert res["has_audio"] is True
    assert res["duration"] == pytest.approx(5.0, abs=0.35)
    assert res["source_video_ids"] == ["v1", "v2", "v1"]
