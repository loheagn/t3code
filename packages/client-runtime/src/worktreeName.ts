import {
  validateWorktreeName,
  worktreeFolderName,
  type WorktreeNameErrorReason,
} from "@t3tools/contracts/baseSchemas";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import { mSource, msg, type M } from "gt-i18n";

export function normalizeWorktreeNameInput(raw: string): string {
  return sanitizeNewRefName(raw);
}

export function resolveWorktreeFolderPreview(raw: string): string | null {
  const normalized = normalizeWorktreeNameInput(raw);
  if (normalized.length === 0) return null;
  return worktreeFolderName(normalized);
}

function worktreeNameErrorMessage(reason: WorktreeNameErrorReason, resolve: M = mSource): string {
  switch (reason) {
    case "empty":
      return resolve(msg("Enter a worktree name."));
    case "too_long":
      return resolve(msg("Worktree name is too long."));
    case "reserved_name":
      return resolve(msg("This name is reserved by the operating system."));
    case "invalid_format":
      return resolve(
        msg(
          "Use a valid Git branch and folder name (no .., leading -, or special characters like :, ?, *, <, >, |, \\).",
        ),
      );
  }
}

/** Validates an optional custom worktree name. Empty input returns null (auto-name). */
export function resolveOptionalWorktreeNameValidationError(
  raw: string | null | undefined,
  resolve: M = mSource,
): string | null {
  if (!raw) return null;
  const normalized = normalizeWorktreeNameInput(raw);
  if (normalized.length === 0) return null;
  const reason = validateWorktreeName(normalized);
  return reason === null ? null : worktreeNameErrorMessage(reason, resolve);
}

/** Validates a required custom worktree name (e.g. mobile's Branches & worktrees form). */
export function resolveRequiredWorktreeNameValidationError(
  raw: string,
  resolve: M = mSource,
): string | null {
  const normalized = normalizeWorktreeNameInput(raw);
  const reason = validateWorktreeName(normalized);
  return reason === null ? null : worktreeNameErrorMessage(reason, resolve);
}
