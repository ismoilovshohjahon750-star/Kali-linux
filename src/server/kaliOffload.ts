import { exec, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  KALI_FILE_MAX_BYTES,
  isSafeKaliOffloadPath,
  isSafeKaliRestorePath,
  normalizePosixRootPath,
} from '../utils/kaliOffloadLogic.ts';
import {
  LINUX_OS_PRESETS,
  WIN8_DISK_MIN_VALID_BYTES,
  buildResumableDiskDownloadScript,
  buildResumableIsoDownloadScript,
  checkDiskSpaceForIso,
  computeContainerRamMb,
  getLinuxOsPreset,
  isLinuxIsoComplete,
  isPreinstalledDiskReady,
  normalizeLinuxOsId,
  validatePreinstalledDiskUrl,
  type LinuxVmOsId,
  type LinuxVmOsPreset,
} from '../utils/qemuLaunchLogic.ts';
import { formatBytesCompact } from '../utils/kaliOffloadLogic.ts';
import {
  clearDirectoryContentsSafe,
  decideDeployStorageReset,
  resolveDeployId,
} from '../utils/deployResetLogic.ts';
import {
  getPersistentStorageStatus,
  readPersistentStorageConfig,
  readStorageSpaceMb,
  resolvePersistentVolumePaths,
  type PersistentStorageStatus,
} from './persistentStorage.ts';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export interface KaliLocalFileCandidate {
  fileName: string;
  originalPath: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface KaliVmSummary {
  osId: LinuxVmOsId;
  osName: string;
  osSizeLabel: string;
  isoFileName: string;
  isoPath: string;
  isoPresent: boolean;
  isoSizeBytes: number;
  expectedIsoBytes: number;
  partSizeBytes?: number;
  downloading?: boolean;
  diskPath: string;
  diskPresent: boolean;
  diskSizeBytes: number;
  diskUrl: string;
  diskUrlSource: 'env' | 'file' | 'none';
  diskDownloading: boolean;
  diskPartSizeBytes: number;
  diskTotalBytes: number;
  preinstalledDiskMode: boolean;
  running: boolean;
  pid: number | null;
}

export interface KaliOffloadStatus {
  totalRamMb: number;
  availableRamMb: number;
  reclaimableCacheBytes: number;
  legacyCorePlusRunning: boolean;
  kaliVm: KaliVmSummary;
  persistentStorage: PersistentStorageStatus;
  availableOsPresets: LinuxVmOsPreset[];
  candidates: KaliLocalFileCandidate[];
}

export function getActiveOsId(override?: string | null): LinuxVmOsId {
  if (override) return normalizeLinuxOsId(override);
  return readPersistentStorageConfig().osId;
}

export function getActiveOsPreset(override?: string | null): LinuxVmOsPreset {
  return getLinuxOsPreset(getActiveOsId(override));
}

export function getActiveIsoPath(osOverride?: LinuxVmOsId): string {
  const paths = resolvePersistentVolumePaths();
  const preset = getActiveOsPreset(osOverride);
  return path.posix.join(paths.isoDir, preset.isoFileName);
}

export function getActiveDiskPath(osOverride?: LinuxVmOsId): string {
  const paths = resolvePersistentVolumePaths();
  const preset = getActiveOsPreset(osOverride);
  return path.posix.join(paths.vmDir, preset.diskFileName);
}

export function getActiveRamBackingPath(): string {
  return resolvePersistentVolumePaths().ramBackingPath;
}

function getDiskMetaPaths(osOverride?: LinuxVmOsId) {
  const paths = resolvePersistentVolumePaths();
  const diskPath = getActiveDiskPath(osOverride);
  return {
    diskPath,
    diskUrlConfigPath: path.posix.join(paths.vmDir, 'disk-url.txt'),
    diskDownloadedUrlPath: `${diskPath}.url`,
    preinstalledMarkerPath: path.posix.join(paths.vmDir, 'preinstalled.ready'),
    diskTotalBytesPath: `${diskPath}.total`,
    diskDownloadScriptPath: path.posix.join(paths.vmDir, 'download-linux-disk.sh'),
    isoDownloadScriptPath: path.posix.join(paths.isoDir, 'download-linux-iso.sh'),
  };
}

// Dynamic compatibility exports
export const KALI_ISO_PATH = getActiveIsoPath();
export const KALI_DISK_PATH = getActiveDiskPath();
export const KALI_RAM_BACKING_PATH = getActiveRamBackingPath();
export const KALI_ISO_URL = getActiveOsPreset().isoUrl;

function readNumericCgroupFile(filePath: string): number | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw || raw === 'max') return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function readMemInfoMb(): { totalRamMb: number; availableRamMb: number } {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const totalKb = Number(raw.match(/MemTotal:\s+(\d+)/)?.[1] || 0);
    const availKb = Number(raw.match(/MemAvailable:\s+(\d+)/)?.[1] || 0);
    const cgroupLimitBytes =
      readNumericCgroupFile('/sys/fs/cgroup/memory.max') ??
      readNumericCgroupFile('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    const cgroupUsageBytes =
      readNumericCgroupFile('/sys/fs/cgroup/memory.current') ??
      readNumericCgroupFile('/sys/fs/cgroup/memory/memory.usage_in_bytes');

    return computeContainerRamMb({
      procTotalMb: Math.round(totalKb / 1024),
      procAvailableMb: Math.round(availKb / 1024),
      cgroupLimitBytes,
      cgroupUsageBytes,
    });
  } catch {
    return { totalRamMb: 0, availableRamMb: 0 };
  }
}

function folderSizeBytes(dirPath: string): number {
  let total = 0;
  try {
    if (!fs.existsSync(dirPath)) return 0;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += folderSizeBytes(full);
      } else if (entry.isFile()) {
        total += fs.statSync(full).size;
      }
    }
  } catch {
    // ignore
  }
  return total;
}

function collectCandidateFiles(): KaliLocalFileCandidate[] {
  const candidates: KaliLocalFileCandidate[] = [];
  const seen = new Set<string>();

  const pushIfValid = (rawPath: string) => {
    const normalized = normalizePosixRootPath(rawPath);
    if (!normalized || seen.has(normalized) || !isSafeKaliOffloadPath(normalized)) return;
    try {
      const stat = fs.statSync(normalized);
      if (!stat.isFile()) return;
      if (stat.size <= 0 || stat.size > KALI_FILE_MAX_BYTES) return;
      seen.add(normalized);
      candidates.push({
        fileName: path.posix.basename(normalized),
        originalPath: normalized,
        sizeBytes: stat.size,
        updatedAt: stat.mtime.toISOString(),
      });
    } catch {
      // ignore missing/unreadable
    }
  };

  pushIfValid('/root/README_Kali.txt');
  pushIfValid('/root/jarvis-kali-agent.sh');

  for (const dir of ['/root/Projects', '/root/Downloads', '/root/Desktop']) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile()) {
          pushIfValid(path.posix.join(dir, entry.name));
        }
      }
    } catch {
      // ignore
    }
  }

  candidates.sort((a, b) => a.originalPath.localeCompare(b.originalPath));
  return candidates;
}

const VM_QEMU_REGEX =
  '^qemu-system-x86_64.*(corelinux|Core-current|Core Linux|fossapup|FossaPup|slitaz|SliTaz|zeqvero|ZeqveroOS|alpine|xubuntu|kali-linux|corelinux-disk\\.qcow2|fossapup-disk\\.qcow2|slitaz-disk\\.qcow2|zeqvero-disk\\.qcow2|alpine-disk\\.qcow2|xubuntu-disk\\.qcow2|kali-disk\\.qcow2)';
const LEGACY_WIN8_QEMU_REGEX =
  '^qemu-system-x86_64.*(antiX|CorePlus|antix-disk\\.qcow2|tinycore-disk\\.qcow2|windows8\\.iso|win8-disk\\.qcow2)';

/**
 * Removes all non-active ISO files (.iso, .iso.part, .iso.url) and legacy antiX/TinyCore/Win8
 * virtual disk files from both the persistent volume and local /root directories.
 */
export function purgeNonKaliIsoFiles(osOverride?: LinuxVmOsId): number {
  const preset = getActiveOsPreset(osOverride);
  const allowedIsoNames = preset.isoFileName
    ? new Set([
        preset.isoFileName,
        `${preset.isoFileName}.part`,
        `${preset.isoFileName}.url`,
        `${preset.isoFileName}.total`,
        `${preset.isoFileName}.part.err`,
      ])
    : new Set<string>();
  const paths = resolvePersistentVolumePaths();
  let removedCount = 0;

  for (const dir of new Set([paths.isoDir, '/root/Downloads'])) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        const isIsoRelated =
          /\.iso(\.part(\.err)?|\.url|\.total)?$/i.test(name) || name === 'download-win8.sh';
        if (isIsoRelated && !allowedIsoNames.has(name)) {
          fs.rmSync(path.posix.join(dir, name), { force: true });
          removedCount += 1;
        }
      }
    } catch {
      // ignore read/unlink errors on restricted dirs
    }
  }

  const legacyDiskNames = [
    'antix-disk.qcow2',
    'antix-disk.qcow2.part',
    'antix-disk.qcow2.url',
    'tinycore-disk.qcow2',
    'tinycore-disk.qcow2.part',
    'tinycore-disk.qcow2.url',
    'win8-disk.qcow2',
    'win8-disk.qcow2.part',
    'win8-disk.qcow2.url',
  ];
  for (const dir of new Set([paths.vmDir, '/root/VM'])) {
    for (const fileName of legacyDiskNames) {
      const target = path.posix.join(dir, fileName);
      try {
        if (fs.existsSync(target)) {
          fs.rmSync(target, { force: true });
          removedCount += 1;
        }
      } catch {
        // ignore
      }
    }
  }

  return removedCount;
}

export interface DeployStorageResetResult {
  resetPerformed: boolean;
  reason: string;
  deployId: string;
  removedEntries: number;
}

/**
 * Automatically clears old VM/ISO storage (disks, partial/old ISOs, RAM backing file,
 * cached storage-config.json, logs, and temp locks) once on every new deploy so the
 * server starts cleanly and writes fresh files from the current deployment config.
 */
export async function resetSystemStorageOnDeploy(): Promise<DeployStorageResetResult> {
  const paths = resolvePersistentVolumePaths();
  const stampPath = path.posix.join(paths.vmDir, '.deploy-stamp');
  const buildIdPath = path.resolve(process.cwd(), '.deploy-id');

  let buildIdFile = '';
  try {
    if (fs.existsSync(buildIdPath)) {
      buildIdFile = fs.readFileSync(buildIdPath, 'utf8').trim();
    }
  } catch {
    buildIdFile = '';
  }

  let previousDeployId = '';
  try {
    if (fs.existsSync(stampPath)) {
      previousDeployId = fs.readFileSync(stampPath, 'utf8').trim();
    }
  } catch {
    previousDeployId = '';
  }

  const currentDeployId = resolveDeployId(process.env, buildIdFile);
  const decision = decideDeployStorageReset({
    modeRaw: process.env.RESET_STORAGE_ON_DEPLOY,
    currentDeployId,
    previousDeployId,
  });

  if (!decision.shouldReset) {
    return {
      resetPerformed: false,
      reason: decision.reason,
      deployId: decision.deployId,
      removedEntries: 0,
    };
  }

  await stopIsoDownloadProcess().catch(() => {});
  await stopDiskDownloadProcess().catch(() => {});
  await execFileAsync('pkill', ['-9', '-x', 'qemu-system-x86_64']).catch(() => {});

  const targetDirs = new Set([paths.isoDir, paths.vmDir, '/root/Downloads', '/root/VM']);
  let removedEntries = 0;
  for (const dir of targetDirs) {
    removedEntries += clearDirectoryContentsSafe(dir);
  }

  for (const tmpLock of [
    '/tmp/kali-qemu-qmp.sock',
    '/tmp/.X99-lock',
    '/tmp/.X11-unix/X99',
  ]) {
    try {
      fs.rmSync(tmpLock, { force: true });
    } catch {
      // ignore
    }
  }

  try {
    fs.mkdirSync(paths.isoDir, { recursive: true });
    fs.mkdirSync(paths.vmDir, { recursive: true });
    if (decision.deployId) {
      fs.writeFileSync(stampPath, `${decision.deployId}\n`, 'utf8');
    }
  } catch {
    // ignore read-only environments
  }

  return {
    resetPerformed: true,
    reason: decision.reason,
    deployId: decision.deployId,
    removedEntries,
  };
}

export interface ConfiguredDiskUrl {
  url: string;
  source: 'env' | 'file' | 'none';
  isGzip: boolean;
}

export function getConfiguredDiskUrl(): ConfiguredDiskUrl {
  const meta = getDiskMetaPaths();
  try {
    if (fs.existsSync(meta.diskUrlConfigPath)) {
      const saved = fs.readFileSync(meta.diskUrlConfigPath, 'utf8').trim();
      if (saved) {
        const checked = validatePreinstalledDiskUrl(saved);
        if (checked.valid) {
          return { url: checked.url, source: 'file', isGzip: checked.isGzip };
        }
      }
    }
  } catch {
    // ignore read errors
  }

  const envRaw = String(process.env.VM_DISK_URL || process.env.WIN8_DISK_URL || '').trim();
  if (envRaw) {
    const checked = validatePreinstalledDiskUrl(envRaw);
    if (checked.valid) {
      return { url: checked.url, source: 'env', isGzip: checked.isGzip };
    }
  }

  const activeOs = getActiveOsId();
  if (activeOs === 'alpine') {
    return {
      url: 'https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/cloud/nocloud_alpine-3.20.0-x86_64-bios-cloudinit-r0.qcow2',
      source: 'env',
      isGzip: false,
    };
  }

  return { url: '', source: 'none', isGzip: false };
}

export function getConfiguredDiskBus(): 'ahci' | 'ide' {
  const raw = String(process.env.VM_DISK_BUS || process.env.WIN8_DISK_BUS || '')
    .trim()
    .toLowerCase();
  return raw === 'ide' ? 'ide' : 'ahci';
}

export function isPreinstalledDiskOnDisk(osOverride?: LinuxVmOsId): boolean {
  const meta = getDiskMetaPaths(osOverride);
  try {
    if (!fs.existsSync(meta.diskPath)) return false;
    const st = fs.statSync(meta.diskPath);
    if (!st.isFile() || !isPreinstalledDiskReady(st.size)) return false;

    const hasBuildMarker = fs.existsSync(meta.preinstalledMarkerPath);
    const hasDownloadedUrlMarker = fs.existsSync(meta.diskDownloadedUrlPath);

    if (!hasBuildMarker && !hasDownloadedUrlMarker) {
      return false;
    }

    const configured = getConfiguredDiskUrl();
    if (configured.url && hasDownloadedUrlMarker) {
      const downloadedUrl = fs.readFileSync(meta.diskDownloadedUrlPath, 'utf8').trim();
      if (downloadedUrl && downloadedUrl !== configured.url) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function isDiskDownloadActive(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('pgrep', [
      '-f',
      '[d]ownload-linux-disk\\.sh',
    ]);
    return stdout
      .trim()
      .split(/\s+/)
      .some((p) => {
        const pid = Number(p);
        return Number.isFinite(pid) && pid > 0 && pid !== process.pid;
      });
  } catch {
    return false;
  }
}

export function readDiskDownloadProgress(osOverride?: LinuxVmOsId): {
  partSizeBytes: number;
  totalBytes: number;
} {
  const meta = getDiskMetaPaths(osOverride);
  let partSizeBytes = 0;
  let totalBytes = 0;
  try {
    const partPath = `${meta.diskPath}.part`;
    if (fs.existsSync(partPath)) {
      partSizeBytes = fs.statSync(partPath).size;
    }
  } catch {
    partSizeBytes = 0;
  }
  try {
    if (fs.existsSync(meta.diskTotalBytesPath)) {
      const parsed = Number(fs.readFileSync(meta.diskTotalBytesPath, 'utf8').trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        totalBytes = Math.floor(parsed);
      }
    }
  } catch {
    totalBytes = 0;
  }
  return { partSizeBytes, totalBytes };
}

async function stopDiskDownloadProcess(): Promise<void> {
  await execFileAsync('pkill', ['-f', 'download-linux-disk\\.sh|\\.qcow2\\.part']).catch(() => {});
}

async function findRunningPid(pattern: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('pgrep', ['-f', pattern]);
    for (const part of stdout.trim().split(/\s+/)) {
      const pid = Number(part);
      if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
        return pid;
      }
    }
    return null;
  } catch {
    return null;
  }
}

let activeIsoDownloadPid: number | null = null;
let activeIsoDownloadOsId: LinuxVmOsId | null = null;

function isPidAlive(pid: number | null): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function stopIsoDownloadProcess(): Promise<void> {
  if (activeIsoDownloadPid && isPidAlive(activeIsoDownloadPid)) {
    try {
      process.kill(-activeIsoDownloadPid, 'SIGTERM');
    } catch {
      try {
        process.kill(activeIsoDownloadPid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
  }
  activeIsoDownloadPid = null;
  activeIsoDownloadOsId = null;
  await execFileAsync('pkill', ['-f', 'download-linux-iso\\.sh|\\.iso\\.part']).catch(() => {});
}

export function readIsoTotalBytes(osOverride?: LinuxVmOsId): number {
  const preset = getActiveOsPreset(osOverride);
  if (preset.expectedBytes > 0) {
    return preset.expectedBytes;
  }
  const isoPath = getActiveIsoPath(preset.id);
  const totalPath = `${isoPath}.total`;
  try {
    if (fs.existsSync(totalPath)) {
      const parsed = Number(fs.readFileSync(totalPath, 'utf8').trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.floor(parsed);
      }
    }
  } catch {
    // ignore read error
  }
  return 0;
}

export function readIsoDownloadError(osOverride?: LinuxVmOsId): string {
  const isoPath = getActiveIsoPath(osOverride);
  const errPath = `${isoPath}.part.err`;
  try {
    if (fs.existsSync(errPath)) {
      return fs.readFileSync(errPath, 'utf8').trim();
    }
  } catch {
    // ignore read error
  }
  return '';
}

export async function isIsoDownloadActive(): Promise<boolean> {
  if (isPidAlive(activeIsoDownloadPid)) {
    return true;
  }
  activeIsoDownloadPid = null;
  activeIsoDownloadOsId = null;
  try {
    const { stdout } = await execFileAsync('pgrep', ['-f', '[d]ownload-linux-iso\\.sh']);
    return stdout
      .trim()
      .split(/\s+/)
      .some((p) => {
        const pid = Number(p);
        return Number.isFinite(pid) && pid > 0 && pid !== process.pid;
      });
  } catch {
    return false;
  }
}

export async function getKaliOffloadStatus(): Promise<KaliOffloadStatus> {
  const activeOsId = getActiveOsId();
  const preset = getLinuxOsPreset(activeOsId);
  const isoPath = getActiveIsoPath(activeOsId);
  const diskPath = getActiveDiskPath(activeOsId);
  const mem = readMemInfoMb();
  const persistentStorage = getPersistentStorageStatus(activeOsId);
  const reclaimableCacheBytes =
    folderSizeBytes('/var/cache/apt/archives') + folderSizeBytes('/root/.cache/thumbnails');

  const [vmPid, legacyWinPid] = await Promise.all([
    findRunningPid(VM_QEMU_REGEX),
    findRunningPid(LEGACY_WIN8_QEMU_REGEX),
  ]);

  let isoPresent = false;
  let isoSizeBytes = 0;
  let partSizeBytes = 0;
  let downloading = false;
  try {
    if (fs.existsSync(isoPath)) {
      const st = fs.statSync(isoPath);
      isoPresent = st.isFile() && isLinuxIsoComplete(st.size, activeOsId);
      isoSizeBytes = st.size;
      if (!isoPresent && st.isFile() && st.size > 0) {
        partSizeBytes = st.size;
      }
    }
    if (!isoPresent) {
      const partPath = `${isoPath}.part`;
      if (fs.existsSync(partPath)) {
        partSizeBytes = Math.max(partSizeBytes, fs.statSync(partPath).size);
      }
    }
  } catch {
    // ignore
  }

  try {
    downloading = await isIsoDownloadActive();
  } catch {
    downloading = false;
  }

  const diskCfg = getConfiguredDiskUrl();
  const diskPresent = isPreinstalledDiskOnDisk(activeOsId);
  let diskSizeBytes = 0;
  try {
    if (fs.existsSync(diskPath)) {
      diskSizeBytes = fs.statSync(diskPath).size;
    }
  } catch {
    diskSizeBytes = 0;
  }
  const diskProgress = readDiskDownloadProgress(activeOsId);
  let diskDownloading = false;
  try {
    diskDownloading = await isDiskDownloadActive();
  } catch {
    diskDownloading = false;
  }
  const preinstalledDiskMode = Boolean(diskCfg.url) || diskPresent;

  return {
    totalRamMb: mem.totalRamMb,
    availableRamMb: mem.availableRamMb,
    reclaimableCacheBytes,
    legacyCorePlusRunning: legacyWinPid !== null,
    kaliVm: {
      osId: preset.id,
      osName: preset.name,
      osSizeLabel: preset.sizeLabel,
      isoFileName: preset.isoFileName,
      isoPath,
      isoPresent,
      isoSizeBytes,
      expectedIsoBytes: preset.expectedBytes,
      partSizeBytes,
      downloading,
      diskPath,
      diskPresent,
      diskSizeBytes,
      diskUrl: diskCfg.url,
      diskUrlSource: diskCfg.source,
      diskDownloading,
      diskPartSizeBytes: diskProgress.partSizeBytes,
      diskTotalBytes: diskProgress.totalBytes,
      preinstalledDiskMode,
      running: vmPid !== null,
      pid: vmPid,
    },
    persistentStorage,
    availableOsPresets: Object.values(LINUX_OS_PRESETS),
    candidates: collectCandidateFiles(),
  };
}

export function readKaliFileForOffload(inputPath: string): {
  fileName: string;
  originalPath: string;
  content: string;
  sizeBytes: number;
} {
  const normalized = normalizePosixRootPath(inputPath);
  if (!normalized || !isSafeKaliOffloadPath(normalized)) {
    throw new Error('Bu faylni bulutga o‘tkazishga ruxsat yo‘q.');
  }
  if (!fs.existsSync(normalized)) {
    throw new Error('Fayl tizimda topilmadi.');
  }
  const stat = fs.statSync(normalized);
  if (!stat.isFile()) {
    throw new Error('Faqat oddiy fayllarni o‘tkazish mumkin.');
  }
  if (stat.size <= 0) {
    throw new Error('Bo‘sh faylni o‘tkazish shart emas.');
  }
  if (stat.size > KALI_FILE_MAX_BYTES) {
    throw new Error('Fayl hajmi 60 KB dan katta.');
  }
  const buf = fs.readFileSync(normalized);
  if (buf.includes(0)) {
    throw new Error('Binar fayllar bulut matn xotirasiga o‘tkazilmaydi.');
  }
  const content = buf.toString('utf8');
  return {
    fileName: path.posix.basename(normalized),
    originalPath: normalized,
    content,
    sizeBytes: Buffer.byteLength(content, 'utf8'),
  };
}

export async function removeLocalKaliFile(inputPath: string): Promise<KaliOffloadStatus> {
  const normalized = normalizePosixRootPath(inputPath);
  if (!normalized || !isSafeKaliOffloadPath(normalized)) {
    throw new Error('Bu mahalliy faylni o‘chirishga ruxsat yo‘q.');
  }
  fs.rmSync(normalized, { force: true });
  return getKaliOffloadStatus();
}

export async function restoreKaliFileFromCloud(
  originalPath: string,
  content: string,
): Promise<KaliOffloadStatus> {
  const normalized = normalizePosixRootPath(originalPath);
  if (!normalized || !isSafeKaliRestorePath(normalized)) {
    throw new Error('Qaytarish yo‘li xavfsiz emas.');
  }
  const text = String(content ?? '');
  if (!text || text.length > 65536 || Buffer.byteLength(text, 'utf8') > 65536) {
    throw new Error('Fayl matni noto‘g‘ri yoki ruxsat etilgan hajmdan katta.');
  }
  if (fs.existsSync(normalized) && fs.lstatSync(normalized).isSymbolicLink()) {
    throw new Error('Symlink orqali fayl yozishga ruxsat yo‘q.');
  }
  fs.mkdirSync(path.posix.dirname(normalized), { recursive: true });
  fs.writeFileSync(normalized, text, 'utf8');
  return getKaliOffloadStatus();
}

export async function optimizeKaliLightweight(): Promise<{
  freedBytes: number;
  stoppedLegacyVm: boolean;
  status: KaliOffloadStatus;
}> {
  const beforeBytes =
    folderSizeBytes('/var/cache/apt/archives') + folderSizeBytes('/root/.cache/thumbnails');

  let stoppedLegacyVm = false;
  const legacyPid = await findRunningPid(LEGACY_WIN8_QEMU_REGEX);
  if (legacyPid !== null) {
    try {
      await execFileAsync('pkill', ['-f', LEGACY_WIN8_QEMU_REGEX]).catch(() => {});
      stoppedLegacyVm = true;
    } catch {
      // ignore
    }
  }

  purgeNonKaliIsoFiles();

  const activeVmPid = await findRunningPid(VM_QEMU_REGEX);
  if (activeVmPid === null) {
    const paths = resolvePersistentVolumePaths();
    for (const ramPath of new Set([paths.ramBackingPath, '/root/VM/qemu-ram.bin'])) {
      try {
        if (fs.existsSync(ramPath)) {
          fs.rmSync(ramPath, { force: true });
        }
      } catch {
        // ignore
      }
    }
  }

  try {
    await execAsync(
      'rm -rf /var/cache/apt/archives/*.deb /var/cache/apt/archives/partial/* /root/.cache/thumbnails/* 2>/dev/null || true',
    );
  } catch {
    // ignore
  }

  const status = await getKaliOffloadStatus();
  const freedBytes = Math.max(0, beforeBytes - status.reclaimableCacheBytes);
  return { freedBytes, stoppedLegacyVm, status };
}

export function cleanTemplateDesktopShell(): void {
  const stalePaths = [
    '/root/Desktop/terminal.desktop',
    '/root/Desktop/chromium.desktop',
    '/root/Desktop/Win8-VM.desktop',
    '/root/Desktop/README_Kali.txt',
  ];
  for (const p of stalePaths) {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // ignore
    }
  }
}

let isoDownloadPromise: Promise<KaliOffloadStatus> | null = null;
let qemuInstallPromise: Promise<void> | null = null;

async function hasQemuWithGuiDisplay(): Promise<boolean> {
  try {
    const { stdout } = await execAsync(
      'command -v qemu-system-x86_64 >/dev/null 2>&1 && command -v qemu-img >/dev/null 2>&1 && qemu-system-x86_64 -display help 2>&1',
      { timeout: 10000 },
    );
    return /\b(gtk|sdl)\b/i.test(stdout);
  } catch {
    return false;
  }
}

export async function ensureQemuInstalled(): Promise<void> {
  if (await hasQemuWithGuiDisplay()) {
    return;
  }

  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    throw new Error(
      'QEMU virtualizator (qemu-system-x86_64) ushbu muhitda o‘rnatilmagan va root ruxsati yo‘q. Docker / Render muhitida ishga tushiring.',
    );
  }

  if (qemuInstallPromise) return qemuInstallPromise;
  qemuInstallPromise = (async () => {
    try {
      await execAsync(
        'while fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1; do sleep 1; done; DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends qemu-system-x86 qemu-system-gui qemu-utils && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb',
        { timeout: 300000 },
      );
      if (!(await hasQemuWithGuiDisplay())) {
        throw new Error('QEMU yoki qemu-system-gui displey moduli o‘rnatilmadi.');
      }
    } finally {
      qemuInstallPromise = null;
    }
  })();

  return qemuInstallPromise;
}

export async function ensureWin8DiskReady(osOverride?: LinuxVmOsId): Promise<void> {
  const preset = getActiveOsPreset(osOverride);
  const diskPath = getActiveDiskPath(preset.id);
  fs.mkdirSync(path.posix.dirname(diskPath), { recursive: true });
  let needsCreate = !fs.existsSync(diskPath);
  if (!needsCreate) {
    try {
      const st = fs.statSync(diskPath);
      if (!st.isFile() || st.size < 65536) {
        fs.rmSync(diskPath, { force: true });
        needsCreate = true;
      } else {
        await execFileAsync('qemu-img', ['info', diskPath], { timeout: 10000 });
      }
    } catch {
      try {
        fs.rmSync(diskPath, { force: true });
      } catch {}
      needsCreate = true;
    }
  }
  if (needsCreate) {
    await execFileAsync('qemu-img', ['create', '-f', 'qcow2', diskPath, `${preset.diskSizeGb}G`], {
      timeout: 30000,
    });
  }
}

export async function resetWin8DiskForReinstall(osOverride?: LinuxVmOsId): Promise<void> {
  const preset = getActiveOsPreset(osOverride);
  const meta = getDiskMetaPaths(preset.id);
  fs.mkdirSync(path.posix.dirname(meta.diskPath), { recursive: true });
  fs.rmSync(meta.diskPath, { force: true });
  fs.rmSync(meta.preinstalledMarkerPath, { force: true });
  fs.rmSync(meta.diskDownloadedUrlPath, { force: true });
  await execFileAsync(
    'qemu-img',
    ['create', '-f', 'qcow2', meta.diskPath, `${preset.diskSizeGb}G`],
    { timeout: 30000 },
  );
}

function recoverTruncatedIsoIfPresent(isoPath: string, tmpPath: string, osId: LinuxVmOsId): void {
  try {
    if (!fs.existsSync(isoPath)) return;
    const st = fs.statSync(isoPath);
    if (st.isFile() && isLinuxIsoComplete(st.size, osId)) return;

    const existingPartSize = fs.existsSync(tmpPath) ? fs.statSync(tmpPath).size : 0;
    if (st.isFile() && st.size >= 1024 * 1024 && st.size > existingPartSize) {
      fs.renameSync(isoPath, tmpPath);
    } else {
      fs.rmSync(isoPath, { force: true });
    }
  } catch {
    // ignore
  }
}

export async function triggerKaliIsoDownloadBackground(
  osOverride?: LinuxVmOsId,
): Promise<KaliOffloadStatus> {
  const preset = getActiveOsPreset(osOverride);
  if (!preset.isoUrl || !preset.isoFileName) {
    throw new Error(`${preset.name} uchun ISO havolasi belgilanmagan.`);
  }
  const paths = resolvePersistentVolumePaths();
  const isoPath = getActiveIsoPath(preset.id);
  const meta = getDiskMetaPaths(preset.id);

  fs.mkdirSync(paths.isoDir, { recursive: true });
  fs.mkdirSync(paths.vmDir, { recursive: true });
  cleanTemplateDesktopShell();
  purgeNonKaliIsoFiles(preset.id);

  // Reclaim stale qemu-ram.bin (can be 1-3 GB) before checking free disk space when QEMU is not running
  const runningVmPid = await findRunningPid(VM_QEMU_REGEX);
  if (runningVmPid === null) {
    for (const ramPath of new Set([paths.ramBackingPath, '/root/VM/qemu-ram.bin'])) {
      try {
        if (fs.existsSync(ramPath)) {
          fs.rmSync(ramPath, { force: true });
        }
      } catch {
        // ignore
      }
    }
  }

  const tmpPath = `${isoPath}.part`;
  const urlMarkerPath = `${isoPath}.url`;
  recoverTruncatedIsoIfPresent(isoPath, tmpPath, preset.id);

  let isDownloading = await isIsoDownloadActive();
  if (isDownloading && activeIsoDownloadOsId && activeIsoDownloadOsId !== preset.id) {
    await stopIsoDownloadProcess();
    isDownloading = false;
  }

  if (!isDownloading && fs.existsSync(tmpPath)) {
    let prevUrl = '';
    try {
      if (fs.existsSync(urlMarkerPath)) {
        prevUrl = fs.readFileSync(urlMarkerPath, 'utf8').trim();
      }
    } catch {
      prevUrl = '';
    }
    if (prevUrl !== preset.isoUrl || fs.statSync(tmpPath).size < 1024 * 1024) {
      fs.rmSync(tmpPath, { force: true });
    }
  }

  const expectedTotal = readIsoTotalBytes(preset.id);
  const exists =
    fs.existsSync(isoPath) &&
    isLinuxIsoComplete(fs.statSync(isoPath).size, preset.id) &&
    (expectedTotal <= 0 || fs.statSync(isoPath).size >= expectedTotal);
  if (!exists && !isDownloading) {
    let existingPartBytes = 0;
    try {
      if (fs.existsSync(tmpPath)) {
        existingPartBytes = fs.statSync(tmpPath).size;
      }
    } catch {
      existingPartBytes = 0;
    }
    const space = readStorageSpaceMb(paths.isoDir);
    const isoTotalForCheck = expectedTotal || preset.expectedBytes;
    const reserveBytes =
      preset.id === 'fossapup'
        ? 8 * 1024 * 1024
        : isoTotalForCheck <= 30 * 1024 * 1024
          ? 32 * 1024 * 1024
          : isoTotalForCheck <= 250 * 1024 * 1024
            ? 64 * 1024 * 1024
            : 128 * 1024 * 1024;
    const diskCheck = checkDiskSpaceForIso(
      space.freeStorageMb * 1024 * 1024,
      existingPartBytes,
      isoTotalForCheck,
      reserveBytes,
    );
    if (!diskCheck.ok) {
      const hint =
        preset.id === 'fossapup'
          ? ' Eski fayllarni tozalang yoki Core Linux 15 (18 MB) ga o‘ting.'
          : preset.id === 'xubuntu' || preset.id === 'zeqvero'
            ? ' Core Linux 15 (18 MB) yoki SliTaz Linux (58 MB) ga o‘ting.'
            : space.totalStorageMb < 100
              ? ' Railway Volume hajmini kamida 500 MB ga oshiring.'
              : ' Keraksiz fayllarni tozalang yoki Volume hajmini oshiring.';
      throw new Error(
        `${preset.name} ISO uchun diskda bo‘sh joy yetarli emas (bo‘sh: ${formatBytesCompact(diskCheck.freeBytes)}, kerak: ${formatBytesCompact(diskCheck.neededBytes)}).${hint}`,
      );
    }

    const errPath = `${tmpPath}.err`;
    try {
      fs.rmSync(errPath, { force: true });
    } catch {
      // ignore
    }
    fs.writeFileSync(urlMarkerPath, `${preset.isoUrl}\n`, 'utf8');
    const scriptBody = `#!/usr/bin/env bash\nset -u\n${buildResumableIsoDownloadScript(
      tmpPath,
      isoPath,
      preset.isoUrl,
      preset.minValidBytes,
      errPath,
    )}\n`;
    fs.writeFileSync(meta.isoDownloadScriptPath, scriptBody, { mode: 0o755 });
    const logFd = fs.openSync(path.posix.join(paths.isoDir, 'download.log'), 'a');
    try {
      const child = spawn('bash', [meta.isoDownloadScriptPath], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      activeIsoDownloadPid = child.pid ?? null;
      activeIsoDownloadOsId = preset.id;
      child.unref();
    } finally {
      fs.closeSync(logFd);
    }
  }

  await ensureWin8DiskReady(preset.id).catch(() => {});

  return getKaliOffloadStatus();
}

export async function ensureKaliIsoDownloaded(
  osOverride?: LinuxVmOsId,
): Promise<KaliOffloadStatus> {
  if (isoDownloadPromise) return isoDownloadPromise;

  isoDownloadPromise = (async () => {
    try {
      const preset = getActiveOsPreset(osOverride);
      const paths = resolvePersistentVolumePaths();
      fs.mkdirSync(paths.isoDir, { recursive: true });
      fs.mkdirSync(paths.vmDir, { recursive: true });
      cleanTemplateDesktopShell();

      // Remove every non-active ISO and legacy VM image
      purgeNonKaliIsoFiles();

      await triggerKaliIsoDownloadBackground(preset.id);
      await ensureWin8DiskReady(preset.id).catch(() => {});

      return getKaliOffloadStatus();
    } finally {
      isoDownloadPromise = null;
    }
  })();

  return isoDownloadPromise;
}

export async function triggerPreinstalledDiskDownloadBackground(opts?: {
  forceRedownload?: boolean;
  osId?: LinuxVmOsId;
}): Promise<KaliOffloadStatus> {
  const paths = resolvePersistentVolumePaths();
  const meta = getDiskMetaPaths(opts?.osId);
  fs.mkdirSync(paths.vmDir, { recursive: true });
  cleanTemplateDesktopShell();

  const diskCfg = getConfiguredDiskUrl();
  if (!diskCfg.url) {
    throw new Error('Tayyor Linux diski (.qcow2) uchun URL manzili ko‘rsatilmagan.');
  }

  await ensureQemuInstalled();

  const partPath = `${meta.diskPath}.part`;
  const partUrlPath = `${partPath}.url`;
  const unpackPath = `${meta.diskPath}.unpack`;

  if (opts?.forceRedownload) {
    await stopDiskDownloadProcess();
    fs.rmSync(partPath, { force: true });
    fs.rmSync(partUrlPath, { force: true });
    fs.rmSync(unpackPath, { force: true });
    fs.rmSync(meta.diskTotalBytesPath, { force: true });
    fs.rmSync(meta.diskDownloadedUrlPath, { force: true });
    const runningPid = await findRunningPid(VM_QEMU_REGEX);
    if (runningPid === null) {
      fs.rmSync(meta.diskPath, { force: true });
    }
  }

  if (isPreinstalledDiskOnDisk(opts?.osId)) {
    return getKaliOffloadStatus();
  }

  let active = await isDiskDownloadActive();
  let prevPartUrl = '';
  try {
    if (fs.existsSync(partUrlPath)) {
      prevPartUrl = fs.readFileSync(partUrlPath, 'utf8').trim();
    }
  } catch {
    prevPartUrl = '';
  }

  if (prevPartUrl && prevPartUrl !== diskCfg.url) {
    if (active) {
      await stopDiskDownloadProcess();
      active = false;
    }
    fs.rmSync(partPath, { force: true });
    fs.rmSync(unpackPath, { force: true });
    fs.rmSync(meta.diskTotalBytesPath, { force: true });
  } else if (!active && fs.existsSync(partPath) && !prevPartUrl) {
    fs.rmSync(partPath, { force: true });
  }

  if (!active) {
    fs.writeFileSync(partUrlPath, `${diskCfg.url}\n`, 'utf8');
    const scriptBody = `#!/usr/bin/env bash\nset -u\n${buildResumableDiskDownloadScript(
      partPath,
      meta.diskPath,
      diskCfg.url,
      diskCfg.isGzip,
      WIN8_DISK_MIN_VALID_BYTES,
    )}\n`;
    fs.writeFileSync(meta.diskDownloadScriptPath, scriptBody, { mode: 0o755 });
    const logFd = fs.openSync(path.posix.join(paths.vmDir, 'download-disk.log'), 'a');
    try {
      const child = spawn('bash', [meta.diskDownloadScriptPath], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      child.unref();
    } finally {
      fs.closeSync(logFd);
    }
  }

  return getKaliOffloadStatus();
}

export async function setCustomPreinstalledDiskUrl(rawUrl: string): Promise<KaliOffloadStatus> {
  const paths = resolvePersistentVolumePaths();
  const meta = getDiskMetaPaths();
  fs.mkdirSync(paths.vmDir, { recursive: true });
  const trimmed = String(rawUrl || '').trim();

  if (!trimmed) {
    fs.rmSync(meta.diskUrlConfigPath, { force: true });
    await stopDiskDownloadProcess();
    fs.rmSync(`${meta.diskPath}.part`, { force: true });
    fs.rmSync(`${meta.diskPath}.part.url`, { force: true });
    fs.rmSync(`${meta.diskPath}.unpack`, { force: true });
    fs.rmSync(meta.diskTotalBytesPath, { force: true });
    return getKaliOffloadStatus();
  }

  const checked = validatePreinstalledDiskUrl(trimmed);
  if (!checked.valid) {
    throw new Error(checked.error || 'Disk havolasi noto‘g‘ri.');
  }

  fs.writeFileSync(meta.diskUrlConfigPath, `${checked.url}\n`, 'utf8');
  return triggerPreinstalledDiskDownloadBackground();
}

export async function launchKaliIsoVm(): Promise<KaliOffloadStatus> {
  await ensureQemuInstalled();
  const diskCfg = getConfiguredDiskUrl();
  if (diskCfg.url || isPreinstalledDiskOnDisk()) {
    if (!isPreinstalledDiskOnDisk() && diskCfg.url) {
      await triggerPreinstalledDiskDownloadBackground();
    }
    return getKaliOffloadStatus();
  }
  await ensureKaliIsoDownloaded();
  return getKaliOffloadStatus();
}
