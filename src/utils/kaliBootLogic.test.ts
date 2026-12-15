import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INSTALLED_DISK_MIN_BYTES,
  createInitialLinuxStatus,
  resolveQemuBootOrder,
  shouldShowCenteredStartButton,
} from '../desktop/bridge.ts';

test('resolveQemuBootOrder boots installer ISO on fresh or empty qcow2 disk', () => {
  assert.equal(resolveQemuBootOrder(0), 'once=d');
  assert.equal(resolveQemuBootOrder(197 * 1024), 'once=d');
  assert.equal(resolveQemuBootOrder(INSTALLED_DISK_MIN_BYTES - 1), 'once=d');
});

test('resolveQemuBootOrder boots installed disk once Kali installation has written >64 MiB', () => {
  assert.equal(resolveQemuBootOrder(INSTALLED_DISK_MIN_BYTES), 'order=cd');
  assert.equal(resolveQemuBootOrder(2 * 1024 * 1024 * 1024), 'order=cd');
  assert.equal(resolveQemuBootOrder(2 * 1024 * 1024 * 1024, true), 'once=d');
});

test('shouldShowCenteredStartButton hides only once live VM stream is running', () => {
  const idle = createInitialLinuxStatus(true);
  assert.equal(idle.phase, 'idle');
  assert.equal(shouldShowCenteredStartButton(idle, false), true);
  assert.equal(shouldShowCenteredStartButton({ phase: 'installing', running: false }, false), true);
  assert.equal(shouldShowCenteredStartButton({ phase: 'running', running: true }, true), false);
});
