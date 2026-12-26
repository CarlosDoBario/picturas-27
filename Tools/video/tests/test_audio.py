"""Unit and FFmpeg integration tests for audio management (remove, extract, replace)."""
import shutil
import subprocess

import pytest

from audio import InvalidAudio, NoAudioStream, validate_audio_params
from video_processor import process_video

HAS_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def test_validate_audio_params():
    assert validate_audio_params({"mode": "remove"}) == {"mode": "remove"}
    assert validate_audio_params({"mode": "extract", "format": "mp3"}) == {"mode": "extract", "format": "mp3"}
    assert validate_audio_params({"mode": "extract", "format": "wav"})["format"] == "wav"
    rep = validate_audio_params({"mode": "replace", "audioURI": "a.mp3", "fitMode": "loop", "volume": 1.5})
    assert rep["fitMode"] == "loop" and rep["volume"] == 1.5


@pytest.mark.parametrize("params", [
    None,
    {"mode": "invalid"},
    {"mode": "extract", "format": "flac"},
    {"mode": "replace"},
    {"mode": "replace", "audioURI": "a.mp3", "fitMode": "stretch"},
    {"mode": "replace", "audioURI": "a.mp3", "volume": -0.1},
    {"mode": "replace", "audioURI": "a.mp3", "volume": 2.5},
    {"mode": "replace", "audioURI": "a.mp3", "volume": True},
])
def test_validate_audio_rejects_invalid(params):
    with pytest.raises(InvalidAudio):
        validate_audio_params(params)


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed on host")
def test_audio_remove_uses_stream_copy_and_rejects_silent(sample_video, silent_video, tmp_path):
    res = process_video(
        sample_video,
        str(tmp_path / "muted.mp4"),
        [{"procedure": "audio", "params": {"mode": "remove"}}],
    )
    assert res["has_audio"] is False
    assert res["audio_mode"] == "remove:copy"
    assert res["duration"] == pytest.approx(4.0, abs=0.2)

    with pytest.raises(NoAudioStream):
        process_video(
            silent_video,
            str(tmp_path / "muted2.mp4"),
            [{"procedure": "audio", "params": {"mode": "remove"}}],
        )


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed on host")
def test_audio_extract_mp3_and_replace_track(sample_video, silent_video, tmp_path):
    extracted = process_video(
        sample_video,
        str(tmp_path / "audio.mp4"),
        [{"procedure": "audio", "params": {"mode": "extract", "format": "mp3"}}],
    )
    assert extracted["output_type"] == "audio"
    assert extracted["output_path"].endswith(".mp3")
    assert extracted["duration"] == pytest.approx(4.0, abs=0.2)

    tone = str(tmp_path / "tone.mp3")
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=880:duration=1", "-c:a", "libmp3lame", tone],
        check=True,
    )
    replaced = process_video(
        silent_video,
        str(tmp_path / "voiced.mp4"),
        [{"procedure": "audio", "params": {"mode": "replace", "audioURI": tone, "fitMode": "loop", "volume": 0.8}}],
    )
    assert replaced["output_type"] == "video"
    assert replaced["has_audio"] is True
    assert replaced["duration"] == pytest.approx(2.0, abs=0.2)
