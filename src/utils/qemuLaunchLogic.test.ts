import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WIN8_ISO_EXPECTED_BYTES,
  WIN8_ISO_MIN_VALID_BYTES,
  buildQemuLaunchProfiles,
  buildResumableIsoDownloadScript,
  computeContainerRamMb,
  computeSafeGuestRamMb,
  extractQemuErrorDetail,
  formatIsoDownloadStageText,
  isWin8IsoComplete,
} from './qemuLaunchLogic.ts';

test('isWin8IsoComplete rejects truncated ISOs that trigger Windows Setup 0xE0000100', () => {
  assert.equal(isWin8IsoComplete(0), false);
  assert.equal(isWin8IsoComplete(800 * 1024 * 1024), false);
  assert.equal(isWin8IsoComplete(2 * 1024 * 1024 * 1024), false);
  assert.equal(isWin8IsoComplete(WIN8_ISO_MIN_VALID_BYTES - 1), false);
  assert.equal(isWin8IsoComplete(WIN8_ISO_MIN_VALID_BYTES), true);
  assert.equal(isWin8IsoComplete(WIN8_ISO_EXPECTED_BYTES), true);
});

test('buildResumableIsoDownloadScript verifies minimum byte size before moving .part to final ISO', () => {
  const script = buildResumableIsoDownloadScript(
    '/root/Downloads/windows8.iso.part',
    '/root/Downloads/windows8.iso',
    'https://archive.org/download/win-8.1-english-x-64_202505/Win8.1_English_x64.iso',
  );
  assert.match(script, /curl -fL -C -/);
  assert.match(script, /MIN_BYTES=4300000000/);
  assert.match(script, /mv -f "\$PART" "\$FINAL"/);
});

test('computeContainerRamMb respects container cgroup limits smaller than host /proc/meminfo', () => {
  const res = computeContainerRamMb({
    procTotalMb: 65536,
    procAvailableMb: 48000,
    cgroupLimitBytes: 2048 * 1024 * 1024,
    cgroupUsageBytes: 512 * 1024 * 1024,
  });
  assert.equal(res.totalRamMb, 2048);
  assert.equal(res.availableRamMb, 1536);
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

test('buildQemuLaunchProfiles uses AHCI/SATA primary & SDL fallback with correct bootindex', () => {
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
  assert.ok(isoBoot[0].args.includes('ahci,id=ahci'));
  assert.ok(isoBoot[0].args.includes('ide-cd,drive=cd0,bus=ahci.1,bootindex=1'));
  assert.ok(isoBoot[0].args.includes('ide-hd,drive=disk0,bus=ahci.0,bootindex=2'));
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
  assert.match(formatIsoDownloadStageText(0), /4\.02 GB/);
  const halfway = formatIsoDownloadStageText(2160263168);
  assert.match(halfway, /50%/);
});
