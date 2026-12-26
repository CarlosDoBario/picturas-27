"use client";

import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Trash2, Upload, Volume2 } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { Slider } from "../ui/slider";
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
  useDeleteProjectAudio,
  useDeleteProjectTool,
  usePreviewProjectResult,
  useUpdateProjectTool,
  useUploadProjectAudio,
} from "@/lib/mutations/projects";
import { useToast } from "@/hooks/use-toast";
import { getErrorMessage } from "@/lib/error-messages";
import { isVideo } from "@/lib/projects";
import { useQueryClient } from "@tanstack/react-query";
import type {
  AudioExtractFormat,
  AudioFitMode,
  AudioMode,
  AudioToolParams,
} from "@/lib/tool-types";

const defaults: AudioToolParams = {
  mode: "remove",
  format: "mp3",
  fitMode: "shortest",
  volume: 1,
};

/**
 * Audio management dialog: remove, extract (MP3/M4A/WAV) or replace with an
 * uploaded project audio track. Core removal follows PL2-G4/UC-VID-002.
 */
export default function AudioTool({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [params, setParams] = useState<AudioToolParams>(defaults);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const wasOpenRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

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

  const savedTool = project.tools.find((t) => t.procedure === "audio");

  const addTool = useAddProjectTool(session.user._id, project._id, session.token, ownerParam, shareId);
  const updateTool = useUpdateProjectTool(session.user._id, project._id, session.token, ownerParam, shareId);
  const deleteTool = useDeleteProjectTool(session.user._id, project._id, session.token, ownerParam, shareId);
  const previewEdits = usePreviewProjectResult(session.user._id, project._id, session.token, ownerParam, shareId);
  const uploadAudio = useUploadProjectAudio(session.user._id, project._id, session.token, ownerParam, shareId);
  const deleteAudio = useDeleteProjectAudio(session.user._id, project._id, session.token, ownerParam, shareId);

  // Sync only on open transition so background refetches (e.g. after uploading audio)
  // never wipe the user's in-progress selection.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const initial = savedTool ? { ...defaults, ...(savedTool.params as AudioToolParams) } : defaults;
      setParams(initial);
      setConfirmRemove(savedTool ? (savedTool.params as AudioToolParams).mode === "remove" : false);
    }
    wasOpenRef.current = open;
  }, [open, savedTool]);

  const update = (changes: Partial<AudioToolParams>) => {
    setParams((prev) => ({ ...prev, ...changes }));
    setHasUnsavedChanges(true);
  };

  const audioTracks = project.audioTracks ?? [];
  const videos = project.imgs.filter((i) => isVideo(i));
  const anyVideoHasAudio = videos.some((v) => !!v.video?.audio_codec);
  const selectedHasAudio =
    selected && isVideo(selected) ? !!selected.video?.audio_codec : anyVideoHasAudio;

  const needsSourceAudio = params.mode === "remove" || params.mode === "extract";
  const hasValidTrack =
    !!params.audioKey && audioTracks.some((t) => t.storage_key === params.audioKey);

  const valid =
    params.mode === "remove"
      ? anyVideoHasAudio && confirmRemove
      : params.mode === "extract"
        ? anyVideoHasAudio
        : hasValidTrack;

  const canPreview =
    valid &&
    !!selected &&
    isVideo(selected) &&
    (!needsSourceAudio || selectedHasAudio);

  const payload: AudioToolParams =
    params.mode === "remove"
      ? { mode: "remove" }
      : params.mode === "extract"
        ? { mode: "extract", format: params.format ?? "mp3" }
        : {
            mode: "replace",
            audioKey: params.audioKey,
            audioName: params.audioName,
            fitMode: params.fitMode ?? "shortest",
            volume: params.volume ?? 1,
          };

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

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    uploadAudio.mutate(
      { file, projectVersion: project.version },
      {
        onSuccess: ({ track }) => {
          update({ mode: "replace", audioKey: track.storage_key, audioName: track.name });
          toast({ title: `Audio "${track.name}" uploaded and selected.` });
        },
        onError: (error) => {
          if (handleConflict(error)) return;
          const { title, description } = getErrorMessage("project-upload", error);
          toast({ title, description, variant: "destructive" });
        },
      },
    );
  };

  const handleDeleteTrack = (audioId: string, storageKey: string) => {
    deleteAudio.mutate(
      { audioId, projectVersion: project.version },
      {
        onSuccess: () => {
          if (params.audioKey === storageKey) {
            update({ audioKey: undefined, audioName: undefined });
          }
          toast({ title: "Audio track removed." });
        },
        onError: (error) => {
          if (handleConflict(error)) return;
          const { title, description } = getErrorMessage("project-delete", error);
          toast({ title, description, variant: "destructive" });
        },
      },
    );
  };

  const runPreview = (versionOverride?: number) => {
    if (!selected) return;
    preview.setWaiting("audio");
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
    if (!canEdit || !valid) return;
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
          title: savedTool ? "Audio step updated" : "Audio step added",
          description: "Click Apply to process your videos.",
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
        { toolId: savedTool._id, toolParams: payload, projectVersion: project.version },
        { onSuccess: (v) => finish(v), onError: fail },
      );
    } else {
      addTool.mutate(
        { tool: { procedure: "audio", params: payload, position: project.tools.length }, projectVersion: project.version },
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
          toast({ title: "Audio step removed from pipeline." });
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

  const uiDisabled = disabled || !canEdit || (preview.waiting !== "" && preview.waiting !== "audio");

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
              <Volume2 className="h-3.5 w-3.5" />
              <span className="sr-only">Manage audio</span>
            </Button>
          </DialogTrigger>
        </TooltipTrigger>
        <TooltipContent className="ml-2 bg-indigo-500" side="right">
          Manage audio
        </TooltipContent>
      </Tooltip>

      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Manage audio</DialogTitle>
          <DialogDescription>
            Remove, extract or replace the audio track of the project videos. Original files are never modified.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {selected && isVideo(selected) && (
            <div className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
              Selected video: <span className="font-medium text-foreground">{selected.name}</span>{" "}
              —{" "}
              {selected.video?.audio_codec ? (
                <span className="font-medium text-foreground">
                  {selected.video.audio_codec.toUpperCase()} audio stream
                </span>
              ) : (
                <span className="font-medium text-destructive">No audio stream (silent)</span>
              )}
            </div>
          )}

          {/* Clear 3-mode selector */}
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                { id: "remove", label: "Remove audio" },
                { id: "extract", label: "Extract audio" },
                { id: "replace", label: "Replace audio" },
              ] as { id: AudioMode; label: string }[]
            ).map((opt) => (
              <Button
                key={opt.id}
                type="button"
                variant={params.mode === opt.id ? "default" : "outline"}
                size="sm"
                onClick={() => update({ mode: opt.id })}
              >
                {opt.label}
              </Button>
            ))}
          </div>

          {params.mode === "remove" && (
            <div className="space-y-3 rounded-md border p-3 text-sm">
              <p className="text-xs text-muted-foreground">
                Removes all audio streams from every video in the project. When H.264 is already used and this is the only step, the video stream is copied without re-encoding (lossless and fast).
              </p>
              <label className="flex items-start gap-2 text-xs cursor-pointer">
                <Checkbox
                  checked={confirmRemove}
                  onCheckedChange={(checked) => setConfirmRemove(checked === true)}
                />
                <span>
                  I confirm that the generated video output will have <strong>all audio tracks permanently removed</strong> (the original video remains untouched).
                </span>
              </label>
            </div>
          )}

          {params.mode === "extract" && (
            <div className="space-y-2 rounded-md border p-3">
              <Label htmlFor="audio-format">Output audio format</Label>
              <select
                id="audio-format"
                className="w-full rounded-md border bg-background p-2 text-sm"
                value={params.format ?? "mp3"}
                onChange={(e) => update({ format: e.target.value as AudioExtractFormat })}
              >
                <option value="mp3">MP3 (192 kbps — compatible everywhere)</option>
                <option value="aac">M4A / AAC (192 kbps)</option>
                <option value="wav">WAV (PCM uncompressed)</option>
              </select>
              <p className="text-xs text-muted-foreground">
                <strong>Terminal step:</strong> produces a standalone audio file (playable and downloadable in <em>Results</em>) instead of a video.
              </p>
            </div>
          )}

          {params.mode === "replace" && (
            <div className="space-y-3 rounded-md border p-3">
              <input
                ref={fileInputRef}
                type="file"
                accept=".mp3,.wav,.m4a,.aac,.ogg,.flac,audio/*"
                className="hidden"
                onChange={handleFileChange}
              />
              <div className="flex items-center justify-between gap-2">
                <Label>Project audio track</Label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="gap-1.5"
                  disabled={uploadAudio.isPending}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploadAudio.isPending ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : (
                    <Upload className="size-3.5" />
                  )}
                  Upload audio
                </Button>
              </div>

              {audioTracks.length === 0 ? (
                <p className="rounded border border-dashed p-3 text-center text-xs text-muted-foreground">
                  No audio tracks uploaded yet. Click <strong>Upload audio</strong> to add an MP3, WAV, M4A, AAC, OGG or FLAC file.
                </p>
              ) : (
                <div className="max-h-36 space-y-1 overflow-y-auto rounded border p-1">
                  {audioTracks.map((track) => {
                    const active = params.audioKey === track.storage_key;
                    return (
                      <div
                        key={track._id}
                        role="button"
                        tabIndex={0}
                        onClick={() => update({ audioKey: track.storage_key, audioName: track.name })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            update({ audioKey: track.storage_key, audioName: track.name });
                          }
                        }}
                        className={`flex items-center justify-between gap-2 rounded px-2 py-1.5 text-xs cursor-pointer transition-colors ${
                          active ? "bg-primary text-primary-foreground font-medium" : "hover:bg-muted"
                        }`}
                      >
                        <span className="truncate" title={track.name}>
                          {active ? "✓ " : ""}
                          {track.name} · {track.duration.toFixed(1)} s
                          {track.audio_codec ? ` (${track.audio_codec.toUpperCase()})` : ""}
                        </span>
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          className={`size-6 shrink-0 ${active ? "text-primary-foreground hover:bg-primary-foreground/20" : "text-destructive"}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteTrack(track._id, track.storage_key);
                          }}
                          title="Delete track"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="audio-fit">Duration fit</Label>
                  <select
                    id="audio-fit"
                    className="w-full rounded-md border bg-background p-2 text-xs"
                    value={params.fitMode ?? "shortest"}
                    onChange={(e) => update({ fitMode: e.target.value as AudioFitMode })}
                  >
                    <option value="shortest">Cut to shortest</option>
                    <option value="loop">Loop audio to video</option>
                    <option value="pad">Pad short audio with silence</option>
                  </select>
                </div>
                <div className="space-y-2">
                  <div className="flex justify-between text-xs">
                    <Label>Volume</Label>
                    <span className="font-medium">{Math.round((params.volume ?? 1) * 100)}%</span>
                  </div>
                  <Slider
                    min={0}
                    max={2}
                    step={0.05}
                    value={[params.volume ?? 1]}
                    onValueChange={(v) => update({ volume: v[0] })}
                  />
                </div>
              </div>
            </div>
          )}

          {needsSourceAudio && !anyVideoHasAudio && (
            <p role="alert" className="rounded bg-destructive/10 p-2 text-xs text-destructive">
              None of the videos in this project contain an audio stream. Operation blocked (no quota charged).
            </p>
          )}

          <p className="text-[11px] text-muted-foreground">
            Cost: <strong>1 daily operation per video</strong> when you click <em>Apply</em> (Free plan). Preview does not consume quota.
          </p>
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
              disabled={!canPreview || submitting}
              onClick={() => handleSave(true)}
            >
              Save & Preview
            </Button>
            <Button
              type="button"
              disabled={!valid || submitting}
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
