/**
 * Shared writable-storage target resolution and narrow preflight write check.
 *
 * Used by both `cli/analyze.ts` (before heap respawn, globbing, and lock
 * acquisition) and `core/run-analyze.ts` (for its authoritative write-target
 * selection and pre-lock probe), so the two layers never drift. Must remain
 * lightweight: no native LadybugDB, tree-sitter, or parser runtime imports.
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import {
  ANALYZE_FORCE_STORAGE_REQUIREMENTS,
  ANALYZE_STORAGE_REQUIREMENTS,
  defaultStoragePath,
  resolveStoragePath,
} from '../storage/storage-resolver.js';
import { getStoragePaths, loadMeta, type RepoMeta } from '../storage/repo-manager.js';
import { resolveBranchPlacement } from '../storage/branch-index.js';
import {
  isSharedStoreDisabled,
  resolveSharedStore,
  storeRootOfCheckoutSlot,
  type SharedStoreLayout,
} from '../storage/shared-store.js';
import { resolveOptedInStore } from './shared-store-analyze.js';

/**
 * Adoption must not move the checkout away from its unfinished private work.
 * Only inspected during a local-to-shared transition; established shared slots
 * keep their existing fast path. Branch jobs belong to the same local root.
 */
export async function hasRetainedAnalysisWork(root: string): Promise<boolean> {
  const pending = async (slot: string): Promise<boolean> => {
    try {
      await fs.lstat(path.join(slot, 'analysis-publication.json'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const meta = await loadMeta(slot);
    return Boolean(meta?.incrementalInProgress || meta?.embeddingJob || meta?.embeddingCheckpoint);
  };
  if (await pending(root)) return true;
  let branches;
  try {
    branches = await fs.opendir(path.join(root, 'branches'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  for await (const branch of branches) {
    if (branch.isDirectory() && (await pending(path.join(root, 'branches', branch.name))))
      return true;
  }
  return false;
}

export interface AnalyzeStorageSlotResolution {
  storagePath: string;
  explicitStorage: string | undefined;
  retainedStorage: string | undefined;
  sharedStore: SharedStoreLayout | undefined;
  storageRequirements:
    | typeof ANALYZE_STORAGE_REQUIREMENTS
    | typeof ANALYZE_FORCE_STORAGE_REQUIREMENTS;
}

/**
 * Shared storage-slot resolution used by both `cli/analyze.ts` and
 * `core/run-analyze.ts` (`resolveWriteTarget`), including retained local-work
 * adoption, `GITNEXUS_STORAGE_PATH`, and shared-store checkout slots.
 */
export async function resolveAnalyzeStorageSlot(
  repoPath: string,
  options: {
    force?: boolean;
    skills?: boolean;
    useParseCache?: boolean;
    noShare?: boolean;
    shareWith?: string;
  },
): Promise<AnalyzeStorageSlotResolution> {
  const storageRequirements =
    options.force || options.skills || options.useParseCache === false
      ? ANALYZE_FORCE_STORAGE_REQUIREMENTS
      : ANALYZE_STORAGE_REQUIREMENTS;
  if (options.noShare && resolveSharedStore(repoPath)) {
    throw new Error(
      '--no-share: linked worktrees always use the shared index store. ' +
        'Set GITNEXUS_SHARED_STORE=off to index every checkout into its own .gitnexus.',
    );
  }
  const sharingOff = options.noShare || isSharedStoreDisabled();
  let sharedStore = sharingOff
    ? undefined
    : (resolveSharedStore(repoPath) ?? (await resolveOptedInStore(repoPath, options.shareWith)));
  const previousStorage = resolveStoragePath(repoPath);
  let retainedStorage: string | undefined;
  if (
    sharedStore &&
    path.resolve(previousStorage) !== path.resolve(sharedStore.checkoutSlot) &&
    !storeRootOfCheckoutSlot(previousStorage) &&
    (await hasRetainedAnalysisWork(previousStorage))
  ) {
    retainedStorage = previousStorage;
    sharedStore = undefined;
  }
  const leavingStore = !sharedStore && storeRootOfCheckoutSlot(previousStorage) !== null;
  const explicitStorage =
    retainedStorage ??
    sharedStore?.checkoutSlot ??
    (leavingStore ? defaultStoragePath(repoPath) : undefined);
  return {
    storagePath: explicitStorage ?? previousStorage,
    explicitStorage,
    retainedStorage,
    sharedStore,
    storageRequirements,
  };
}

/**
 * Resolve the storage directory and metadata directory for preflight checks
 * (matching `resolveWriteTarget` when `--branch` is specified).
 */
export async function resolveAnalyzePreflightDirs(
  repoPath: string,
  options: {
    force?: boolean;
    skills?: boolean;
    useParseCache?: boolean;
    noShare?: boolean;
    shareWith?: string;
    branch?: string;
  },
): Promise<{ storagePath: string; metaDir: string; sharedStore: SharedStoreLayout | undefined }> {
  const resolved = await resolveAnalyzeStorageSlot(repoPath, options);
  const placement = options.branch
    ? await resolveBranchPlacement(repoPath, options.branch, resolved.storagePath)
    : {};
  const metaDir = placement.branch
    ? path.dirname(getStoragePaths(repoPath, placement.branch, resolved.storagePath).metaPath)
    : resolved.storagePath;
  return {
    storagePath: resolved.storagePath,
    metaDir,
    sharedStore: resolved.sharedStore,
  };
}

export interface CertainAnalyzeWriteInput {
  existingMeta: Partial<Pick<RepoMeta, 'lastCommit'>> | null | undefined;
  repoHasGit: boolean;
  currentCommit: string;
  force?: boolean;
  skills?: boolean;
  repairFts?: boolean;
}

/**
 * Returns `true` only when a write is certain from conditions independent of
 * option/config/environment resolution: missing index metadata, `--force`,
 * `--skills`, `--repair-fts`, or a git commit mismatch (`lastCommit !==
 * currentCommit` with a non-empty `currentCommit`).
 */
export function needsCertainAnalyzeWrite(input: CertainAnalyzeWriteInput): boolean {
  if (!input.existingMeta) return true;
  if (input.force || input.skills || input.repairFts) return true;
  return (
    input.repoHasGit &&
    input.currentCommit !== '' &&
    input.existingMeta.lastCommit !== input.currentCommit
  );
}
