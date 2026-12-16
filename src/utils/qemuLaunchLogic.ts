import { formatBytesCompact } from './kaliOffloadLogic.ts';

export const WIN8_ISO_EXPECTED_BYTES = 4320526336; // 4.02 GiB exact Win8.1_English_x64.iso
export const WIN8_ISO_MIN_VALID_BYTES = 4300000000; // Reject truncated ISOs that trigger Setup 0xE0000100

export interface ContainerMemInputs {
  procTotalMb: number;
  procAvailableMb: number;
  cgroupLimitBytes?: number | null;
  cgroupUsageBytes?: number | null;
}

export interface QemuLaunchOptions {
  isoPath: string;
  diskPath: string;
  bootFlag: 'once=d' | 'order=cd';
  availableRamMb: number;
  cpuCount?: number;
}

export interface QemuLaunchProfile {
  label: string;
  displayBackend: 'gtk' | 'sdl';
  ramMb: number;
  args: string[];
  extraEnv: Record<string, string>;
}

const UNLIMITED_CGROUP_BYTES = 1024 * 1024 * 1024 * 1024; // 1 TiB threshold

/**
 * Validates that windows8.iso is complete and not truncated.
 * Truncated Windows 8.1 x64 ISOs boot WinPE (boot.wim) cleanly but fail at "Setup is starting"
 * with error 0xE0000100 when reading sources\install.wim.
 */
export function isWin8IsoComplete(sizeBytes: number): boolean {
  return Number.isFinite(sizeBytes) && sizeBytes >= WIN8_ISO_MIN_VALID_BYTES;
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
    'for attempt in $(seq 1 20); do',
    '  curl -fL -C - --retry 5 --retry-delay 2 --connect-timeout 25 --speed-time 45 --speed-limit 10240 -o "$PART" "$URL" || true',
    '  SIZE=$(stat -c%s "$PART" 2>/dev/null || echo 0)',
    '  if [ "$SIZE" -ge "$MIN_BYTES" ]; then',
    '    mv -f "$PART" "$FINAL"',
    '    exit 0',
    '  fi',
    '  sleep 3',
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
 * Picks a safe guest RAM size in MiB that satisfies Windows 8.1 x64 Setup (1536–2048 MiB preferred)
 * without starving the container host (Node/Xvfb/FFmpeg) or hitting OOM.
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
 * Builds ordered QEMU launch profiles using AHCI/SATA (prevents Windows 8.1 Setup 0xE0000100
 * caused by legacy IDE/ATAPI timeouts under TCG) with automatic SDL and minimal safe fallbacks.
 */
export function buildQemuLaunchProfiles(opts: QemuLaunchOptions): QemuLaunchProfile[] {
  const primaryRam = computeSafeGuestRamMb(opts.availableRamMb, 2048);
  const fallbackRam = Math.max(1024, Math.min(1536, Math.floor((primaryRam * 0.8) / 64) * 64));
  const minimalRam = Math.max(512, Math.min(1024, primaryRam));
  const smp = Math.max(1, Math.min(2, Math.floor(opts.cpuCount ?? 2)));

  const cdBootIndex = opts.bootFlag === 'once=d' ? 1 : 2;
  const hdBootIndex = opts.bootFlag === 'once=d' ? 2 : 1;

  const ahciStorageArgs = [
    '-name',
    'Windows 8 x64',
    '-rtc',
    'base=localtime',
    '-device',
    'ahci,id=ahci',
    '-drive',
    `id=disk0,file=${opts.diskPath},if=none,format=qcow2,cache=writeback`,
    '-device',
    `ide-hd,drive=disk0,bus=ahci.0,bootindex=${hdBootIndex}`,
    '-drive',
    `id=cd0,file=${opts.isoPath},if=none,media=cdrom,readonly=on`,
    '-device',
    `ide-cd,drive=cd0,bus=ahci.1,bootindex=${cdBootIndex}`,
    '-usb',
    '-device',
    'usb-tablet',
    '-vga',
    'std',
    '-full-screen',
  ];

  const legacyIdeStorageArgs = [
    '-name',
    'Windows 8 x64',
    '-rtc',
    'base=localtime',
    '-cdrom',
    opts.isoPath,
    '-drive',
    `file=${opts.diskPath},format=qcow2,if=ide,cache=writeback`,
    '-boot',
    opts.bootFlag,
    '-usb',
    '-device',
    'usb-tablet',
    '-vga',
    'std',
    '-full-screen',
  ];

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
      label: 'gtk-ahci-primary',
      displayBackend: 'gtk',
      ramMb: primaryRam,
      extraEnv: gtkEnv,
      args: [
        ...ahciStorageArgs,
        '-m',
        String(primaryRam),
        '-smp',
        String(smp),
        '-accel',
        'tcg,thread=multi',
        '-cpu',
        'qemu64,+cx16,+lahf_lm,+popcnt,+sse4.1,+sse4.2',
        '-display',
        'gtk,gl=off,show-menubar=off,zoom-to-fit=on',
        '-netdev',
        'user,id=net0',
        '-device',
        'e1000,netdev=net0',
      ],
    },
    {
      label: 'sdl-ahci-fallback',
      displayBackend: 'sdl',
      ramMb: fallbackRam,
      extraEnv: sdlEnv,
      args: [
        ...ahciStorageArgs,
        '-m',
        String(fallbackRam),
        '-smp',
        String(smp),
        '-accel',
        'tcg,thread=multi',
        '-cpu',
        'qemu64,+cx16,+lahf_lm',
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
      extraEnv: gtkEnv,
      args: [
        ...legacyIdeStorageArgs,
        '-m',
        String(minimalRam),
        '-smp',
        '1',
        '-accel',
        'tcg',
        '-cpu',
        'qemu64,+cx16,+lahf_lm',
        '-display',
        'gtk,gl=off',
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
  if (safePart <= 0) {
    return 'Windows 8.1 x64 ISO fayli yuklab olinmoqda (4.02 GB)...';
  }
  const pct = Math.min(99, Math.max(1, Math.round((safePart / totalBytes) * 100)));
  return `Windows 8.1 x64 ISO yuklanmoqda: ${formatBytesCompact(safePart)} / 4.02 GB (${pct}%)`;
}
