import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildQemuLaunchProfiles,
  computeContainerRamMb,
  computeSafeGuestRamMb,
  extractQemuErrorDetail,
  formatIsoDownloadStageText,
} from './qemuLaunchLogic.ts';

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
  assert.equal(computeSafeGuestRamMb(1536), 1088);
  assert.equal(computeSafeGuestRamMb(900), 576);
  assert.equal(computeSafeGuestRamMb(400), 512);
});

test('buildQemuLaunchProfiles produces primary gtk, sdl fallback, and minimal safe profiles', () => {
  const profiles = buildQemuLaunchProfiles({
    isoPath: '/root/Downloads/windows8.iso',
    diskPath: '/root/VM/win8-disk.qcow2',
    bootFlag: 'once=d',
    availableRamMb: 3200,
    cpuCount: 2,
  });
  assert.equal(profiles.length, 3);
  assert.equal(profiles[0].displayBackend, 'gtk');
  assert.equal(profiles[0].ramMb, 2048);
  assert.ok(profiles[0].args.includes('qemu64,+cx16,+lahf_lm,+popcnt,+sse4.1,+sse4.2'));
  assert.equal(profiles[1].displayBackend, 'sdl');
  assert.equal(profiles[2].label, 'gtk-minimal-safe');
  assert.ok(profiles[2].args.includes('-nic'));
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
