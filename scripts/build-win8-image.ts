import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  WIN8_DISK_MIN_VALID_BYTES,
  WIN8_ISO_MIN_VALID_BYTES,
  computeContainerRamMb,
  isPreinstalledDiskReady,
  isWin8IsoComplete,
  shouldUseDiskBackedRam,
  validatePreinstalledDiskUrl,
} from '../src/utils/qemuLaunchLogic.ts';
import {
  buildBuildTimeQemuArgs,
  buildWin8AutounattendXml,
  detectWin8WimEdition,
} from '../src/utils/win8UnattendLogic.ts';

const DEFAULT_ISO_URL =
  'https://archive.org/download/win-8.1-english-x-32/Win8.1_English_x32.iso';
const VM_DIR = '/root/VM';
const DISK_PATH = path.posix.join(VM_DIR, 'win8-disk.qcow2');
const COMPACT_DISK_PATH = path.posix.join(VM_DIR, 'win8-disk.compact.qcow2');
const READY_MARKER_PATH = path.posix.join(VM_DIR, 'preinstalled.ready');
const TMP_ISO_PATH = '/tmp/windows8.iso';
const TMP_ISO_PART_PATH = '/tmp/windows8.iso.part';
const TMP_WIM_PATH = '/tmp/install.wim';
const TMP_XML_PATH = '/tmp/Autounattend.xml';
const TMP_FLOPPY_PATH = '/tmp/autounattend.img';
const TMP_RAM_BACKING_PATH = '/tmp/win8-build-ram.bin';

function formatGb(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function readNumericFile(filePath: string): number | null {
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

function readBuildMemMb(): { totalRamMb: number; availableRamMb: number } {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const totalKb = Number(raw.match(/MemTotal:\s+(\d+)/)?.[1] || 0);
    const availKb = Number(raw.match(/MemAvailable:\s+(\d+)/)?.[1] || 0);
    const cgroupLimitBytes =
      readNumericFile('/sys/fs/cgroup/memory.max') ??
      readNumericFile('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    const cgroupUsageBytes =
      readNumericFile('/sys/fs/cgroup/memory.current') ??
      readNumericFile('/sys/fs/cgroup/memory/memory.usage_in_bytes');
    return computeContainerRamMb({
      procTotalMb: Math.round(totalKb / 1024),
      procAvailableMb: Math.round(availKb / 1024),
      cgroupLimitBytes,
      cgroupUsageBytes,
    });
  } catch {
    return { totalRamMb: 2048, availableRamMb: 1536 };
  }
}

function hasKvmAccess(): boolean {
  try {
    fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function curlDownloadResumable(url: string, outPart: string, minBytes: number): void {
  const maxAttempts = 12;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log(`[Win8 Build] Downloading (${attempt}/${maxAttempts}): ${url}`);
    try {
      execFileSync(
        'curl',
        [
          '--proto',
          '=http,https',
          '--proto-redir',
          '=http,https',
          '-fL',
          '-C',
          '-',
          '--retry',
          '5',
          '--retry-delay',
          '2',
          '--connect-timeout',
          '25',
          '--speed-time',
          '45',
          '--speed-limit',
          '10240',
          '-o',
          outPart,
          url,
        ],
        { stdio: 'inherit' },
      );
    } catch {
      // retry on transient network drops
    }
    if (fs.existsSync(outPart)) {
      const size = fs.statSync(outPart).size;
      if (size >= minBytes) {
        return;
      }
      console.log(`[Win8 Build] Partial download size: ${formatGb(size)}, resuming...`);
    }
  }
  throw new Error(`Failed to download complete file from ${url}`);
}

function compactQcow2Disk(): void {
  const beforeSize = fs.statSync(DISK_PATH).size;
  console.log(`[Win8 Build] Compressing qcow2 disk (${formatGb(beforeSize)})...`);
  fs.rmSync(COMPACT_DISK_PATH, { force: true });
  execFileSync('qemu-img', ['convert', '-O', 'qcow2', '-c', DISK_PATH, COMPACT_DISK_PATH], {
    stdio: 'inherit',
  });
  execFileSync('qemu-img', ['info', COMPACT_DISK_PATH], { stdio: 'inherit' });
  fs.renameSync(COMPACT_DISK_PATH, DISK_PATH);
  const afterSize = fs.statSync(DISK_PATH).size;
  console.log(
    `[Win8 Build] Disk compacted: ${formatGb(beforeSize)} -> ${formatGb(afterSize)}`,
  );
}

function installFromDirectDiskUrl(rawUrl: string): void {
  const checked = validatePreinstalledDiskUrl(rawUrl);
  if (!checked.valid) {
    throw new Error(`Invalid WIN8_DISK_URL: ${checked.error}`);
  }
  const partPath = '/tmp/win8-disk-download.part';
  const unpackPath = '/tmp/win8-disk-unpack.qcow2';
  try {
    curlDownloadResumable(checked.url, partPath, checked.isGzip ? 1024 * 1024 : WIN8_DISK_MIN_VALID_BYTES);
    if (checked.isGzip) {
      console.log('[Win8 Build] Decompressing .qcow2.gz disk image...');
      const fd = fs.openSync(unpackPath, 'w');
      try {
        execFileSync('gzip', ['-dc', partPath], { stdio: ['ignore', fd, 'inherit'] });
      } finally {
        fs.closeSync(fd);
      }
      fs.rmSync(partPath, { force: true });
      fs.renameSync(unpackPath, DISK_PATH);
    } else {
      fs.renameSync(partPath, DISK_PATH);
    }

    const st = fs.statSync(DISK_PATH);
    if (!isPreinstalledDiskReady(st.size)) {
      throw new Error(`Downloaded disk is too small (${st.size} bytes).`);
    }
    execFileSync('qemu-img', ['info', DISK_PATH], { stdio: 'inherit' });
    compactQcow2Disk();
    fs.writeFileSync(READY_MARKER_PATH, `url=${checked.url}\n`, 'utf8');
  } finally {
    fs.rmSync(partPath, { force: true });
    fs.rmSync(unpackPath, { force: true });
  }
}

function inspectIsoWimMetadata(isoPath: string): string {
  try {
    fs.rmSync(TMP_WIM_PATH, { force: true });
    // Extract sources/install.wim (or install.esd) to read exact edition index & architecture
    const extractResult = execFileSync(
      '7z',
      ['e', '-y', '-o/tmp', isoPath, 'sources/install.wim', 'sources/install.esd'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    void extractResult;
    const candidate = fs.existsSync('/tmp/install.wim')
      ? '/tmp/install.wim'
      : fs.existsSync('/tmp/install.esd')
        ? '/tmp/install.esd'
        : '';
    if (!candidate) return '';
    const info = execFileSync('wiminfo', [candidate], { encoding: 'utf8' });
    fs.rmSync(candidate, { force: true });
    return info;
  } catch (err) {
    console.warn(
      `[Win8 Build] WIM metadata probe fallback (${(err as Error).message.slice(0, 120)})`,
    );
    fs.rmSync('/tmp/install.wim', { force: true });
    fs.rmSync('/tmp/install.esd', { force: true });
    return '';
  }
}

function createAutounattendFloppy(xmlContent: string): void {
  fs.writeFileSync(TMP_XML_PATH, xmlContent, 'utf8');
  fs.rmSync(TMP_FLOPPY_PATH, { force: true });
  execFileSync('dd', ['if=/dev/zero', `of=${TMP_FLOPPY_PATH}`, 'bs=1024', 'count=1440'], {
    stdio: 'ignore',
  });
  execFileSync('mkfs.vfat', ['-F', '12', TMP_FLOPPY_PATH], { stdio: 'ignore' });
  execFileSync('mcopy', ['-i', TMP_FLOPPY_PATH, TMP_XML_PATH, '::/Autounattend.xml'], {
    stdio: 'inherit',
  });
}

async function runUnattendedQemuInstall(isoPath: string, timeoutSec: number): Promise<void> {
  const wimInfo = inspectIsoWimMetadata(isoPath);
  const edition = detectWin8WimEdition(wimInfo);
  console.log(
    `[Win8 Build] Detected WIM edition: "${edition.editionName}" (index=${edition.index}, arch=${edition.arch})`,
  );

  const xml = buildWin8AutounattendXml({
    arch: edition.arch,
    imageIndex: edition.index,
    productKey: edition.productKey,
    username: 'User',
    computerName: 'WIN8-VM',
  });
  createAutounattendFloppy(xml);

  fs.rmSync(DISK_PATH, { force: true });
  execFileSync('qemu-img', ['create', '-f', 'qcow2', DISK_PATH, '14G'], { stdio: 'inherit' });

  const mem = readBuildMemMb();
  const hasKvm = hasKvmAccess();
  const availMb = mem.availableRamMb || mem.totalRamMb || 2048;
  const useDiskBackedRam = shouldUseDiskBackedRam(availMb);
  const ramMb = useDiskBackedRam ? 1536 : Math.min(2048, Math.max(1280, Math.floor(availMb * 0.65)));
  const cpus = hasKvm
    ? Math.max(1, Math.min(4, os.cpus().length || 2))
    : useDiskBackedRam
      ? 1
      : Math.max(1, Math.min(2, os.cpus().length || 2));

  const qemuArgs = buildBuildTimeQemuArgs({
    isoPath,
    diskPath: DISK_PATH,
    floppyPath: TMP_FLOPPY_PATH,
    ramMb,
    cpus,
    hasKvm,
    useDiskBackedRam,
    ramBackingPath: TMP_RAM_BACKING_PATH,
  });

  console.log(
    `[Win8 Build] Starting headless Windows 8.1 unattended install (kvm=${hasKvm}, ram=${ramMb}M, diskBacked=${useDiskBackedRam}, cpus=${cpus}, timeout=${timeoutSec}s)...`,
  );

  await new Promise<void>((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn('qemu-system-x86_64', qemuArgs, {
      stdio: ['ignore', 'inherit', 'inherit'],
    });

    const heartbeat = setInterval(() => {
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      let diskSize = 0;
      try {
        if (fs.existsSync(DISK_PATH)) diskSize = fs.statSync(DISK_PATH).size;
      } catch {
        diskSize = 0;
      }
      console.log(
        `[Win8 Build] Installing Windows 8.1... elapsed=${elapsedSec}s disk=${formatGb(diskSize)}`,
      );
    }, 30000);

    const timer = setTimeout(() => {
      clearInterval(heartbeat);
      child.kill('SIGTERM');
      setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, 3000);
      reject(new Error(`Windows 8.1 build-time installation timed out after ${timeoutSec}s`));
    }, timeoutSec * 1000);

    child.on('error', (err) => {
      clearInterval(heartbeat);
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearInterval(heartbeat);
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`QEMU exited with code ${code} during Windows 8.1 installation`));
        return;
      }
      resolve();
    });
  });
}

async function main(): Promise<void> {
  const preinstallFlag = String(process.env.PREINSTALL_WIN8 ?? '1').trim().toLowerCase();
  if (preinstallFlag === '0' || preinstallFlag === 'false' || preinstallFlag === 'no') {
    console.log('[Win8 Build] PREINSTALL_WIN8=0 -> skipping build-time Windows 8.1 installation.');
    return;
  }

  fs.mkdirSync(VM_DIR, { recursive: true });

  if (fs.existsSync(DISK_PATH) && isPreinstalledDiskReady(fs.statSync(DISK_PATH).size)) {
    try {
      execFileSync('qemu-img', ['info', DISK_PATH], { stdio: 'ignore' });
      console.log('[Win8 Build] Pre-installed win8-disk.qcow2 already present, skipping.');
      fs.writeFileSync(READY_MARKER_PATH, 'cached=true\n', 'utf8');
      return;
    } catch {
      fs.rmSync(DISK_PATH, { force: true });
    }
  }

  const directDiskUrl = String(process.env.WIN8_DISK_URL || '').trim();
  if (directDiskUrl) {
    installFromDirectDiskUrl(directDiskUrl);
    return;
  }

  const isoUrl = String(process.env.WIN8_ISO_URL || DEFAULT_ISO_URL).trim() || DEFAULT_ISO_URL;
  const isoChecked = validatePreinstalledDiskUrl(isoUrl);
  if (!isoChecked.valid) {
    throw new Error(`Invalid WIN8_ISO_URL: ${isoChecked.error}`);
  }

  const timeoutSec = Math.max(
    600,
    Number.parseInt(String(process.env.WIN8_BUILD_TIMEOUT_SEC || '5400'), 10) || 5400,
  );

  try {
    curlDownloadResumable(isoChecked.url, TMP_ISO_PART_PATH, WIN8_ISO_MIN_VALID_BYTES);
    fs.renameSync(TMP_ISO_PART_PATH, TMP_ISO_PATH);
    if (!isWin8IsoComplete(fs.statSync(TMP_ISO_PATH).size)) {
      throw new Error('Downloaded Windows 8.1 ISO is incomplete.');
    }

    await runUnattendedQemuInstall(TMP_ISO_PATH, timeoutSec);

    // Delete 3.11 GB ISO immediately before compacting to keep Docker layer free of ISO bytes
    fs.rmSync(TMP_ISO_PATH, { force: true });
    fs.rmSync(TMP_FLOPPY_PATH, { force: true });
    fs.rmSync(TMP_XML_PATH, { force: true });
    fs.rmSync(TMP_RAM_BACKING_PATH, { force: true });

    const finalSize = fs.existsSync(DISK_PATH) ? fs.statSync(DISK_PATH).size : 0;
    if (!isPreinstalledDiskReady(finalSize)) {
      throw new Error(
        `Windows 8.1 installation did not populate win8-disk.qcow2 (size=${finalSize} bytes).`,
      );
    }

    compactQcow2Disk();
    fs.writeFileSync(READY_MARKER_PATH, `installedAt=${new Date().toISOString()}\n`, 'utf8');
    console.log('[Win8 Build] Pre-installed Windows 8.1 desktop image is ready at /root/VM/win8-disk.qcow2!');
  } finally {
    fs.rmSync(TMP_ISO_PART_PATH, { force: true });
    fs.rmSync(TMP_ISO_PATH, { force: true });
    fs.rmSync(TMP_WIM_PATH, { force: true });
    fs.rmSync('/tmp/install.esd', { force: true });
    fs.rmSync(TMP_XML_PATH, { force: true });
    fs.rmSync(TMP_FLOPPY_PATH, { force: true });
    fs.rmSync(TMP_RAM_BACKING_PATH, { force: true });
    fs.rmSync(COMPACT_DISK_PATH, { force: true });
  }
}

main().catch((err) => {
  console.error('[Win8 Build] Fatal error:', (err as Error).message);
  process.exit(1);
});
