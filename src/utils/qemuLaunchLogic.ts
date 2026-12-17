import { formatBytesCompact } from './kaliOffloadLogic.ts';

export const WIN8_ISO_EXPECTED_BYTES = 3339649024; // 3.11 GiB exact Win8.1_English_x32.iso
export const WIN8_ISO_MIN_VALID_BYTES = 3300000000; // Accepts complete 3.11 GiB x86 or 4.02 GiB x64 ISO; rejects truncated ISOs
export const WIN8_DISK_MIN_VALID_BYTES = 64 * 1024 * 1024; // Valid pre-installed Windows qcow2 is always >= 64 MiB
export const WIN8_RAM_BACKING_PATH = '/root/VM/qemu-ram.bin';

export interface ContainerMemInputs {
  procTotalMb: number;
  procAvailableMb: number;
  cgroupLimitBytes?: number | null;
  cgroupUsageBytes?: number | null;
}

export interface QemuLaunchOptions {
  isoPath: string | null;
  diskPath: string;
  bootFlag: 'once=d' | 'order=cd';
  availableRamMb: number;
  cpuCount?: number;
  ramBackingPath?: string;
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
const X64_ISO_SIZE_THRESHOLD_BYTES = 4_000_000_000;

/**
 * Validates that windows8.iso is complete and not truncated.
 * Truncated Windows 8.1 ISOs boot WinPE (boot.wim) cleanly but fail at "Setup is starting"
 * with error 0xE0000100 when reading sources\install.wim.
 */
export function isWin8IsoComplete(sizeBytes: number): boolean {
  return Number.isFinite(sizeBytes) && sizeBytes >= WIN8_ISO_MIN_VALID_BYTES;
}

/**
 * Validates that a pre-installed Windows 8.1 qcow2 disk image is large enough to contain an OS.
 */
export function isPreinstalledDiskReady(sizeBytes: number): boolean {
  return Number.isFinite(sizeBytes) && sizeBytes >= WIN8_DISK_MIN_VALID_BYTES;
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
    return { valid: false, url: '', isGzip: false, error: 'Faqat http:// yoki https:// havolalar qo‘llab-quvvatlanadi.' };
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
    return { valid: false, url: '', isGzip: false, error: 'Ichki yoki lokal tarmoq manzillariga ruxsat yo‘q.' };
  }

  const pathnameLower = parsed.pathname.toLowerCase();
  const isGzip = pathnameLower.endsWith('.gz');
  return { valid: true, url: parsed.toString(), isGzip };
}

/**
 * Returns true when container RAM is too tight for pure anonymous RAM allocation (< 2560 MiB),
 * e.g. Railway 723 MB RAM containers where 512 MB guest RAM causes Windows Setup 0xE0000100.
 * Using file-backed shared memory lets Linux reclaim cold guest pages to disk instead of OOM-killing QEMU.
 */
export function shouldUseDiskBackedRam(availableRamMb: number): boolean {
  return Number.isFinite(availableRamMb) && availableRamMb > 0 && availableRamMb < 2560;
}

/**
 * Builds a resilient shell download loop that auto-resumes dropped connections with curl -C -
 * and only moves .part -> final ISO once the file meets WIN8_ISO_MIN_VALID_BYTES.
 */
export function buildResumableIsoDownloadScript(
  partPath: string,
  finalPath: string,
  url: string,
  minValidBytes = WIN8_ISO_MIN_VALID_BYTES,
): string {
  const esc = (s: string) => s.replace(/'/g, `'\\''`);
  const p = esc(partPath);
  const f = esc(finalPath);
  const u = esc(url);
  return [
    `PART='${p}'`,
    `FINAL='${f}'`,
    `URL='${u}'`,
    `MIN_BYTES=${Math.floor(minValidBytes)}`,
    'for attempt in $(seq 1 80); do',
    '  curl --proto =http,https --proto-redir =http,https -fL -C - --retry 5 --retry-delay 2 --connect-timeout 30 --speed-time 60 --speed-limit 2048 -o "$PART" "$URL" || true',
    '  SIZE=$(stat -c%s "$PART" 2>/dev/null || echo 0)',
    '  if [ "$SIZE" -ge "$MIN_BYTES" ]; then',
    '    mv -f "$PART" "$FINAL"',
    '    exit 0',
    '  fi',
    '  sleep 4',
    'done',
    'exit 1',
  ].join('\n');
}

/**
 * Builds a resilient shell download loop for a pre-installed Windows 8.1 .qcow2 (or .qcow2.gz) disk image.
 * Records HTTP Content-Length into a .total sidecar for live UI progress, supports curl -C - resume,
 * optionally decompresses .gz to save disk space, verifies qcow2 structure via qemu-img info,
 * and atomically swaps into the final disk path.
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
 * of /proc/meminfo and Linux cgroup memory limits (Docker / Railway / Kubernetes).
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
    return Math.min(1536, maxGuestMb);
  }
  const hostReserveMb = availableRamMb >= 2560 ? 512 : availableRamMb >= 1600 ? 384 : 320;
  const candidate = Math.floor((availableRamMb - hostReserveMb) / 64) * 64;
  return Math.max(512, Math.min(maxGuestMb, candidate));
}

/**
 * Builds ordered QEMU launch profiles tuned for Windows 8.1 under QEMU TCG:
 * - Supports both Pre-installed Disk Mode (isoPath = null, boots straight from win8-disk.qcow2)
 *   and ISO Install Mode (isoPath = windows8.iso).
 * - Intel Westmere CPU (fixes Windows 8.1 32-bit black-screen hangs seen on generic qemu64 while keeping full x64 support)
 * - AHCI/SATA (or IDE when WIN8_DISK_BUS=ide) with aio=threads
 * - On low-RAM containers (e.g. Railway 723 MB RAM): 1024M disk-backed RAM with discard-data=on
 *   and single-vCPU TCG (tb-size=96) to eliminate MTTCG boot deadlocks and cgroup thrashing.
 */
export function buildQemuLaunchProfiles(opts: QemuLaunchOptions): QemuLaunchProfile[] {
  const ramBackingPath = opts.ramBackingPath || WIN8_RAM_BACKING_PATH;
  const useDiskBacked = shouldUseDiskBackedRam(opts.availableRamMb);
  const isX64Iso = (opts.isoSizeBytes ?? 0) >= X64_ISO_SIZE_THRESHOLD_BYTES;
  const hasIso = Boolean(opts.isoPath && opts.isoPath.trim());
  const preferIde = opts.diskBus === 'ide';

  const primaryRam = useDiskBacked
    ? isX64Iso
      ? 1536
      : 1024
    : computeSafeGuestRamMb(opts.availableRamMb, 2048);
  const fallbackRam = useDiskBacked
    ? primaryRam
    : Math.max(1024, Math.min(1536, Math.floor((primaryRam * 0.8) / 64) * 64));
  const minimalRam = useDiskBacked ? 1024 : Math.max(512, Math.min(1024, primaryRam));

  // Single vCPU on tight TCG containers avoids Windows 8.1 32-bit MTTCG boot deadlocks and saves ~100 MB host RAM
  const smp = useDiskBacked ? 1 : Math.max(1, Math.min(2, Math.floor(opts.cpuCount ?? 2)));
  const tcgAccel = useDiskBacked ? 'tcg,tb-size=96' : 'tcg,thread=multi,tb-size=128';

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

  const ahciStorageArgs = [
    '-name',
    'Windows 8',
    '-rtc',
    'base=localtime',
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
    'Windows 8',
    '-rtc',
    'base=localtime',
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
        '-nic',
        'none',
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

export function formatIsoDownloadStageText(
  partBytes: number,
  totalBytes = WIN8_ISO_EXPECTED_BYTES,
): string {
  const safePart = Math.max(0, Math.floor(partBytes || 0));
  const totalLabel = totalBytes >= X64_ISO_SIZE_THRESHOLD_BYTES ? '4.02 GB' : '3.11 GB';
  if (safePart <= 0) {
    return `Windows 8.1 ISO fayli yuklab olinmoqda (${totalLabel})...`;
  }
  const pct = Math.min(99, Math.max(1, Math.round((safePart / totalBytes) * 100)));
  return `Windows 8.1 ISO yuklanmoqda: ${formatBytesCompact(safePart)} / ${totalLabel} (${pct}%)`;
}

export function formatDiskDownloadStageText(partBytes: number, totalBytes = 0): string {
  const safePart = Math.max(0, Math.floor(partBytes || 0));
  const safeTotal = Math.max(safePart + 1, Math.floor(totalBytes || WIN8_ISO_EXPECTED_BYTES));
  const pct = Math.min(99, Math.max(1, Math.round((safePart / safeTotal) * 100)));
  if (safePart <= 0) {
    return 'Tayyor Windows 8.1 diski yuklab olinmoqda (0%)...';
  }
  return `Tayyor Windows 8.1 diski yuklanmoqda: ${formatBytesCompact(safePart)} / ${formatBytesCompact(safeTotal)} (${pct}%)`;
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

