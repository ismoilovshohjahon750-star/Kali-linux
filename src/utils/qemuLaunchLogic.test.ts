import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WIN8_ISO_EXPECTED_BYTES,
  WIN8_ISO_MIN_VALID_BYTES,
  WIN8_RAM_BACKING_PATH,
  buildQemuLaunchProfiles,
  buildResumableIsoDownloadScript,
  computeContainerRamMb,
  computeSafeGuestRamMb,
  extractQemuErrorDetail,
  formatIsoDownloadStageText,
  isWin8IsoComplete,
  shouldUseDiskBackedRam,
} from './qemuLaunchLogic.ts';

test('isWin8IsoComplete accepts complete 3.11 GiB x86 and 4.02 GiB x64 ISOs while rejecting truncated files', () => {
  assert.equal(isWin8IsoComplete(0), false);
  assert.equal(isWin8IsoComplete(800 * 1024 * 1024), false);
  assert.equal(isWin8IsoComplete(2 * 1024 * 1024 * 1024), false);
  assert.equal(isWin8IsoComplete(WIN8_ISO_MIN_VALID_BYTES - 1), false);
  assert.equal(isWin8IsoComplete(WIN8_ISO_MIN_VALID_BYTES), true);
  assert.equal(isWin8IsoComplete(WIN8_ISO_EXPECTED_BYTES), true); // 3.11 GiB x86
  assert.equal(isWin8IsoComplete(4320526336), true); // Existing 4.02 GiB x64 still valid
});

test('buildResumableIsoDownloadScript verifies minimum byte size before moving .part to final ISO', () => {
  const script = buildResumableIsoDownloadScript(
    '/root/Downloads/windows8.iso.part',
    '/root/Downloads/windows8.iso',
    'https://archive.org/download/win-8.1-english-x-32/Win8.1_English_x32.iso',
  );
  assert.match(script, /curl -fL -C -/);
  assert.match(script, /MIN_BYTES=3300000000/);
  assert.match(script, /mv -f "\$PART" "\$FINAL"/);
});

test('computeContainerRamMb respects container cgroup limits smaller than host /proc/meminfo', () => {
  const res = computeContainerRamMb({
    procTotalMb: 65536,
    procAvailableMb: 48000,
    cgroupLimitBytes: 723 * 1024 * 1024,
    cgroupUsageBytes: 123 * 1024 * 1024,
  });
  assert.equal(res.totalRamMb, 723);
  assert.equal(res.availableRamMb, 600);
});

test('computeContainerRamMb ignores unlimited cgroup sentinel values', () => {
  const res = computeContainerRamMb({
    procTotalMb: 4096,
    procAvailableMb: 3200,
    cgroupLimitBytes: 9223372036854771712,
    cgroupUsageBytes: 800 * 1024 * 1024,
  });
  assert.equal(res.totalRamMb, 4096);
  assert.equal(res.availableRamMb, 3200);
});

test('computeSafeGuestRamMb reserves host headroom and clamps safely', () => {
  assert.equal(computeSafeGuestRamMb(3300), 2048);
  assert.equal(computeSafeGuestRamMb(1920), 1536);
  assert.equal(computeSafeGuestRamMb(900), 576);
  assert.equal(computeSafeGuestRamMb(400), 512);
});

test('shouldUseDiskBackedRam activates on Railway 723MB containers and stays off on >= 2560MB hosts', () => {
  assert.equal(shouldUseDiskBackedRam(723), true);
  assert.equal(shouldUseDiskBackedRam(512), true);
  assert.equal(shouldUseDiskBackedRam(1536), true);
  assert.equal(shouldUseDiskBackedRam(2560), false);
  assert.equal(shouldUseDiskBackedRam(4096), false);
});

test('buildQemuLaunchProfiles uses Westmere CPU, 1024M disk-backed RAM + discard-data=on, and single-core TCG on Railway 723MB RAM', () => {
  const x86Profiles = buildQemuLaunchProfiles({
    isoPath: '/root/Downloads/windows8.iso',
    diskPath: '/root/VM/win8-disk.qcow2',
    bootFlag: 'once=d',
    availableRamMb: 723,
    cpuCount: 2,
    isoSizeBytes: WIN8_ISO_EXPECTED_BYTES,
  });
  assert.equal(x86Profiles.length, 3);
  assert.equal(x86Profiles[0].label, 'gtk-ahci-primary');
  assert.equal(x86Profiles[0].ramMb, 1024);
  assert.equal(x86Profiles[0].diskBackedRam, true);
  assert.ok(
    x86Profiles[0].args.includes(
      `memory-backend-file,id=ram0,size=1024M,mem-path=${WIN8_RAM_BACKING_PATH},share=on,discard-data=on`,
    ),
  );
  assert.ok(x86Profiles[0].args.includes('pc,memory-backend=ram0'));
  assert.ok(x86Profiles[0].args.includes('tcg,tb-size=96'));
  assert.ok(x86Profiles[0].args.includes('Westmere'));
  assert.ok(!x86Profiles[0].args.includes('-full-screen'));
  assert.equal(x86Profiles[0].args[x86Profiles[0].args.indexOf('-smp') + 1], '1');
  assert.equal(x86Profiles[1].diskBackedRam, true);
  assert.equal(x86Profiles[2].diskBackedRam, false);
  assert.equal(x86Profiles[2].ramMb, 1024);

  // Existing 4.02 GB x64 ISO gets 1536M disk-backed RAM to prevent 0xE0000100
  const x64Profiles = buildQemuLaunchProfiles({
    isoPath: '/root/Downloads/windows8.iso',
    diskPath: '/root/VM/win8-disk.qcow2',
    bootFlag: 'once=d',
    availableRamMb: 723,
    cpuCount: 2,
    isoSizeBytes: 4320526336,
  });
  assert.equal(x64Profiles[0].ramMb, 1536);
  assert.ok(
    x64Profiles[0].args.includes(
      `memory-backend-file,id=ram0,size=1536M,mem-path=${WIN8_RAM_BACKING_PATH},share=on,discard-data=on`,
    ),
  );
});

test('buildQemuLaunchProfiles uses fast in-RAM 2048M + AHCI on >= 2560MB hosts with correct bootindex', () => {
  const isoBoot = buildQemuLaunchProfiles({
    isoPath: '/root/Downloads/windows8.iso',
    diskPath: '/root/VM/win8-disk.qcow2',
    bootFlag: 'once=d',
    availableRamMb: 3200,
    cpuCount: 2,
  });
  assert.equal(isoBoot.length, 3);
  assert.equal(isoBoot[0].label, 'gtk-ahci-primary');
  assert.equal(isoBoot[0].ramMb, 2048);
  assert.equal(isoBoot[0].diskBackedRam, false);
  assert.ok(isoBoot[0].args.includes('ahci,id=ahci'));
  assert.ok(isoBoot[0].args.includes('ide-cd,drive=cd0,bus=ahci.1,bootindex=1'));
  assert.ok(isoBoot[0].args.includes('ide-hd,drive=disk0,bus=ahci.0,bootindex=2'));
  assert.ok(isoBoot[0].args.includes('tcg,thread=multi,tb-size=128'));
  assert.ok(isoBoot[0].args.includes('Westmere'));
  assert.equal(isoBoot[1].displayBackend, 'sdl');
  assert.equal(isoBoot[2].label, 'gtk-minimal-safe');

  const diskBoot = buildQemuLaunchProfiles({
    isoPath: '/root/Downloads/windows8.iso',
    diskPath: '/root/VM/win8-disk.qcow2',
    bootFlag: 'order=cd',
    availableRamMb: 3200,
    cpuCount: 2,
  });
  assert.ok(diskBoot[0].args.includes('ide-hd,drive=disk0,bus=ahci.0,bootindex=1'));
  assert.ok(diskBoot[0].args.includes('ide-cd,drive=cd0,bus=ahci.1,bootindex=2'));
});

test('extractQemuErrorDetail filters benign GTK/DBus warnings and surfaces real QEMU errors', () => {
  const stderr = [
    '(qemu-system-x86_64:123): Gtk-WARNING **: cannot open display',
    '(qemu-system-x86_64:123): dbind-WARNING **: AT-SPI failed',
    'qemu-system-x86_64: -drive file=/root/VM/win8-disk.qcow2: Failed to get "write" lock',
  ].join('\n');
  assert.equal(
    extractQemuErrorDetail(stderr, 1),
    'qemu-system-x86_64: -drive file=/root/VM/win8-disk.qcow2: Failed to get "write" lock',
  );
  assert.equal(extractQemuErrorDetail('', 1), 'kod: 1');
});

test('formatIsoDownloadStageText formats live download progress cleanly', () => {
  assert.match(formatIsoDownloadStageText(0), /3\.11 GB/);
  const halfway = formatIsoDownloadStageText(Math.round(WIN8_ISO_EXPECTED_BYTES / 2));
  assert.match(halfway, /50%/);
});
