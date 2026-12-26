// Video support in the projects orchestrator.
// Media type detection, reading the characteristics with ffprobe and
// validation against the profile limits.
const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { v4: uuidv4 } = require("uuid");

// Accepted input containers and codecs
const VIDEO_EXTENSIONS = [".mp4", ".mov", ".webm", ".avi", ".mkv"];
const VIDEO_MIMES = [
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-msvideo",
  "video/avi",
  "video/x-matroska",
];
const ALLOWED_VIDEO_CODECS = ["h264", "hevc", "vp8", "vp9", "av1", "mpeg4"];

// Accepted replacement audio tracks
const AUDIO_EXTENSIONS = [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"];
const AUDIO_MIMES = [
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/mp4",
  "audio/x-m4a",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
];

// Container -> allowed codecs (first entry is the default)
const CONVERT_MATRIX = {
  mp4: { ext: "mp4", video: ["h264"], audio: ["aac", "mp3", "none"] },
  mov: { ext: "mov", video: ["h264"], audio: ["aac", "mp3", "none"] },
  avi: { ext: "avi", video: ["mpeg4", "h264"], audio: ["mp3", "aac", "none"] },
  webm: { ext: "webm", video: ["vp9"], audio: ["opus", "none"] },
  mkv: { ext: "mkv", video: ["h264", "mpeg4", "vp9"], audio: ["aac", "mp3", "opus", "none"] },
};
const CONVERT_QUALITIES = ["high", "medium", "low"];
const CONVERT_RESOLUTIONS = {
  original: null,
  "1080p": { maxWidth: 1920, maxHeight: 1080 },
  "720p": { maxWidth: 1280, maxHeight: 720 },
  "480p": { maxWidth: 854, maxHeight: 480 },
  "360p": { maxWidth: 640, maxHeight: 360 },
};

const AUDIO_MODES = ["remove", "extract", "replace"];
const AUDIO_EXTRACT_FORMATS = { mp3: "mp3", aac: "m4a", wav: "wav" };
const AUDIO_FIT_MODES = ["shortest", "loop", "pad"];

// Effects the video worker can apply
const VIDEO_TOOLS = [
  "brightness", "contrast", "saturation", "rotate", "resize",
  "binarization", "cut", "border", "trim", "speed", "subtitles",
  "extract_frames", "convert", "concat", "audio",
];
// Effects that only exist for video (images ignore them)
const VIDEO_ONLY_TOOLS = ["trim", "speed", "subtitles", "extract_frames", "convert", "concat", "audio"];

// Effects that belong to the video they were defined on (params.imgId),
// because their values only make sense for that video
const PER_VIDEO_TOOLS = ["trim", "speed"];

const num = (name, def) => {
  const v = parseFloat(process.env[name]);
  return Number.isFinite(v) ? v : def;
};

// Per-profile limits, configurable through environment variables.
// Anonymous users cannot edit video.
const VIDEO_LIMITS = {
  anonymous: null,
  free: {
    maxDurationS: num("VIDEO_FREE_MAX_DURATION_S", 60),
    maxSizeMB: num("VIDEO_FREE_MAX_SIZE_MB", 100),
    maxWidth: 1920,
    maxHeight: 1080,
    maxConcatClips: num("VIDEO_FREE_MAX_CONCAT_CLIPS", 10),
    maxAudioSizeMB: num("VIDEO_FREE_MAX_AUDIO_SIZE_MB", 25),
  },
  premium: {
    maxDurationS: num("VIDEO_PREMIUM_MAX_DURATION_S", 600),
    maxSizeMB: num("VIDEO_PREMIUM_MAX_SIZE_MB", 1024),
    maxWidth: 3840,
    maxHeight: 2160,
    maxConcatClips: num("VIDEO_PREMIUM_MAX_CONCAT_CLIPS", 50),
    maxAudioSizeMB: num("VIDEO_PREMIUM_MAX_AUDIO_SIZE_MB", 100),
  },
};

function isTerminalTool(tool) {
  if (!tool) return false;
  if (tool.procedure === "extract_frames" || tool.procedure === "convert") return true;
  if (tool.procedure === "audio" && tool.params && tool.params.mode === "extract") return true;
  return false;
}

function isAudioFile(originalname, mimetype) {
  const ext = path.extname(originalname || "").toLowerCase();
  return AUDIO_EXTENSIONS.includes(ext) || (mimetype || "").startsWith("audio/");
}

function isVideoFile(originalname, mimetype) {
  const ext = path.extname(originalname || "").toLowerCase();
  return VIDEO_EXTENSIONS.includes(ext) || (mimetype || "").startsWith("video/");
}

function isVideoMedia(img) {
  return img && img.media_type === "video";
}

// Result name: edited video defaults to MP4, or uses the requested output extension
function videoOutputName(originalname, ext = "mp4") {
  const base = path.basename(originalname, path.extname(originalname));
  return `${base}.${ext}`;
}

function ffprobe(filePath) {
  return new Promise((resolve, reject) => {
    execFile(
      "ffprobe",
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(new Error("Unreadable or corrupted video file"));
        try {
          resolve(JSON.parse(stdout));
        } catch (e) {
          reject(new Error("Unreadable or corrupted video file"));
        }
      }
    );
  });
}

// Reads the characteristics of an in-memory video
async function probeVideoBuffer(buffer, originalname) {
  const tmp = path.join(os.tmpdir(), `${uuidv4()}${path.extname(originalname || ".mp4")}`);
  fs.writeFileSync(tmp, buffer);
  try {
    const data = await ffprobe(tmp);
    const streams = data.streams || [];
    const video = streams.find((s) => s.codec_type === "video");
    const audio = streams.find((s) => s.codec_type === "audio");
    if (!video) throw new Error("The file has no video stream");

    const duration = parseFloat((data.format || {}).duration || video.duration || "0");
    const [n, d] = String(video.avg_frame_rate || video.r_frame_rate || "0/1").split("/");
    const fps = parseFloat(d) ? parseFloat(n) / parseFloat(d) : 0;

    return {
      duration,
      width: video.width,
      height: video.height,
      fps: Math.round(fps * 100) / 100,
      video_codec: video.codec_name,
      audio_codec: audio ? audio.codec_name : null,
      format_name: (data.format || {}).format_name,
      size_bytes: buffer.length,
    };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Reads the characteristics of an in-memory audio file
async function probeAudioBuffer(buffer, originalname) {
  const tmp = path.join(os.tmpdir(), `${uuidv4()}${path.extname(originalname || ".mp3")}`);
  fs.writeFileSync(tmp, buffer);
  try {
    const data = await ffprobe(tmp);
    const audio = (data.streams || []).find((s) => s.codec_type === "audio");
    if (!audio) throw new Error("The file has no audio stream");
    const duration = parseFloat((data.format || {}).duration || audio.duration || "0");
    return {
      duration: Number.isFinite(duration) ? duration : 0,
      audio_codec: audio.codec_name || null,
      format_name: (data.format || {}).format_name || null,
      size_bytes: buffer.length,
    };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function validateAudioTrack(meta, originalname, mimetype, userType) {
  const ext = path.extname(originalname || "").toLowerCase();
  if (!AUDIO_EXTENSIONS.includes(ext) && !AUDIO_MIMES.includes(mimetype)) {
    return `Unsupported audio format. Accepted formats: ${AUDIO_EXTENSIONS.join(", ")}`;
  }
  if (!(meta.duration > 0)) {
    return "Could not determine the audio duration";
  }
  const limits = VIDEO_LIMITS[userType];
  if (!limits) {
    return "Anonymous users cannot upload audio tracks. Create an account to edit video.";
  }
  if (meta.size_bytes > limits.maxAudioSizeMB * 1024 * 1024) {
    return `The audio file is ${(meta.size_bytes / 1048576).toFixed(1)} MB and your profile limit is ${limits.maxAudioSizeMB} MB`;
  }
  if (meta.duration > limits.maxDurationS) {
    return `The audio file is ${meta.duration.toFixed(1)} s long and your profile limit is ${limits.maxDurationS} s`;
  }
  return null;
}

// Validates a video against the accepted formats and the profile limits.
// Returns null if accepted, or a message with the rejection reason.
function validateVideo(meta, originalname, mimetype, userType) {
  const ext = path.extname(originalname || "").toLowerCase();
  if (!VIDEO_EXTENSIONS.includes(ext) && !VIDEO_MIMES.includes(mimetype)) {
    return `Unsupported video format. Accepted formats: ${VIDEO_EXTENSIONS.join(", ")}`;
  }
  if (!ALLOWED_VIDEO_CODECS.includes(meta.video_codec)) {
    return `Unsupported video codec '${meta.video_codec}'. Accepted codecs: ${ALLOWED_VIDEO_CODECS.join(", ")}`;
  }
  if (!(meta.duration > 0)) {
    return "Could not determine the video duration";
  }

  const limits = VIDEO_LIMITS[userType];
  if (!limits) {
    return "Anonymous users cannot upload videos. Create an account to edit video.";
  }
  if (meta.duration > limits.maxDurationS) {
    return `The video is ${meta.duration.toFixed(1)} s long and your profile limit is ${limits.maxDurationS} s`;
  }
  if (meta.size_bytes > limits.maxSizeMB * 1024 * 1024) {
    return `The video is ${(meta.size_bytes / 1048576).toFixed(1)} MB and your profile limit is ${limits.maxSizeMB} MB`;
  }
  const longSide = Math.max(meta.width, meta.height);
  const shortSide = Math.min(meta.width, meta.height);
  if (longSide > limits.maxWidth || shortSide > limits.maxHeight) {
    return `Resolution ${meta.width}x${meta.height} exceeds your profile limit (${limits.maxWidth}x${limits.maxHeight})`;
  }
  return null;
}

// Pipeline tools that apply to images (video-only tools are skipped)
function imageTools(project) {
  return [...(project.tools || [])]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .filter((t) => !VIDEO_ONLY_TOOLS.includes(t.procedure));
}

// Trim and speed belong to the video they were defined on.
// Every other effect applies to all media of the project.
function appliesToVideo(tool, imgId) {
  if (!PER_VIDEO_TOOLS.includes(tool.procedure)) return true;
  const target = tool.params && tool.params.imgId;
  return !target || String(target) === String(imgId);
}

// The ordered pipeline of one video, sent to the video worker in a single message
function videoPipeline(project, imgId) {
  return [...(project.tools || [])]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .filter((t) => appliesToVideo(t, imgId))
    .map((t) => ({ procedure: t.procedure, params: t.params }));
}

// Pipeline effects that make no sense for video
function unsupportedVideoTools(project) {
  return (project.tools || [])
    .map((t) => t.procedure)
    .filter((p) => !VIDEO_TOOLS.includes(p));
}

// Extraction changes the output from video to images, so it must be terminal.
function validateFrameExtraction(tools) {
  const ordered = [...(tools || [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const extractors = ordered.filter((tool) => tool.procedure === "extract_frames");
  if (extractors.length === 0) return null;
  if (extractors.length !== 1) return "Only one frame extraction tool is allowed";
  const tool = extractors[0];
  if (ordered[ordered.length - 1] !== tool) return "Frame extraction must be the last tool in the pipeline";
  const params = tool.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return "Frame extraction parameters are required";
  if (params.imgId !== undefined) return "Frame extraction applies to all videos, not a single video";
  if (!["count", "interval"].includes(params.mode)) return "Frame extraction mode must be count or interval";
  if (!["png", "jpeg"].includes(params.format)) return "Frame extraction format must be png or jpeg";
  if (params.mode === "count" && (!Number.isInteger(params.count) || params.count < 1 || params.count > 100)) {
    return "Frame count must be an integer between 1 and 100";
  }
  if (params.mode === "interval" && (typeof params.interval !== "number" || !Number.isFinite(params.interval) || params.interval <= 0)) {
    return "Frame interval must be a positive number of seconds";
  }
  return null;
}

// Validates conversion parameters against the compatibility matrix and profile resolution limits.
function validateConvert(tool, userType, project = null, orderedTools = null) {
  const params = tool.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return "Conversion parameters are required";
  }
  if (params.imgId !== undefined) {
    return "Format conversion applies to all videos, not a single video";
  }
  const fmt = String(params.format || "").toLowerCase().trim();
  const spec = CONVERT_MATRIX[fmt];
  if (!spec) {
    return `Unsupported target format '${fmt}'. Supported: ${Object.keys(CONVERT_MATRIX).join(", ")}`;
  }
  const videoCodec = String(params.videoCodec || "auto").toLowerCase().trim();
  if (videoCodec !== "auto" && !spec.video.includes(videoCodec)) {
    return `Video codec '${videoCodec}' is not compatible with '${fmt}'. Allowed: ${spec.video.join(", ")}`;
  }
  const audioCodec = String(params.audioCodec || "auto").toLowerCase().trim();
  if (audioCodec !== "auto" && !spec.audio.includes(audioCodec)) {
    return `Audio codec '${audioCodec}' is not compatible with '${fmt}'. Allowed: ${spec.audio.join(", ")}`;
  }
  const quality = String(params.quality || "medium").toLowerCase().trim();
  if (!CONVERT_QUALITIES.includes(quality)) {
    return `Unsupported quality '${quality}'. Allowed: ${CONVERT_QUALITIES.join(", ")}`;
  }
  const resolution = String(params.resolution || "original").toLowerCase().trim();
  if (!Object.prototype.hasOwnProperty.call(CONVERT_RESOLUTIONS, resolution)) {
    return `Unsupported resolution '${resolution}'. Allowed: ${Object.keys(CONVERT_RESOLUTIONS).join(", ")}`;
  }
  const resBounds = CONVERT_RESOLUTIONS[resolution];
  const limits = userType ? VIDEO_LIMITS[userType] : null;
  if (resBounds && limits && (resBounds.maxWidth > limits.maxWidth || resBounds.maxHeight > limits.maxHeight)) {
    return `Target resolution ${resolution} exceeds your profile limit (${limits.maxWidth}x${limits.maxHeight})`;
  }
  // Reject no-op conversion when it is the only step and every project video already matches.
  const isSoleStep = Array.isArray(orderedTools) && orderedTools.length === 1;
  if (isSoleStep && project && Array.isArray(project.imgs) && quality === "medium" && resolution === "original") {
    const videos = project.imgs.filter(isVideoMedia);
    const targetV = videoCodec === "auto" ? spec.video[0] : videoCodec;
    const targetA = audioCodec === "auto" ? spec.audio[0] : audioCodec;
    if (videos.length > 0 && videos.every((v) => {
      const ext = path.extname(v.og_uri || "").toLowerCase().replace(/^\./, "");
      const meta = v.video || {};
      const sameContainer = ext === fmt;
      const sameV = meta.video_codec === targetV;
      const sameA = targetA === "none" ? !meta.audio_codec : (!meta.audio_codec || meta.audio_codec === targetA);
      return sameContainer && sameV && sameA;
    })) {
      return `Target format (${fmt.toUpperCase()}), codec, quality and resolution are identical to the source video. Choose a different option.`;
    }
  }
  return null;
}

// Validates audio management parameters (remove / extract / replace).
function validateAudioTool(tool, project) {
  const params = tool.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return "Audio management parameters are required";
  }
  if (params.imgId !== undefined) {
    return "Audio management applies to all videos, not a single video";
  }
  const mode = String(params.mode || "").toLowerCase().trim();
  if (!AUDIO_MODES.includes(mode)) {
    return `Invalid audio mode '${mode}'. Allowed: ${AUDIO_MODES.join(", ")}`;
  }
  if (mode === "extract") {
    const fmt = String(params.format || "mp3").toLowerCase().trim();
    if (!Object.prototype.hasOwnProperty.call(AUDIO_EXTRACT_FORMATS, fmt)) {
      return `Invalid audio extract format '${fmt}'. Allowed: ${Object.keys(AUDIO_EXTRACT_FORMATS).join(", ")}`;
    }
  }
  if (mode === "replace") {
    const fitMode = String(params.fitMode || "shortest").toLowerCase().trim();
    if (!AUDIO_FIT_MODES.includes(fitMode)) {
      return `Invalid audio fit mode '${fitMode}'. Allowed: ${AUDIO_FIT_MODES.join(", ")}`;
    }
    const vol = params.volume === undefined ? 1 : params.volume;
    if (typeof vol !== "number" || !Number.isFinite(vol) || vol < 0 || vol > 2) {
      return "Audio volume must be a number between 0 and 2";
    }
    if (!params.audioKey || typeof params.audioKey !== "string") {
      return "Audio replacement requires an uploaded project audio track";
    }
    if (project && Array.isArray(project.audioTracks)) {
      const exists = project.audioTracks.some((t) => t.storage_key === params.audioKey);
      if (!exists) {
        return "Selected audio track does not belong to this project";
      }
    }
  }
  return null;
}

// Validates concatenation parameters and clip limits against the project and profile.
function validateConcatTool(tool, project, userType) {
  const params = tool.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return "Concatenation parameters are required";
  }
  if (!Array.isArray(params.videoIds) || params.videoIds.length < 2) {
    return "At least two videos must be selected to join";
  }
  const limits = userType ? VIDEO_LIMITS[userType] : null;
  if (limits && params.videoIds.length > limits.maxConcatClips) {
    return `Too many videos (${params.videoIds.length}). Your profile limit is ${limits.maxConcatClips} clips.`;
  }
  if (project && Array.isArray(project.imgs)) {
    const byId = new Map(project.imgs.filter(isVideoMedia).map((img) => [String(img._id), img]));
    let totalDuration = 0;
    for (const id of params.videoIds) {
      const clip = byId.get(String(id));
      if (!clip) {
        return "One or more videos selected for joining are not available in this project";
      }
      totalDuration += (clip.video && Number(clip.video.duration)) || 0;
    }
    if (limits && totalDuration > limits.maxDurationS) {
      return `Combined duration (${totalDuration.toFixed(1)} s) exceeds your profile limit (${limits.maxDurationS} s)`;
    }
  }
  return null;
}

// Rejects audio remove/extract before charging quota if target videos have no audio stream.
function validateAudioPresence(tools, project, targetImgId = null) {
  const audioNeedsStream = (tools || []).some(
    (t) => t.procedure === "audio" && (t.params?.mode === "remove" || t.params?.mode === "extract")
  );
  if (!audioNeedsStream || !project) return null;
  const videos = (project.imgs || []).filter(isVideoMedia);
  if (videos.length === 0) return null;
  const candidates = targetImgId
    ? videos.filter((v) => String(v._id) === String(targetImgId))
    : videos;
  if (candidates.length === 0) return null;
  const anyWithAudio = candidates.some((v) => v.video && v.video.audio_codec);
  if (!anyWithAudio) {
    const op = (tools || []).find(
      (t) => t.procedure === "audio" && (t.params?.mode === "remove" || t.params?.mode === "extract")
    );
    const verb = op?.params?.mode === "extract" ? "extract" : "remove";
    return candidates.length === 1
      ? `This video has no audio stream to ${verb}.`
      : `None of the project videos contain an audio stream to ${verb}.`;
  }
  return null;
}

// Unified pipeline validator for all terminal/structural/video rules.
function validateVideoPipeline(tools, project = null, userType = null, targetImgId = null) {
  const ordered = [...(tools || [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  const concats = ordered.filter((t) => t.procedure === "concat");
  if (concats.length > 1) return "Only one join (concat) operation is allowed in the pipeline";
  if (concats.length === 1) {
    const err = validateConcatTool(concats[0], project, userType);
    if (err) return err;
  }

  const terminals = ordered.filter(isTerminalTool);
  if (terminals.length > 1) {
    return "Only one terminal operation (extract frames, convert format, or extract audio) is allowed";
  }
  if (terminals.length === 1 && ordered[ordered.length - 1] !== terminals[0]) {
    const term = terminals[0];
    if (term.procedure === "extract_frames") return "Frame extraction must be the last tool in the pipeline";
    if (term.procedure === "convert") return "Format conversion must be the last tool in the pipeline";
    return "Audio extraction must be the last tool in the pipeline";
  }

  for (const tool of ordered) {
    if (tool.procedure === "extract_frames") {
      const err = validateFrameExtraction(ordered);
      if (err) return err;
    } else if (tool.procedure === "convert") {
      const err = validateConvert(tool, userType, project, ordered);
      if (err) return err;
    } else if (tool.procedure === "audio") {
      const err = validateAudioTool(tool, project);
      if (err) return err;
    }
  }

  if (project) {
    const audioErr = validateAudioPresence(ordered, project, targetImgId);
    if (audioErr) return audioErr;
  }

  return null;
}

// Splits a pipeline around its single concat step into preTools (per-clip) and postTools (on joined video).
function concatSplit(project) {
  const ordered = [...((project && project.tools) || [])]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const idx = ordered.findIndex((t) => t.procedure === "concat");
  if (idx < 0) return null;
  return {
    concatTool: ordered[idx],
    preTools: ordered.slice(0, idx),
    postTools: ordered.slice(idx + 1).map((t) => ({ procedure: t.procedure, params: t.params })),
  };
}

// Newly added effects run before any terminal step, regardless of client position.
function insertPipelineTool(tools, tool) {
  const ordered = [...(tools || [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const terminal = ordered.findIndex(isTerminalTool);
  const insertAt = terminal < 0 || isTerminalTool(tool) ? ordered.length : terminal;
  ordered.splice(insertAt, 0, tool);
  return ordered.map((item, position) => ({ ...(item.toObject ? item.toObject() : item), position }));
}

// One operation per applied effect, per video, regardless of duration.
// When concatenating, count pre-clip effects + 1 for concat + post-concat effects.
function videoOps(project) {
  const videos = (project.imgs || []).filter(isVideoMedia);
  const split = concatSplit(project);
  if (split) {
    const ids = (split.concatTool.params && Array.isArray(split.concatTool.params.videoIds))
      ? split.concatTool.params.videoIds
      : [];
    const preOps = ids.reduce((acc, id) => {
      const count = split.preTools.filter((t) => appliesToVideo(t, id)).length;
      return acc + count;
    }, 0);
    return preOps + 1 + split.postTools.length;
  }
  return videos.reduce((acc, img) => acc + videoPipeline(project, img._id).length, 0);
}

module.exports = {
  VIDEO_LIMITS,
  VIDEO_TOOLS,
  VIDEO_ONLY_TOOLS,
  VIDEO_EXTENSIONS,
  AUDIO_EXTENSIONS,
  CONVERT_MATRIX,
  CONVERT_QUALITIES,
  CONVERT_RESOLUTIONS,
  AUDIO_MODES,
  AUDIO_EXTRACT_FORMATS,
  AUDIO_FIT_MODES,
  isVideoFile,
  isAudioFile,
  isVideoMedia,
  isTerminalTool,
  videoOutputName,
  probeVideoBuffer,
  probeAudioBuffer,
  validateVideo,
  validateAudioTrack,
  imageTools,
  videoPipeline,
  unsupportedVideoTools,
  videoOps,
  validateFrameExtraction,
  validateConvert,
  validateAudioTool,
  validateConcatTool,
  validateAudioPresence,
  validateVideoPipeline,
  concatSplit,
  insertPipelineTool,
};
