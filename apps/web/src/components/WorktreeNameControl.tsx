import {
  normalizeWorktreeNameInput,
  resolveOptionalWorktreeNameValidationError,
  resolveWorktreeFolderPreview,
} from "@t3tools/client-runtime/worktree-name";
import { T, useGT, useMessages } from "gt-react";
import { TagIcon } from "lucide-react";
import { memo, useState, type FormEvent } from "react";

import { cn } from "~/lib/utils";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { ComposerControl } from "./chat/ComposerControl";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./chat/threadDetailsPanelStyles";
import { useComposerMenuProps } from "./chat/composerEventScope";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

interface WorktreeNameControlProps {
  displayMode?: "composer" | "panel";
  value: string | null;
  onChange: (name: string | null) => void;
  onConfirmFocusComposer?: () => void;
}

export const WorktreeNameControl = memo(function WorktreeNameControl({
  displayMode = "composer",
  value,
  onChange,
  onConfirmFocusComposer,
}: WorktreeNameControlProps) {
  const gt = useGT();
  const m = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useState(false);
  const [draftInput, setDraftInput] = useState(value ?? "");

  const normalized = normalizeWorktreeNameInput(draftInput);
  const validationError = resolveOptionalWorktreeNameValidationError(draftInput, m);
  const folderPreview = resolveWorktreeFolderPreview(draftInput);
  const showPreview =
    validationError === null &&
    normalized.length > 0 &&
    folderPreview !== null &&
    (folderPreview !== normalized || normalized !== draftInput.trim());

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setDraftInput(value ?? "");
      setOpen(true);
      return;
    }
    if (validationError === null) {
      const committed = normalized.length > 0 ? normalized : null;
      if (committed !== value) onChange(committed);
    } else {
      setDraftInput(value ?? "");
    }
    setOpen(false);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (validationError !== null) return;
    const committed = normalized.length > 0 ? normalized : null;
    if (committed !== value) onChange(committed);
    setOpen(false);
    onConfirmFocusComposer?.();
  };

  const handleClear = () => {
    setDraftInput("");
    if (value !== null) onChange(null);
    setOpen(false);
    onConfirmFocusComposer?.();
  };

  const isPanel = displayMode === "panel";
  const triggerLabel = value ? (
    <bdi dir="ltr">{value}</bdi>
  ) : isPanel ? (
    gt`Worktree name (auto)`
  ) : (
    gt({ context: "short button label for custom worktree name" })`Name`
  );
  const triggerAriaLabel = value
    ? gt`Worktree name: ${{ name: value }}`
    : gt`Set custom worktree name`;

  const trigger = isPanel ? (
    <PopoverTrigger
      render={<ThreadDetailsControl className="w-full" aria-label={triggerAriaLabel} />}
    >
      <TagIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
      <span className={cn("min-w-0 truncate", !value && "text-muted-foreground/75")}>
        {triggerLabel}
      </span>
    </PopoverTrigger>
  ) : (
    <SharedTooltipTrigger
      render={
        <PopoverTrigger
          render={
            <ComposerControl
              size="xs"
              className={cn("min-w-0 shrink", !value && "opacity-75 hover:opacity-100")}
              aria-label={triggerAriaLabel}
              data-composer-context-control
            />
          }
        >
          <TagIcon className="size-3 shrink-0" aria-hidden />
          <ComposerContextLabel>{triggerLabel}</ComposerContextLabel>
        </PopoverTrigger>
      }
      label={
        value ? (
          <>
            {gt`Worktree name`}: <bdi dir="ltr">{value}</bdi>
          </>
        ) : (
          gt`Custom worktree and branch name`
        )
      }
    />
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      {trigger}
      <PopoverPopup
        align="start"
        side={isPanel ? "left" : "top"}
        width="sm"
        padding="compact"
        {...composerFloatingLayerProps}
      >
        <form onSubmit={handleSubmit} className="flex flex-col gap-2">
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground text-xs">
              <T>Worktree name</T>
            </span>
            <span className="text-2xs leading-snug text-muted-foreground">
              <T>Used for both the worktree folder and new branch. Leave empty to auto-name.</T>
            </span>
          </div>
          <Input
            size="sm"
            font="mono"
            dir="ltr"
            autoFocus
            value={draftInput}
            onChange={(event) => setDraftInput(event.currentTarget.value)}
            placeholder="feat/my-task"
            aria-label={gt`Worktree name`}
            aria-invalid={validationError !== null}
          />
          {validationError ? (
            <p className="text-2xs leading-snug text-destructive">{validationError}</p>
          ) : showPreview ? (
            <p className="truncate font-mono text-2xs text-muted-foreground" dir="ltr">
              {gt`Branch: ${{ branch: normalized }} · Folder: ${{ folder: folderPreview }}`}
            </p>
          ) : null}
          <div className="flex items-center justify-end gap-1.5 pt-0.5">
            {value !== null || draftInput.length > 0 ? (
              <Button type="button" variant="ghost" size="xs" onClick={handleClear}>
                <T>Clear</T>
              </Button>
            ) : null}
            <Button type="submit" size="xs" disabled={validationError !== null}>
              <T>Done</T>
            </Button>
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
});
