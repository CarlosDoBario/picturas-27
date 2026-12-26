"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, LoaderCircle, Merge, Plus, Trash2 } from "lucide-react";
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
import type { ConcatToolParams } from "@/lib/tool-types";

/**
 * Joins two or more project videos in a chosen order (duplicates allowed).
 * Adapted from PL2-G4/UC-VID-012 (REQ-VID-CONCAT-001..013).
 */
export default function ConcatTool({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [videoIds, setVideoIds] = useState<string[]>([]);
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

  const savedTool = project.tools.find((t) => t.procedure === "concat");

  const addTool = useAddProjectTool(session.user._id, project._id, session.token, ownerParam, shareId);
  const updateTool = useUpdateProjectTool(session.user._id, project._id, session.token, ownerParam, shareId);
  const deleteTool = useDeleteProjectTool(session.user._id, project._id, session.token, ownerParam, shareId);
  const previewEdits = usePreviewProjectResult(session.user._id, project._id, session.token, ownerParam, shareId);

  const videos = project.imgs.filter((i) => isVideo(i));
  const videoById = new Map(videos.map((v) => [v._id, v]));
  const maxClips = session.user.type === "premium" ? 50 : 10;
  const maxDurationS = session.user.type === "premium" ? 600 : 60;

  // Sync only when opening so background React Query refetches never wipe the timeline.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const savedIds = savedTool ? (savedTool.params as ConcatToolParams).videoIds : undefined;
      if (Array.isArray(savedIds)) {
        setVideoIds(savedIds.filter((id) => videoById.has(id)));
      } else {
        setVideoIds([]);
      }
    }
    wasOpenRef.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, savedTool]);

  const addClip = (id: string) => {
    if (videoIds.length >= maxClips) return;
    setVideoIds((prev) => [...prev, id]);
    setHasUnsavedChanges(true);
  };

  const removeClip = (idx: number) => {
    setVideoIds((prev) => prev.filter((_, i) => i !== idx));
    setHasUnsavedChanges(true);
  };

  const moveClip = (idx: number, delta: -1 | 1) => {
    setVideoIds((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    });
    setHasUnsavedChanges(true);
  };

  const totalDuration = videoIds.reduce(
    (sum, id) => sum + (videoById.get(id)?.video?.duration ?? 0),
    0,
  );
  const firstClip = videoIds.length > 0 ? videoById.get(videoIds[0]) : undefined;
  const valid =
    videoIds.length >= 2 &&
    videoIds.length <= maxClips &&
    totalDuration <= maxDurationS;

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
    preview.setWaiting("concat");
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
          title: savedTool ? "Join step updated" : "Join step added",
          description: `Timeline ready with ${videoIds.length} clips. Click Apply to generate the joined MP4.`,
        });
      }
    };

    const fail = (error: any) => {
      setSubmitting(false);
      if (handleConflict(error)) return;
      const { title, description } = getErrorMessage("project-update", error);
      toast({ title, description, variant: "destructive" });
    };

    const payload: ConcatToolParams = { videoIds };
    if (savedTool) {
      updateTool.mutate(
        { toolId: savedTool._id, toolParams: payload, projectVersion: project.version },
        { onSuccess: (v) => finish(v), onError: fail },
      );
    } else {
      addTool.mutate(
        { tool: { procedure: "concat", params: payload, position: project.tools.length }, projectVersion: project.version },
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
          toast({ title: "Join step removed from pipeline." });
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

  const uiDisabled = disabled || !canEdit || (preview.waiting !== "" && preview.waiting !== "concat");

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
              <Merge className="h-3.5 w-3.5" />
              <span className="sr-only">Join videos</span>
            </Button>
          </DialogTrigger>
        </TooltipTrigger>
        <TooltipContent className="ml-2 bg-indigo-500" side="right">
          Join videos
        </TooltipContent>
      </Tooltip>

      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Join videos</DialogTitle>
          <DialogDescription>
            Select 2 to {maxClips} clips (duplicates allowed). Resolution and fps match the first clip, with black bars (letterbox) for different aspect ratios and silence added to silent clips.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 sm:grid-cols-2">
          {/* Available project videos */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium">Available videos ({videos.length})</p>
            </div>
            {videos.length === 0 ? (
              <p className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
                Upload videos to the project first.
              </p>
            ) : (
              <div className="max-h-60 space-y-1.5 overflow-y-auto rounded-md border p-2">
                {videos.map((v) => (
                  <button
                    key={v._id}
                    type="button"
                    disabled={videoIds.length >= maxClips}
                    onClick={() => addClip(v._id)}
                    className="flex w-full items-center justify-between gap-2 rounded-md border bg-background px-2.5 py-2 text-left text-xs transition-colors hover:bg-muted disabled:opacity-50"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium" title={v.name}>
                        {v.name}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {v.video?.duration ? `${v.video.duration.toFixed(1)} s` : "—"}
                        {v.video?.width && v.video?.height ? ` · ${v.video.width}×${v.video.height}` : ""}
                        {v.video?.fps ? ` · ${v.video.fps} fps` : ""}
                        {v.video?.audio_codec ? " · audio" : " · silent"}
                      </div>
                    </div>
                    <span className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                      <Plus className="size-3" /> Add
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Selected ordered timeline */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium">
                Timeline ({videoIds.length} / {maxClips})
              </p>
              {videoIds.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11px]"
                  onClick={() => {
                    setVideoIds([]);
                    setHasUnsavedChanges(true);
                  }}
                >
                  Clear list
                </Button>
              )}
            </div>
            {videoIds.length === 0 ? (
              <p className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
                Click any video on the left to add it to the timeline (at least 2 required).
              </p>
            ) : (
              <div className="max-h-60 space-y-1.5 overflow-y-auto rounded-md border p-2">
                {videoIds.map((id, idx) => {
                  const clip = videoById.get(id);
                  return (
                    <div
                      key={`${id}-${idx}`}
                      className="flex items-center justify-between gap-2 rounded-md bg-muted/60 px-2.5 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium">
                          {idx + 1}. {clip?.name ?? "Missing video"}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {clip?.video?.duration ? `${clip.video.duration.toFixed(1)} s` : "—"}
                          {idx === 0 && " · sets output resolution & fps"}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          className="size-6"
                          disabled={idx === 0}
                          onClick={() => moveClip(idx, -1)}
                          title="Move up"
                        >
                          <ArrowUp className="size-3.5" />
                        </Button>
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          className="size-6"
                          disabled={idx === videoIds.length - 1}
                          onClick={() => moveClip(idx, 1)}
                          title="Move down"
                        >
                          <ArrowDown className="size-3.5" />
                        </Button>
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          className="size-6 text-destructive"
                          onClick={() => removeClip(idx)}
                          title="Remove"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground space-y-1">
          <div className="flex flex-wrap justify-between gap-2">
            <span>
              Estimated total duration:{" "}
              <strong className={totalDuration > maxDurationS ? "text-destructive" : "text-foreground"}>
                {totalDuration.toFixed(1)} s
              </strong>{" "}
              / {maxDurationS} s
            </span>
            {firstClip?.video && (
              <span>
                Output: <strong className="text-foreground">{firstClip.video.width}×{firstClip.video.height} · {firstClip.video.fps} fps (MP4)</strong>
              </span>
            )}
          </div>
          <p className="text-[11px]">
            Cost: <strong>1 daily operation</strong> for the join itself (regardless of clip count; any steps before/after count separately). Originals are preserved.
          </p>
        </div>

        {totalDuration > maxDurationS && (
          <p role="alert" className="text-xs text-destructive">
            Combined duration ({totalDuration.toFixed(1)} s) exceeds your plan limit ({maxDurationS} s).
          </p>
        )}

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
              disabled={!valid || !selected || !isVideo(selected) || submitting}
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
