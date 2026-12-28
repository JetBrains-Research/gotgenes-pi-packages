/**
 * session-dir.ts — Subagent session directory derivation and ephemeral temp-dir lifecycle.
 *
 * Subagent sessions are nested under the parent session's basename so they are
 * discoverable via the parent session path without cluttering the main session list.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { debugLog } from "#src/debug";

/**
 * Derive the session directory for a subagent from the parent session file.
 *
 * Layout: `<parent-dir>/<parent-basename>/tasks/`
 *
 * Example:
 *   parent: `~/.pi/agent/sessions/--project--/2026-05-20T12-00-00Z_.jsonl`
 *   result: `~/.pi/agent/sessions/--project--/2026-05-20T12-00-00Z_/tasks`
 *
 * Falls back to a temp directory when the parent session is not persisted
 * (e.g. API/headless mode where the parent uses `SessionManager.inMemory()`).
 */
export function deriveSubagentSessionDir(
  parentSessionFile: string | undefined,
  cwd: string,
  fallbackRoot?: string,
): string {
  if (parentSessionFile) {
    const dir = dirname(parentSessionFile);
    const base = basename(parentSessionFile, ".jsonl");
    return join(dir, base, "tasks");
  }

  // A per-session fallbackRoot (allocated via mkdtempSync) is already unique, so
  // avoid nesting a full encoded cwd segment that can hit Linux NAME_MAX (255).
  if (fallbackRoot) {
    return join(fallbackRoot, "tasks");
  }

  // Fallback: use a temp directory keyed by uid and cwd so different projects
  // don't collide when the parent session is not persisted.
  const encoded = cwd.replace(/[/\\]/g, "-").replace(/^[A-Za-z]:-/, "").replace(/^-+/, "");
  const root = join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`);
  return join(root, encoded, "tasks");
}

/**
 * Per-session subagent directory resolver.
 *
 * Persisted parent sessions delegate directly without touching the filesystem.
 * Unpersisted (`--no-session`) parents lazily allocate one unique temp root on
 * first child spawn so transcripts stay readable during the run and concurrent
 * headless runs in the same cwd never collide; `cleanup()` removes that tree on
 * `session_shutdown` (or preserves it across `/reload` until final shutdown/exit).
 */
export interface SubagentSessionDirResolver {
  derive(parentSessionFile: string | undefined, cwd: string): string;
  cleanup(options?: { preserveForReload?: boolean }): void;
}

/** Create a per-session directory resolver for subagent transcripts. */
export function createSubagentSessionDirResolver(): SubagentSessionDirResolver {
  return new EphemeralSessionDirResolver();
}

const PRESERVED_TEMP_ROOTS_KEY = Symbol.for("pi-subagents:preserved-temp-roots");

interface PreservedTempRootsState {
  roots: Set<string>;
  exitListenerRegistered: boolean;
}

function getPreservedTempRootsState(): PreservedTempRootsState {
  const host = globalThis as Record<symbol, PreservedTempRootsState | undefined>;
  let state = host[PRESERVED_TEMP_ROOTS_KEY];
  if (!state) {
    state = { roots: new Set<string>(), exitListenerRegistered: false };
    host[PRESERVED_TEMP_ROOTS_KEY] = state;
  }
  return state;
}

function removeTempRoot(root: string): void {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (err) {
    debugLog("rmSync subagent temp session dir", err);
  }
}

function cleanupPreservedTempRoots(): void {
  const state = getPreservedTempRootsState();
  if (state.exitListenerRegistered) {
    process.off("exit", cleanupPreservedTempRoots);
    state.exitListenerRegistered = false;
  }
  for (const root of state.roots) {
    removeTempRoot(root);
  }
  state.roots.clear();
}

function preserveTempRootForReload(root: string): void {
  const state = getPreservedTempRootsState();
  state.roots.add(root);
  if (!state.exitListenerRegistered) {
    process.once("exit", cleanupPreservedTempRoots);
    state.exitListenerRegistered = true;
  }
}

class EphemeralSessionDirResolver implements SubagentSessionDirResolver {
  private tempRoot: string | undefined;
  private disposed = false;
  private readonly onProcessExit = (): void => {
    this.removeOwnRoot();
  };

  derive(parentSessionFile: string | undefined, cwd: string): string {
    if (parentSessionFile) {
      return deriveSubagentSessionDir(parentSessionFile, cwd);
    }
    if (this.disposed) {
      throw new Error("Subagent session directory resolver has already been cleaned up");
    }
    if (!this.tempRoot) {
      this.tempRoot = mkdtempSync(join(tmpdir(), "pi-subagents-"));
      process.once("exit", this.onProcessExit);
    }
    return deriveSubagentSessionDir(undefined, cwd, this.tempRoot);
  }

  cleanup(options?: { preserveForReload?: boolean }): void {
    this.disposed = true;
    process.off("exit", this.onProcessExit);
    if (options?.preserveForReload) {
      const root = this.tempRoot;
      this.tempRoot = undefined;
      if (root) {
        preserveTempRootForReload(root);
      }
      return;
    }
    this.removeOwnRoot();
    cleanupPreservedTempRoots();
  }

  private removeOwnRoot(): void {
    const root = this.tempRoot;
    if (!root) return;
    this.tempRoot = undefined;
    removeTempRoot(root);
  }
}
