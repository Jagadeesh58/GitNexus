import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { shouldSkipWritablePreflight } from '../../src/cli/analyze.js';
import {
  needsCertainAnalyzeWrite,
  resolveAnalyzePreflightDirs,
  type CertainAnalyzeWriteInput,
} from '../../src/core/analyze-write-preflight.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import {
  probeStoragePathWritable,
  StorageNotWritableError,
} from '../../src/storage/storage-resolver.js';
import { branchSlug } from '../../src/storage/branch-index.js';
import { INDEX_METADATA_FILE } from '../../src/storage/repo-meta.js';

const tempRoots: string[] = [];
const cleanupActions: Array<() => void> = [];

afterEach(async () => {
  while (cleanupActions.length > 0) {
    const fn = cleanupActions.pop();
    try {
      fn?.();
    } catch {
      /* best-effort */
    }
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

const icaclsExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
const winUser = process.env.USERNAME || '';

async function makeReadOnly(target: string): Promise<void> {
  if (process.platform === 'win32') {
    // (WD,AD) denies file/subdir creation without denying SYNCHRONIZE (which
    // would block scandir on a readable-only directory).
    execFileSync(icaclsExe, [target, '/deny', `${winUser}:(WD,AD)`], {
      windowsHide: true,
      stdio: 'ignore',
    });
    cleanupActions.push(() => {
      execFileSync(icaclsExe, [target, '/remove:d', winUser], {
        windowsHide: true,
        stdio: 'ignore',
      });
    });
  } else {
    await fs.chmod(target, 0o555);
    cleanupActions.push(() => {
      void fs.chmod(target, 0o755).catch(() => undefined);
    });
  }
}

function initGitRepo(dir: string): string {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@t.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
  execFileSync('git', ['checkout', '-q', '-B', 'main'], { cwd: dir });
  return dir;
}

function commitFile(dir: string, name: string, content: string, message: string): string {
  execFileSync('git', ['add', name], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: dir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

describe('needsCertainAnalyzeWrite (narrow 5-condition preflight)', () => {
  it.each<[string, CertainAnalyzeWriteInput, boolean]>([
    [
      'no existing index metadata',
      { existingMeta: null, repoHasGit: true, currentCommit: 'abc123' },
      true,
    ],
    [
      '--force',
      {
        existingMeta: { lastCommit: 'abc123' },
        repoHasGit: true,
        currentCommit: 'abc123',
        force: true,
      },
      true,
    ],
    [
      '--skills',
      {
        existingMeta: { lastCommit: 'abc123' },
        repoHasGit: true,
        currentCommit: 'abc123',
        skills: true,
      },
      true,
    ],
    [
      '--repair-fts',
      {
        existingMeta: { lastCommit: 'abc123' },
        repoHasGit: true,
        currentCommit: 'abc123',
        repairFts: true,
      },
      true,
    ],
    [
      'existingMeta.lastCommit !== currentCommit (git repo, non-empty commit)',
      { existingMeta: { lastCommit: 'abc123' }, repoHasGit: true, currentCommit: 'def456' },
      true,
    ],
    [
      'same commit, no rebuild flags (skips early probe)',
      { existingMeta: { lastCommit: 'abc123' }, repoHasGit: true, currentCommit: 'abc123' },
      false,
    ],
    [
      'non-git folder with existing meta (skips early probe)',
      { existingMeta: { lastCommit: '' }, repoHasGit: false, currentCommit: '' },
      false,
    ],
    [
      'git repo with empty currentCommit (skips early probe)',
      { existingMeta: { lastCommit: 'abc123' }, repoHasGit: true, currentCommit: '' },
      false,
    ],
  ])('CLI preflight and core helper agree on: %s', (_label, input, expectedWrite) => {
    expect(needsCertainAnalyzeWrite(input)).toBe(expectedWrite);
    expect(
      shouldSkipWritablePreflight(input.existingMeta ?? null, input.currentCommit, {
        repoHasGit: input.repoHasGit,
        force: input.force,
        skills: input.skills,
        repairFts: input.repairFts,
      }),
    ).toBe(!expectedWrite);
  });

  it('same-commit run with changed process-detection budget (e.g. --max-process-trace-depth 4) does NOT probe early', () => {
    const input: CertainAnalyzeWriteInput = {
      existingMeta: { lastCommit: 'abc123' },
      repoHasGit: true,
      currentCommit: 'abc123',
    };
    expect(needsCertainAnalyzeWrite(input)).toBe(false);
    expect(
      shouldSkipWritablePreflight(input.existingMeta ?? null, input.currentCommit, {
        repoHasGit: true,
        maxProcessTraceDepth: '4',
      } as Parameters<typeof shouldSkipWritablePreflight>[2]),
    ).toBe(true);
  });

  it('changed commit on a denied .gitnexus directory probes early and throws StorageNotWritableError', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gx-changed-commit-ro-'));
    tempRoots.push(repo);
    initGitRepo(repo);
    await fs.writeFile(path.join(repo, 'index.ts'), 'export const a = 1;\n');
    const firstCommit = commitFile(repo, 'index.ts', 'export const a = 1;\n', 'init');

    const storageDir = path.join(repo, '.gitnexus');
    await fs.mkdir(storageDir, { recursive: true });
    await fs.writeFile(
      path.join(storageDir, INDEX_METADATA_FILE),
      JSON.stringify({ repoPath: repo, lastCommit: firstCommit }),
    );

    await fs.writeFile(path.join(repo, 'b.ts'), 'export const b = 2;\n');
    commitFile(repo, 'b.ts', 'export const b = 2;\n', 'second');

    await makeReadOnly(storageDir);

    const err = await runFullAnalysis(
      repo,
      { skipAgentsMd: true, skipSkills: true, embeddings: false },
      { onProgress: () => undefined },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as Error).message).toContain(storageDir);
  });
});

describe('writable preflight slot resolution (adoption, --branch) and direct runFullAnalysis', () => {
  it('adoption: unused read-only shared slot does not reject a writable local resume with retained work', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gx-adopt-'));
    tempRoots.push(root);
    const mainRepo = path.join(root, 'main');
    const worktreeRepo = path.join(root, 'wt');
    await fs.mkdir(mainRepo, { recursive: true });
    initGitRepo(mainRepo);
    await fs.writeFile(path.join(mainRepo, 'index.ts'), 'export const a = 1;\n');
    commitFile(mainRepo, 'index.ts', 'export const a = 1;\n', 'init');
    execFileSync('git', ['worktree', 'add', '-q', worktreeRepo, '-b', 'wt-branch'], {
      cwd: mainRepo,
    });

    // Simulate retained local work in worktree/.gitnexus
    const localStorage = path.join(worktreeRepo, '.gitnexus');
    await fs.mkdir(localStorage, { recursive: true });
    await fs.writeFile(path.join(localStorage, 'analysis-publication.json'), '{}');

    const { storagePath, metaDir } = await resolveAnalyzePreflightDirs(worktreeRepo, {});
    expect(path.resolve(storagePath)).toBe(path.resolve(localStorage));

    // Even if the shared store root is read-only, writable local resume succeeds.
    const sharedDir = path.join(mainRepo, '.git', 'gitnexus-shared');
    await fs.mkdir(sharedDir, { recursive: true });
    await makeReadOnly(sharedDir);
    await expect(probeStoragePathWritable(storagePath)).resolves.toBeUndefined();
    await expect(probeStoragePathWritable(metaDir)).resolves.toBeUndefined();

    // When local retained storage itself is read-only, preflight throws StorageNotWritableError naming it.
    await makeReadOnly(localStorage);
    const err = await probeStoragePathWritable(storagePath).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as Error).message).toContain(localStorage);
  });

  it('--branch placement: resolves the same metaDir as core (flat slot for owner, branches/<slug> for other branch)', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gx-branch-preflight-'));
    tempRoots.push(repo);
    initGitRepo(repo);
    await fs.writeFile(path.join(repo, 'index.ts'), 'export const a = 1;\n');
    commitFile(repo, 'index.ts', 'export const a = 1;\n', 'init');

    const flatDir = path.join(repo, '.gitnexus');
    await fs.mkdir(flatDir, { recursive: true });
    await fs.writeFile(
      path.join(flatDir, INDEX_METADATA_FILE),
      JSON.stringify({ repoPath: repo, lastCommit: 'abc123', branch: 'main' }),
    );

    // Flat-slot owner (--branch main) resolves metaDir to the flat slot.
    const mainDirs = await resolveAnalyzePreflightDirs(repo, { branch: 'main', noShare: true });
    expect(path.resolve(mainDirs.metaDir)).toBe(path.resolve(flatDir));

    // Non-owner (--branch feature/x) resolves metaDir to branches/<slug>.
    const featureDirs = await resolveAnalyzePreflightDirs(repo, {
      branch: 'feature/x',
      noShare: true,
    });
    expect(path.resolve(featureDirs.metaDir)).toBe(
      path.resolve(path.join(flatDir, 'branches', branchSlug('feature/x'))),
    );
  });

  it('direct programmatic runFullAnalysis throws StorageNotWritableError before acquireIndexLock on read-only repo', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gx-direct-ro-'));
    tempRoots.push(repo);
    initGitRepo(repo);
    await fs.writeFile(path.join(repo, 'index.ts'), 'export const x = 1;\n');
    commitFile(repo, 'index.ts', 'export const x = 1;\n', 'init');

    await makeReadOnly(repo);

    const err = await runFullAnalysis(
      repo,
      { skipAgentsMd: true, skipSkills: true, embeddings: false },
      { onProgress: () => undefined },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as Error).message).toContain(repo);
  });
});
