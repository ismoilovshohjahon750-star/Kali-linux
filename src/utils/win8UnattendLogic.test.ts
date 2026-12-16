import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WIN8_GENERIC_KEYS,
  buildBuildTimeQemuArgs,
  buildWin8AutounattendXml,
  detectWin8WimEdition,
  selectWin8GenericProductKey,
} from './win8UnattendLogic.ts';

test('selectWin8GenericProductKey picks matching generic Windows 8.1 install key', () => {
  assert.equal(selectWin8GenericProductKey('Windows 8.1 Pro'), WIN8_GENERIC_KEYS.pro);
  assert.equal(selectWin8GenericProductKey('Windows 8.1 Pro N'), WIN8_GENERIC_KEYS.proN);
  assert.equal(selectWin8GenericProductKey('Windows 8.1'), WIN8_GENERIC_KEYS.core);
});

test('detectWin8WimEdition parses multi-edition wiminfo output and prefers lighter Core edition', () => {
  const sample = `
WIM Information:
----------------
Image Count: 2

Index:                  1
Name:                   Windows 8.1 Pro
Description:            Windows 8.1 Pro
Architecture:           x86

Index:                  2
Name:                   Windows 8.1
Description:            Windows 8.1
Architecture:           x86
`;
  const detected = detectWin8WimEdition(sample);
  assert.equal(detected.index, 2);
  assert.equal(detected.editionName, 'Windows 8.1');
  assert.equal(detected.arch, 'x86');
  assert.equal(detected.productKey, WIN8_GENERIC_KEYS.core);

  const x64Pro = detectWin8WimEdition(`
Index: 1
Name: Windows 8.1 Pro
Architecture: x86_64
`);
  assert.equal(x64Pro.index, 1);
  assert.equal(x64Pro.arch, 'amd64');
  assert.equal(x64Pro.productKey, WIN8_GENERIC_KEYS.pro);

  const fallback = detectWin8WimEdition('');
  assert.equal(fallback.index, 1);
  assert.equal(fallback.arch, 'x86');
  assert.equal(fallback.productKey, WIN8_GENERIC_KEYS.pro);
});

test('buildWin8AutounattendXml emits hands-free install, permanent AutoLogon to Desktop, and clean shutdown', () => {
  const xml = buildWin8AutounattendXml({
    arch: 'x86',
    imageIndex: 2,
    productKey: WIN8_GENERIC_KEYS.core,
    username: 'User',
    computerName: 'WIN8-VM',
  });

  assert.match(xml, /processorArchitecture="x86"/);
  assert.match(xml, /<Key>\/IMAGE\/INDEX<\/Key>\s*<Value>2<\/Value>/);
  assert.match(xml, new RegExp(`<Key>${WIN8_GENERIC_KEYS.core}</Key>`));
  assert.match(xml, /<WillWipeDisk>true<\/WillWipeDisk>/);
  assert.match(xml, /<AcceptEula>true<\/AcceptEula>/);
  assert.match(xml, /<SkipMachineOOBE>true<\/SkipMachineOOBE>/);
  assert.match(xml, /<AutoLogon>[\s\S]*<Enabled>true<\/Enabled>[\s\S]*<LogonCount>999999<\/LogonCount>/);
  assert.match(xml, /OpenAtLogon/);
  assert.match(xml, /powercfg \/h off/);
  assert.match(xml, /shutdown \/s \/t 15/);

  const liveXml = buildWin8AutounattendXml({
    arch: 'x86',
    imageIndex: 2,
    productKey: WIN8_GENERIC_KEYS.core,
    shutdownOnComplete: false,
  });
  assert.match(liveXml, /OpenAtLogon/);
  assert.doesNotMatch(liveXml, /shutdown \/s/);
});

test('buildBuildTimeQemuArgs configures headless QEMU with disk0 bootindex=1, cd0 bootindex=2, floppy, and KVM/TCG fallback', () => {
  const kvmArgs = buildBuildTimeQemuArgs({
    isoPath: '/tmp/windows8.iso',
    diskPath: '/root/VM/win8-disk.qcow2',
    floppyPath: '/tmp/autounattend.img',
    ramMb: 2048,
    cpus: 4,
    hasKvm: true,
  });
  assert.ok(kvmArgs.includes('-display'));
  assert.ok(kvmArgs.includes('none'));
  assert.ok(kvmArgs.includes('kvm'));
  assert.ok(kvmArgs.includes('host'));
  assert.ok(kvmArgs.includes('ide-hd,drive=disk0,bus=ahci.0,bootindex=1'));
  assert.ok(kvmArgs.includes('ide-cd,drive=cd0,bus=ahci.1,bootindex=2'));
  assert.ok(kvmArgs.includes('file=/tmp/autounattend.img,if=floppy,format=raw,readonly=on'));
  assert.ok(kvmArgs.includes('-nic'));

  const tcgLowRamArgs = buildBuildTimeQemuArgs({
    isoPath: '/tmp/windows8.iso',
    diskPath: '/root/VM/win8-disk.qcow2',
    floppyPath: '/tmp/autounattend.img',
    ramMb: 1280,
    cpus: 1,
    hasKvm: false,
    useDiskBackedRam: true,
    ramBackingPath: '/tmp/build-ram.bin',
  });
  assert.ok(tcgLowRamArgs.includes('Westmere'));
  assert.ok(tcgLowRamArgs.includes('tcg,tb-size=96'));
  assert.ok(
    tcgLowRamArgs.includes(
      'memory-backend-file,id=ram0,size=1280M,mem-path=/tmp/build-ram.bin,share=on,discard-data=on',
    ),
  );
});
