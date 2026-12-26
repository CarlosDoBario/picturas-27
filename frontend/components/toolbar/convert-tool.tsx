"use client";

import { useEffect, useRef, useState } from "react";
import { FileOutput, LoaderCircle } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import {
  useCanEditProject,
  useCurrentImage,
  usePreview,
  useProjectInfo,
  useUnsavedChanges,
} from "@/providers/project-provider";
import { useSession } from "@/providers/session-provider";
import {
  useAddProjectTool,
  useDeleteProjectTool,
  usePreviewProjectResult,
  useUpdateProjectTool,
} from "@/lib/mutations/projects";
import { useToast } from "@/hooks/use-toast";
import { getErrorMessage } from "@/lib/error-messages";
import { isVideo } from "@/lib/projects";
import { useQueryClient } from "@tanstack/react-query";
import type {
  ConvertAudioCodec,
  ConvertFormat,
  ConvertQuality,
  ConvertResolution,
  ConvertToolParams,
  ConvertVideoCodec,
} from "@/lib/tool-types";

const FORMAT_OPTIONS: Record<
  ConvertFormat,
  { label: string; video: ConvertVideoCodec[]; audio: ConvertAudioCodec[]; browserPlayable: boolean }
> = {
  mp4: { label: "MP4", video: ["h264"], audio: ["aac", "mp3", "none"], browserPlayable: true },
  mov: { label: "MOV", video: ["h264"], audio: ["aac", "mp3", "none"], browserPlayable: false },
  avi: { label: "AVI", video: ["mpeg4", "h264"], audio: ["mp3", "aac", "none"], browserPlayable: false },
  webm: { label: "WebM", video: ["vp9"], audio: ["opus", "none"], browserPlayable: true },
  mkv: { label: "MKV", video: ["h264", "mpeg4", "vp9"], audio: ["aac", "mp3", "opus", "none"], browserPlayable: false },
};

const defaults: ConvertToolParams = {
  format: "mp4",
  videoCodec: "auto",
  audioCodec: "auto",
  quality: "medium",
  resolution: "original",
};

/**
 * Format, codec, quality and resolution conversion dialog (video-only, terminal).
 * Adapted from PL2-G4/UC-VID-011 (with resolution presets inspired by UC-VID-009).
 */
export default function ConvertTool({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [params, setParams] = useState<ConvertToolParams>(defaults);
  const [submitting, setSubmitting] = useState(false);
  const wasOpenRef = useRef(false);

  const project = useProjectInfo();
  const selected = useCurrentImage();
  const session = useSession();
  const preview = usePreview();
  const canEdit = useCanEditProject();
  const { setHasUnsavedChanges } = useUnsavedChanges();
  const { toast } = useToast();
  const qc = useQueryClient();

  const searchParams = useSearchParams();
  const ownerParam = searchParams.get("owner") ?? session.user._id;
  const shareId = searchParams.get("share") ?? undefined;
  const projectKey = ["project", session.user._id, project._id, session.token, ownerParam, shareId];

  const savedTool = project.tools.find((t) => t.procedure === "convert");

  const addTool = useAddProjectTool(session.user._id, project._id, session.token, ownerParam, shareId);
  const updateTool = useUpdateProjectTool(session.user._id, project._id, session.token, ownerParam, shareId);
  const deleteTool = useDeleteProjectTool(session.user._id, project._id, session.token, ownerParam, shareId);
  const previewEdits = usePreviewProjectResult(session.user._id, project._id, session.token, ownerParam, shareId);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setParams(savedTool ? { ...defaults, ...(savedTool.params as ConvertToolParams) } : defaults);
    }
    wasOpenRef.current = open;
  }, [open, savedTool]);

  const spec = FORMAT_OPTIONS[params.format];
  const isPremium = session.user.type === "premium";

  const updateFormat = (format: ConvertFormat) => {
    const nextSpec = FORMAT_OPTIONS[format];
    setParams((prev) => ({
      ...prev,
      format,
      videoCodec:
        prev.videoCodec === "auto" || nextSpec.video.includes(prev.videoCodec)
          ? prev.videoCodec
          : "auto",
      audioCodec:
        prev.audioCodec === "auto" || nextSpec.audio.includes(prev.audioCodec)
          ? prev.audioCodec
          : "auto",
    }));
    setHasUnsavedChanges(true);
  };

  const update = (changes: Partial<ConvertToolParams>) => {
    setParams((prev) => ({ ...prev, ...changes }));
    setHasUnsavedChanges(true);
  };

  const resolvedVideo = params.videoCodec === "auto" ? spec.video[0] : params.videoCodec;
  const resolvedAudio = params.audioCodec === "auto" ? spec.audio[0] : params.audioCodec;
  const currentVideo = selected && isVideo(selected) ? selected.video : undefined;
  const currentExt = selected?.name?.split(".").pop()?.toLowerCase() ?? "";
  const isOnlyStep = project.tools.filter((t) => t.procedure !== "convert").length === 0;

  const isNoOp =
    isOnlyStep &&
    params.quality === "medium" &&
    params.resolution === "original" &&
    project.imgs.filter((i) => isVideo(i)).length > 0 &&
    project.imgs
      .filter((i) => isVideo(i))
      .every((v) => {
        const ext = v.name?.split(".").pop()?.toLowerCase() ?? "";
        const meta = v.video;
        if (!meta) return false;
        const sameV = meta.video_codec === resolvedVideo;
        const sameA =
          resolvedAudio === "none"
            ? !meta.audio_codec
            : !meta.audio_codec || meta.audio_codec === resolvedAudio;
        return ext === params.format && sameV && sameA;
      });

  const canRemux =
    !isNoOp &&
    !!currentVideo &&
    isOnlyStep &&
    params.resolution === "original" &&
    params.quality === "medium" &&
    currentVideo.video_codec === resolvedVideo &&
    (resolvedAudio === "none" ||
      !currentVideo.audio_codec ||
      currentVideo.audio_codec === resolvedAudio);

  const handleConflict = (error: any) => {
    if (error?.response?.status === 409) {
      toast({
        title: "Edit conflict",
        description: "The project changed elsewhere. Refreshed to the latest version.",
        variant: "destructive",
      });
      qc.invalidateQueries({ queryKey: projectKey, refetchType: "all" });
      return true;
    }
    return false;
  };

  const runPreview = (versionOverride?: number) => {
    if (!selected) return;
    preview.setWaiting("convert");
    previewEdits.mutate(
      { imageId: selected._id, projectVersion: versionOverride ?? project.version },
      {
        onError: (error) => {
          preview.setWaiting("");
          if (handleConflict(error)) return;
          const { title, description } = getErrorMessage("project-process", error);
          toast({ title, description, variant: "destructive" });
        },
      },
    );
  };

  const handleSave = (andPreview: boolean) => {
    if (!canEdit || isNoOp) return;
    setSubmitting(true);

    const finish = (newVersion?: string) => {
      setSubmitting(false);
      setHasUnsavedChanges(false);
      setOpen(false);
      const v = newVersion && Number.isFinite(Number(newVersion)) ? Number(newVersion) : project.version;
      if (andPreview) {
        runPreview(v);
      } else {
        toast({
          title: savedTool ? "Conversion step updated" : "Conversion step added",
          description: `Output: ${params.format.toUpperCase()} (${resolvedVideo.toUpperCase()} / ${resolvedAudio.toUpperCase()}). Click Apply to export.`,
        });
      }
    };

    const fail = (error: any) => {
      setSubmitting(false);
      if (handleConflict(error)) return;
      const { title, description } = getErrorMessage("project-update", error);
      toast({ title, description, variant: "destructive" });
    };

    if (savedTool) {
      updateTool.mutate(
        { toolId: savedTool._id, toolParams: params, projectVersion: project.version },
        { onSuccess: (v) => finish(v), onError: fail },
      );
    } else {
      addTool.mutate(
        { tool: { procedure: "convert", params, position: project.tools.length }, projectVersion: project.version },
        { onSuccess: (v) => finish(v), onError: fail },
      );
    }
  };

  const handleRemoveTool = () => {
    if (!savedTool) {
      setOpen(false);
      return;
    }
    setSubmitting(true);
    deleteTool.mutate(
      { toolId: savedTool._id, projectVersion: project.version },
      {
        onSuccess: () => {
          setSubmitting(false);
          setHasUnsavedChanges(false);
          setOpen(false);
          toast({ title: "Conversion step removed from pipeline." });
        },
        onError: (error) => {
          setSubmitting(false);
          if (handleConflict(error)) return;
          const { title, description } = getErrorMessage("project-update", error);
          toast({ title, description, variant: "destructive" });
        },
      },
    );
  };

  const uiDisabled = disabled || !canEdit || (preview.waiting !== "" && preview.waiting !== "convert");

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DialogTrigger asChild disabled={uiDisabled}>
            <Button
              variant={savedTool ? "default" : "outline"}
              className="size-8 relative"
              disabled={uiDisabled}
            >
              <FileOutput className="h-3.5 w-3.5" />
              <span className="sr-only">Convert format</span>
            </Button>
          </DialogTrigger>
        </TooltipTrigger>
        <TooltipContent className="ml-2 bg-indigo-500" side="right">
          Convert format
        </TooltipContent>
      </Tooltip>

      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Convert format, codec, quality or resolution</DialogTitle>
          <DialogDescription>
            Runs as the final step for every video in the project. Original videos remain untouched.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {currentVideo && (
            <div className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
              Current format:{" "}
              <span className="font-medium text-foreground">
                {currentExt ? currentExt.toUpperCase() : "VIDEO"} ({currentVideo.video_codec.toUpperCase()}
                {currentVideo.audio_codec ? ` / ${currentVideo.audio_codec.toUpperCase()}` : " / no audio"}) ·{" "}
                {currentVideo.width}×{currentVideo.height}
              </span>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="convert-format">Output container format</Label>
            <select
              id="convert-format"
              className="w-full rounded-md border bg-background p-2 text-sm"
              value={params.format}
              onChange={(e) => updateFormat(e.target.value as ConvertFormat)}
            >
              {(Object.keys(FORMAT_OPTIONS) as ConvertFormat[]).map((fmt) => (
                <option key={fmt} value={fmt}>
                  {FORMAT_OPTIONS[fmt].label}
                  {!FORMAT_OPTIONS[fmt].browserPlayable ? " (download to play)" : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="convert-vcodec">Video codec</Label>
              <select
                id="convert-vcodec"
                className="w-full rounded-md border bg-background p-2 text-sm"
                value={params.videoCodec}
                onChange={(e) => update({ videoCodec: e.target.value as ConvertVideoCodec })}
              >
                <option value="auto">Auto ({spec.video[0].toUpperCase()})</option>
                {spec.video.map((c) => (
                  <option key={c} value={c}>
                    {c.toUpperCase()}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="convert-acodec">Audio codec</Label>
              <select
                id="convert-acodec"
                className="w-full rounded-md border bg-background p-2 text-sm"
                value={params.audioCodec}
                onChange={(e) => update({ audioCodec: e.target.value as ConvertAudioCodec })}
              >
                <option value="auto">Auto ({spec.audio[0].toUpperCase()})</option>
                {spec.audio.map((c) => (
                  <option key={c} value={c}>
                    {c === "none" ? "Mute (no audio)" : c.toUpperCase()}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="convert-quality">Quality</Label>
              <select
                id="convert-quality"
                className="w-full rounded-md border bg-background p-2 text-sm"
                value={params.quality}
                onChange={(e) => update({ quality: e.target.value as ConvertQuality })}
              >
                <option value="high">High (larger file)</option>
                <option value="medium">Medium (balanced)</option>
                <option value="low">Low (smaller file)</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="convert-res">Resolution</Label>
              <select
                id="convert-res"
                className="w-full rounded-md border bg-background p-2 text-sm"
                value={params.resolution}
                onChange={(e) => update({ resolution: e.target.value as ConvertResolution })}
              >
                <option value="original">Original</option>
                <option value="1080p">Max 1080p</option>
                <option value="720p">Max 720p</option>
                <option value="480p">Max 480p</option>
                <option value="360p">Max 360p</option>
              </select>
            </div>
          </div>

          <div className="rounded-md bg-muted px-3 py-2 text-xs space-y-1">
            <div className="font-medium text-foreground">
              {isNoOp
                ? "No change selected"
                : canRemux
                  ? "Mode: Direct stream copy (remux — lossless & very fast)"
                  : `Mode: Re-encode to ${resolvedVideo.toUpperCase()} / ${resolvedAudio.toUpperCase()} (${params.quality} quality, ${params.resolution})`}
            </div>
            {!spec.browserPlayable && (
              <p className="text-[11px] text-muted-foreground">
                Preview renders as MP4 so it plays in your browser; <em>Apply</em> exports the final <strong>.{params.format}</strong> file for download.
              </p>
            )}
            <p className="text-[11px] text-muted-foreground">
              {!isPremium ? "Free plan supports up to 1080p. " : ""}
              Cost: <strong>1 daily operation per video</strong> when you click <em>Apply</em>.
            </p>
          </div>

          {isNoOp && (
            <p role="alert" className="text-xs text-destructive">
              Target format, codec, quality and resolution match the source video. Change at least one setting.
            </p>
          )}
        </div>

        <DialogFooter className="flex flex-wrap gap-2 sm:justify-between">
          <div>
            {savedTool && (
              <Button type="button" variant="outline" onClick={handleRemoveTool} disabled={submitting}>
                Remove step
              </Button>
            )}
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={isNoOp || !selected || !isVideo(selected) || submitting}
              onClick={() => handleSave(true)}
            >
              Save & Preview
            </Button>
            <Button
              type="button"
              disabled={isNoOp || submitting}
              onClick={() => handleSave(false)}
            >
              {submitting && <LoaderCircle className="mr-1 size-3.5 animate-spin" />}
              Save
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
