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
    assert.equal(status.osId, 'kali');
    assert.equal(status.ramAllocation.ramPercent, 60);
    assert.equal(status.ramAllocation.diskPercent, 40);
    assert.ok(status.ramAllocation.allocatedRamMb >= 1024);
    const providerIds = status.providers.map((p) => p.id);
    assert.deepEqual(providerIds, ['render', 'supabase', 'neon', 'firebase']);
  } finally {
    if (prevDir === undefined) {
      delete process.env.PERSISTENT_STORAGE_DIR;
    } else {
      process.env.PERSISTENT_STORAGE_DIR = prevDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
