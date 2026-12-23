import { useAtomValue } from "@effect/atom-react";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { chatMarkdownClipboardPayload } from "@t3tools/shared/markdownClipboard";
import { msg, useMessages } from "gt-react";
import {
  type MouseEvent,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { isEditableFocused } from "~/lib/editableFocus";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  selectionClipRects,
  type SelectionPoint,
} from "~/lib/selectionActions";
import { readLocalApi } from "~/localApi";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { AssistantSelectionMenu } from "./AssistantSelectionMenu";
import { usePortalContainer } from "../ui/portal-container";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";

type AssistantSelectionContextMenuAction = "cite" | "ask-in-side-chat" | "read-from-here" | "copy";

const NATIVE_CONTEXT_MENU_TARGET_SELECTOR =
  "a[href], img, video, input, textarea, [contenteditable]";

export function AssistantSelectionToolbar({
  viewport,
  isWorking,
  threadRef,
  onCite,
  getShortcutContext,
  onAskInSideChat,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  isWorking: boolean;
  threadRef: ScopedThreadRef;
  onCite?: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
  /** Starts a side chat whose unsent draft cites the selection; false keeps the selection. */
  onAskInSideChat?: (citation: AssistantCitation) => boolean;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
}) {
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft" | "release"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const showSelectionToolbar = useClientSettings((settings) => settings.showSelectionToolbar);
  const m = useMessages();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing || event.defaultPrevented) return;
    const toolbar = toolbarRef.current;
    const citeButton = citeButtonRef.current;
    const context = getShortcutContext?.(event.target) ?? {
      editableFocus: isEditableFocused(event.target),
    };
    if (resolveShortcutCommand(event, keybindings, { context }) === "chat.citeSelection") {
      if (toolbar && citeButton && !citeButton.disabled) {
        if (
          !context.editableFocus ||
          (viewport !== null && captureAssistantTextSelection(viewport, view.getSelection()))
        ) {
          event.preventDefault();
          event.stopPropagation();
          citeButton.click();
          return;
        }
      } else if (!toolbar && onCite && viewport) {
        const captured = captureAssistantTextSelection(viewport, view.getSelection());
        const messageId = captured?.source.dataset.assistantCitationSource;
        if (
          captured &&
          messageId &&
          captured.selector.text.length <= ASSISTANT_CITATION_MAX_TEXT_LENGTH
        ) {
          const citation: AssistantCitation = {
            version: 1,
            ...threadRef,
            messageId: MessageId.make(messageId),
            ...captured.selector,
          };
          event.preventDefault();
          event.stopPropagation();
          if (onCite(citation, { source: captured.source, range: captured.range, viewport })) {
            view.getSelection()?.removeAllRanges();
          }
          return;
        }
      }
    }
    if (
      !toolbar ||
      backgroundThread ||
      toolbar.contains(event.target as Node) ||
      event.key !== "Tab" ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }
    const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action.focus({ preventScroll: true });
  });

  const handleContextMenu = useEffectEvent((event: globalThis.MouseEvent) => {
    if (!viewport || event.defaultPrevented) return;
    const target = event.target;
    if (
      isElementOfAnyWindow(target) &&
      target.closest(NATIVE_CONTEXT_MENU_TARGET_SELECTOR) !== null
    ) {
      return;
    }
    const nativeSelection = view.getSelection();
    const captured = captureAssistantTextSelection(viewport, nativeSelection);
    const messageId = captured?.source.dataset.assistantCitationSource;
    if (!captured || !messageId) return;
    const source = contextMenuSourceOf(event);
    if (
      source === "mouse" &&
      !(
        typeof target === "object" &&
        target !== null &&
        "nodeType" in target &&
        captured.source.contains(target as Node)
      )
    ) {
      return;
    }
    const typedMessageId = MessageId.make(messageId);
    const readable = readFromHere?.canRead(typedMessageId) === true;
    if (!onCite && !onAskInSideChat && !readable) return;
    const api = readLocalApi();
    if (!api) return;

    event.preventDefault();
    event.stopPropagation();
    actionsRef.current?.cancel();
    setSelection(null);

    const citation: AssistantCitation = {
      version: 1,
      ...threadRef,
      messageId: typedMessageId,
      ...captured.selector,
    };
    const tooLong = citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
    const sourceRect = captured.source.getBoundingClientRect();
    const clonedRange = captured.range.cloneRange();
    const sourceAnchor: AssistantCitationSourceAnchor = {
      source: captured.source,
      range: clonedRange,
      viewport,
      ...(source === "mouse"
        ? { clickedAt: { x: event.clientX - sourceRect.left, y: event.clientY - sourceRect.top } }
        : {}),
    };
    const copyPayload = nativeSelection ? chatMarkdownClipboardPayload(nativeSelection) : null;
    const fallbackCopyText = nativeSelection?.toString() ?? citation.text;
    const readStart = { container: clonedRange.startContainer, offset: clonedRange.startOffset };

    const items: ContextMenuItem<AssistantSelectionContextMenuAction>[] = [];
    if (onCite) {
      items.push({
        id: "cite",
        label: tooLong
          ? m(msg("Shorten selection"))
          : m(msg({ context: "verb, button that quotes the selected text" })`Cite`),
        disabled: tooLong,
      });
    }
    if (onAskInSideChat) {
      items.push({
        id: "ask-in-side-chat",
        label: m(msg("Ask in side chat")),
        disabled: tooLong,
      });
    }
    if (readable) {
      items.push({
        id: "read-from-here",
        label: m(msg("Read from here")),
      });
    }
    items.push({
      id: "copy",
      label: m(msg("Copy")),
      separatorBefore: true,
    });

    const selectionRect = clonedRange.getBoundingClientRect();
    const position =
      source === "keyboard" && event.clientX === 0 && event.clientY === 0
        ? { x: selectionRect.left, y: selectionRect.bottom }
        : { x: event.clientX, y: event.clientY };

    void api.contextMenu
      .show(items, position, source)
      .then((clicked) => {
        if (clicked === "cite") {
          if (!tooLong && onCite?.(citation, sourceAnchor)) {
            view.getSelection()?.removeAllRanges();
          }
          return;
        }
        if (clicked === "ask-in-side-chat") {
          if (!tooLong && onAskInSideChat?.(citation)) {
            view.getSelection()?.removeAllRanges();
          }
          return;
        }
        if (clicked === "read-from-here") {
          readFromHere?.read(citation.messageId, readStart.container, readStart.offset);
          view.getSelection()?.removeAllRanges();
          return;
        }
        if (clicked === "copy") {
          if (copyPayload) {
            void writeTextToClipboard(copyPayload.text, undefined, {
              "text/html": copyPayload.html,
            }).catch(() => undefined);
          } else if (fallbackCopyText) {
            void writeTextToClipboard(fallbackCopyText).catch(() => undefined);
          }
        }
      })
      .catch(() => undefined);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint; its size follows the actions shown
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection || !showSelectionToolbar) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    // Set before measuring: a narrow timeline wraps the actions, which changes the height, and
    // an earlier position near the right edge would wrap them sooner.
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      release: onCite ? (selection.placement.release ?? null) : null,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the working row can move the selection without a scroll or selectionchange
  useEffect(() => {
    if (!isWorking && toolbarRef.current) actionsRef.current?.selectionChanged();
  }, [isWorking]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to keydown and contextmenu on the timeline viewport for selection actions
  useEffect(() => {
    if (!viewport) return;
    // Cite belongs to whichever visible timeline owns the selection; Tab stays foreground-only.
    if (!hiddenThread) view.document.addEventListener("keydown", handleKeyDown, true);
    viewport.addEventListener("contextmenu", handleContextMenu);
    return () => {
      view.document.removeEventListener("keydown", handleKeyDown, true);
      viewport.removeEventListener("contextmenu", handleContextMenu);
    };
  }, [hiddenThread, view, viewport]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange when the floating selection toolbar is enabled
  useEffect(() => {
    if (!viewport || !showSelectionToolbar) return;
    const clear = () => setSelection(null);
    const update = (release: SelectionPoint | null) => {
      const nativeSelection = view.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = captured?.source.dataset.assistantCitationSource;
      if (!captured || !messageId) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // A selection can cross blocks with different clipping ancestors.
      const common = captured.range.commonAncestorContainer;
      const walker = view.document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = view.document.createRange();
        fragment.selectNodeContents(node);
        if (node === captured.range.startContainer) {
          fragment.setStart(node, captured.range.startOffset);
        }
        if (node === captured.range.endContainer) {
          fragment.setEnd(node, captured.range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
        const clips = [viewportRect, ...selectionClipRects(node.parentElement, viewport)];
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      setSelection({
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        citation: {
          version: 1,
          ...threadRef,
          messageId: MessageId.make(messageId),
          ...captured.selector,
        },
        placement: {
          bounds: viewportRect,
          selection: rect,
          // The message's own edge, so selections without a release point share one column.
          anchorLeft: captured.source.getBoundingClientRect().left,
          release,
        },
      });
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
      clear();
    };
  }, [showSelectionToolbar, threadRef, view, viewport]);

  if (!showSelectionToolbar || !selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = (event: MouseEvent<HTMLButtonElement>) => {
    let { sourceAnchor } = selection;
    // Keyboard activation reports detail 0. Keep the editor clear of a tapping finger.
    if (
      event.detail > 0 &&
      !("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch")
    ) {
      const source = sourceAnchor.source.getBoundingClientRect();
      sourceAnchor = {
        ...sourceAnchor,
        clickedAt: { x: event.clientX - source.left, y: event.clientY - source.top },
      };
    }
    if (tooLong || !onCite?.(selection.citation, sourceAnchor)) return false;
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const askInSideChat = () => {
    if (tooLong || !onAskInSideChat?.(selection.citation)) return;
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const { messageId } = selection.citation;
  const readable = readFromHere?.canRead(messageId) === true;
  const read = () => {
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  if (!onCite && !onAskInSideChat && !readable) return null;
  return createPortal(
    <AssistantSelectionMenu
      ref={toolbarRef}
      citeButtonRef={citeButtonRef}
      tooLong={tooLong}
      onCite={onCite && cite}
      onAskInSideChat={onAskInSideChat && askInSideChat}
      onRead={readable ? read : undefined}
      dismiss={dismiss}
    />,
    portalContainer ?? document.body,
  );
}
