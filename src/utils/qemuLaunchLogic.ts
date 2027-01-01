import { formatBytesCompact } from './kaliOffloadLogic.ts';

export type LinuxVmOsId =
  | 'corelinux'
  | 'fossapup'
  | 'slitaz'
  | 'zeqvero'
  | 'alpine'
  | 'xubuntu'
  | 'kali';

export interface LinuxVmOsPreset {
  id: LinuxVmOsId;
  name: string;
  shortName: string;
  isoFileName: string;
  diskFileName: string;
  isoUrl: string;
  expectedBytes: number;
  minValidBytes: number;
  sizeLabel: string;
  arch: 'x86' | 'x64';
  diskSizeGb: number;
  minRamMb: number;
  maxRamMb: number;
  windowTitle: string;
  description: string;
}

export const DEFAULT_LINUX_OS_ID: LinuxVmOsId = 'corelinux';
export const DEFAULT_STORAGE_TO_RAM_PERCENT = 60;

export const CORELINUX_ISO_URL =
  'https://distro.ibiblio.org/tinycorelinux/15.x/x86/release/Core-current.iso';
export const FOSSAPUP_ISO_URL =
  'https://distro.ibiblio.org/puppylinux/puppy-fossa/fossapup64-9.5.iso';
export const SLITAZ_ISO_URL =
  'https://mirror.slitaz.org/archives/rolling/slitaz-rolling-core64.iso';
export const ZEQVERO_ISO_URL =
  'https://github.com/ismoilovshohjahon750-star/iso/releases/download/Iso/ZeqveroOS-0.6-DEMO-20261228.iso';

export const LINUX_OS_PRESETS: Record<LinuxVmOsId, LinuxVmOsPreset> = {
  corelinux: {
    id: 'corelinux',
    name: 'Core Linux 15',
    shortName: 'Core Linux',
    isoFileName: 'Core-current.iso',
    diskFileName: 'corelinux-disk.qcow2',
    isoUrl: CORELINUX_ISO_URL,
    expectedBytes: 18616320, // 18,616,320 bytes (~17.8 MB)
    minValidBytes: 16000000,
    sizeLabel: '18 MB',
    arch: 'x86',
    diskSizeGb: 1,
    minRamMb: 64,
    maxRamMb: 256,
    windowTitle: 'Core Linux',
    description:
      'Core Linux 15 (eng yengil Linux ISO, ~18 MB, terminal) — 64–128 MB RAM va 503 MB Volume uchun ideal',
  },
  fossapup: {
    id: 'fossapup',
    name: 'FossaPup64 9.5',
    shortName: 'FossaPup64',
    isoFileName: 'fossapup64-9.5.iso',
    diskFileName: 'fossapup-disk.qcow2',
    isoUrl: FOSSAPUP_ISO_URL,
    expectedBytes: 428867584, // 428,867,584 bytes (~409 MiB)
    minValidBytes: 410000000,
    sizeLabel: '409 MB',
    arch: 'x64',
    diskSizeGb: 2,
    minRamMb: 512,
    maxRamMb: 1024,
    windowTitle: 'FossaPup64',
    description:
      'FossaPup64 9.5 (Ubuntu 20.04 asosidagi to‘liq desktop, ~409 MB) — 1 GB RAM va 503 MB disk uchun mos',
  },
  slitaz: {
    id: 'slitaz',
    name: 'SliTaz Linux 64-bit',
    shortName: 'SliTaz',
    isoFileName: 'slitaz-rolling-core64.iso',
    diskFileName: 'slitaz-disk.qcow2',
    isoUrl: SLITAZ_ISO_URL,
    expectedBytes: 61173760, // 61,173,760 bytes (~58.3 MB)
    minValidBytes: 55000000,
    sizeLabel: '58 MB',
    arch: 'x64',
    diskSizeGb: 2,
    minRamMb: 256,
    maxRamMb: 1024,
    windowTitle: 'SliTaz Linux',
    description:
      'SliTaz Linux 64-bit (yengil grafik ish stoli, ~58 MB) — 500 MB Railway Volume uchun mos',
  },
  zeqvero: {
    id: 'zeqvero',
    name: 'ZeqveroOS 0.6 DEMO',
    shortName: 'ZeqveroOS',
    isoFileName: 'ZeqveroOS-0.6-DEMO-20261228.iso',
    diskFileName: 'zeqvero-disk.qcow2',
    isoUrl: ZEQVERO_ISO_URL,
    expectedBytes: 1182638080, // 1,182,638,080 bytes (~1.1 GB)
    minValidBytes: 1150000000,
    sizeLabel: '1.1 GB',
    arch: 'x64',
    diskSizeGb: 10,
    minRamMb: 512,
    maxRamMb: 2048,
    windowTitle: 'ZeqveroOS',
    description:
      'ZeqveroOS 0.6 DEMO — GitHub Release ISO faylidan yuklab ishga tushirish',
  },
  alpine: {
    id: 'alpine',
    name: 'Tezkor Yengil Linux (Alpine 3.20)',
    shortName: 'Alpine',
    isoFileName: '',
    diskFileName: 'alpine-disk.qcow2',
    isoUrl: '',
    expectedBytes: 188350464, // ~188 MB
    minValidBytes: 40000000,
    sizeLabel: '188 MB',
    arch: 'x64',
    diskSizeGb: 10,
    minRamMb: 256,
    maxRamMb: 2048,
    windowTitle: 'Alpine Linux',
    description:
      'Tezkor yengil Linux muhiti (Alpine 3.20 Cloud) — 2 sekundda yuklanadi va darhol ishga tushadi',
  },
  xubuntu: {
    id: 'xubuntu',
    name: 'Xubuntu 24.04.5 LTS',
    shortName: 'Xubuntu',
    isoFileName: 'xubuntu-24.04.5-desktop-amd64.iso',
    diskFileName: 'xubuntu-disk.qcow2',
    isoUrl: 'https://cdimage.ubuntu.com/xubuntu/releases/24.04/release/xubuntu-24.04.5-desktop-amd64.iso',
    expectedBytes: 5211408384, // 5,211,408,384 bytes (~5.2 GiB)
    minValidBytes: 4800000000,
    sizeLabel: '5.2 GB',
    arch: 'x64',
    diskSizeGb: 20,
    minRamMb: 1024,
    maxRamMb: 2048,
    windowTitle: 'Xubuntu',
    description:
      'Xubuntu 24.04.5 LTS (XFCE yengil ish stoli muhiti) — to‘g‘ridan-to‘g‘ri o‘rnatish ISO',
  },
  kali: {
    id: 'kali',
    name: 'Xubuntu 24.04.5 LTS',
    shortName: 'Xubuntu',
    isoFileName: 'xubuntu-24.04.5-desktop-amd64.iso',
    diskFileName: 'xubuntu-disk.qcow2',
    isoUrl: 'https://cdimage.ubuntu.com/xubuntu/releases/24.04/release/xubuntu-24.04.5-desktop-amd64.iso',
    expectedBytes: 5211408384,
    minValidBytes: 4800000000,
    sizeLabel: '5.2 GB',
    arch: 'x64',
    diskSizeGb: 20,
    minRamMb: 1024,
    maxRamMb: 2048,
    windowTitle: 'Xubuntu',
    description:
      'Xubuntu 24.04.5 LTS (XFCE yengil ish stoli muhiti)',
  },
};

export function normalizeLinuxOsId(raw?: string | null): LinuxVmOsId {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'corelinux' || clean === 'core' || clean === 'tinycore') return 'corelinux';
  if (clean === 'fossapup' || clean === 'puppy') return 'fossapup';
  if (clean === 'slitaz') return 'slitaz';
  if (clean === 'zeqvero') return 'zeqvero';
  if (clean === 'xubuntu' || clean === 'kali') return 'xubuntu';
  if (clean === 'alpine') return 'alpine';
  return 'corelinux';
}

export function getLinuxOsPreset(osId?: string | null): LinuxVmOsPreset {
  return LINUX_OS_PRESETS[normalizeLinuxOsId(osId)];
}

// Legacy aliases retained for backwards compatibility with existing callers/tests
export const WIN8_ISO_EXPECTED_BYTES = LINUX_OS_PRESETS.kali.expectedBytes;
export const WIN8_ISO_MIN_VALID_BYTES = LINUX_OS_PRESETS.kali.minValidBytes;
export const WIN8_DISK_MIN_VALID_BYTES = 64 * 1024 * 1024;
export const WIN8_RAM_BACKING_PATH = '/root/VM/qemu-ram.bin';

export interface ContainerMemInputs {
  procTotalMb: number;
  procAvailableMb: number;
  cgroupLimitBytes?: number | null;
  cgroupUsageBytes?: number | null;
}

export interface PersistentRamAllocationInput {
  totalStorageMb: number;
  freeStorageMb: number;
  ramPercent?: number;
  quotaStorageMb?: number;
  minRamMb?: number;
  maxRamMb?: number;
  existingRamFileMb?: number;
}

export interface PersistentRamAllocationResult {
  ramPercent: number;
  diskPercent: number;
  effectiveStorageMb: number;
  usableFreeStorageMb: number;
  allocatedRamMb: number;
  reservedDiskMb: number;
}

export interface QemuLaunchOptions {
  isoPath: string | null;
  diskPath: string;
  bootFlag: 'once=d' | 'order=cd';
  availableRamMb: number;
  allocatedRamMb?: number;
  forceDiskBackedRam?: boolean;
  disableDiskBackedRam?: boolean;
  maxGuestRamMb?: number;
  osName?: string;
  cpuCount?: number;
  ramBackingPath?: string;
  qmpSocketPath?: string;
  isoSizeBytes?: number;
  diskBus?: 'ahci' | 'ide';
  floppyPath?: string | null;
}

export interface QemuLaunchProfile {
  label: string;
  displayBackend: 'gtk' | 'sdl';
  ramMb: number;
  diskBackedRam: boolean;
  args: string[];
  extraEnv: Record<string, string>;
}

const UNLIMITED_CGROUP_BYTES = 1024 * 1024 * 1024 * 1024; // 1 TiB threshold

/**
 * Validates that a downloaded Linux ISO meets the preset's minimum byte size.
 */
export function isLinuxIsoComplete(sizeBytes: number, osId: LinuxVmOsId = DEFAULT_LINUX_OS_ID): boolean {
  const preset = getLinuxOsPreset(osId);
  return Number.isFinite(sizeBytes) && sizeBytes >= preset.minValidBytes;
}

export function isWin8IsoComplete(sizeBytes: number): boolean {
  return isLinuxIsoComplete(sizeBytes, DEFAULT_LINUX_OS_ID);
}

/**
 * Validates that a pre-installed qcow2 disk image is large enough to contain an OS.
 */
export function isPreinstalledDiskReady(sizeBytes: number): boolean {
  return Number.isFinite(sizeBytes) && sizeBytes >= WIN8_DISK_MIN_VALID_BYTES;
}

/**
 * Allocates a configurable percentage (default 60%) of persistent storage as disk-backed
 * QEMU guest RAM, reserving the remaining share (default 40%) for persistent disk & ISO data.
 */
export function computePersistentRamAllocation(
  input: PersistentRamAllocationInput,
): PersistentRamAllocationResult {
  const rawPct = Number.isFinite(input.ramPercent)
    ? Number(input.ramPercent)
    : DEFAULT_STORAGE_TO_RAM_PERCENT;
  const ramPercent = Math.max(10, Math.min(80, Math.round(rawPct)));
  const diskPercent = 100 - ramPercent;

  const totalStorageMb = Math.max(0, Math.floor(input.totalStorageMb || 0));
  const existingRamFileMb = Math.max(0, Math.floor(input.existingRamFileMb || 0));
  const rawFreeMb = Math.max(0, Math.floor(input.freeStorageMb || 0)) + existingRamFileMb;
  const quotaMb = Math.max(0, Math.floor(input.quotaStorageMb || 0));

  const effectiveStorageMb =
    quotaMb > 0
      ? totalStorageMb > 0
        ? Math.min(quotaMb, totalStorageMb)
        : quotaMb
      : totalStorageMb > 0
        ? totalStorageMb
        : 2048;

  const usableFreeStorageMb =
    rawFreeMb > 0 ? Math.min(effectiveStorageMb, rawFreeMb) : effectiveStorageMb;

  const minRamMb = Math.max(128, Math.floor(input.minRamMb ?? 256));
  const maxRamMb = Math.max(minRamMb, Math.floor(input.maxRamMb ?? 3072));

  // Take exact ramPercent (60%) of usable persistent storage, aligned to 64 MiB
  const targetFromStorageMb = Math.floor((usableFreeStorageMb * (ramPercent / 100)) / 64) * 64;
  // Never allocate more than 75% of real free disk so persistent disk writes stay safe
  const freeDiskHardCapMb =
    rawFreeMb > 0 ? Math.floor((rawFreeMb * 0.75) / 64) * 64 : maxRamMb;

  const unclamped = Math.min(targetFromStorageMb, freeDiskHardCapMb);
  const allocatedRamMb = Math.max(
    minRamMb,
    Math.min(maxRamMb, unclamped >= minRamMb ? unclamped : minRamMb),
  );
  const reservedDiskMb = Math.max(0, usableFreeStorageMb - allocatedRamMb);

  return {
    ramPercent,
    diskPercent,
    effectiveStorageMb,
    usableFreeStorageMb,
    allocatedRamMb,
    reservedDiskMb,
  };
}

/**
 * Strictly validates an external HTTP(S) URL for a pre-installed .qcow2 or .qcow2.gz disk image,
 * blocking SSRF targets (localhost, loopback, private RFC1918/link-local ranges, internal hosts).
 */
export function validatePreinstalledDiskUrl(rawUrl: string): {
  valid: boolean;
  url: string;
  isGzip: boolean;
  error?: string;
} {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { valid: false, url: '', isGzip: false, error: 'Havola kiritilmagan.' };
  }
  if (trimmed.length > 2048 || /[\s"'`\\<>]/.test(trimmed)) {
    return { valid: false, url: '', isGzip: false, error: 'Havolada ruxsat etilmagan belgilar bor.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, url: '', isGzip: false, error: 'URL manzili noto‘g‘ri formatda.' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      valid: false,
      url: '',
      isGzip: false,
      error: 'Faqat http:// yoki https:// havolalar qo‘llab-quvvatlanadi.',
    };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^fc|^fd|^fe80:|^::ffff:/i.test(host)
  ) {
    return {
      valid: false,
      url: '',
      isGzip: false,
      error: 'Ichki yoki lokal tarmoq manzillariga ruxsat yo‘q.',
    };
  }

  const pathnameLower = parsed.pathname.toLowerCase();
  const isGzip = pathnameLower.endsWith('.gz');
  return { valid: true, url: parsed.toString(), isGzip };
}

/**
 * Returns true when container RAM is tight (< 2560 MiB) and persistent storage-backed RAM
 * should be used so Linux can page cold guest RAM cleanly without OOM-killing QEMU.
 */
export function shouldUseDiskBackedRam(availableRamMb: number): boolean {
  return Number.isFinite(availableRamMb) && availableRamMb > 0 && availableRamMb < 2560;
}

/**
 * Checks whether free disk space is sufficient to finish downloading an ISO while
 * keeping a safety reserve for the virtual disk and temporary files.
 */
export function checkDiskSpaceForIso(
  freeBytes: number,
  existingPartBytes: number,
  expectedBytes: number,
  reserveBytes = 512 * 1024 * 1024,
): { ok: boolean; neededBytes: number; freeBytes: number; shortfallBytes: number } {
  const safeFree = Math.max(0, Math.floor(Number.isFinite(freeBytes) ? freeBytes : 0));
  const safePart = Math.max(0, Math.floor(Number.isFinite(existingPartBytes) ? existingPartBytes : 0));
  const rawExpected = Number.isFinite(expectedBytes) && expectedBytes > 0 ? expectedBytes : 1024 * 1024 * 1024;
  const safeExpected = Math.max(0, Math.floor(rawExpected));
  const safeReserve = Math.max(0, Math.floor(Number.isFinite(reserveBytes) ? reserveBytes : 0));
  const remainingBytes = Math.max(0, safeExpected - safePart);
  const neededBytes = remainingBytes + safeReserve;
  const shortfallBytes = Math.max(0, neededBytes - safeFree);
  return {
    ok: shortfallBytes === 0,
    neededBytes,
    freeBytes: safeFree,
    shortfallBytes,
  };
}

/**
 * Converts a raw curl / download error string from the .part.err file into a concise Uzbek message.
 */
export function parseIsoDownloadError(rawError?: string | null, osName = 'Xubuntu 24.04 LTS'): string {
  const text = String(rawError || '').trim();
  if (!text) {
    return `${osName} ISO yuklab olish to‘xtab qoldi. Qayta boshlash tugmasini bosing.`;
  }
  const lower = text.toLowerCase();
  if (lower.includes('no space left') || lower.includes('enospc') || lower.includes('exit=23')) {
    return `${osName} ISO uchun diskda bo‘sh joy yetarli emas. Keraksiz fayllarni tozalang yoki disk hajmini oshiring.`;
  }
  if (lower.includes('404')) {
    if (lower.includes('untagged-') || lower.includes('draft')) {
      return `${osName} ISO fayli serverda topilmadi (HTTP 404). GitHub draft (untagged) relizini Publish qiling va ommaviy havoladan foydalaning.`;
    }
    return `${osName} ISO fayli serverda topilmadi (HTTP 404). Havolani tekshiring.`;
  }
  if (lower.includes('403') || lower.includes('401')) {
    return `${osName} ISO yuklab olishga server ruxsat bermadi (HTTP 403/401).`;
  }
  if (lower.includes('exit=6') || lower.includes('could not resolve host')) {
    return `${osName} ISO serveriga ulanib bo‘lmadi (DNS xatoligi). Internet aloqasini tekshiring.`;
  }
  if (lower.includes('exit=7') || lower.includes('failed to connect')) {
    return `${osName} ISO serveriga ulanish rad etildi yoki vaqt tugadi.`;
  }
  const cleanLine = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .pop() || text;
  return `${osName} ISO yuklab olish xatoligi: ${cleanLine.slice(0, 180)}`;
}

/**
 * Builds a resilient shell download loop that auto-resumes dropped connections with curl -C -
 * while recording fatal HTTP / disk-full / network errors to ${partPath}.err instead of
 * spinning forever, and only moves .part -> final ISO once the file meets minValidBytes.
 */
export function buildResumableIsoDownloadScript(
  partPath: string,
  finalPath: string,
  url: string,
  minValidBytes = WIN8_ISO_MIN_VALID_BYTES,
  errPath?: string,
): string {
  const esc = (s: string) => s.replace(/'/g, `'\\''`);
  const p = esc(partPath);
  const f = esc(finalPath);
  const u = esc(url);
  const e = esc(errPath || `${partPath}.err`);
  const totalFile = esc(`${finalPath}.total`);
  return [
    `PART='${p}'`,
    `FINAL='${f}'`,
    `URL='${u}'`,
    `ERR_FILE='${e}'`,
    `TOTAL_FILE='${totalFile}'`,
    `MIN_BYTES=${Math.floor(minValidBytes)}`,
    'rm -f "$ERR_FILE"',
    'if ! command -v curl >/dev/null 2>&1; then',
    '  echo "curl topilmadi" > "$ERR_FILE"',
    '  exit 1',
    'fi',
    'EXPECTED=$(curl --proto =http,https --proto-redir =http,https -fsSLI -L --connect-timeout 15 "$URL" 2>/dev/null | awk \'tolower($1)=="content-length:" {val=$2} END {gsub(/\\r/,"",val); print val+0}\')',
    'if [ "${EXPECTED:-0}" -gt 0 ]; then echo "$EXPECTED" > "$TOTAL_FILE"; fi',
    'CONSEC_FATAL=0',
    'CONSEC_NET=0',
    'for attempt in $(seq 1 15); do',
    '  CURL_ERR=$(mktemp /tmp/iso-curl-err.XXXXXX 2>/dev/null || echo "/tmp/iso-curl-err.$$")',
    '  curl --proto =http,https --proto-redir =http,https -fSL -C - --retry 3 --retry-delay 2 --connect-timeout 25 --speed-time 45 --speed-limit 2048 -o "$PART" "$URL" 2>"$CURL_ERR"',
    '  RC=$?',
    '  LAST_ERR=$(tail -n 3 "$CURL_ERR" 2>/dev/null | tr "\\n" " " | cut -c1-220)',
    '  rm -f "$CURL_ERR"',
    '  SIZE=$(stat -c%s "$PART" 2>/dev/null || echo 0)',
    '  if [ "${EXPECTED:-0}" -gt 0 ]; then',
    '    if [ "$SIZE" -ge "$EXPECTED" ] && [ "$SIZE" -ge "$MIN_BYTES" ]; then',
    '      rm -f "$ERR_FILE"',
    '      mv -f "$PART" "$FINAL"',
    '      exit 0',
    '    fi',
    '  elif [ "$RC" -eq 0 ] && [ "$SIZE" -ge "$MIN_BYTES" ]; then',
    '    rm -f "$ERR_FILE"',
    '    mv -f "$PART" "$FINAL"',
    '    exit 0',
    '  fi',
    '  if [ "$RC" -eq 0 ]; then',
    '    echo "Yuklangan fayl kutilganidan kichik (${SIZE} / ${MIN_BYTES} bayt)" > "$ERR_FILE"',
    '    rm -f "$PART"',
    '    exit 1',
    '  fi',
    '  if echo "$LAST_ERR" | grep -q "416"; then',
    '    rm -f "$PART"',
    '    sleep 2',
    '    continue',
    '  fi',
    '  if [ "$RC" -eq 23 ] || echo "$LAST_ERR" | grep -qiE "no space left|permission denied|read-only file system"; then',
    '    echo "exit=${RC} ${LAST_ERR}" > "$ERR_FILE"',
    '    exit 1',
    '  fi',
    '  if [ "$RC" -eq 22 ] && echo "$LAST_ERR" | grep -qE "401|403|404|410"; then',
    '    CONSEC_FATAL=$((CONSEC_FATAL + 1))',
    '    echo "exit=${RC} ${LAST_ERR} (${URL})" > "$ERR_FILE"',
    '    if [ "$CONSEC_FATAL" -ge 2 ]; then exit 1; fi',
    '    sleep 3',
    '    continue',
    '  fi',
    '  CONSEC_NET=$((CONSEC_NET + 1))',
    '  if [ -n "$LAST_ERR" ]; then echo "exit=${RC} ${LAST_ERR}" > "$ERR_FILE"; fi',
    '  if [ "$CONSEC_NET" -ge 6 ] && [ "$SIZE" -le 0 ]; then exit 1; fi',
    '  sleep 4',
    'done',
    'if [ ! -s "$ERR_FILE" ]; then echo "Qayta urinishlar limiti tugadi" > "$ERR_FILE"; fi',
    'exit 1',
  ].join('\n');
}

/**
 * Builds a resilient shell download loop for a pre-installed .qcow2 (or .qcow2.gz) disk image.
 */
export function buildResumableDiskDownloadScript(
  partPath: string,
  finalPath: string,
  url: string,
  isGzip = false,
  minValidBytes = WIN8_DISK_MIN_VALID_BYTES,
): string {
  const esc = (s: string) => s.replace(/'/g, `'\\''`);
  const p = esc(partPath);
  const f = esc(finalPath);
  const u = esc(url);
  const totalFile = esc(`${finalPath}.total`);
  const unpackTmp = esc(`${finalPath}.unpack`);
  const doneUrlFile = esc(`${finalPath}.url`);
  const partUrlFile = esc(`${partPath}.url`);

  const finalizeLines = isGzip
    ? [
        `    if gzip -t "$PART" >/dev/null 2>&1; then`,
        `      rm -f '${unpackTmp}'`,
        `      if gzip -dc "$PART" > '${unpackTmp}' && qemu-img info '${unpackTmp}' >/dev/null 2>&1; then`,
        `        UNPACK_SIZE=$(stat -c%s '${unpackTmp}' 2>/dev/null || echo 0)`,
        `        if [ "$UNPACK_SIZE" -ge "$MIN_BYTES" ]; then`,
        `          mv -f '${unpackTmp}' "$FINAL"`,
        `          printf '%s\\n' "$URL" > '${doneUrlFile}'`,
        `          rm -f "$PART" '${totalFile}' '${partUrlFile}'`,
        `          exit 0`,
        `        fi`,
        `      fi`,
        `      rm -f '${unpackTmp}'`,
        `    fi`,
      ]
    : [
        `    if [ "$SIZE" -ge "$MIN_BYTES" ] && qemu-img info "$PART" >/dev/null 2>&1; then`,
        `      mv -f "$PART" "$FINAL"`,
        `      printf '%s\\n' "$URL" > '${doneUrlFile}'`,
        `      rm -f '${totalFile}' '${partUrlFile}'`,
        `      exit 0`,
        `    fi`,
      ];

  return [
    `PART='${p}'`,
    `FINAL='${f}'`,
    `URL='${u}'`,
    `TOTAL_FILE='${totalFile}'`,
    `MIN_BYTES=${Math.floor(minValidBytes)}`,
    'EXPECTED=$(curl --proto =http,https --proto-redir =http,https -fsSLI -L --connect-timeout 15 "$URL" 2>/dev/null | awk \'tolower($1)=="content-length:" {val=$2} END {gsub(/\\r/,"",val); print val+0}\')',
    'if [ "${EXPECTED:-0}" -gt 0 ]; then echo "$EXPECTED" > "$TOTAL_FILE"; fi',
    'for attempt in $(seq 1 80); do',
    '  curl --proto =http,https --proto-redir =http,https -fL -C - --retry 5 --retry-delay 2 --connect-timeout 30 --speed-time 60 --speed-limit 2048 -o "$PART" "$URL" || true',
    '  SIZE=$(stat -c%s "$PART" 2>/dev/null || echo 0)',
    '  if [ "${EXPECTED:-0}" -le 0 ] || [ "$SIZE" -ge "$EXPECTED" ]; then',
    ...finalizeLines,
    '  fi',
    '  sleep 4',
    'done',
    'exit 1',
  ].join('\n');
}

/**
 * Computes effective container total & available RAM in MiB by taking the minimum
 * of /proc/meminfo and Linux cgroup memory limits (Docker / Render / Railway).
 */
export function computeContainerRamMb(input: ContainerMemInputs): {
  totalRamMb: number;
  availableRamMb: number;
} {
  let totalMb = Math.max(0, Math.round(input.procTotalMb || 0));
  let availMb = Math.max(0, Math.round(input.procAvailableMb || 0));

  const limitBytes = input.cgroupLimitBytes;
  if (
    typeof limitBytes === 'number' &&
    Number.isFinite(limitBytes) &&
    limitBytes > 64 * 1024 * 1024 &&
    limitBytes < UNLIMITED_CGROUP_BYTES
  ) {
    const cgTotalMb = Math.round(limitBytes / (1024 * 1024));
    totalMb = totalMb > 0 ? Math.min(totalMb, cgTotalMb) : cgTotalMb;

    const usageBytes = input.cgroupUsageBytes;
    if (typeof usageBytes === 'number' && Number.isFinite(usageBytes) && usageBytes >= 0) {
      const cgAvailMb = Math.max(0, Math.round((limitBytes - usageBytes) / (1024 * 1024)));
      availMb = availMb > 0 ? Math.min(availMb, cgAvailMb) : cgAvailMb;
    } else {
      availMb = availMb > 0 ? Math.min(availMb, cgTotalMb) : cgTotalMb;
    }
  }

  return { totalRamMb: totalMb, availableRamMb: availMb };
}

/**
 * Picks a safe anonymous guest RAM size in MiB when running without disk-backed memory.
 */
export function computeSafeGuestRamMb(availableRamMb: number, maxGuestMb = 2048): number {
  if (!Number.isFinite(availableRamMb) || availableRamMb <= 0) {
    return Math.min(1024, maxGuestMb);
  }
  const hostReserveMb = availableRamMb >= 2560 ? 512 : availableRamMb >= 1600 ? 384 : 256;
  const candidate = Math.floor((availableRamMb - hostReserveMb) / 64) * 64;
  return Math.max(256, Math.min(maxGuestMb, candidate));
}

/**
 * Builds ordered QEMU launch profiles tuned for Xubuntu 24.04 LTS (64-bit)
 * under QEMU TCG, using persistent storage-backed RAM (60% of persistent storage by default).
 */
export function buildQemuLaunchProfiles(opts: QemuLaunchOptions): QemuLaunchProfile[] {
  const ramBackingPath = opts.ramBackingPath || WIN8_RAM_BACKING_PATH;
  const useDiskBacked = opts.disableDiskBackedRam
    ? false
    : Boolean(opts.forceDiskBackedRam) || shouldUseDiskBackedRam(opts.availableRamMb);
  const hasIso = Boolean(opts.isoPath && opts.isoPath.trim());
  const preferIde = opts.diskBus === 'ide';
  const vmTitle = (opts.osName || 'Xubuntu').trim();

  const configuredRam =
    typeof opts.allocatedRamMb === 'number' && Number.isFinite(opts.allocatedRamMb) && opts.allocatedRamMb >= 256
      ? Math.floor(opts.allocatedRamMb / 64) * 64
      : null;

  const isVeryTightHost =
    Number.isFinite(opts.availableRamMb) && opts.availableRamMb > 0 && opts.availableRamMb <= 512;
  const explicitMaxGuestCap =
    typeof opts.maxGuestRamMb === 'number' && Number.isFinite(opts.maxGuestRamMb) && opts.maxGuestRamMb >= 64
      ? Math.floor(opts.maxGuestRamMb)
      : null;
  const maxGuestCap = explicitMaxGuestCap ?? 2048;

  const rawPrimaryRam = configuredRam
    ? configuredRam
    : useDiskBacked
      ? 1024
      : isVeryTightHost && opts.disableDiskBackedRam
        ? 192
        : computeSafeGuestRamMb(opts.availableRamMb, maxGuestCap);
  const primaryRam = explicitMaxGuestCap !== null ? Math.min(rawPrimaryRam, explicitMaxGuestCap) : rawPrimaryRam;
  const fallbackRam = configuredRam
    ? Math.max(256, Math.floor((configuredRam * 0.75) / 64) * 64)
    : useDiskBacked
      ? primaryRam
      : maxGuestCap <= 128
        ? Math.max(64, Math.min(primaryRam, 96))
        : isVeryTightHost && opts.disableDiskBackedRam
          ? 128
          : Math.max(256, Math.min(1536, Math.floor((primaryRam * 0.8) / 64) * 64));
  const minimalRam =
    maxGuestCap <= 128
      ? 64
      : isVeryTightHost && opts.disableDiskBackedRam
        ? 128
        : Math.max(256, Math.min(512, computeSafeGuestRamMb(opts.availableRamMb, 512)));

  // Single vCPU and smaller TCG JIT cache on tight containers avoids OOM (SIGKILL) on 512 MB hosts
  const smp = shouldUseDiskBackedRam(opts.availableRamMb)
    ? 1
    : Math.max(1, Math.min(2, Math.floor(opts.cpuCount ?? 2)));
  const tcgAccel = isVeryTightHost
    ? 'tcg,tb-size=32'
    : shouldUseDiskBackedRam(opts.availableRamMb)
      ? 'tcg,tb-size=48'
      : 'tcg,thread=multi,tb-size=128';

  const cdBootIndex = opts.bootFlag === 'once=d' ? 1 : 2;
  const hdBootIndex = hasIso && opts.bootFlag === 'once=d' ? 2 : 1;

  const buildMemoryArgs = (ramMb: number, diskBacked: boolean): string[] =>
    diskBacked
      ? [
          '-m',
          String(ramMb),
          '-object',
          `memory-backend-file,id=ram0,size=${ramMb}M,mem-path=${ramBackingPath},share=on,discard-data=on`,
          '-machine',
          'pc,memory-backend=ram0',
        ]
      : ['-m', String(ramMb)];

  const floppyArgs =
    opts.floppyPath && opts.floppyPath.trim()
      ? ['-drive', `file=${opts.floppyPath.trim()},if=floppy,format=raw,readonly=on`]
      : [];

  const qmpArgs =
    opts.qmpSocketPath && opts.qmpSocketPath.trim()
      ? ['-qmp', `unix:${opts.qmpSocketPath.trim()},server=on,wait=off`]
      : [];

  const ahciStorageArgs = [
    '-name',
    vmTitle,
    '-rtc',
    'base=utc',
    ...qmpArgs,
    '-device',
    'ahci,id=ahci',
    '-drive',
    `id=disk0,file=${opts.diskPath},if=none,format=qcow2,cache=writeback,aio=threads`,
    '-device',
    `ide-hd,drive=disk0,bus=ahci.0,bootindex=${hdBootIndex}`,
    ...(hasIso
      ? [
          '-drive',
          `id=cd0,file=${opts.isoPath},if=none,media=cdrom,readonly=on,aio=threads`,
          '-device',
          `ide-cd,drive=cd0,bus=ahci.1,bootindex=${cdBootIndex}`,
        ]
      : []),
    ...floppyArgs,
    '-usb',
    '-device',
    'usb-tablet',
    '-vga',
    'std',
  ];

  const legacyIdeStorageArgs = [
    '-name',
    vmTitle,
    '-rtc',
    'base=utc',
    ...qmpArgs,
    ...(hasIso ? ['-cdrom', String(opts.isoPath)] : []),
    '-drive',
    `file=${opts.diskPath},format=qcow2,if=ide,cache=writeback,aio=threads`,
    ...floppyArgs,
    '-boot',
    hasIso ? opts.bootFlag : 'order=c',
    '-usb',
    '-device',
    'usb-tablet',
    '-vga',
    'std',
  ];

  const primaryStorageArgs = preferIde ? legacyIdeStorageArgs : ahciStorageArgs;

  const gtkEnv: Record<string, string> = {
    GDK_BACKEND: 'x11',
    NO_AT_BRIDGE: '1',
    LIBGL_ALWAYS_SOFTWARE: '1',
    XDG_RUNTIME_DIR: '/tmp/runtime-root',
  };

  const sdlEnv: Record<string, string> = {
    SDL_VIDEODRIVER: 'x11',
    SDL_AUDIODRIVER: 'dummy',
    LIBGL_ALWAYS_SOFTWARE: '1',
    XDG_RUNTIME_DIR: '/tmp/runtime-root',
  };

  return [
    {
      label: preferIde ? 'gtk-ide-primary' : 'gtk-ahci-primary',
      displayBackend: 'gtk',
      ramMb: primaryRam,
      diskBackedRam: useDiskBacked,
      extraEnv: gtkEnv,
      args: [
        ...primaryStorageArgs,
        ...buildMemoryArgs(primaryRam, useDiskBacked),
        '-smp',
        String(smp),
        '-accel',
        tcgAccel,
        '-cpu',
        'Westmere',
        '-display',
        'gtk,gl=off,show-menubar=off,zoom-to-fit=on',
        '-netdev',
        'user,id=net0',
        '-device',
        'e1000,netdev=net0',
      ],
    },
    {
      label: preferIde ? 'sdl-ide-fallback' : 'sdl-ahci-fallback',
      displayBackend: 'sdl',
      ramMb: fallbackRam,
      diskBackedRam: useDiskBacked,
      extraEnv: sdlEnv,
      args: [
        ...primaryStorageArgs,
        ...buildMemoryArgs(fallbackRam, useDiskBacked),
        '-smp',
        String(smp),
        '-accel',
        tcgAccel,
        '-cpu',
        'Westmere',
        '-display',
        'sdl,gl=off',
        '-netdev',
        'user,id=net0',
        '-device',
        'e1000,netdev=net0',
      ],
    },
    {
      label: 'gtk-minimal-safe',
      displayBackend: 'gtk',
      ramMb: minimalRam,
      diskBackedRam: false,
      extraEnv: gtkEnv,
      args: [
        ...legacyIdeStorageArgs,
        '-m',
        String(minimalRam),
        '-smp',
        '1',
        '-accel',
        'tcg,tb-size=64',
        '-cpu',
        'core2duo',
        '-display',
        'gtk,gl=off,show-menubar=off,zoom-to-fit=on',
        '-netdev',
        'user,id=net0',
        '-device',
        'e1000,netdev=net0',
      ],
    },
  ];
}

/**
 * Extracts the most relevant QEMU fatal error line from stderr, ignoring benign GTK/GLib/DBus warnings.
 */
export function extractQemuErrorDetail(stderr: string, exitCode: number | null): string {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const nonNoise = lines.filter(
    (line) =>
      !/Gtk-WARNING|GLib-|dbind-WARNING|AT-SPI|dconf-WARNING|libGL error|MESA-LOADER|Failed to load module/i.test(
        line,
      ),
  );

  const qemuFatal = nonNoise.find(
    (line) =>
      /^qemu-system-x86_64:\s/i.test(line) ||
      /cannot set up guest memory|could not open|failed to get.*lock|display .* is not available|invalid option|cannot allocate/i.test(
        line,
      ),
  );
  if (qemuFatal) {
    return qemuFatal.slice(0, 220);
  }

  if (nonNoise.length > 0) {
    return nonNoise[nonNoise.length - 1].slice(0, 220);
  }

  return `kod: ${exitCode ?? 'noma’lum'}`;
}

export function computeIsoDownloadPercent(
  downloadedBytes: number,
  totalBytes: number,
  isComplete = false,
): number {
  if (isComplete) return 100;
  const safeDone = Math.max(0, Math.floor(downloadedBytes || 0));
  if (safeDone <= 0) return 0;
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  const safeTotal = Math.max(1, Math.floor(totalBytes));
  return Math.min(99, Math.max(1, Math.round((safeDone / safeTotal) * 100)));
}

export function formatDownloadSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  if (bytesPerSec >= 1024) {
    return `${Math.round(bytesPerSec / 1024)} KB/s`;
  }
  return `${Math.round(bytesPerSec)} B/s`;
}

export function formatIsoDownloadStageText(
  partBytes: number,
  osIdOrTotalBytes: LinuxVmOsId | number = DEFAULT_LINUX_OS_ID,
  totalBytesOverride?: number,
): string {
  const preset =
    typeof osIdOrTotalBytes === 'string'
      ? getLinuxOsPreset(osIdOrTotalBytes)
      : getLinuxOsPreset(DEFAULT_LINUX_OS_ID);
  const resolvedTotal =
    typeof totalBytesOverride === 'number' && totalBytesOverride > 0
      ? totalBytesOverride
      : typeof osIdOrTotalBytes === 'number' && osIdOrTotalBytes > 0
        ? osIdOrTotalBytes
        : preset.expectedBytes;
  const safePart = Math.max(0, Math.floor(partBytes || 0));
  const hasKnownTotal = Number.isFinite(resolvedTotal) && resolvedTotal > 0;
  const totalLabel =
    hasKnownTotal
      ? typeof totalBytesOverride === 'number' && totalBytesOverride > 0
        ? formatBytesCompact(resolvedTotal)
        : typeof osIdOrTotalBytes === 'number' && osIdOrTotalBytes > 0
          ? formatBytesCompact(resolvedTotal)
          : preset.sizeLabel
      : 'noma’lum';
  if (!hasKnownTotal) {
    if (safePart <= 0) {
      return `${preset.name} ISO fayli ulanmoqda...`;
    }
    return `${preset.name} ISO yuklanmoqda: ${formatBytesCompact(safePart)}`;
  }
  if (safePart <= 0) {
    return `${preset.name} ISO fayli yuklab olinmoqda: 0 B / ${totalLabel} (0%)`;
  }
  const pct = computeIsoDownloadPercent(safePart, resolvedTotal, false);
  return `${preset.name} ISO yuklanmoqda: ${formatBytesCompact(safePart)} / ${totalLabel} (${pct}%)`;
}

export function formatDiskDownloadStageText(partBytes: number, totalBytes = 0): string {
  const safePart = Math.max(0, Math.floor(partBytes || 0));
  const safeTotal = Math.max(safePart + 1, Math.floor(totalBytes || LINUX_OS_PRESETS.kali.expectedBytes));
  const pct = Math.min(99, Math.max(1, Math.round((safePart / safeTotal) * 100)));
  if (safePart <= 0) {
    return 'Tayyor Xubuntu diski yuklab olinmoqda (0%)...';
  }
  return `Tayyor Xubuntu diski yuklanmoqda: ${formatBytesCompact(safePart)} / ${formatBytesCompact(safeTotal)} (${pct}%)`;
}

/**
 * Extracts an integer 0..100 progress percentage from a localized stage string like "... (42%)".
 */
export function extractStagePercent(stageText?: string | null): number | null {
  if (!stageText) return null;
  const match = stageText.match(/\((\d{1,3})%\)/);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}
