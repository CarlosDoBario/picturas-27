import { cn } from "@/lib/utils";
import { Card } from "@/components/ui/card";
import { Download, Film, Music, Trash } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import Image from "next/image";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useDeleteProjectImages,
  useDownloadProjectImage,
} from "@/lib/mutations/projects";
import { useProjectInfo } from "@/providers/project-provider";
import { useSession } from "@/providers/session-provider";
import { useToast } from "@/hooks/use-toast";
import { isAudio, isVideo, type ProjectImage } from "@/lib/projects";
import { useSearchParams } from "next/navigation";
import { getErrorMessage } from "@/lib/error-messages";

interface ImageItemProps {
  image: ProjectImage;
  animation?: boolean;
  active?: boolean;
}

export function ProjectImage({ image, animation = true, active = true }: ImageItemProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (!active) video?.pause();
    return () => video?.pause();
  }, [active, image.url]);
  const searchParams = useSearchParams();
  const mode = searchParams.get("mode") ?? "edit";

  const [loaded, setLoaded] = useState<boolean>(false);
  const [videoError, setVideoError] = useState<boolean>(false);
  const [open, setOpen] = useState<boolean>(false);
  const fileExt = (image.name?.split(".").pop() ?? "").toUpperCase();
  const isUnsupportedVideo =
    isVideo(image) &&
    (videoError || [".avi", ".mkv"].some((ext) => image.name?.toLowerCase().endsWith(ext)));

  useEffect(() => {
    setVideoError(false);
    setLoaded(false);
  }, [image.url]);

  const { _id: pid, version } = useProjectInfo();
  const session = useSession();
  const ownerId = searchParams.get("owner") ?? session.user._id;
  const shareId = searchParams.get("share") ?? undefined;

  const projectInfo = useProjectInfo(); // para ter version também
  const deleteImage = useDeleteProjectImages(
    session.user._id,
    pid as string,
    session.token,
    ownerId,
    shareId,
  );
  const downloadImage = useDownloadProjectImage(mode === "results");
  const { toast } = useToast();

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <ContextMenu>
        <ContextMenuTrigger>
          <Card className="group relative overflow-hidden size-full">
            {/* Audio result (extracted track) */}
            {isAudio(image) ? (
              <div className="size-full relative bg-muted flex flex-col items-center justify-center gap-3 p-4">
                <div className="flex items-center gap-2 rounded bg-background/90 px-2.5 py-1 text-xs font-medium shadow-sm">
                  <Music className="size-3.5 text-primary" />
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                    {fileExt || "AUDIO"}
                  </span>
                  <span className="truncate max-w-36" title={image.name}>
                    {image.name}
                  </span>
                </div>
                <audio
                  src={image.url}
                  controls
                  preload="metadata"
                  className="w-full max-w-sm"
                  onClick={(e) => e.stopPropagation()}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1.5 text-xs"
                  onClick={(e) => {
                    e.stopPropagation();
                    downloadImage.mutate(
                      { imageUrl: image.url, imageName: image.name },
                      {
                        onSuccess: () => toast({ title: `Audio ${image.name} downloaded.` }),
                        onError: (error) => {
                          const { title, description } = getErrorMessage("project-download", error);
                          toast({ title, description, variant: "destructive" });
                        },
                      },
                    );
                  }}
                >
                  <Download className="size-3" /> Download {fileExt || "audio"}
                </Button>
              </div>
            ) : isUnsupportedVideo ? (
              <div className="size-full relative bg-zinc-900 text-white flex flex-col items-center justify-center gap-2 p-4 text-center">
                <Film className="size-7 text-zinc-400" />
                <span className="rounded bg-white/15 px-2 py-0.5 text-[10px] font-semibold">
                  {fileExt || "VIDEO"}
                </span>
                <p className="text-xs font-medium truncate max-w-full" title={image.name}>
                  {image.name}
                </p>
                <p className="text-[11px] text-zinc-400 max-w-52">
                  Browser cannot preview .{fileExt.toLowerCase()} natively. Download the file to play it.
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-7 gap-1.5 text-xs mt-1"
                  onClick={(e) => {
                    e.stopPropagation();
                    downloadImage.mutate(
                      { imageUrl: image.url, imageName: image.name },
                      {
                        onSuccess: () => toast({ title: `Video ${image.name} downloaded.` }),
                        onError: (error) => {
                          const { title, description } = getErrorMessage("project-download", error);
                          toast({ title, description, variant: "destructive" });
                        },
                      },
                    );
                  }}
                >
                  <Download className="size-3" /> Download {fileExt || "video"}
                </Button>
              </div>
            ) : isVideo(image) ? (
              <div className="size-full relative bg-black flex items-center justify-center">
                <video
                  ref={videoRef}
                  src={image.url}
                  controls={!animation}
                  muted={animation}
                  playsInline
                  preload="metadata"
                  className="size-full object-contain"
                  onLoadedData={() => setLoaded(true)}
                  onError={() => {
                    setVideoError(true);
                    setLoaded(true);
                  }}
                />
                <div className="absolute top-2 left-2 flex items-center gap-1 rounded bg-black/70 px-2 py-0.5 text-xs text-white">
                  <Film className="size-3" />
                  <span>
                    {fileExt || "Video"}
                    {image.video?.duration ? ` · ${image.video.duration.toFixed(1)} s` : ""}
                    {Array.isArray(image.source_video_ids) && image.source_video_ids.length > 0
                      ? ` · Joined (${image.source_video_ids.length})`
                      : ""}
                  </span>
                </div>
                {!loaded && <Skeleton className="absolute inset-0" />}
              </div>
            ) : (
            <div className="size-full relative grid z-0 grid-cols-1 grid-rows-1">
              <Image
                src={image.url}
                unoptimized
                height={500}
                width={500}
                alt={image.name}
                className={cn(
                  "size-full object-contain row-start-1 col-start-1 z-30",
                  animation && "transition-all group-hover:scale-105",
                )}
                priority
                onLoad={() => setLoaded(true)}
              />
              <Image
                src={image.url}
                unoptimized
                width={500}
                height={500}
                className="object-cover row-start-1 col-start-1 size-full z-10"
                alt={image.name + " blurred"}
              />
              <div className="row-start-1 col-start-1 backdrop-blur-sm size-full bg-black/30 z-20" />
              {!loaded && (
                <>
                  <div className="row-start-1 col-start-1 z-40 bg-background size-full" />
                  <Skeleton className="size-full row-start-1 col-start-1 z-50" />
                </>
              )}
            </div>
            )}
          </Card>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <DialogTrigger asChild onClick={(e) => e.stopPropagation()}>
            {mode !== "results" && (
              <ContextMenuItem
                className="flex justify-between"
                onClick={(e) => e.stopPropagation()}
              >
                <span>Delete</span>
                <Trash className="size-4" />
              </ContextMenuItem>
            )}
          </DialogTrigger>
          <ContextMenuItem
            className="flex justify-between"
            onClick={(e) => {
              e.stopPropagation();
              downloadImage.mutate(
                {
                  imageUrl: image.url,
                  imageName: image.name,
                },
                {
                  onSuccess: () => {
                    toast({
                      title: `${isAudio(image) ? "Audio" : isVideo(image) ? "Video" : "Image"} ${image.name} downloaded.`,
                    });
                  },
                  onError: (error) => {
                    const { title, description } = getErrorMessage("project-download", error);
                    toast({
                      title,
                      description,
                      variant: "destructive",
                    });
                  },
                },
              );
            }}
          >
            <span>Download</span>
            <Download className="size-4" />
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Are you sure?</DialogTitle>
          <DialogDescription>This action cannot be undone.</DialogDescription>
        </DialogHeader>
        <div className="flex justify-end">
          <Button
            variant="destructive"
            onClick={(e) => {
              deleteImage.mutate(
                {
                  imageIds: [image._id],
                  projectVersion: projectInfo.version,
                },
                {
                  onSuccess: () => {
                    toast({
                      title: `Image ${image.name} deleted successfully.`,
                    });
                  },
                  onError: (error) => {
                    const { title, description } = getErrorMessage("project-delete", error);
                    toast({
                      title,
                      description,
                      variant: "destructive",
                    });
                  },
                },
              );
              setOpen(false);
              e.stopPropagation();
            }}
          >
            Permanently Delete
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
