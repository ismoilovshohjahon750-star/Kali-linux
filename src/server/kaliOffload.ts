import { exec, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  KALI_FILE_MAX_BYTES,
  isSafeKaliOffloadPath,
  isSafeKaliRestorePath,
  normalizePosixRootPath,
} from '../utils/kaliOffloadLogic.ts';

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

function readMemInfoMb(): { totalRamMb: number; availableRamMb: number } {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const totalKb = Number(raw.match(/MemTotal:\s+(\d+)/)?.[1] || 0);
    const availKb = Number(raw.match(/MemAvailable:\s+(\d+)/)?.[1] || 0);
    return {
      totalRamMb: Math.round(totalKb / 1024),
      availableRamMb: Math.round(availKb / 1024),
    };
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

const KALI_QEMU_REGEX = '^qemu-system-x86_64.*windows8\\.iso';
const COREPLUS_QEMU_REGEX = '^qemu-system-x86_64.*CorePlus-current\\.iso';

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
      isoPresent = st.isFile() && st.size > 100 * 1024 * 1024;
      isoSizeBytes = st.size;
    } else {
      const partPath = `${KALI_ISO_PATH}.part`;
      if (fs.existsSync(partPath)) {
        partSizeBytes = fs.statSync(partPath).size;
      }
    }
  } catch {
    // ignore
  }

  try {
    const pgrep = await execAsync('pgrep -f "windows8\\.iso\\.part" || true');
    downloading = Boolean(pgrep.stdout.trim());
  } catch {
    downloading = false;
  }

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
    throw new Error('Fayl Kali Linux tizimida topilmadi.');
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
export const KALI_ISO_URL =
  'https://archive.org/download/win-8.1-english-x-64_202505/Win8.1_English_x64.iso';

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

export async function ensureQemuInstalled(): Promise<void> {
  try {
    await execAsync('command -v qemu-system-x86_64 >/dev/null 2>&1 && command -v qemu-img >/dev/null 2>&1');
    return;
  } catch {
    // missing qemu binaries
  }

  if (qemuInstallPromise) return qemuInstallPromise;
  qemuInstallPromise = (async () => {
    try {
      await execAsync(
        'while fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1; do sleep 1; done; DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends qemu-system-x86 qemu-system-gui qemu-utils && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb',
        { timeout: 240000 },
      );
    } finally {
      qemuInstallPromise = null;
    }
  })();

  return qemuInstallPromise;
}

export async function triggerKaliIsoDownloadBackground(): Promise<KaliOffloadStatus> {
  fs.mkdirSync('/root/Downloads', { recursive: true });
  fs.mkdirSync('/root/VM', { recursive: true });
  cleanTemplateDesktopShell();

  const tmpPath = `${KALI_ISO_PATH}.part`;
  const isDownloading = await execAsync('pgrep -f "windows8\\.iso\\.part" || true')
    .then((r) => Boolean(r.stdout.trim()))
    .catch(() => false);

  const exists = fs.existsSync(KALI_ISO_PATH) && fs.statSync(KALI_ISO_PATH).size > 500 * 1024 * 1024;
  if (!exists && !isDownloading) {
    exec(
      `nohup bash -c "curl -fL --retry 5 --retry-delay 2 --connect-timeout 20 -C - -o '${tmpPath}' '${KALI_ISO_URL}' && mv '${tmpPath}' '${KALI_ISO_PATH}'" > /root/Downloads/download.log 2>&1 &`,
    );
  }

  try {
    if (!fs.existsSync(KALI_DISK_PATH)) {
      await execFileAsync('qemu-img', ['create', '-f', 'qcow2', KALI_DISK_PATH, '16G']).catch(() => {});
    }
  } catch {
    // ignore
  }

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

      const tmpPath = `${KALI_ISO_PATH}.part`;
      const isDownloading = await execAsync('pgrep -f "windows8\\.iso\\.part" || true')
        .then((r) => Boolean(r.stdout.trim()))
        .catch(() => false);

      if (!isDownloading && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size < 1024 * 1024) {
        fs.rmSync(tmpPath, { force: true });
      }

      const exists = fs.existsSync(KALI_ISO_PATH) && fs.statSync(KALI_ISO_PATH).size > 500 * 1024 * 1024;
      if (!exists) {
        if (!isDownloading) {
          await execAsync(
            `curl -fsSL -C - --retry 5 --retry-delay 2 --connect-timeout 30 --max-time 1800 -o '${tmpPath}' '${KALI_ISO_URL}' && mv '${tmpPath}' '${KALI_ISO_PATH}'`,
            { timeout: 1900000 },
          );
        } else {
          // Wait for the active background download to finish or promote
          for (let i = 0; i < 3600; i++) {
            if (fs.existsSync(KALI_ISO_PATH) && fs.statSync(KALI_ISO_PATH).size > 500 * 1024 * 1024) {
              break;
            }
            const stillActive = await execAsync('pgrep -f "windows8\\.iso\\.part" || true')
              .then((r) => Boolean(r.stdout.trim()))
              .catch(() => false);
            if (!stillActive) {
              if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 500 * 1024 * 1024) {
                fs.renameSync(tmpPath, KALI_ISO_PATH);
              }
              break;
            }
            await new Promise((r) => setTimeout(r, 2000));
          }
        }
      }

      await ensureQemuInstalled().catch(() => {});

      try {
        if (!fs.existsSync(KALI_DISK_PATH)) {
          await execFileAsync('qemu-img', ['create', '-f', 'qcow2', KALI_DISK_PATH, '16G']).catch(() => {});
        }
      } catch {
        // ignore
      }

      return getKaliOffloadStatus();
    } finally {
      isoDownloadPromise = null;
    }
  })();

  return isoDownloadPromise;
}

export async function launchKaliIsoVm(): Promise<KaliOffloadStatus> {
  await ensureQemuInstalled();
  await ensureKaliIsoDownloaded();
  return getKaliOffloadStatus();
}
