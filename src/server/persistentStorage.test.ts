import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  getPersistentStorageStatus,
  parseNeonHttpEndpoint,
} from './persistentStorage.ts';

test('parseNeonHttpEndpoint converts valid Neon PostgreSQL URL to HTTPS /sql endpoint and blocks SSRF hosts', () => {
  const valid = parseNeonHttpEndpoint(
    'postgresql://neondb_owner:secret@ep-cool-hill-123456.us-east-2.aws.neon.tech/neondb?sslmode=require',
  );
  assert.ok(valid);
  assert.equal(valid.host, 'ep-cool-hill-123456.us-east-2.aws.neon.tech');
  assert.equal(valid.endpointUrl, 'https://ep-cool-hill-123456.us-east-2.aws.neon.tech/sql');

  assert.equal(parseNeonHttpEndpoint(''), null);
  assert.equal(parseNeonHttpEndpoint('https://example.com/db'), null);
  assert.equal(parseNeonHttpEndpoint('postgresql://user:pass@localhost:5432/db'), null);
  assert.equal(parseNeonHttpEndpoint('postgresql://user:pass@127.0.0.1:5432/db'), null);
  assert.equal(parseNeonHttpEndpoint('postgresql://user:pass@10.0.0.8:5432/db'), null);
  assert.equal(parseNeonHttpEndpoint('postgresql://user:pass@169.254.169.254/db'), null);
  assert.equal(parseNeonHttpEndpoint('postgresql://user:pass@db.railway.internal/db'), null);
});

test('getPersistentStorageStatus defaults to 60% storage-to-RAM allocation and exposes Render, Supabase, Neon, Firebase providers', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-storage-test-'));
  const prevDir = process.env.PERSISTENT_STORAGE_DIR;
  process.env.PERSISTENT_STORAGE_DIR = tmpDir;
  try {
    const status = getPersistentStorageStatus('kali');
    assert.equal(status.osId, 'xubuntu');
    assert.equal(status.ramAllocation.ramPercent, 60);
    assert.equal(status.ramAllocation.diskPercent, 40);
    assert.ok(status.ramAllocation.allocatedRamMb >= 1024);
    const providerIds = status.providers.map((p) => p.id);
    assert.deepEqual(providerIds, ['render', 'supabase', 'neon', 'firebase']);
    assert.equal(status.diskBackedRamEligible, true);
  } finally {
    if (prevDir === undefined) {
      delete process.env.PERSISTENT_STORAGE_DIR;
    } else {
      process.env.PERSISTENT_STORAGE_DIR = prevDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getPersistentStorageStatus detects Railway volume over stale RENDER_DISK_PATH and exposes railway provider', () => {
  const railwayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-railway-test-'));
  const prevKeys = [
    'PERSISTENT_STORAGE_DIR',
    'RENDER_DISK_PATH',
    'RAILWAY_ENVIRONMENT',
    'RAILWAY_VOLUME_MOUNT_PATH',
    'RAILWAY_PROJECT_ID',
  ] as const;
  const saved: Record<string, string | undefined> = {};
  for (const k of prevKeys) saved[k] = process.env[k];

  delete process.env.PERSISTENT_STORAGE_DIR;
  process.env.RENDER_DISK_PATH = '/var/data';
  process.env.RAILWAY_ENVIRONMENT = 'production';
  process.env.RAILWAY_VOLUME_MOUNT_PATH = railwayDir;

  try {
    const status = getPersistentStorageStatus('zeqvero');
    assert.equal(status.volumeProvider, 'railway');
    assert.equal(status.mountPath, railwayDir);
    assert.equal(status.diskBackedRamEligible, true);
    assert.equal(status.osId, 'zeqvero');
    assert.deepEqual(
      status.providers.map((p) => p.id),
      ['railway', 'supabase', 'neon', 'firebase'],
    );
    assert.equal(status.providers[0].active, true);
    assert.match(status.providers[0].label, /Railway/);
  } finally {
    for (const k of prevKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(railwayDir, { recursive: true, force: true });
  }
});

test('getPersistentStorageStatus marks ephemeral Railway runtime without volume as local and not disk-backed RAM eligible', () => {
  const prevKeys = [
    'PERSISTENT_STORAGE_DIR',
    'RENDER_DISK_PATH',
    'RAILWAY_ENVIRONMENT',
    'RAILWAY_VOLUME_MOUNT_PATH',
    'RAILWAY_PROJECT_ID',
  ] as const;
  const saved: Record<string, string | undefined> = {};
  for (const k of prevKeys) saved[k] = process.env[k];

  delete process.env.PERSISTENT_STORAGE_DIR;
  delete process.env.RENDER_DISK_PATH;
  delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
  process.env.RAILWAY_PROJECT_ID = 'proj-123';
  process.env.RAILWAY_ENVIRONMENT = 'production';

  try {
    const status = getPersistentStorageStatus('zeqvero');
    assert.equal(status.volumeProvider, 'local');
    assert.equal(status.diskBackedRamEligible, false);
    assert.equal(status.providers[0].id, 'railway');
    assert.equal(status.providers[0].configured, false);
    assert.match(status.providers[0].detail, /Volumes/);
  } finally {
    for (const k of prevKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('getPersistentStorageStatus migrates legacy VM_OS_PRESET=kali and saved kali config to corelinux default', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-legacy-os-test-'));
  const vmDir = path.join(tmpDir, 'vm');
  fs.mkdirSync(vmDir, { recursive: true });
  fs.writeFileSync(path.join(vmDir, 'storage-config.json'), JSON.stringify({ osId: 'kali' }));

  const prevDir = process.env.PERSISTENT_STORAGE_DIR;
  const prevOs = process.env.VM_OS_PRESET;
  process.env.PERSISTENT_STORAGE_DIR = tmpDir;
  process.env.VM_OS_PRESET = 'kali';

  try {
    const status = getPersistentStorageStatus();
    assert.equal(status.osId, 'corelinux');
  } finally {
    if (prevDir === undefined) delete process.env.PERSISTENT_STORAGE_DIR;
    else process.env.PERSISTENT_STORAGE_DIR = prevDir;
    if (prevOs === undefined) delete process.env.VM_OS_PRESET;
    else process.env.VM_OS_PRESET = prevOs;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


