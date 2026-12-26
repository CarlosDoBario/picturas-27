const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isVideoFile,
  isAudioFile,
  videoOutputName,
  imageTools,
  videoPipeline,
  unsupportedVideoTools,
  videoOps,
  validateConvert,
  validateAudioTool,
  validateConcatTool,
  validateAudioPresence,
  validateVideoPipeline,
  concatSplit,
  insertPipelineTool,
} = require('../utils/video');

const baseProject = () => ({
  imgs: [
    { _id: 'v1', media_type: 'video', video: { duration: 10, width: 1280, height: 720, fps: 30, video_codec: 'h264', audio_codec: 'aac' } },
    { _id: 'v2', media_type: 'video', video: { duration: 15, width: 640, height: 480, fps: 25, video_codec: 'mpeg4', audio_codec: null } },
    { _id: 'img1', media_type: 'image' },
  ],
  audioTracks: [
    { _id: 'a1', name: 'music.mp3', storage_key: 'track-1.mp3', duration: 20 },
  ],
  tools: [],
});

test('convert validates format/codec compatibility matrix and profile resolution limits', () => {
  assert.equal(validateConvert({ procedure: 'convert', params: { format: 'mp4', videoCodec: 'h264', audioCodec: 'aac', quality: 'high', resolution: '1080p' } }, 'free'), null);
  assert.equal(validateConvert({ procedure: 'convert', params: { format: 'avi', videoCodec: 'auto', audioCodec: 'auto', quality: 'low', resolution: '720p' } }, 'free'), null);
  assert.equal(validateConvert({ procedure: 'convert', params: { format: 'webm', videoCodec: 'vp9', audioCodec: 'opus', quality: 'medium', resolution: 'original' } }, 'free'), null);
  assert.equal(validateConvert({ procedure: 'convert', params: { format: 'mkv', videoCodec: 'h264', audioCodec: 'none', quality: 'medium', resolution: '480p' } }, 'free'), null);

  assert.match(validateConvert({ procedure: 'convert', params: { format: 'flv' } }, 'free'), /Unsupported target format/);
  assert.match(validateConvert({ procedure: 'convert', params: { format: 'mp4', videoCodec: 'vp9' } }, 'free'), /not compatible/);
  assert.match(validateConvert({ procedure: 'convert', params: { format: 'webm', audioCodec: 'mp3' } }, 'free'), /not compatible/);
  assert.match(validateConvert({ procedure: 'convert', params: { format: 'mp4', quality: 'ultra' } }, 'free'), /Unsupported quality/);
  assert.match(validateConvert({ procedure: 'convert', params: { format: 'mp4', resolution: '4k' } }, 'free'), /Unsupported resolution/);
  assert.match(validateConvert({ procedure: 'convert', params: { format: 'mp4', imgId: 'v1' } }, 'free'), /all videos/);

  // No-op conversion rejected when sole step and source video already matches (REQ-VID-CONVERT-004)
  const mp4Only = {
    imgs: [{ _id: 'v1', media_type: 'video', og_uri: './src/clip.mp4', video: { duration: 10, width: 1280, height: 720, fps: 30, video_codec: 'h264', audio_codec: 'aac' } }],
  };
  assert.match(
    validateConvert({ procedure: 'convert', params: { format: 'mp4', videoCodec: 'auto', audioCodec: 'auto', quality: 'medium', resolution: 'original' } }, 'free', mp4Only, [{ procedure: 'convert' }]),
    /identical to the source video/,
  );
  // Same container IS allowed when changing quality or resolution
  assert.equal(
    validateConvert({ procedure: 'convert', params: { format: 'mp4', videoCodec: 'auto', audioCodec: 'auto', quality: 'low', resolution: '720p' } }, 'free', mp4Only, [{ procedure: 'convert' }]),
    null,
  );
});

test('convert is terminal, unique, mutually exclusive with extract_frames and audio extract, and keeps ordinary edits before it', () => {
  const conv = { procedure: 'convert', params: { format: 'avi', videoCodec: 'auto', audioCodec: 'auto', quality: 'medium', resolution: 'original' } };
  const added = insertPipelineTool(
    insertPipelineTool([], conv),
    { procedure: 'brightness', params: { brightness: 1.2 } },
  );
  assert.deepEqual(added.map((t) => [t.procedure, t.position]), [['brightness', 0], ['convert', 1]]);
  assert.equal(validateVideoPipeline(added, baseProject(), 'free'), null);

  assert.match(
    validateVideoPipeline([...added].reverse().map((t, position) => ({ ...t, position })), baseProject(), 'free'),
    /last tool/,
  );
  assert.match(
    validateVideoPipeline([conv, { procedure: 'extract_frames', params: { mode: 'count', count: 4, interval: 2, format: 'png' } }], baseProject(), 'free'),
    /Only one terminal/,
  );
  assert.match(
    validateVideoPipeline([conv, { procedure: 'audio', params: { mode: 'extract', format: 'mp3' } }], baseProject(), 'free'),
    /Only one terminal/,
  );
});

test('concat allows duplicates, enforces profile clip/duration limits, splits pre/post tools, and counts videoOps', () => {
  const project = baseProject();
  const concatTool = { procedure: 'concat', params: { videoIds: ['v1', 'v2', 'v1'] } };
  assert.equal(validateConcatTool(concatTool, project, 'free'), null);
  assert.match(validateConcatTool({ procedure: 'concat', params: { videoIds: ['v1'] } }, project, 'free'), /At least two/);
  assert.match(validateConcatTool({ procedure: 'concat', params: { videoIds: ['v1', 'missing'] } }, project, 'free'), /not available/);

  const tooMany = Array(11).fill('v1');
  assert.match(validateConcatTool({ procedure: 'concat', params: { videoIds: tooMany } }, project, 'free'), /limit is 10/);
  assert.equal(validateConcatTool({ procedure: 'concat', params: { videoIds: tooMany } }, project, 'premium'), null);
  assert.match(
    validateConcatTool({ procedure: 'concat', params: { videoIds: Array(41).fill('v2') } }, project, 'premium'),
    /Combined duration/,
  );

  const tooLong = Array(7).fill('v1'); // 70 s > 60 s free limit
  assert.match(validateConcatTool({ procedure: 'concat', params: { videoIds: tooLong } }, project, 'free'), /exceeds your profile limit/);
  assert.equal(validateConcatTool({ procedure: 'concat', params: { videoIds: tooLong } }, project, 'premium'), null);

  project.tools = [
    { position: 0, procedure: 'brightness', params: { brightness: 1.1 } },
    { position: 1, procedure: 'trim', params: { imgId: 'v1', start: 0, end: 5 } },
    { position: 2, ...concatTool },
    { position: 3, procedure: 'convert', params: { format: 'mov' } },
  ];
  const split = concatSplit(project);
  assert.equal(split.preTools.length, 2);
  assert.equal(split.postTools.length, 1);
  assert.deepEqual(imageTools(project).map((t) => t.procedure), ['brightness']);
  assert.deepEqual(unsupportedVideoTools(project), []);
  // v1 (brightness+trim=2) + v2 (brightness=1) + v1 (brightness+trim=2) + concat (1) + convert (1) = 7
  assert.equal(videoOps(project), 7);
});

test('audio tool validates modes, project-owned tracks, silent-video rejection, and terminal extract placement', () => {
  const project = baseProject();
  assert.equal(validateAudioTool({ procedure: 'audio', params: { mode: 'remove' } }, project), null);
  assert.equal(validateAudioTool({ procedure: 'audio', params: { mode: 'extract', format: 'wav' } }, project), null);
  assert.equal(validateAudioTool({ procedure: 'audio', params: { mode: 'replace', audioKey: 'track-1.mp3', fitMode: 'loop', volume: 0.8 } }, project), null);

  assert.match(validateAudioTool({ procedure: 'audio', params: { mode: 'boost' } }, project), /Invalid audio mode/);
  assert.match(validateAudioTool({ procedure: 'audio', params: { mode: 'extract', format: 'ogg' } }, project), /Invalid audio extract format/);
  assert.match(validateAudioTool({ procedure: 'audio', params: { mode: 'replace', audioKey: 'foreign.mp3' } }, project), /does not belong/);
  assert.match(validateAudioTool({ procedure: 'audio', params: { mode: 'replace', audioKey: 'track-1.mp3', fitMode: 'stretch' } }, project), /Invalid audio fit mode/);
  assert.match(validateAudioTool({ procedure: 'audio', params: { mode: 'replace', audioKey: 'track-1.mp3', volume: 3 } }, project), /between 0 and 2/);

  // Silent video protection (UC-VID-002 / REQ-VID-AUDIO-002..003)
  assert.match(
    validateAudioPresence([{ procedure: 'audio', params: { mode: 'remove' } }], project, 'v2'),
    /no audio stream to remove/,
  );
  assert.equal(
    validateAudioPresence([{ procedure: 'audio', params: { mode: 'remove' } }], project, 'v1'),
    null,
  );
  // Project with at least one video with audio is allowed; all-silent project is rejected
  const oneSilent = { ...project, imgs: [project.imgs[1]] };
  assert.match(
    validateAudioPresence([{ procedure: 'audio', params: { mode: 'extract', format: 'mp3' } }], oneSilent),
    /no audio stream to extract/,
  );
  const allSilent = { ...project, imgs: [project.imgs[1], { ...project.imgs[1], _id: 'v3' }] };
  assert.match(
    validateAudioPresence([{ procedure: 'audio', params: { mode: 'extract', format: 'mp3' } }], allSilent),
    /None of the project videos/,
  );

  // Extract audio is terminal
  const inserted = insertPipelineTool(
    insertPipelineTool([], { procedure: 'audio', params: { mode: 'extract', format: 'mp3' } }),
    { procedure: 'rotate', params: { degrees: 90 } },
  );
  assert.deepEqual(inserted.map((t) => [t.procedure, t.position]), [['rotate', 0], ['audio', 1]]);
});

test('media detection and output naming support new video and audio formats', () => {
  assert.equal(isVideoFile('clip.avi', 'video/x-msvideo'), true);
  assert.equal(isVideoFile('clip.mkv', 'video/x-matroska'), true);
  assert.equal(isAudioFile('song.mp3', 'audio/mpeg'), true);
  assert.equal(isAudioFile('voice.m4a', 'audio/mp4'), true);
  assert.equal(isAudioFile('photo.png', 'image/png'), false);
  assert.equal(videoOutputName('clip.mp4', 'avi'), 'clip.avi');
  assert.equal(videoOutputName('clip.mov'), 'clip.mp4');
});
