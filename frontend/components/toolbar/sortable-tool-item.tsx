"use client";

import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { X, GripVertical } from "lucide-react";

function formatToolLabel(tool: any): string {
  const p = tool?.params ?? {};
  switch (tool?.procedure) {
    case "audio":
      if (p.mode === "remove") return "Audio: Mute";
      if (p.mode === "extract") return `Audio: ${(p.format ?? "mp3").toUpperCase()}`;
      if (p.mode === "replace") return "Audio: Replace";
      return "Audio";
    case "concat":
      return `Join (${Array.isArray(p.videoIds) ? p.videoIds.length : 0})`;
    case "convert":
      return `To ${(p.format ?? "mp4").toUpperCase()}`;
    case "extract_frames":
      return "Frames";
    case "subtitles":
      return "Subtitles";
    case "trim":
      return `Trim ${p.start ?? 0}-${p.end ?? 0}s`;
    case "speed":
      return `Speed ${p.factor ?? 1}x`;
    default:
      return String(tool?.procedure ?? "tool");
  }
}

export function SortableToolItem({ tool, onRemove }: { tool: any; onRemove: (id: string) => void }) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id: tool._id });
  const label = formatToolLabel(tool);

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
      }}
      className="flex w-full items-center justify-between rounded bg-muted/50 px-1.5 py-1 gap-1"
      title={label}
    >
      <div className="flex items-center gap-1 min-w-0">
        <GripVertical className="w-3 h-3 shrink-0 cursor-grab" {...attributes} {...listeners} />
        <span className="truncate text-[10px] leading-tight">
          {label}
        </span>
      </div>

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRemove(tool._id);
        }}
        className="shrink-0 rounded p-0.5 text-red-500 hover:bg-red-500/10"
        title={`Remove ${label}`}
        aria-label={`Remove ${label}`}
      >
        <X className="w-3 h-3" />
      </button>
    </div>
  );
}
