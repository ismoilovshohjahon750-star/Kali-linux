import fs from 'node:fs';
import path from 'node:path';

export type DeployResetMode = '0' | 'false' | 'deploy' | 'always';

export interface DeployResetDecision {
  shouldReset: boolean;
  reason: string;
  deployId: string;
}

const UNSAFE_EXACT_PATHS = new Set([
  '/',
  '/root',
  '/home',
  '/tmp',
  '/var',
  '/var/data',
  '/data',
  '/app',
  '/usr',
  '/etc',
  '/bin',
  '/sbin',
  '/lib',
  '/opt',
]);

/**
 * Resolves a stable identifier for the current deployment so storage resets
 * once per new deploy instead of wiping mid-session restarts on the same build.
 */
export function resolveDeployId(
  env: Record<string, string | undefined>,
  buildDeployFileContent?: string | null,
): string {
  const candidates = [
    env.DEPLOY_ID,
    env.RENDER_GIT_COMMIT,
    env.RENDER_DEPLOY_ID,
    env.RAILWAY_DEPLOYMENT_ID,
    env.RAILWAY_GIT_COMMIT_SHA,
    env.SOURCE_COMMIT,
    env.GIT_COMMIT,
    buildDeployFileContent,
  ];
  for (const raw of candidates) {
    const clean = String(raw || '').trim();
    if (clean) return clean.slice(0, 128);
  }
  return '';
}

export function normalizeDeployResetMode(raw?: string | null): DeployResetMode {
  const clean = String(raw ?? 'deploy').trim().toLowerCase();
  if (clean === '0' || clean === 'false' || clean === 'off' || clean === 'no') {
    return '0';
  }
  if (clean === 'always' || clean === 'boot' || clean === 'startup') {
    return 'always';
  }
  return 'deploy';
}

export function decideDeployStorageReset(params: {
  modeRaw?: string | null;
  currentDeployId: string;
  previousDeployId: string;
}): DeployResetDecision {
  const mode = normalizeDeployResetMode(params.modeRaw);
  const currentId = String(params.currentDeployId || '').trim();
  const prevId = String(params.previousDeployId || '').trim();

  if (mode === '0' || mode === 'false') {
    return { shouldReset: false, reason: 'disabled', deployId: currentId };
  }

  if (mode === 'always') {
    return { shouldReset: true, reason: 'always-mode', deployId: currentId };
  }

  if (!currentId) {
    return { shouldReset: true, reason: 'no-deploy-id', deployId: '' };
  }

  if (!prevId || prevId !== currentId) {
    return {
      shouldReset: true,
      reason: prevId ? 'new-deploy-id' : 'missing-stamp',
      deployId: currentId,
    };
  }

  return { shouldReset: false, reason: 'same-deploy', deployId: currentId };
}

/**
 * Ensures we only ever wipe dedicated VM/ISO subdirectories, never root or parent mounts.
 */
export function isSafeResetTargetDir(dirPath: string): boolean {
  const normalized = path.posix.normalize(String(dirPath || '').trim()).replace(/\/+$/, '') || '/';
  if (!normalized.startsWith('/')) return false;
  if (UNSAFE_EXACT_PATHS.has(normalized)) return false;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length < 2) return false;
  const leaf = parts[parts.length - 1].toLowerCase();
  return leaf === 'iso' || leaf === 'vm' || leaf === 'downloads';
}

/**
 * Deletes every entry inside a validated VM/ISO directory while keeping the directory itself.
 */
export function clearDirectoryContentsSafe(
  dirPath: string,
  opts?: { preserveNames?: Set<string> },
): number {
  if (!isSafeResetTargetDir(dirPath)) return 0;
  let removed = 0;
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
      return 0;
    }
    for (const entry of fs.readdirSync(dirPath)) {
      if (opts?.preserveNames?.has(entry)) continue;
      const target = path.posix.join(dirPath, entry);
      try {
        fs.rmSync(target, { recursive: true, force: true });
        removed += 1;
      } catch {
        // ignore locked/unremovable entries
      }
    }
  } catch {
    // ignore read errors on restricted paths
  }
  return removed;
}
