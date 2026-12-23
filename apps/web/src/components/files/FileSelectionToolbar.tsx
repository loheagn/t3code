import type { EditorSelection } from "@pierre/diffs/edit";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { msg, useGT, useMessages } from "gt-react";
import { MessageCircleIcon, QuoteIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import { readLocalApi } from "~/localApi";

import { dismissChatOverlaysIn } from "../chat/dismissChatOverlaysIn";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";

type FileSelectionContextMenuAction = "quote" | "comment" | "copy";

const IGNORED_CONTEXT_MENU_TARGET_SELECTOR =
  "[data-search-panel], [data-diff-comment-annotation], input, textarea";

export interface FileLineSelectionRange {
  readonly startLine: number;
  readonly endLine: number;
}

export type FileSelectionPlacement = Pick<
  Parameters<typeof resolveSelectionToolbarPosition>[0],
  "bounds" | "selection" | "anchorLeft"
>;

export interface ResolvedFileSelection {
  readonly range: FileLineSelectionRange;
  readonly placement: FileSelectionPlacement;
}

/** Whether any Pierre editor selection covers a non-empty character span. */
export function hasNonCollapsedEditorSelection(
  selections: ReadonlyArray<Pick<EditorSelection, "start" | "end">> | undefined,
): boolean {
  return (
    selections?.some(
      (selection) =>
        selection.start.line !== selection.end.line ||
        selection.start.character !== selection.end.character,
    ) ?? false
  );
}

/** Converts non-collapsed Pierre editor selections into a 1-based inclusive line span. */
export function resolveEditorSelectedLineRange(
  selections: ReadonlyArray<Pick<EditorSelection, "start" | "end">> | undefined,
  lineCount: number,
): FileLineSelectionRange | null {
  if (!selections || selections.length === 0 || lineCount <= 0) return null;
  let minLine = Number.POSITIVE_INFINITY;
  let maxLine = 0;

  for (const selection of selections) {
    const startIsAfter =
      selection.start.line > selection.end.line ||
      (selection.start.line === selection.end.line &&
        selection.start.character > selection.end.character);
    const start = startIsAfter ? selection.end : selection.start;
    const end = startIsAfter ? selection.start : selection.end;
    if (start.line === end.line && start.character === end.character) continue;

    const startLine = Math.max(1, Math.min(lineCount, start.line + 1));
    // A range ending at column 0 of a later line covers through the previous line's break.
    const rawEndLine = end.line > start.line && end.character === 0 ? end.line : end.line + 1;
    const endLine = Math.max(startLine, Math.min(lineCount, rawEndLine));
    minLine = Math.min(minLine, startLine);
    maxLine = Math.max(maxLine, endLine);
  }

  return maxLine >= minLine ? { startLine: minLine, endLine: maxLine } : null;
}

/** Extracts selected text from non-collapsed Pierre editor selections. */
export function extractEditorSelectedText(
  text: string,
  selections: ReadonlyArray<Pick<EditorSelection, "start" | "end">> | undefined,
): string | null {
  if (!selections || selections.length === 0) return null;
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const offsetOf = (line: number, character: number) => {
    const clampedLine = Math.max(0, Math.min(lineStarts.length - 1, line));
    const lineStart = lineStarts[clampedLine]!;
    const rawLineEnd =
      clampedLine + 1 < lineStarts.length ? lineStarts[clampedLine + 1]! - 1 : text.length;
    const lineEnd =
      rawLineEnd > lineStart && text.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd;
    return Math.min(lineEnd, lineStart + Math.max(0, character));
  };
  const parts: string[] = [];
  for (const selection of selections) {
    const startIsAfter =
      selection.start.line > selection.end.line ||
      (selection.start.line === selection.end.line &&
        selection.start.character > selection.end.character);
    const start = startIsAfter ? selection.end : selection.start;
    const end = startIsAfter ? selection.start : selection.end;
    if (start.line === end.line && start.character === end.character) continue;
    const startOffset = offsetOf(start.line, start.character);
    const endOffset = offsetOf(end.line, end.character);
    if (endOffset > startOffset) parts.push(text.slice(startOffset, endOffset));
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

export function resolveVisibleSelectionPlacement(
  bounds: DOMRect,
  rects: ReadonlyArray<DOMRect>,
): FileSelectionPlacement | null {
  const visible = rects.filter(
    (rect) => (rect.width > 0 || rect.height > 0) && isSelectionRectVisible(rect, [bounds]),
  );
  if (visible.length === 0) return null;
  return {
    bounds,
    selection: {
      top: Math.min(...visible.map((rect) => rect.top)),
      bottom: Math.max(...visible.map((rect) => rect.bottom)),
    },
    anchorLeft: Math.max(bounds.left, Math.min(...visible.map((rect) => rect.left))),
  };
}

export function resolveMountedLineSelectionPlacement(
  shadowRoot: ShadowRoot,
  bounds: DOMRect,
  range: FileLineSelectionRange,
): FileSelectionPlacement | null {
  const lineRects: DOMRect[] = [];
  for (const row of shadowRoot.querySelectorAll<HTMLElement>("[data-line]")) {
    const lineNumber = Number(row.dataset.line);
    if (lineNumber >= range.startLine && lineNumber <= range.endLine) {
      lineRects.push(row.getBoundingClientRect());
    }
  }
  return resolveVisibleSelectionPlacement(bounds, lineRects);
}

interface ActiveFileSelection {
  readonly container: HTMLElement;
  readonly resetKey: string | number | undefined;
  readonly value: ResolvedFileSelection;
}

export function FileSelectionToolbar({
  container,
  disabled = false,
  resetKey,
  watchKeyboard = false,
  toolbarElementRef,
  resolveSelection,
  resolveSelectedText,
  onQuote,
  onComment,
}: {
  readonly container: HTMLElement | null;
  readonly disabled?: boolean;
  readonly resetKey?: string | number;
  readonly watchKeyboard?: boolean;
  readonly toolbarElementRef?: RefObject<HTMLDivElement | null>;
  readonly resolveSelection: () => ResolvedFileSelection | null;
  readonly resolveSelectedText?: () => string | null;
  readonly onQuote: (range: FileLineSelectionRange) => void;
  readonly onComment?: (range: FileLineSelectionRange) => void;
}) {
  const [activeSelection, setActiveSelection] = useState<ActiveFileSelection | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const showSelectionToolbar = useClientSettings((settings) => settings.showSelectionToolbar);
  const gt = useGT();
  const m = useMessages();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();

  const isStale =
    activeSelection !== null &&
    (disabled ||
      !showSelectionToolbar ||
      container === null ||
      activeSelection.container !== container ||
      activeSelection.resetKey !== resetKey);
  if (isStale) {
    setActiveSelection(null);
  }
  const selection = isStale || !showSelectionToolbar ? null : (activeSelection?.value ?? null);

  const readSelection = useEffectEvent(() => resolveSelection());
  const readSelectedText = useEffectEvent(() => resolveSelectedText?.() ?? null);
  const handleContextMenu = useEffectEvent((event: MouseEvent) => {
    if (disabled || event.defaultPrevented) return;
    if (
      event
        .composedPath()
        .some(
          (node) =>
            isElementOfAnyWindow(node) && node.matches(IGNORED_CONTEXT_MENU_TARGET_SELECTOR),
        )
    ) {
      return;
    }
    const resolved = readSelection();
    if (!resolved) return;
    const api = readLocalApi();
    if (!api) return;

    const selectedText = readSelectedText();
    const source = contextMenuSourceOf(event);
    event.preventDefault();
    event.stopPropagation();
    actionsRef.current?.cancel();
    setActiveSelection(null);

    const items: ContextMenuItem<FileSelectionContextMenuAction>[] = [
      {
        id: "quote",
        label: m(msg({ context: "verb, quotes selected code into the prompt" })`Quote`),
      },
      ...(onComment
        ? ([
            {
              id: "comment",
              label: m(msg({ context: "verb, adds a comment on selected code" })`Comment`),
            },
          ] as const)
        : []),
      ...(selectedText && selectedText.length > 0
        ? ([
            {
              id: "copy",
              label: m(msg("Copy")),
              separatorBefore: true,
            },
          ] as const)
        : []),
    ];

    const position =
      source === "keyboard" && event.clientX === 0 && event.clientY === 0
        ? { x: resolved.placement.anchorLeft, y: resolved.placement.selection.bottom }
        : { x: event.clientX, y: event.clientY };

    void api.contextMenu
      .show(items, position, source)
      .then((clicked) => {
        if (clicked === "quote") {
          onQuote(resolved.range);
          return;
        }
        if (clicked === "comment") {
          onComment?.(resolved.range);
          return;
        }
        if (clicked === "copy" && selectedText) {
          void writeTextToClipboard(selectedText).catch(() => undefined);
        }
      })
      .catch(() => undefined);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to contextmenu on the file surface DOM for selection actions
  useEffect(() => {
    if (!container || disabled) return;
    container.addEventListener("contextmenu", handleContextMenu);
    return () => {
      container.removeEventListener("contextmenu", handleContextMenu);
    };
  }, [container, disabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes pointer, scroll, keyboard, and selection events on the file surface DOM
  useEffect(() => {
    if (!container || disabled || !showSelectionToolbar) return;
    const clear = () => setActiveSelection(null);
    const update = () => {
      const next = readSelection();
      setActiveSelection(next ? { container, resetKey, value: next } : null);
    };
    const actions = observeSelectionActions({
      element: container,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;

    // Pierre's editable surface handles Shift+Arrow, Select All, and Escape internally without firing selectionchange.
    const onKeySelection = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (toolbarRef.current?.contains(event.target as Node)) return;
      if (event.key === "Escape") {
        actions.cancel();
        clear();
        return;
      }
      actions.selectionChanged();
    };
    if (watchKeyboard) {
      container.addEventListener("keydown", onKeySelection);
      container.addEventListener("keyup", onKeySelection);
    }
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      if (watchKeyboard) {
        container.removeEventListener("keydown", onKeySelection);
        container.removeEventListener("keyup", onKeySelection);
      }
      actions.dispose();
      actionsRef.current = null;
    };
  }, [container, disabled, resetKey, showSelectionToolbar, view, watchKeyboard]);

  if (!selection || disabled) return null;

  const dismiss = () => {
    actionsRef.current?.cancel();
    setActiveSelection(null);
  };

  const setToolbarRef = (node: HTMLDivElement | null) => {
    toolbarRef.current = node;
    if (toolbarElementRef) toolbarElementRef.current = node;
  };

  const handleQuote = () => {
    // A keystroke can change the selection before the pending refresh replaces this snapshot.
    const range = resolveSelection()?.range;
    dismiss();
    if (!range) return;
    onQuote(range);
    dismissChatOverlaysIn(view);
  };

  const handleComment = () => {
    const range = resolveSelection()?.range;
    dismiss();
    if (range) onComment?.(range);
  };

  return createPortal(
    <div
      ref={setToolbarRef}
      role="toolbar"
      aria-label={gt`Selection actions`}
      data-file-selection-toolbar=""
      className="fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <Button
        type="button"
        size="sm"
        variant="ghost"
        aria-label={gt`Quote selection in composer`}
        onClick={handleQuote}
      >
        <QuoteIcon aria-hidden="true" />
        {gt({ context: "verb, quotes selected code into the prompt" })`Quote`}
      </Button>
      {onComment ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={gt`Comment on selection`}
          onClick={handleComment}
        >
          <MessageCircleIcon aria-hidden="true" />
          {gt({ context: "verb, adds a comment on selected code" })`Comment`}
        </Button>
      ) : null}
    </div>,
    portalContainer ?? view.document.body,
  );
}
