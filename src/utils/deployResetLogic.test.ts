import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearDirectoryContentsSafe,
  decideDeployStorageReset,
  isSafeResetTargetDir,
  normalizeDeployResetMode,
  resolveDeployId,
} from './deployResetLogic.ts';

test('resolveDeployId prioritizes explicit DEPLOY_ID and platform deploy env vars before build stamp', () => {
  assert.equal(resolveDeployId({ DEPLOY_ID: 'd-123', RENDER_GIT_COMMIT: 'abc' }, 'file-stamp'), 'd-123');
  assert.equal(resolveDeployId({ RENDER_GIT_COMMIT: 'abc123' }, 'file-stamp'), 'abc123');
  assert.equal(resolveDeployId({ RAILWAY_DEPLOYMENT_ID: 'rw-99' }, 'file-stamp'), 'rw-99');
  assert.equal(resolveDeployId({}, '  build-2027-01  \n'), 'build-2027-01');
  assert.equal(resolveDeployId({}, ''), '');
});

test('normalizeDeployResetMode and decideDeployStorageReset trigger only on new deploy, always, or missing stamp', () => {
  assert.equal(normalizeDeployResetMode('0'), '0');
  assert.equal(normalizeDeployResetMode('false'), '0');
  assert.equal(normalizeDeployResetMode('always'), 'always');
  assert.equal(normalizeDeployResetMode('1'), 'deploy');
  assert.equal(normalizeDeployResetMode(undefined), 'deploy');

  assert.equal(
    decideDeployStorageReset({ modeRaw: '0', currentDeployId: 'b', previousDeployId: 'a' }).shouldReset,
    false,
  );
  assert.equal(
    decideDeployStorageReset({ modeRaw: 'always', currentDeployId: 'a', previousDeployId: 'a' }).shouldReset,
    true,
  );
  assert.equal(
    decideDeployStorageReset({ modeRaw: '1', currentDeployId: 'new-sha', previousDeployId: 'old-sha' })
      .shouldReset,
    true,
  );
  assert.equal(
    decideDeployStorageReset({ modeRaw: '1', currentDeployId: 'new-sha', previousDeployId: '' }).shouldReset,
    true,
  );
  assert.equal(
    decideDeployStorageReset({ modeRaw: '1', currentDeployId: 'same-sha', previousDeployId: 'same-sha' })
      .shouldReset,
    false,
  );
  assert.equal(
    decideDeployStorageReset({ modeRaw: '1', currentDeployId: '', previousDeployId: 'old-sha' }).shouldReset,
    true,
  );
});

test('isSafeResetTargetDir allows only dedicated iso/vm/downloads directories and blocks system roots', () => {
  assert.equal(isSafeResetTargetDir('/var/data/iso'), true);
  assert.equal(isSafeResetTargetDir('/var/data/vm'), true);
  assert.equal(isSafeResetTargetDir('/data/iso'), true);
  assert.equal(isSafeResetTargetDir('/root/VM'), true);
  assert.equal(isSafeResetTargetDir('/root/Downloads'), true);

  assert.equal(isSafeResetTargetDir('/'), false);
  assert.equal(isSafeResetTargetDir('/var'), false);
  assert.equal(isSafeResetTargetDir('/var/data'), false);
  assert.equal(isSafeResetTargetDir('/root'), false);
  assert.equal(isSafeResetTargetDir('/app'), false);
  assert.equal(isSafeResetTargetDir('/tmp'), false);
  assert.equal(isSafeResetTargetDir('relative/vm'), false);
});

test('clearDirectoryContentsSafe removes old files inside a vm directory and keeps preserved entries', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-reset-test-'));
  const vmDir = path.join(tmpRoot, 'vm');
  try {
    fs.mkdirSync(vmDir, { recursive: true });
    fs.writeFileSync(path.join(vmDir, 'old-disk.qcow2'), 'old');
    fs.writeFileSync(path.join(vmDir, 'storage-config.json'), '{}');
    fs.writeFileSync(path.join(vmDir, '.deploy-stamp'), 'old-stamp');
    fs.mkdirSync(path.join(vmDir, 'nested'));
    fs.writeFileSync(path.join(vmDir, 'nested', 'cache.bin'), 'x');

    const removed = clearDirectoryContentsSafe(vmDir, {
      preserveNames: new Set(['.deploy-stamp']),
    });
    assert.equal(removed, 3);
    assert.deepEqual(fs.readdirSync(vmDir), ['.deploy-stamp']);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
