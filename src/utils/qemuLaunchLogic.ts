import { formatBytesCompact } from './kaliOffloadLogic.ts';

export const WIN8_ISO_EXPECTED_BYTES = 4320526336; // 4.02 GiB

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
 * Picks a safe guest RAM size in MiB that never starves the container host (Node/Xvfb/FFmpeg)
 * and prevents QEMU exit code 1 ("Cannot allocate memory").
 */
export function computeSafeGuestRamMb(availableRamMb: number, maxGuestMb = 2048): number {
  if (!Number.isFinite(availableRamMb) || availableRamMb <= 0) {
    return Math.min(1024, maxGuestMb);
  }
  const hostReserveMb = availableRamMb >= 2560 ? 640 : availableRamMb >= 1400 ? 448 : 320;
  const candidate = Math.floor((availableRamMb - hostReserveMb) / 64) * 64;
  return Math.max(512, Math.min(maxGuestMb, candidate));
}

/**
 * Builds ordered QEMU launch profiles (primary + automatic fallbacks) so transient GTK,
 * RAM, CPU-feature, or slirp network issues cannot leave the VM stuck at exit code 1.
 */
export function buildQemuLaunchProfiles(opts: QemuLaunchOptions): QemuLaunchProfile[] {
  const primaryRam = computeSafeGuestRamMb(opts.availableRamMb, 2048);
  const fallbackRam = Math.max(512, Math.min(1024, Math.floor(primaryRam * 0.75 / 64) * 64));
  const minimalRam = Math.max(512, Math.min(768, fallbackRam));
  const smp = Math.max(1, Math.min(2, Math.floor(opts.cpuCount ?? 2)));

  const baseDriveArgs = [
    '-name',
    'Windows 8 x64',
    '-cdrom',
    opts.isoPath,
    '-drive',
    `file=${opts.diskPath},format=qcow2,if=ide`,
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
      label: 'gtk-primary',
      displayBackend: 'gtk',
      ramMb: primaryRam,
      extraEnv: gtkEnv,
      args: [
        ...baseDriveArgs,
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
      label: 'sdl-fallback',
      displayBackend: 'sdl',
      ramMb: fallbackRam,
      extraEnv: sdlEnv,
      args: [
        ...baseDriveArgs,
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
        ...baseDriveArgs,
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
