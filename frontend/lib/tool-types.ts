export interface BinarizationToolParams {
  threshold: number; // 0-255
}

export interface BorderToolParams {
  borderWidth: number;
  r: number;
  g: number;
  b: number;
}

export interface BrightnessToolParams {
  brightness: number; // 0.0 - 2.0 (1.0 normal image)
}

export interface ContrastToolParams {
  contrastFactor: number; // 0.0 - 2.0 (1.0 normal image)
}

export interface CropToolParams {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface ResizeToolParams {
  width: number;
  height: number;
}

export interface RotateToolParams {
  degrees: number; // 0 - 360
}

// Trim (time cut, video only), in seconds
export interface TrimToolParams {
  start: number;
  end: number;
  // the video this trim belongs to: trim times only make sense per video
  imgId: string;
}

// Playback speed (video only), from 0.25x to 5x
export interface SpeedToolParams {
  factor: number;
  // the video this speed change belongs to
  imgId: string;
}

export interface SaturationToolParams {
  saturationFactor: number; // 0.0 - 2.0 (1.0 normal image)
}

export type ExpandMode = "reflect" | "edge" | "solid" | "generative";

export type ExpandAiParams = {
  // UI atual
  percent?: number; // 1..200

  top: number;
  right: number;
  bottom: number;
  left: number;

  // modos
  mode?: ExpandMode;

  // solid only
  color?: string;

  // RF40 generative
  prompt?: string;
  negativePrompt?: string;
  seed?: number;
  steps?: number;
  guidance?: number;
};

export interface ExtractFramesParams {
  mode: "count" | "interval";
  count: number;
  interval: number;
  format: "png" | "jpeg";
}

export type ConvertFormat = "mp4" | "mov" | "avi" | "webm" | "mkv";
export type ConvertVideoCodec = "auto" | "h264" | "mpeg4" | "vp9";
export type ConvertAudioCodec = "auto" | "aac" | "mp3" | "opus" | "none";
export type ConvertQuality = "high" | "medium" | "low";
export type ConvertResolution = "original" | "1080p" | "720p" | "480p" | "360p";

export interface ConvertToolParams {
  format: ConvertFormat;
  videoCodec: ConvertVideoCodec;
  audioCodec: ConvertAudioCodec;
  quality: ConvertQuality;
  resolution: ConvertResolution;
}

export interface ConcatToolParams {
  videoIds: string[];
}

export type AudioMode = "remove" | "extract" | "replace";
export type AudioExtractFormat = "mp3" | "aac" | "wav";
export type AudioFitMode = "shortest" | "loop" | "pad";

export interface AudioToolParams {
  mode: AudioMode;
  format?: AudioExtractFormat;
  audioKey?: string;
  audioName?: string;
  fitMode?: AudioFitMode;
  volume?: number;
}

export type ToolParams =
  | BinarizationToolParams
  | BorderToolParams
  | BrightnessToolParams
  | ContrastToolParams
  | CropToolParams
  | ResizeToolParams
  | RotateToolParams
  | SaturationToolParams
  | TrimToolParams
  | SpeedToolParams
  | ExpandAiParams
  | ExtractFramesParams
  | ConvertToolParams
  | ConcatToolParams
  | AudioToolParams
  | object;

export type ToolNames =
  | "border"
  | "brightness"
  | "contrast"
  | "cut"
  | "scale"
  | "saturation"
  | "binarization"
  | "rotate"
  | "resize"
  | "watermark"
  | "cut_ai"
  | "upgrade_ai"
  | "bg_remove_ai"
  | "text_ai"
  | "obj_ai"
  | "people_ai"
  | "expand_ai"
  | "trim"
  | "speed"
  | "subtitles"
  | "extract_frames"
  | "convert"
  | "concat"
  | "audio"
  | "project";
