import type { LocatorMode } from "./config.ts";
import type { DcpRuntimeState } from "./history.ts";
import { readable } from "./kernel.ts";
import { messageText, stripAssistantMessageEcho } from "./messages.ts";
import type { VisibleContextBlock } from "./projection.ts";

const FORBIDDEN_METADATA_PATTERNS: readonly RegExp[] = [
  /<dcp-system-reminder/i,
  /\[DCP\b/i,
  /\[DCP Block\b/i,
  /\[DCP deduped:/i,
  /\[DCP superseded:/i,
  /\[DCP purged:/i,
  /\[DCP\]\s/,
  /\[DCP Error\]/i,
  /--- (?:Valid|Current) ID Space/,
  /@m\d+@/i,
  /@b\d+@/i,
];

const PRUNE_PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^\[DCP deduped:/i,
  /^\[DCP superseded:/i,
  /^\[DCP purged:/i,
];

export const isPrunePlaceholder = (text: string): boolean =>
  PRUNE_PLACEHOLDER_PATTERNS.some((re) => re.test(text.trim()));

export const hasForbiddenDcpMetadata = (text: string): boolean =>
  FORBIDDEN_METADATA_PATTERNS.some((re) => re.test(text));

export interface CleanSlotBody {
  readonly slotIndex: number;
  readonly kind: "message" | "block";
  readonly alias: string;
  readonly id: string;
  readonly editId?: string;
  readonly role: "user" | "assistant" | "toolResult" | "block";
  readonly title?: string;
  readonly text: string;
  readonly matchText: string;
  readonly placeholder: boolean;
  readonly locatable: boolean;
}

export function buildCleanSlotBodies(
  state: DcpRuntimeState,
  visibleBlocks?: ReadonlyMap<string, VisibleContextBlock>,
  locatorMode: LocatorMode = "line-prefix",
): CleanSlotBody[] {
  const bodies: CleanSlotBody[] = [];
  for (let i = 0; i < state.timelineSlots.length; i++) {
    const slot = state.timelineSlots[i];
    if (slot.kind === "block") {
      const vis = readable(true, slot.blockId, undefined, visibleBlocks?.get(slot.alias));
      const text = vis ? vis.text : slot.summary;
      const placeholder = isPrunePlaceholder(text);
      const locatable = text.trim().length > 0 && !placeholder && !hasForbiddenDcpMetadata(text);
      const matchText =
        slot.title.trim().length > 0 && !hasForbiddenDcpMetadata(slot.title)
          ? `${slot.title}\n${text}`
          : text;
      bodies.push({
        slotIndex: i,
        kind: "block",
        alias: slot.alias,
        id: slot.blockId,
        role: "block",
        title: slot.title,
        text,
        matchText,
        placeholder,
        locatable,
      });
      continue;
    }

    let text: string;
    if (visibleBlocks) {
      const rawVis = visibleBlocks.get(slot.alias);
      if (rawVis === undefined) {
        text = "";
      } else {
        const vis = readable(false, slot.entryId, slot.editId, rawVis);
        if (vis) {
          text = vis.proseText ?? "";
        } else {
          const cleaned =
            slot.message.role === "assistant"
              ? stripAssistantMessageEcho(slot.message, locatorMode)
              : slot.message;
          text = messageText(cleaned)?.proseText ?? "";
        }
      }
    } else {
      const cleaned =
        slot.message.role === "assistant"
          ? stripAssistantMessageEcho(slot.message, locatorMode)
          : slot.message;
      text = messageText(cleaned)?.proseText ?? "";
    }

    const placeholder = isPrunePlaceholder(text);
    const locatable = text.trim().length > 0 && !placeholder && !hasForbiddenDcpMetadata(text);
    bodies.push({
      slotIndex: i,
      kind: "message",
      alias: slot.alias,
      id: slot.entryId,
      ...(slot.editId === undefined ? {} : { editId: slot.editId }),
      role: slot.message.role,
      text,
      matchText: text,
      placeholder,
      locatable,
    });
  }
  return bodies;
}

function collapseSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function previewSnippet(text: string, maxChars = 90): string {
  const flat = collapseSingleLine(text);
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}
