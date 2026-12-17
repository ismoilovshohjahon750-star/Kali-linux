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
  WIN8_DISK_MIN_VALID_BYTES,
  WIN8_ISO_MIN_VALID_BYTES,
  WIN8_RAM_BACKING_PATH,
  buildResumableDiskDownloadScript,
  buildResumableIsoDownloadScript,
  computeContainerRamMb,
  isPreinstalledDiskReady,
  isWin8IsoComplete,
  validatePreinstalledDiskUrl,
} from '../utils/qemuLaunchLogic.ts';
import {
  buildWin8AutounattendXml,
  detectWin8WimEdition,
} from '../utils/win8UnattendLogic.ts';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export interface KaliLocalFileCandidate {
  fileName: string;
  originalPath: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface KaliVmSummary {
  isoPath: string;
  isoPresent: boolean;
  isoSizeBytes: number;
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
  candidates: KaliLocalFileCandidate[];
}

export const KALI_ISO_PATH = '/root/Downloads/windows8.iso';
export const KALI_ISO_WIMINFO_PATH = '/root/Downloads/windows8.wiminfo.txt';
export const WIN8_DISK_URL_CONFIG_PATH = '/root/VM/disk-url.txt';
export const WIN8_DISK_DOWNLOADED_URL_PATH = '/root/VM/win8-disk.qcow2.url';
export const WIN8_PREINSTALLED_MARKER_PATH = '/root/VM/preinstalled.ready';
export const WIN8_DISK_TOTAL_BYTES_PATH = '/root/VM/win8-disk.qcow2.total';
export const WIN8_DISK_DOWNLOAD_SCRIPT_PATH = '/root/VM/download-win8-disk.sh';
export const KALI_UNATTEND_FLOPPY_PATH = '/root/VM/autounattend.img';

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

const KALI_QEMU_REGEX = '^qemu-system-x86_64.*(windows8\\.iso|win8-disk\\.qcow2)';
const COREPLUS_QEMU_REGEX = '^qemu-system-x86_64.*CorePlus-current\\.iso';

export interface ConfiguredDiskUrl {
  url: string;
  source: 'env' | 'file' | 'none';
  isGzip: boolean;
}

export function getConfiguredDiskUrl(): ConfiguredDiskUrl {
  try {
    if (fs.existsSync(WIN8_DISK_URL_CONFIG_PATH)) {
      const saved = fs.readFileSync(WIN8_DISK_URL_CONFIG_PATH, 'utf8').trim();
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

  const envRaw = String(process.env.WIN8_DISK_URL || '').trim();
  if (envRaw) {
    const checked = validatePreinstalledDiskUrl(envRaw);
    if (checked.valid) {
      return { url: checked.url, source: 'env', isGzip: checked.isGzip };
    }
  }

  return { url: '', source: 'none', isGzip: false };
}

export function getConfiguredDiskBus(): 'ahci' | 'ide' {
  return String(process.env.WIN8_DISK_BUS || '').trim().toLowerCase() === 'ide' ? 'ide' : 'ahci';
}

export function isPreinstalledDiskOnDisk(): boolean {
  try {
    if (!fs.existsSync(KALI_DISK_PATH)) return false;
    const st = fs.statSync(KALI_DISK_PATH);
    if (!st.isFile() || !isPreinstalledDiskReady(st.size)) return false;

    const hasBuildMarker = fs.existsSync(WIN8_PREINSTALLED_MARKER_PATH);
    const hasDownloadedUrlMarker = fs.existsSync(WIN8_DISK_DOWNLOADED_URL_PATH);

    // An ISO installation in progress writes > 64 MiB to win8-disk.qcow2 before finishing;
    // never mistake a partial/live ISO install disk for a finished preinstalled image.
    if (!hasBuildMarker && !hasDownloadedUrlMarker) {
      return false;
    }

    const configured = getConfiguredDiskUrl();
    if (configured.url && hasDownloadedUrlMarker) {
      const downloadedUrl = fs.readFileSync(WIN8_DISK_DOWNLOADED_URL_PATH, 'utf8').trim();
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
      'download-win8-disk\\.sh|win8-disk\\.qcow2\\.part',
    ]);
    return Boolean(stdout.trim());
  } catch {
    return false;
  }
}

export function readDiskDownloadProgress(): { partSizeBytes: number; totalBytes: number } {
  let partSizeBytes = 0;
  let totalBytes = 0;
  try {
    const partPath = `${KALI_DISK_PATH}.part`;
    if (fs.existsSync(partPath)) {
      partSizeBytes = fs.statSync(partPath).size;
    }
  } catch {
    partSizeBytes = 0;
  }
  try {
    if (fs.existsSync(WIN8_DISK_TOTAL_BYTES_PATH)) {
      const parsed = Number(fs.readFileSync(WIN8_DISK_TOTAL_BYTES_PATH, 'utf8').trim());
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
  await execFileAsync('pkill', ['-f', 'download-win8-disk\\.sh|win8-disk\\.qcow2\\.part']).catch(
    () => {},
  );
}

async function findRunningPid(pattern: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('pgrep', ['-f', pattern]);
    const first = stdout.trim().split(/\s+/)[0];
    const pid = Number(first);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export async function getKaliOffloadStatus(): Promise<KaliOffloadStatus> {
  const mem = readMemInfoMb();
  const reclaimableCacheBytes =
    folderSizeBytes('/var/cache/apt/archives') + folderSizeBytes('/root/.cache/thumbnails');

  const [kaliPid, corePlusPid] = await Promise.all([
    findRunningPid(KALI_QEMU_REGEX),
    findRunningPid(COREPLUS_QEMU_REGEX),
  ]);

  let isoPresent = false;
  let isoSizeBytes = 0;
  let partSizeBytes = 0;
  let downloading = false;
  try {
    if (fs.existsSync(KALI_ISO_PATH)) {
      const st = fs.statSync(KALI_ISO_PATH);
      isoPresent = st.isFile() && isWin8IsoComplete(st.size);
      isoSizeBytes = st.size;
      if (!isoPresent && st.isFile() && st.size > 0) {
        partSizeBytes = st.size;
      }
    }
    if (!isoPresent) {
      const partPath = `${KALI_ISO_PATH}.part`;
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
  const diskPresent = isPreinstalledDiskOnDisk();
  let diskSizeBytes = 0;
  try {
    if (fs.existsSync(KALI_DISK_PATH)) {
      diskSizeBytes = fs.statSync(KALI_DISK_PATH).size;
    }
  } catch {
    diskSizeBytes = 0;
  }
  const diskProgress = readDiskDownloadProgress();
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
    legacyCorePlusRunning: corePlusPid !== null,
    kaliVm: {
      isoPath: KALI_ISO_PATH,
      isoPresent,
      isoSizeBytes,
      partSizeBytes,
      downloading,
      diskPath: KALI_DISK_PATH,
      diskPresent,
      diskSizeBytes,
      diskUrl: diskCfg.url,
      diskUrlSource: diskCfg.source,
      diskDownloading,
      diskPartSizeBytes: diskProgress.partSizeBytes,
      diskTotalBytes: diskProgress.totalBytes,
      preinstalledDiskMode,
      running: kaliPid !== null,
      pid: kaliPid,
    },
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
  if (!text || text.length > 65536) {
    throw new Error('Fayl matni noto‘g‘ri yoki ruxsat etilgan hajmdan katta.');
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
  const legacyPid = await findRunningPid(COREPLUS_QEMU_REGEX);
  if (legacyPid !== null) {
    try {
      await execFileAsync('pkill', ['-f', COREPLUS_QEMU_REGEX]).catch(() => {});
      stoppedLegacyVm = true;
    } catch {
      // ignore
    }
  }

  try {
    await execAsync('rm -rf /var/cache/apt/archives/*.deb /var/cache/apt/archives/partial/* /root/.cache/thumbnails/* 2>/dev/null || true');
  } catch {
    // ignore
  }

  const status = await getKaliOffloadStatus();
  const freedBytes = Math.max(0, beforeBytes - status.reclaimableCacheBytes);
  return { freedBytes, stoppedLegacyVm, status };
}

export const KALI_DISK_PATH = '/root/VM/win8-disk.qcow2';
export const KALI_RAM_BACKING_PATH = WIN8_RAM_BACKING_PATH;
export const KALI_ISO_URL =
  'https://archive.org/download/win-8.1-english-x-32/Win8.1_English_x32.iso';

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

export async function ensureWin8DiskReady(): Promise<void> {
  fs.mkdirSync(path.posix.dirname(KALI_DISK_PATH), { recursive: true });
  let needsCreate = !fs.existsSync(KALI_DISK_PATH);
  if (!needsCreate) {
    try {
      const st = fs.statSync(KALI_DISK_PATH);
      if (!st.isFile() || st.size < 65536) {
        fs.rmSync(KALI_DISK_PATH, { force: true });
        needsCreate = true;
      } else {
        await execFileAsync('qemu-img', ['info', KALI_DISK_PATH], { timeout: 10000 });
      }
    } catch {
      try {
        fs.rmSync(KALI_DISK_PATH, { force: true });
      } catch {}
      needsCreate = true;
    }
  }
  if (needsCreate) {
    await execFileAsync('qemu-img', ['create', '-f', 'qcow2', KALI_DISK_PATH, '14G'], {
      timeout: 30000,
    });
  }
}

export async function resetWin8DiskForReinstall(): Promise<void> {
  fs.mkdirSync(path.posix.dirname(KALI_DISK_PATH), { recursive: true });
  fs.rmSync(KALI_DISK_PATH, { force: true });
  fs.rmSync(WIN8_PREINSTALLED_MARKER_PATH, { force: true });
  fs.rmSync(WIN8_DISK_DOWNLOADED_URL_PATH, { force: true });
  fs.rmSync(KALI_UNATTEND_FLOPPY_PATH, { force: true });
  await execFileAsync('qemu-img', ['create', '-f', 'qcow2', KALI_DISK_PATH, '14G'], {
    timeout: 30000,
  });
}

export async function ensureAutounattendFloppyReady(isoPath: string): Promise<string | null> {
  try {
    await execFileAsync('which', ['mkfs.vfat']);
    await execFileAsync('which', ['mcopy']);
  } catch {
    return null;
  }

  fs.mkdirSync(path.posix.dirname(KALI_UNATTEND_FLOPPY_PATH), { recursive: true });
  const tmpXml = '/tmp/Autounattend.xml';
  const tmpWimDir = '/root/VM/.wim-probe';
  let wimInfoText = '';

  try {
    if (fs.existsSync(KALI_ISO_WIMINFO_PATH)) {
      wimInfoText = fs.readFileSync(KALI_ISO_WIMINFO_PATH, 'utf8');
    }
  } catch {
    wimInfoText = '';
  }

  if (!wimInfoText.trim()) {
    let freeBytes = Number.POSITIVE_INFINITY;
    try {
      const statfs = fs.statfsSync(path.posix.dirname(KALI_UNATTEND_FLOPPY_PATH));
      freeBytes = statfs.bavail * statfs.bsize;
    } catch {
      freeBytes = Number.POSITIVE_INFINITY;
    }

    // Only extract ~2.7 GB sources/install.wim if >= 3.5 GiB free space is available
    if (freeBytes >= 3.5 * 1024 * 1024 * 1024) {
      try {
        fs.rmSync(tmpWimDir, { recursive: true, force: true });
        fs.mkdirSync(tmpWimDir, { recursive: true });
        await execFileAsync(
          '7z',
          ['e', '-y', `-o${tmpWimDir}`, isoPath, 'sources/install.wim', 'sources/install.esd'],
          { timeout: 180000 },
        );
        const candidate = fs.existsSync(path.posix.join(tmpWimDir, 'install.wim'))
          ? path.posix.join(tmpWimDir, 'install.wim')
          : fs.existsSync(path.posix.join(tmpWimDir, 'install.esd'))
            ? path.posix.join(tmpWimDir, 'install.esd')
            : '';
        if (candidate) {
          const { stdout } = await execFileAsync('wiminfo', [candidate], { timeout: 25000 });
          wimInfoText = stdout;
          if (wimInfoText.trim()) {
            fs.mkdirSync(path.posix.dirname(KALI_ISO_WIMINFO_PATH), { recursive: true });
            fs.writeFileSync(KALI_ISO_WIMINFO_PATH, wimInfoText, 'utf8');
          }
        }
      } catch {
        // Fallback to default Windows 8.1 edition if WIM inspection isn't available
      } finally {
        fs.rmSync(tmpWimDir, { recursive: true, force: true });
      }
    }
  }

  let edition = detectWin8WimEdition(wimInfoText);
  if (!wimInfoText.trim()) {
    try {
      const isoSize = fs.statSync(isoPath).size;
      if (isoSize >= 4_000_000_000) {
        edition = { ...edition, arch: 'amd64' };
      }
    } catch {
      // keep default x86
    }
  }
  const xml = buildWin8AutounattendXml({
    arch: edition.arch,
    imageIndex: edition.index,
    productKey: edition.productKey,
    username: 'User',
    computerName: 'WIN8-VM',
    shutdownOnComplete: false,
  });

  try {
    fs.writeFileSync(tmpXml, xml, 'utf8');
    fs.rmSync(KALI_UNATTEND_FLOPPY_PATH, { force: true });
    await execFileAsync(
      'dd',
      ['if=/dev/zero', `of=${KALI_UNATTEND_FLOPPY_PATH}`, 'bs=1024', 'count=1440'],
      { timeout: 15000 },
    );
    await execFileAsync('mkfs.vfat', ['-F', '12', KALI_UNATTEND_FLOPPY_PATH], { timeout: 15000 });
    await execFileAsync(
      'mcopy',
      ['-i', KALI_UNATTEND_FLOPPY_PATH, tmpXml, '::/Autounattend.xml'],
      { timeout: 15000 },
    );
    return KALI_UNATTEND_FLOPPY_PATH;
  } catch {
    fs.rmSync(KALI_UNATTEND_FLOPPY_PATH, { force: true });
    return null;
  } finally {
    fs.rmSync(tmpXml, { force: true });
  }
}

let activeIsoDownloadPid: number | null = null;

function isPidAlive(pid: number | null): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function isIsoDownloadActive(): Promise<boolean> {
  if (isPidAlive(activeIsoDownloadPid)) {
    return true;
  }
  activeIsoDownloadPid = null;
  return execAsync('pgrep -f "download-win8\\.sh|windows8\\.iso\\.part" || true')
    .then((r) => Boolean(r.stdout.trim()))
    .catch(() => false);
}

function recoverTruncatedIsoIfPresent(tmpPath: string): void {
  try {
    if (!fs.existsSync(KALI_ISO_PATH)) return;
    const st = fs.statSync(KALI_ISO_PATH);
    if (st.isFile() && isWin8IsoComplete(st.size)) return;

    // Truncated ISO causes Windows Setup Error 0xE0000100; move back to .part so curl -C - finishes it
    const existingPartSize = fs.existsSync(tmpPath) ? fs.statSync(tmpPath).size : 0;
    if (st.isFile() && st.size >= 1024 * 1024 && st.size > existingPartSize) {
      fs.renameSync(KALI_ISO_PATH, tmpPath);
    } else {
      fs.rmSync(KALI_ISO_PATH, { force: true });
    }
  } catch {
    // ignore
  }
}

export async function triggerKaliIsoDownloadBackground(): Promise<KaliOffloadStatus> {
  fs.mkdirSync('/root/Downloads', { recursive: true });
  fs.mkdirSync('/root/VM', { recursive: true });
  cleanTemplateDesktopShell();

  const tmpPath = `${KALI_ISO_PATH}.part`;
  const urlMarkerPath = `${KALI_ISO_PATH}.url`;
  recoverTruncatedIsoIfPresent(tmpPath);

  const isDownloading = await isIsoDownloadActive();

  // Never curl -C - resume a .part file downloaded from a different ISO URL
  if (!isDownloading && fs.existsSync(tmpPath)) {
    let prevUrl = '';
    try {
      if (fs.existsSync(urlMarkerPath)) {
        prevUrl = fs.readFileSync(urlMarkerPath, 'utf8').trim();
      }
    } catch {
      prevUrl = '';
    }
    if (prevUrl !== KALI_ISO_URL || fs.statSync(tmpPath).size < 1024 * 1024) {
      fs.rmSync(tmpPath, { force: true });
    }
  }

  const exists = fs.existsSync(KALI_ISO_PATH) && isWin8IsoComplete(fs.statSync(KALI_ISO_PATH).size);
  if (!exists && !isDownloading) {
    fs.writeFileSync(urlMarkerPath, `${KALI_ISO_URL}\n`, 'utf8');
    const scriptPath = '/root/Downloads/download-win8.sh';
    const scriptBody = `#!/usr/bin/env bash\nset -u\n${buildResumableIsoDownloadScript(
      tmpPath,
      KALI_ISO_PATH,
      KALI_ISO_URL,
      WIN8_ISO_MIN_VALID_BYTES,
    )}\n`;
    fs.writeFileSync(scriptPath, scriptBody, { mode: 0o755 });
    const logFd = fs.openSync('/root/Downloads/download.log', 'a');
    try {
      const child = spawn('bash', [scriptPath], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      activeIsoDownloadPid = child.pid ?? null;
      child.unref();
    } finally {
      fs.closeSync(logFd);
    }
  }

  await ensureWin8DiskReady().catch(() => {});

  return getKaliOffloadStatus();
}

export async function ensureKaliIsoDownloaded(): Promise<KaliOffloadStatus> {
  if (isoDownloadPromise) return isoDownloadPromise;

  isoDownloadPromise = (async () => {
    try {
      fs.mkdirSync('/root/Downloads', { recursive: true });
      fs.mkdirSync('/root/VM', { recursive: true });
      cleanTemplateDesktopShell();

      // Clean up old Kali ISO or stale corrupt part files if present
      const oldKaliIso = '/root/Downloads/kali-linux-2026.3-installer-netinst-amd64.iso';
      if (fs.existsSync(oldKaliIso)) {
        fs.rmSync(oldKaliIso, { force: true });
      }

      await triggerKaliIsoDownloadBackground();
      await ensureQemuInstalled().catch(() => {});
      await ensureWin8DiskReady().catch(() => {});

      return getKaliOffloadStatus();
    } finally {
      isoDownloadPromise = null;
    }
  })();

  return isoDownloadPromise;
}

export async function triggerPreinstalledDiskDownloadBackground(opts?: {
  forceRedownload?: boolean;
}): Promise<KaliOffloadStatus> {
  fs.mkdirSync('/root/VM', { recursive: true });
  cleanTemplateDesktopShell();

  const diskCfg = getConfiguredDiskUrl();
  if (!diskCfg.url) {
    throw new Error('Tayyor Windows 8.1 diski (.qcow2) uchun URL manzili ko‘rsatilmagan.');
  }

  await ensureQemuInstalled();

  const partPath = `${KALI_DISK_PATH}.part`;
  const partUrlPath = `${partPath}.url`;
  const unpackPath = `${KALI_DISK_PATH}.unpack`;

  if (opts?.forceRedownload) {
    await stopDiskDownloadProcess();
    fs.rmSync(partPath, { force: true });
    fs.rmSync(partUrlPath, { force: true });
    fs.rmSync(unpackPath, { force: true });
    fs.rmSync(WIN8_DISK_TOTAL_BYTES_PATH, { force: true });
    fs.rmSync(WIN8_DISK_DOWNLOADED_URL_PATH, { force: true });
    const runningPid = await findRunningPid(KALI_QEMU_REGEX);
    if (runningPid === null) {
      fs.rmSync(KALI_DISK_PATH, { force: true });
    }
  }

  if (isPreinstalledDiskOnDisk()) {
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

  // If URL changed while a previous download was running or paused, discard stale .part
  if (prevPartUrl && prevPartUrl !== diskCfg.url) {
    if (active) {
      await stopDiskDownloadProcess();
      active = false;
    }
    fs.rmSync(partPath, { force: true });
    fs.rmSync(unpackPath, { force: true });
    fs.rmSync(WIN8_DISK_TOTAL_BYTES_PATH, { force: true });
  } else if (!active && fs.existsSync(partPath) && !prevPartUrl) {
    fs.rmSync(partPath, { force: true });
  }

  if (!active) {
    fs.writeFileSync(partUrlPath, `${diskCfg.url}\n`, 'utf8');
    const scriptBody = `#!/usr/bin/env bash\nset -u\n${buildResumableDiskDownloadScript(
      partPath,
      KALI_DISK_PATH,
      diskCfg.url,
      diskCfg.isGzip,
      WIN8_DISK_MIN_VALID_BYTES,
    )}\n`;
    fs.writeFileSync(WIN8_DISK_DOWNLOAD_SCRIPT_PATH, scriptBody, { mode: 0o755 });
    const logFd = fs.openSync('/root/VM/download-disk.log', 'a');
    try {
      const child = spawn('bash', [WIN8_DISK_DOWNLOAD_SCRIPT_PATH], {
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
  fs.mkdirSync('/root/VM', { recursive: true });
  const trimmed = String(rawUrl || '').trim();

  if (!trimmed) {
    fs.rmSync(WIN8_DISK_URL_CONFIG_PATH, { force: true });
    await stopDiskDownloadProcess();
    fs.rmSync(`${KALI_DISK_PATH}.part`, { force: true });
    fs.rmSync(`${KALI_DISK_PATH}.part.url`, { force: true });
    fs.rmSync(`${KALI_DISK_PATH}.unpack`, { force: true });
    fs.rmSync(WIN8_DISK_TOTAL_BYTES_PATH, { force: true });
    return getKaliOffloadStatus();
  }

  const checked = validatePreinstalledDiskUrl(trimmed);
  if (!checked.valid) {
    throw new Error(checked.error || 'Disk havolasi noto‘g‘ri.');
  }

  fs.writeFileSync(WIN8_DISK_URL_CONFIG_PATH, `${checked.url}\n`, 'utf8');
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
