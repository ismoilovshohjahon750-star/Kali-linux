import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBytesCompact,
  isSafeKaliOffloadPath,
  isSafeKaliRestorePath,
  makeKaliFileDocId,
  normalizePosixRootPath,
} from './kaliOffloadLogic.ts';

test('normalizePosixRootPath restricts paths strictly inside /root', () => {
  assert.equal(normalizePosixRootPath('/root/Projects/hello.mjs'), '/root/Projects/hello.mjs');
  assert.equal(normalizePosixRootPath('/root/Projects/../README_Kali.txt'), '/root/README_Kali.txt');
  assert.equal(normalizePosixRootPath('/root/Projects/../../etc/passwd'), null);
  assert.equal(normalizePosixRootPath('/etc/passwd'), null);
  assert.equal(normalizePosixRootPath('/root/'), null);
  assert.equal(normalizePosixRootPath('/root/file\0.txt'), null);
});

test('isSafeKaliOffloadPath protects VM images, configs, dotfiles, and .desktop files', () => {
  assert.equal(isSafeKaliOffloadPath('/root/Projects/hello.mjs'), true);
  assert.equal(isSafeKaliOffloadPath('/root/README_Kali.txt'), true);
  assert.equal(isSafeKaliOffloadPath('/root/Downloads/jarvis-kali-agent.sh'), true);

  assert.equal(isSafeKaliOffloadPath('/root/VM/kali-disk.qcow2'), false);
  assert.equal(isSafeKaliOffloadPath('/root/Downloads/kali-linux-2026.3-amd64.iso'), false);
  assert.equal(isSafeKaliOffloadPath('/root/.config/openbox/rc.xml'), false);
  assert.equal(isSafeKaliOffloadPath('/root/.ssh/id_rsa'), false);
  assert.equal(isSafeKaliOffloadPath('/root/.bashrc'), false);
  assert.equal(isSafeKaliOffloadPath('/root/Desktop/terminal.desktop'), false);
});

test('isSafeKaliRestorePath allows safe workspace targets only', () => {
  assert.equal(isSafeKaliRestorePath('/root/Projects/notes.txt'), true);
  assert.equal(isSafeKaliRestorePath('/root/Downloads/scan.sh'), true);
  assert.equal(isSafeKaliRestorePath('/root/README_Kali.txt'), true);
  assert.equal(isSafeKaliRestorePath('/root/.ssh/authorized_keys'), false);
});

test('makeKaliFileDocId returns valid deterministic Firestore document IDs', () => {
  const id1 = makeKaliFileDocId('/root/Projects/hello.mjs');
  const id2 = makeKaliFileDocId('/root/Projects/hello.mjs');
  const id3 = makeKaliFileDocId('/root/README_Kali.txt');

  assert.equal(id1, id2);
  assert.notEqual(id1, id3);
  assert.match(id1, /^[a-zA-Z0-9_-]{1,128}$/);
  assert.match(id3, /^[a-zA-Z0-9_-]{1,128}$/);
});

test('formatBytesCompact formats byte values accurately', () => {
  assert.equal(formatBytesCompact(512), '512 B');
  assert.equal(formatBytesCompact(2048), '2.0 KB');
  assert.equal(formatBytesCompact(5 * 1024 * 1024), '5.0 MB');
});
