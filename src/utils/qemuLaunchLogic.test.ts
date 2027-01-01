import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LINUX_OS_PRESETS,
  WIN8_DISK_MIN_VALID_BYTES,
  WIN8_RAM_BACKING_PATH,
  buildQemuLaunchProfiles,
  buildResumableDiskDownloadScript,
  buildResumableIsoDownloadScript,
  checkDiskSpaceForIso,
  computeContainerRamMb,
  computeIsoDownloadPercent,
  computePersistentRamAllocation,
  computeSafeGuestRamMb,
  extractQemuErrorDetail,
  extractStagePercent,
  formatDiskDownloadStageText,
  formatDownloadSpeed,
  formatIsoDownloadStageText,
  isLinuxIsoComplete,
  isPreinstalledDiskReady,
  normalizeLinuxOsId,
  parseIsoDownloadError,
  shouldUseDiskBackedRam,
  validatePreinstalledDiskUrl,
} from './qemuLaunchLogic.ts';

test('normalizeLinuxOsId and isLinuxIsoComplete validate corelinux, fossapup, slitaz, zeqvero, alpine, and xubuntu presets', () => {
  assert.deepEqual(Object.keys(LINUX_OS_PRESETS), [
    'corelinux',
    'fossapup',
    'slitaz',
    'zeqvero',
    'alpine',
    'xubuntu',
    'kali',
  ]);
  assert.equal(normalizeLinuxOsId('corelinux'), 'corelinux');
  assert.equal(normalizeLinuxOsId('core'), 'corelinux');
  assert.equal(normalizeLinuxOsId('tinycore'), 'corelinux');
  assert.equal(normalizeLinuxOsId('fossapup'), 'fossapup');
  assert.equal(normalizeLinuxOsId('puppy'), 'fossapup');
  assert.equal(normalizeLinuxOsId('slitaz'), 'slitaz');
  assert.equal(normalizeLinuxOsId('zeqvero'), 'zeqvero');
  assert.equal(normalizeLinuxOsId('alpine'), 'alpine');
  assert.equal(normalizeLinuxOsId('xubuntu'), 'xubuntu');
  assert.equal(normalizeLinuxOsId('kali'), 'xubuntu');
  assert.equal(normalizeLinuxOsId('unknown'), 'corelinux');

  assert.equal(
    LINUX_OS_PRESETS.corelinux.isoUrl,
    'https://distro.ibiblio.org/tinycorelinux/15.x/x86/release/Core-current.iso',
  );
  assert.equal(isLinuxIsoComplete(0, 'corelinux'), false);
  assert.equal(isLinuxIsoComplete(LINUX_OS_PRESETS.corelinux.minValidBytes - 1, 'corelinux'), false);
  assert.equal(isLinuxIsoComplete(LINUX_OS_PRESETS.corelinux.expectedBytes, 'corelinux'), true);

  assert.equal(
    LINUX_OS_PRESETS.fossapup.isoUrl,
    'https://distro.ibiblio.org/puppylinux/puppy-fossa/fossapup64-9.5.iso',
  );
  assert.equal(isLinuxIsoComplete(0, 'fossapup'), false);
  assert.equal(isLinuxIsoComplete(LINUX_OS_PRESETS.fossapup.minValidBytes - 1, 'fossapup'), false);
  assert.equal(isLinuxIsoComplete(LINUX_OS_PRESETS.fossapup.expectedBytes, 'fossapup'), true);

  assert.equal(
    LINUX_OS_PRESETS.slitaz.isoUrl,
    'https://mirror.slitaz.org/archives/rolling/slitaz-rolling-core64.iso',
  );
  assert.equal(isLinuxIsoComplete(0, 'slitaz'), false);
  assert.equal(isLinuxIsoComplete(LINUX_OS_PRESETS.slitaz.minValidBytes - 1, 'slitaz'), false);
  assert.equal(isLinuxIsoComplete(LINUX_OS_PRESETS.slitaz.expectedBytes, 'slitaz'), true);

  assert.equal(
    LINUX_OS_PRESETS.zeqvero.isoUrl,
    'https://github.com/ismoilovshohjahon750-star/iso/releases/download/Iso/ZeqveroOS-0.6-DEMO-20261228.iso',
  );
  assert.equal(isLinuxIsoComplete(0, 'zeqvero'), false);
  assert.equal(isLinuxIsoComplete(512 * 1024 * 1024, 'zeqvero'), false);
  assert.equal(isLinuxIsoComplete(LINUX_OS_PRESETS.zeqvero.minValidBytes - 1, 'zeqvero'), false);
  assert.equal(isLinuxIsoComplete(LINUX_OS_PRESETS.zeqvero.expectedBytes, 'zeqvero'), true);

  assert.equal(isLinuxIsoComplete(0, 'xubuntu'), false);
  assert.equal(isLinuxIsoComplete(400 * 1024 * 1024, 'xubuntu'), false);
  assert.equal(isLinuxIsoComplete(LINUX_OS_PRESETS.xubuntu.minValidBytes - 1, 'xubuntu'), false);
  assert.equal(isLinuxIsoComplete(LINUX_OS_PRESETS.xubuntu.expectedBytes, 'xubuntu'), true);
});

test('computePersistentRamAllocation allocates 60% of persistent storage to RAM and reserves 40% for disk', () => {
  const twoGb = computePersistentRamAllocation({
    totalStorageMb: 2048,
    freeStorageMb: 2048,
  });
  assert.equal(twoGb.ramPercent, 60);
  assert.equal(twoGb.diskPercent, 40);
  assert.equal(twoGb.allocatedRamMb, 1216); // floor((2048 * 0.60) / 64) * 64
  assert.equal(twoGb.reservedDiskMb, 832);

  const fourGb = computePersistentRamAllocation({
    totalStorageMb: 4096,
    freeStorageMb: 4096,
  });
  assert.equal(fourGb.allocatedRamMb, 2432); // floor((4096 * 0.60) / 64) * 64

  const tenGb = computePersistentRamAllocation({
    totalStorageMb: 10240,
    freeStorageMb: 10240,
    maxRamMb: 4096,
  });
  assert.equal(tenGb.allocatedRamMb, 4096);

  const half = computePersistentRamAllocation({
    totalStorageMb: 2048,
    freeStorageMb: 2048,
    ramPercent: 50,
  });
  assert.equal(half.ramPercent, 50);
  assert.equal(half.allocatedRamMb, 1024);
});

test('validatePreinstalledDiskUrl accepts public .qcow2/.qcow2.gz URLs and blocks SSRF/private hosts', () => {
  const ok1 = validatePreinstalledDiskUrl('https://archive.org/download/my-kali/kali-disk.qcow2');
  assert.equal(ok1.valid, true);
  assert.equal(ok1.isGzip, false);

  const ok2 = validatePreinstalledDiskUrl('https://pub.example.com/images/kali-disk.qcow2.gz');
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
  assert.equal(isPreinstalledDiskReady(196608), false);
  assert.equal(isPreinstalledDiskReady(WIN8_DISK_MIN_VALID_BYTES - 1), false);
  assert.equal(isPreinstalledDiskReady(WIN8_DISK_MIN_VALID_BYTES), true);
  assert.equal(isPreinstalledDiskReady(1_500_000_000), true);
});

test('buildResumableDiskDownloadScript supports raw qcow2 and gzip-compressed qcow2.gz with qemu-img validation', () => {
  const rawScript = buildResumableDiskDownloadScript(
    '/var/data/vm/kali-disk.qcow2.part',
    '/var/data/vm/kali-disk.qcow2',
    'https://archive.org/download/my-kali/kali-disk.qcow2',
    false,
  );
  assert.match(rawScript, /curl --proto =http,https --proto-redir =http,https -fL -C -/);
  assert.match(rawScript, /qemu-img info "\$PART"/);
  assert.match(rawScript, /mv -f "\$PART" "\$FINAL"/);

  const gzScript = buildResumableDiskDownloadScript(
    '/var/data/vm/kali-disk.qcow2.part',
    '/var/data/vm/kali-disk.qcow2',
    'https://archive.org/download/my-kali/kali-disk.qcow2.gz',
    true,
  );
  assert.match(gzScript, /gzip -t "\$PART"/);
  assert.match(gzScript, /gzip -dc "\$PART"/);
  assert.match(gzScript, /qemu-img info '\/var\/data\/vm\/kali-disk\.qcow2\.unpack'/);
});

test('buildResumableIsoDownloadScript verifies minimum byte size and records fatal curl errors', () => {
  const script = buildResumableIsoDownloadScript(
    '/var/data/iso/xubuntu-24.04.5-desktop-amd64.iso.part',
    '/var/data/iso/xubuntu-24.04.5-desktop-amd64.iso',
    LINUX_OS_PRESETS.kali.isoUrl,
    LINUX_OS_PRESETS.kali.minValidBytes,
  );
  assert.match(script, /curl --proto =http,https --proto-redir =http,https -fSL -C -/);
  assert.match(script, /MIN_BYTES=4800000000/);
  assert.match(script, /ERR_FILE='\/var\/data\/iso\/xubuntu-24\.04\.5-desktop-amd64\.iso\.part\.err'/);
  assert.match(script, /grep -q "416"/);
  assert.match(script, /no space left\|permission denied\|read-only file system/);
  assert.match(script, /mv -f "\$PART" "\$FINAL"/);
});

test('checkDiskSpaceForIso detects sufficient vs insufficient free space accounting for existing .part bytes', () => {
  const gb = 1024 * 1024 * 1024;
  assert.equal(checkDiskSpaceForIso(6 * gb, 0, 5 * gb).ok, true);
  assert.equal(checkDiskSpaceForIso(4 * gb, 0, 5 * gb).ok, false);
  assert.equal(checkDiskSpaceForIso(3 * gb, 3 * gb, 5 * gb).ok, true);
  assert.ok(checkDiskSpaceForIso(4 * gb, 0, 5 * gb).shortfallBytes > 0);
});

test('parseIsoDownloadError maps HTTP 404, draft untagged 404, 403, disk full, and DNS errors to clear Uzbek messages', () => {
  assert.match(parseIsoDownloadError('exit=22 curl: (22) The requested URL returned error: 404'), /HTTP 404/);
  assert.match(
    parseIsoDownloadError(
      'exit=22 curl: (22) The requested URL returned error: 404 (https://github.com/ismoilovshohjahon750-star/iso/releases/download/untagged-27e6bcf7ad61b5094e4d/ZeqveroOS-0.6-DEMO-20261228.iso)',
      'ZeqveroOS 0.6 DEMO',
    ),
    /Publish/i,
  );
  assert.match(parseIsoDownloadError('exit=22 curl: (22) The requested URL returned error: 403'), /403/);
  assert.match(parseIsoDownloadError('exit=23 curl: (23) Failure writing output: No space left on device'), /bo‘sh joy yetarli emas/);
  assert.match(parseIsoDownloadError('exit=6 curl: (6) Could not resolve host'), /DNS/);
  assert.match(parseIsoDownloadError(''), /to‘xtab qoldi/);
});

test('computeContainerRamMb respects container cgroup limits smaller than host /proc/meminfo', () => {
  const res = computeContainerRamMb({
    procTotalMb: 65536,
    procAvailableMb: 48000,
    cgroupLimitBytes: 512 * 1024 * 1024,
    cgroupUsageBytes: 112 * 1024 * 1024,
  });
  assert.equal(res.totalRamMb, 512);
  assert.equal(res.availableRamMb, 400);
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
  assert.equal(computeSafeGuestRamMb(900), 640);
  assert.equal(computeSafeGuestRamMb(400), 256);
});

test('shouldUseDiskBackedRam activates on tight containers and stays off on >= 2560MB hosts', () => {
  assert.equal(shouldUseDiskBackedRam(512), true);
  assert.equal(shouldUseDiskBackedRam(723), true);
  assert.equal(shouldUseDiskBackedRam(1536), true);
  assert.equal(shouldUseDiskBackedRam(2560), false);
  assert.equal(shouldUseDiskBackedRam(4096), false);
});

test('buildQemuLaunchProfiles uses 60% persistent storage-backed RAM and Xubuntu window title', () => {
  const kaliProfiles = buildQemuLaunchProfiles({
    isoPath: '/var/data/iso/xubuntu-24.04-desktop-amd64.iso',
    diskPath: '/var/data/vm/xubuntu-disk.qcow2',
    bootFlag: 'once=d',
    availableRamMb: 512,
    allocatedRamMb: 2432,
    forceDiskBackedRam: true,
    osName: 'Xubuntu',
    ramBackingPath: '/var/data/vm/qemu-ram.bin',
    cpuCount: 2,
    qmpSocketPath: '/tmp/kali-qemu-qmp.sock',
  });
  assert.equal(kaliProfiles.length, 3);
  assert.equal(kaliProfiles[0].label, 'gtk-ahci-primary');
  assert.equal(kaliProfiles[0].ramMb, 2432);
  assert.equal(kaliProfiles[0].diskBackedRam, true);
  assert.ok(kaliProfiles[0].args.includes('Xubuntu'));
  for (const profile of kaliProfiles) {
    assert.ok(profile.args.includes('-qmp'));
    assert.ok(profile.args.includes('unix:/tmp/kali-qemu-qmp.sock,server=on,wait=off'));
  }
  assert.ok(
    kaliProfiles[0].args.includes(
      'memory-backend-file,id=ram0,size=2432M,mem-path=/var/data/vm/qemu-ram.bin,share=on,discard-data=on',
    ),
  );
  assert.ok(kaliProfiles[0].args.includes('ide-cd,drive=cd0,bus=ahci.1,bootindex=1'));
  assert.ok(kaliProfiles[0].args.includes('ide-hd,drive=disk0,bus=ahci.0,bootindex=2'));
  assert.equal(kaliProfiles[1].displayBackend, 'sdl');
  assert.equal(kaliProfiles[2].label, 'gtk-minimal-safe');

  const directBoot = buildQemuLaunchProfiles({
    isoPath: null,
    diskPath: '/root/VM/xubuntu-disk.qcow2',
    bootFlag: 'order=cd',
    availableRamMb: 723,
    allocatedRamMb: 1216,
    forceDiskBackedRam: true,
    osName: 'Xubuntu',
    ramBackingPath: WIN8_RAM_BACKING_PATH,
  });
  assert.ok(directBoot[0].args.includes('Xubuntu'));
  assert.ok(directBoot[0].args.includes('ide-hd,drive=disk0,bus=ahci.0,bootindex=1'));
  assert.ok(!directBoot[0].args.some((a) => a.includes('cd0') || a === '-cdrom'));

  const fossaContainerRam = buildQemuLaunchProfiles({
    isoPath: '/data/iso/fossapup64-9.5.iso',
    diskPath: '/data/vm/fossapup-disk.qcow2',
    bootFlag: 'once=d',
    availableRamMb: 850,
    disableDiskBackedRam: true,
    osName: 'FossaPup64',
  });
  assert.equal(fossaContainerRam[0].diskBackedRam, false);
  assert.equal(fossaContainerRam[0].ramMb, 576);
  assert.ok(!fossaContainerRam[0].args.some((a) => a.includes('memory-backend-file')));

  const slitazTightHost = buildQemuLaunchProfiles({
    isoPath: '/data/iso/slitaz-rolling-core64.iso',
    diskPath: '/data/vm/slitaz-disk.qcow2',
    bootFlag: 'once=d',
    availableRamMb: 400,
    disableDiskBackedRam: true,
    osName: 'SliTaz Linux',
  });
  assert.equal(slitazTightHost[0].diskBackedRam, false);
  assert.equal(slitazTightHost[0].ramMb, 192);
  assert.equal(slitazTightHost[1].ramMb, 128);
  assert.equal(slitazTightHost[2].ramMb, 128);
  assert.ok(slitazTightHost[0].args.includes('tcg,tb-size=32'));

  const coreLinuxTightHost = buildQemuLaunchProfiles({
    isoPath: '/data/iso/Core-current.iso',
    diskPath: '/data/vm/corelinux-disk.qcow2',
    bootFlag: 'once=d',
    availableRamMb: 400,
    disableDiskBackedRam: true,
    maxGuestRamMb: 128,
    osName: 'Core Linux',
  });
  assert.equal(coreLinuxTightHost[0].diskBackedRam, false);
  assert.equal(coreLinuxTightHost[0].ramMb, 128);
  assert.equal(coreLinuxTightHost[1].ramMb, 96);
  assert.equal(coreLinuxTightHost[2].ramMb, 64);
  assert.ok(coreLinuxTightHost[0].args.includes('tcg,tb-size=32'));
});

test('extractQemuErrorDetail filters benign GTK/DBus warnings and surfaces real QEMU errors', () => {
  const stderr = [
    '(qemu-system-x86_64:123): Gtk-WARNING **: cannot open display',
    '(qemu-system-x86_64:123): dbind-WARNING **: AT-SPI failed',
    'qemu-system-x86_64: -drive file=/var/data/vm/kali-disk.qcow2: Failed to get "write" lock',
  ].join('\n');
  assert.equal(
    extractQemuErrorDetail(stderr, 1),
    'qemu-system-x86_64: -drive file=/var/data/vm/kali-disk.qcow2: Failed to get "write" lock',
  );
  assert.equal(extractQemuErrorDetail('', 1), 'kod: 1');
});

test('formatIsoDownloadStageText, computeIsoDownloadPercent, and formatDownloadSpeed format Xubuntu progress cleanly', () => {
  assert.equal(computeIsoDownloadPercent(0, LINUX_OS_PRESETS.kali.expectedBytes, false), 0);
  assert.equal(
    computeIsoDownloadPercent(
      Math.round(LINUX_OS_PRESETS.kali.expectedBytes / 2),
      LINUX_OS_PRESETS.kali.expectedBytes,
      false,
    ),
    50,
  );
  assert.equal(
    computeIsoDownloadPercent(LINUX_OS_PRESETS.kali.expectedBytes, LINUX_OS_PRESETS.kali.expectedBytes, false),
    99,
  );
  assert.equal(computeIsoDownloadPercent(0, LINUX_OS_PRESETS.kali.expectedBytes, true), 100);

  assert.equal(formatDownloadSpeed(0), '');
  assert.equal(formatDownloadSpeed(512), '512 B/s');
  assert.equal(formatDownloadSpeed(512 * 1024), '512 KB/s');
  assert.equal(formatDownloadSpeed(12.5 * 1024 * 1024), '12.5 MB/s');

  assert.match(formatIsoDownloadStageText(0, 'kali'), /Xubuntu 24\.04(\.5)? LTS.*5\.2 GB.*\(0%\)/);
  assert.equal(extractStagePercent(formatIsoDownloadStageText(0, 'kali')), 0);
  assert.match(
    formatIsoDownloadStageText(Math.round(LINUX_OS_PRESETS.kali.expectedBytes / 2), 'kali'),
    /Xubuntu 24\.04(\.5)? LTS.*50%/,
  );
  assert.match(formatIsoDownloadStageText(0, 'zeqvero'), /ZeqveroOS 0\.6 DEMO.*1\.1 GB.*\(0%\)/);
  assert.match(formatIsoDownloadStageText(10 * 1024 * 1024, 'zeqvero', 0), /ZeqveroOS 0\.6 DEMO.*10\.0 MB/);
  assert.match(formatIsoDownloadStageText(50 * 1024 * 1024, 'zeqvero', 100 * 1024 * 1024), /ZeqveroOS 0\.6 DEMO.*50%/);

  assert.match(formatDiskDownloadStageText(0, 0), /Tayyor Xubuntu diski/);
  assert.match(formatDiskDownloadStageText(1_500_000_000, 3_000_000_000), /50%/);
  assert.match(formatDiskDownloadStageText(512 * 1024 * 1024, 0), /512\.0 MB/);
});

test('extractStagePercent parses and clamps stage progress percentages cleanly', () => {
  assert.equal(extractStagePercent(null), null);
  assert.equal(extractStagePercent(undefined), null);
  assert.equal(extractStagePercent(''), null);
  assert.equal(extractStagePercent('Xubuntu ishga tushirilmoqda...'), null);
  assert.equal(extractStagePercent('Xubuntu 24.04 LTS ISO yuklanmoqda: 2.0 GB / 3.8 GB (50%)'), 50);
  assert.equal(extractStagePercent('Tayyor Kali Linux diski yuklab olinmoqda (0%)...'), 0);
  assert.equal(extractStagePercent('Tugallandi (100%)'), 100);
  assert.equal(extractStagePercent('Clamped (180%)'), 100);
});
