import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WIN8_DISK_MIN_VALID_BYTES,
  WIN8_ISO_EXPECTED_BYTES,
  WIN8_ISO_MIN_VALID_BYTES,
  WIN8_RAM_BACKING_PATH,
  buildQemuLaunchProfiles,
  buildResumableDiskDownloadScript,
  buildResumableIsoDownloadScript,
  computeContainerRamMb,
  computeSafeGuestRamMb,
  extractQemuErrorDetail,
  extractStagePercent,
  formatDiskDownloadStageText,
  formatIsoDownloadStageText,
  isPreinstalledDiskReady,
  isWin8IsoComplete,
  shouldUseDiskBackedRam,
  validatePreinstalledDiskUrl,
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

test('validatePreinstalledDiskUrl accepts public .qcow2/.qcow2.gz URLs and blocks SSRF/private hosts', () => {
  const ok1 = validatePreinstalledDiskUrl('https://archive.org/download/my-win8/win8-disk.qcow2');
  assert.equal(ok1.valid, true);
  assert.equal(ok1.isGzip, false);

  const ok2 = validatePreinstalledDiskUrl('https://pub.example.com/images/win8.qcow2.gz');
  assert.equal(ok2.valid, true);
  assert.equal(ok2.isGzip, true);

  assert.equal(validatePreinstalledDiskUrl('').valid, false);
  assert.equal(validatePreinstalledDiskUrl('file:///etc/passwd').valid, false);
  assert.equal(validatePreinstalledDiskUrl('http://127.0.0.1:8080/disk.qcow2').valid, false);
  assert.equal(validatePreinstalledDiskUrl('http://169.254.169.254/latest/meta-data').valid, false);
  assert.equal(validatePreinstalledDiskUrl('http://10.0.0.5/disk.qcow2').valid, false);
  assert.equal(validatePreinstalledDiskUrl('http://192.168.1.10/disk.qcow2').valid, false);
  assert.equal(validatePreinstalledDiskUrl('http://localhost/disk.qcow2').valid, false);
  assert.equal(validatePreinstalledDiskUrl('http://[::ffff:127.0.0.1]/disk.qcow2').valid, false);
  assert.equal(validatePreinstalledDiskUrl('https://service.railway.internal/disk.qcow2').valid, false);
});

test('isPreinstalledDiskReady requires >= 64 MiB disk image', () => {
  assert.equal(isPreinstalledDiskReady(196608), false); // Empty fresh qcow2
  assert.equal(isPreinstalledDiskReady(WIN8_DISK_MIN_VALID_BYTES - 1), false);
  assert.equal(isPreinstalledDiskReady(WIN8_DISK_MIN_VALID_BYTES), true);
  assert.equal(isPreinstalledDiskReady(3_500_000_000), true);
});

test('buildResumableDiskDownloadScript supports raw qcow2 and gzip-compressed qcow2.gz with qemu-img validation', () => {
  const rawScript = buildResumableDiskDownloadScript(
    '/root/VM/win8-disk.qcow2.part',
    '/root/VM/win8-disk.qcow2',
    'https://archive.org/download/my-win8/win8-disk.qcow2',
    false,
  );
  assert.match(rawScript, /curl --proto =http,https --proto-redir =http,https -fL -C -/);
  assert.match(rawScript, /qemu-img info "\$PART"/);
  assert.match(rawScript, /mv -f "\$PART" "\$FINAL"/);

  const gzScript = buildResumableDiskDownloadScript(
    '/root/VM/win8-disk.qcow2.part',
    '/root/VM/win8-disk.qcow2',
    'https://archive.org/download/my-win8/win8-disk.qcow2.gz',
    true,
  );
  assert.match(gzScript, /gzip -t "\$PART"/);
  assert.match(gzScript, /gzip -dc "\$PART"/);
  assert.match(gzScript, /qemu-img info '\/root\/VM\/win8-disk\.qcow2\.unpack'/);
});

test('buildResumableIsoDownloadScript verifies minimum byte size before moving .part to final ISO', () => {
  const script = buildResumableIsoDownloadScript(
    '/root/Downloads/windows8.iso.part',
    '/root/Downloads/windows8.iso',
    'https://archive.org/download/win-8.1-english-x-32/Win8.1_English_x32.iso',
  );
  assert.match(script, /curl --proto =http,https --proto-redir =http,https -fL -C -/);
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

test('buildQemuLaunchProfiles supports direct pre-installed disk boot with isoPath=null (no CD-ROM attached)', () => {
  const directAhci = buildQemuLaunchProfiles({
    isoPath: null,
    diskPath: '/root/VM/win8-disk.qcow2',
    bootFlag: 'order=cd',
    availableRamMb: 723,
    cpuCount: 2,
  });
  assert.equal(directAhci[0].label, 'gtk-ahci-primary');
  assert.equal(directAhci[0].ramMb, 1024);
  assert.ok(directAhci[0].args.includes('ide-hd,drive=disk0,bus=ahci.0,bootindex=1'));
  assert.ok(!directAhci[0].args.some((a) => a.includes('cd0') || a === '-cdrom'));
  assert.ok(directAhci[2].args.includes('order=c'));

  const directIde = buildQemuLaunchProfiles({
    isoPath: null,
    diskPath: '/root/VM/win8-disk.qcow2',
    bootFlag: 'order=cd',
    availableRamMb: 723,
    cpuCount: 2,
    diskBus: 'ide',
  });
  assert.equal(directIde[0].label, 'gtk-ide-primary');
  assert.ok(directIde[0].args.includes('order=c'));
  assert.ok(!directIde[0].args.includes('ahci,id=ahci'));

  const unattendIso = buildQemuLaunchProfiles({
    isoPath: '/root/Downloads/windows8.iso',
    diskPath: '/root/VM/win8-disk.qcow2',
    bootFlag: 'order=cd',
    availableRamMb: 723,
    cpuCount: 2,
    floppyPath: '/root/VM/autounattend.img',
  });
  assert.ok(unattendIso[0].args.includes('file=/root/VM/autounattend.img,if=floppy,format=raw,readonly=on'));
  assert.ok(unattendIso[0].args.includes('ide-hd,drive=disk0,bus=ahci.0,bootindex=1'));
  assert.ok(unattendIso[0].args.includes('ide-cd,drive=cd0,bus=ahci.1,bootindex=2'));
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

test('formatIsoDownloadStageText and formatDiskDownloadStageText format progress cleanly', () => {
  assert.match(formatIsoDownloadStageText(0), /3\.11 GB/);
  const halfway = formatIsoDownloadStageText(Math.round(WIN8_ISO_EXPECTED_BYTES / 2));
  assert.match(halfway, /50%/);

  assert.match(formatDiskDownloadStageText(0, 0), /Tayyor Windows 8\.1 diski/);
  assert.match(formatDiskDownloadStageText(1_500_000_000, 3_000_000_000), /50%/);
  assert.match(formatDiskDownloadStageText(512 * 1024 * 1024, 0), /512\.0 MB/);
});

test('extractStagePercent parses and clamps stage progress percentages cleanly', () => {
  assert.equal(extractStagePercent(null), null);
  assert.equal(extractStagePercent(undefined), null);
  assert.equal(extractStagePercent(''), null);
  assert.equal(extractStagePercent('Windows 8.1 ishga tushirilmoqda...'), null);
  assert.equal(extractStagePercent('Windows 8.1 ISO yuklanmoqda: 1.50 GB / 3.11 GB (48%)'), 48);
  assert.equal(extractStagePercent('Tayyor Windows 8.1 diski yuklab olinmoqda (0%)...'), 0);
  assert.equal(extractStagePercent('Tugallandi (100%)'), 100);
  assert.equal(extractStagePercent('Clamped (180%)'), 100);
});

