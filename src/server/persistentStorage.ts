import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LINUX_OS_ID,
  DEFAULT_STORAGE_TO_RAM_PERCENT,
  computePersistentRamAllocation,
  getLinuxOsPreset,
  normalizeLinuxOsId,
  type LinuxVmOsId,
  type PersistentRamAllocationResult,
} from '../utils/qemuLaunchLogic.ts';
import {
  KALI_FILE_DOC_MAX_CHARS,
  makeKaliFileDocId,
} from '../utils/kaliOffloadLogic.ts';

export type PersistentVolumeProvider = 'render' | 'railway' | 'local';
export type CloudStorageProviderId = 'supabase' | 'neon' | 'firebase';

export interface PersistentStorageConfig {
  osId: LinuxVmOsId;
  ramPercent: number;
  activeCloudProvider: CloudStorageProviderId;
}

export interface PersistentVolumePaths {
  provider: PersistentVolumeProvider;
  mountPath: string;
  isoDir: string;
  vmDir: string;
  ramBackingPath: string;
  configPath: string;
}

export interface ExternalProviderSummary {
  id: 'railway' | 'render' | 'supabase' | 'neon' | 'firebase';
  label: string;
  kind: 'volume' | 'cloud';
  configured: boolean;
  active: boolean;
  detail: string;
}

export interface PersistentStorageStatus {
  volumeProvider: PersistentVolumeProvider;
  mountPath: string;
  isoDir: string;
  vmDir: string;
  ramBackingPath: string;
  diskBackedRamEligible: boolean;
  totalStorageMb: number;
  freeStorageMb: number;
  usedStorageMb: number;
  ramAllocation: PersistentRamAllocationResult;
  osId: LinuxVmOsId;
  activeCloudProvider: CloudStorageProviderId;
  providers: ExternalProviderSummary[];
}

export interface ExternalCloudFileItem {
  id: string;
  provider: 'supabase' | 'neon';
  fileName: string;
  originalPath: string;
  content: string;
  sizeBytes: number;
  updatedAt: string;
}

function isWritableDir(dirPath: string): boolean {
  try {
    if (!fs.existsSync(dirPath)) return false;
    const st = fs.statSync(dirPath);
    if (!st.isDirectory()) return false;
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function isRailwayRuntime(): boolean {
  return Boolean(
    process.env.RAILWAY_ENVIRONMENT ||
      process.env.RAILWAY_PROJECT_ID ||
      process.env.RAILWAY_SERVICE_ID ||
      process.env.RAILWAY_PUBLIC_DOMAIN ||
      process.env.RAILWAY_VOLUME_NAME ||
      process.env.RAILWAY_VOLUME_MOUNT_PATH ||
      process.env.RAILWAY_STATIC_URL ||
      process.env.RAILWAY_DEPLOYMENT_ID,
  );
}

function tryEnsureWritableDir(dirPath: string): boolean {
  const clean = String(dirPath || '').trim();
  if (!clean) return false;
  try {
    fs.mkdirSync(clean, { recursive: true });
    return isWritableDir(clean);
  } catch {
    return false;
  }
}

export function resolvePersistentVolumePaths(): PersistentVolumePaths {
  const explicitPersistentDir = String(process.env.PERSISTENT_STORAGE_DIR || '').trim();
  const railwayVolumeDir = String(process.env.RAILWAY_VOLUME_MOUNT_PATH || '').trim();
  const renderDiskDir = String(process.env.RENDER_DISK_PATH || '').trim();
  const isRenderEnv = Boolean(
    process.env.RENDER ||
      process.env.RENDER_SERVICE_ID ||
      process.env.RENDER_EXTERNAL_URL ||
      renderDiskDir,
  );
  const isRailwayEnv = isRailwayRuntime();

  let provider: PersistentVolumeProvider = 'local';
  let mountPath = '/root/VM';

  if (explicitPersistentDir && tryEnsureWritableDir(explicitPersistentDir)) {
    mountPath = explicitPersistentDir;
    provider = isRailwayEnv
      ? 'railway'
      : isRenderEnv || explicitPersistentDir.startsWith('/var/data')
        ? 'render'
        : 'render';
  } else if (railwayVolumeDir && tryEnsureWritableDir(railwayVolumeDir)) {
    mountPath = railwayVolumeDir;
    provider = 'railway';
  } else if (renderDiskDir && !isRailwayEnv && tryEnsureWritableDir(renderDiskDir)) {
    mountPath = renderDiskDir;
    provider = 'render';
  } else if (isWritableDir('/data') && !isRenderEnv) {
    mountPath = '/data';
    provider = 'railway';
  } else if (isWritableDir('/var/data')) {
    mountPath = '/var/data';
    provider = isRailwayEnv && !process.env.RENDER && !process.env.RENDER_SERVICE_ID
      ? 'railway'
      : 'render';
  } else if (isWritableDir('/data')) {
    mountPath = '/data';
    provider = isRenderEnv && !isRailwayEnv ? 'render' : 'railway';
  } else {
    mountPath = '/root/VM';
    provider = 'local';
  }

  const isLocalRoot = mountPath === '/root/VM';
  const isoDir = isLocalRoot ? '/root/Downloads' : path.posix.join(mountPath, 'iso');
  const vmDir = isLocalRoot ? '/root/VM' : path.posix.join(mountPath, 'vm');

  try {
    fs.mkdirSync(isoDir, { recursive: true });
    fs.mkdirSync(vmDir, { recursive: true });
  } catch {
    // ignore in restricted environments
  }

  return {
    provider,
    mountPath,
    isoDir,
    vmDir,
    ramBackingPath: path.posix.join(vmDir, 'qemu-ram.bin'),
    configPath: path.posix.join(vmDir, 'storage-config.json'),
  };
}

export function isSupabaseConfigured(): boolean {
  const url = String(process.env.SUPABASE_URL || '').trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return /^https:\/\/[a-z0-9.-]+/i.test(url) && key.length >= 20;
}

export function getSupabaseConfig(): {
  url: string;
  serviceRoleKey: string;
  bucket: string;
} | null {
  if (!isSupabaseConfigured()) return null;
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceRoleKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const bucket =
    String(process.env.SUPABASE_STORAGE_BUCKET || 'vm-storage')
      .trim()
      .replace(/[^a-zA-Z0-9._-]/g, '') || 'vm-storage';
  return { url, serviceRoleKey, bucket };
}

export function parseNeonHttpEndpoint(connectionString: string): {
  endpointUrl: string;
  connectionString: string;
  host: string;
} | null {
  const clean = String(connectionString || '').trim();
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isPrivateIpv4 =
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    const isPrivateIpv6 =
      host === '::1' ||
      host === '[::1]' ||
      /^(\[)?(fc|fd|fe80:|::ffff:)/i.test(host);
    if (
      !host ||
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host.endsWith('.internal') ||
      host.endsWith('.local') ||
      isPrivateIpv4 ||
      isPrivateIpv6
    ) {
      return null;
    }
    return {
      endpointUrl: `https://${host}/sql`,
      connectionString: clean,
      host,
    };
  } catch {
    return null;
  }
}

export function isNeonConfigured(): boolean {
  return Boolean(
    parseNeonHttpEndpoint(
      String(process.env.NEON_DATABASE_URL || process.env.POSTGRES_URL || ''),
    ),
  );
}

export function getNeonConfig(): {
  endpointUrl: string;
  connectionString: string;
  host: string;
} | null {
  return parseNeonHttpEndpoint(
    String(process.env.NEON_DATABASE_URL || process.env.POSTGRES_URL || ''),
  );
}

function defaultCloudProvider(): CloudStorageProviderId {
  if (isSupabaseConfigured()) return 'supabase';
  if (isNeonConfigured()) return 'neon';
  return 'firebase';
}

function resolveConfiguredOsId(raw?: string | null): LinuxVmOsId {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean || clean === 'kali') return DEFAULT_LINUX_OS_ID;
  return normalizeLinuxOsId(clean);
}

export function readPersistentStorageConfig(): PersistentStorageConfig {
  const paths = resolvePersistentVolumePaths();
  const envOs = resolveConfiguredOsId(process.env.VM_OS_PRESET || DEFAULT_LINUX_OS_ID);
  const envRamPctRaw = Number(process.env.VM_STORAGE_TO_RAM_PERCENT);
  const envRamPercent = Number.isFinite(envRamPctRaw)
    ? Math.max(10, Math.min(80, Math.round(envRamPctRaw)))
    : DEFAULT_STORAGE_TO_RAM_PERCENT;

  const fallback: PersistentStorageConfig = {
    osId: envOs,
    ramPercent: envRamPercent,
    activeCloudProvider: defaultCloudProvider(),
  };

  try {
    if (!fs.existsSync(paths.configPath)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(paths.configPath, 'utf8')) as Partial<PersistentStorageConfig>;
    const osId = parsed.osId ? resolveConfiguredOsId(parsed.osId) : fallback.osId;
    const ramPercent =
      typeof parsed.ramPercent === 'number' && Number.isFinite(parsed.ramPercent)
        ? Math.max(10, Math.min(80, Math.round(parsed.ramPercent)))
        : fallback.ramPercent;
    let activeCloudProvider: CloudStorageProviderId = fallback.activeCloudProvider;
    if (
      parsed.activeCloudProvider === 'supabase' ||
      parsed.activeCloudProvider === 'neon' ||
      parsed.activeCloudProvider === 'firebase'
    ) {
      activeCloudProvider = parsed.activeCloudProvider;
    }
    return { osId, ramPercent, activeCloudProvider };
  } catch {
    return fallback;
  }
}

export function updatePersistentStorageConfig(
  patch: Partial<PersistentStorageConfig>,
): PersistentStorageConfig {
  const paths = resolvePersistentVolumePaths();
  const current = readPersistentStorageConfig();
  const next: PersistentStorageConfig = {
    osId: patch.osId ? normalizeLinuxOsId(patch.osId) : current.osId,
    ramPercent:
      typeof patch.ramPercent === 'number' && Number.isFinite(patch.ramPercent)
        ? Math.max(10, Math.min(80, Math.round(patch.ramPercent)))
        : current.ramPercent,
    activeCloudProvider:
      patch.activeCloudProvider === 'supabase' ||
      patch.activeCloudProvider === 'neon' ||
      patch.activeCloudProvider === 'firebase'
        ? patch.activeCloudProvider
        : current.activeCloudProvider,
  };
  try {
    fs.mkdirSync(paths.vmDir, { recursive: true });
    fs.writeFileSync(paths.configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch {
    // ignore write failure on read-only paths
  }
  return next;
}

export function readStorageSpaceMb(dirPath: string): {
  totalStorageMb: number;
  freeStorageMb: number;
  usedStorageMb: number;
} {
  try {
    const statfs = fs.statfsSync(dirPath);
    const totalBytes = Number(statfs.blocks) * Number(statfs.bsize);
    const freeBytes = Number(statfs.bavail) * Number(statfs.bsize);
    const totalStorageMb = Math.max(0, Math.floor(totalBytes / (1024 * 1024)));
    const freeStorageMb = Math.max(0, Math.floor(freeBytes / (1024 * 1024)));
    const usedStorageMb = Math.max(0, totalStorageMb - freeStorageMb);
    return { totalStorageMb, freeStorageMb, usedStorageMb };
  } catch {
    return { totalStorageMb: 4096, freeStorageMb: 2048, usedStorageMb: 2048 };
  }
}

export function getPersistentStorageStatus(osOverride?: LinuxVmOsId): PersistentStorageStatus {
  const paths = resolvePersistentVolumePaths();
  const cfg = readPersistentStorageConfig();
  const activeOs = osOverride ? normalizeLinuxOsId(osOverride) : cfg.osId;
  const preset = getLinuxOsPreset(activeOs);
  const space = readStorageSpaceMb(paths.vmDir);

  let existingRamFileMb = 0;
  try {
    if (fs.existsSync(paths.ramBackingPath)) {
      existingRamFileMb = Math.floor(fs.statSync(paths.ramBackingPath).size / (1024 * 1024));
    }
  } catch {
    existingRamFileMb = 0;
  }

  const quotaEnv = Number(process.env.PERSISTENT_DISK_QUOTA_MB || 0);
  const maxRamEnv = Number(process.env.VM_MAX_RAM_MB || 0);
  const maxRamMb =
    Number.isFinite(maxRamEnv) && maxRamEnv >= 256
      ? Math.min(4096, Math.floor(maxRamEnv))
      : preset.maxRamMb;

  const ramAllocation = computePersistentRamAllocation({
    totalStorageMb: space.totalStorageMb,
    freeStorageMb: space.freeStorageMb,
    ramPercent: cfg.ramPercent,
    quotaStorageMb: Number.isFinite(quotaEnv) && quotaEnv > 0 ? quotaEnv : 0,
    minRamMb: preset.minRamMb,
    maxRamMb,
    existingRamFileMb,
  });

  const supabaseReady = isSupabaseConfigured();
  const neonReady = isNeonConfigured();
  const isRailwayHost = isRailwayRuntime() || paths.provider === 'railway';
  const railwayReady = paths.provider === 'railway';
  const renderReady = paths.provider === 'render';
  const diskBackedRamEligible = railwayReady || renderReady;

  const volumeProviderSummary: ExternalProviderSummary = isRailwayHost
    ? {
        id: 'railway',
        label: 'Railway Persistent Volume',
        kind: 'volume',
        configured: railwayReady,
        active: railwayReady,
        detail: railwayReady
          ? `Ulangan (${paths.mountPath})`
          : 'Railway → Service → Volumes orqali /data ulanganda avtomatik faollashadi',
      }
    : {
        id: 'render',
        label: 'Render Persistent Disk',
        kind: 'volume',
        configured: renderReady,
        active: renderReady,
        detail: renderReady
          ? `Ulangan (${paths.mountPath})`
          : 'render.yaml orqali /var/data disk ulanganda avtomatik faollashadi',
      };

  const providers: ExternalProviderSummary[] = [
    volumeProviderSummary,
    {
      id: 'supabase',
      label: 'Supabase Storage',
      kind: 'cloud',
      configured: supabaseReady,
      active: cfg.activeCloudProvider === 'supabase' && supabaseReady,
      detail: supabaseReady
        ? `Ulangan (bucket: ${getSupabaseConfig()?.bucket || 'vm-storage'})`
        : 'Serverda SUPABASE_URL va SUPABASE_SERVICE_ROLE_KEY orqali ulanadi',
    },
    {
      id: 'neon',
      label: 'Neon PostgreSQL',
      kind: 'cloud',
      configured: neonReady,
      active: cfg.activeCloudProvider === 'neon' && neonReady,
      detail: neonReady
        ? `Ulangan (${getNeonConfig()?.host || 'neon.tech'})`
        : 'Serverda NEON_DATABASE_URL orqali ulanadi',
    },
    {
      id: 'firebase',
      label: 'Firebase Firestore',
      kind: 'cloud',
      configured: true,
      active: cfg.activeCloudProvider === 'firebase' || (!supabaseReady && !neonReady),
      detail: 'Tayyor bulut xotirasi faol',
    },
  ];

  return {
    volumeProvider: paths.provider,
    mountPath: paths.mountPath,
    isoDir: paths.isoDir,
    vmDir: paths.vmDir,
    ramBackingPath: paths.ramBackingPath,
    diskBackedRamEligible,
    totalStorageMb: space.totalStorageMb,
    freeStorageMb: space.freeStorageMb,
    usedStorageMb: space.usedStorageMb,
    ramAllocation,
    osId: activeOs,
    activeCloudProvider: cfg.activeCloudProvider,
    providers,
  };
}

function ownerNamespace(email: string): string {
  return String(email || 'operator')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .slice(0, 64);
}

// --- Supabase Storage REST client ---

async function ensureSupabaseBucket(): Promise<void> {
  const cfg = getSupabaseConfig();
  if (!cfg) throw new Error('Supabase Storage sozlanmagan (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).');
  await fetch(`${cfg.url}/storage/v1/bucket`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.serviceRoleKey}`,
      apikey: cfg.serviceRoleKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ id: cfg.bucket, name: cfg.bucket, public: false }),
    signal: AbortSignal.timeout(15000),
  }).catch(() => {});
}

export async function listSupabaseFiles(ownerEmail: string): Promise<ExternalCloudFileItem[]> {
  const cfg = getSupabaseConfig();
  if (!cfg) {
    throw new Error('Supabase Storage ulanmagan. Server muhitida SUPABASE_URL va SUPABASE_SERVICE_ROLE_KEY ni sozlang.');
  }
  const prefix = ownerNamespace(ownerEmail);
  const res = await fetch(`${cfg.url}/storage/v1/object/list/${encodeURIComponent(cfg.bucket)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.serviceRoleKey}`,
      apikey: cfg.serviceRoleKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prefix, limit: 50, offset: 0 }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    if (res.status === 404) return [];
    throw new Error(`Supabase ro‘yxatini o‘qib bo‘lmadi (HTTP ${res.status}).`);
  }

  const entries = (await res.json()) as Array<{ name?: string; updated_at?: string }>;
  const results: ExternalCloudFileItem[] = [];

  for (const entry of entries) {
    if (
      !entry?.name ||
      !entry.name.endsWith('.json') ||
      entry.name.includes('/') ||
      entry.name.includes('\\') ||
      entry.name.includes('..')
    ) {
      continue;
    }
    const objectPath = `${encodeURIComponent(prefix)}/${encodeURIComponent(entry.name)}`;
    try {
      const objRes = await fetch(
        `${cfg.url}/storage/v1/object/${encodeURIComponent(cfg.bucket)}/${objectPath}`,
        {
          headers: {
            Authorization: `Bearer ${cfg.serviceRoleKey}`,
            apikey: cfg.serviceRoleKey,
          },
          signal: AbortSignal.timeout(15000),
        },
      );
      if (!objRes.ok) continue;
      const doc = (await objRes.json()) as Partial<ExternalCloudFileItem>;
      if (doc.originalPath && typeof doc.content === 'string') {
        results.push({
          id: String(doc.id || entry.name.replace(/\.json$/, '')),
          provider: 'supabase',
          fileName: String(doc.fileName || path.posix.basename(doc.originalPath)),
          originalPath: String(doc.originalPath),
          content: doc.content,
          sizeBytes: Number(doc.sizeBytes || Buffer.byteLength(doc.content, 'utf8')),
          updatedAt: String(doc.updatedAt || entry.updated_at || new Date().toISOString()),
        });
      }
    } catch {
      // skip unreadable object
    }
  }

  results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return results;
}

export async function saveSupabaseFile(
  ownerEmail: string,
  file: { fileName: string; originalPath: string; content: string; sizeBytes: number },
): Promise<ExternalCloudFileItem> {
  const cfg = getSupabaseConfig();
  if (!cfg) {
    throw new Error('Supabase Storage ulanmagan. Server muhitida SUPABASE_URL va SUPABASE_SERVICE_ROLE_KEY ni sozlang.');
  }
  await ensureSupabaseBucket();
  const id = makeKaliFileDocId(file.originalPath);
  const safeContent = file.content.slice(0, KALI_FILE_DOC_MAX_CHARS);
  const record: ExternalCloudFileItem = {
    id,
    provider: 'supabase',
    fileName: file.fileName.trim().slice(0, 120) || 'file',
    originalPath: file.originalPath.trim().slice(0, 240),
    content: safeContent,
    sizeBytes: Math.min(KALI_FILE_DOC_MAX_CHARS, Math.max(0, Math.round(file.sizeBytes || safeContent.length))),
    updatedAt: new Date().toISOString(),
  };

  const ns = encodeURIComponent(ownerNamespace(ownerEmail));
  const objectPath = `${ns}/${encodeURIComponent(`${id}.json`)}`;
  const res = await fetch(
    `${cfg.url}/storage/v1/object/${encodeURIComponent(cfg.bucket)}/${objectPath}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.serviceRoleKey}`,
        apikey: cfg.serviceRoleKey,
        'Content-Type': 'application/json',
        'x-upsert': 'true',
      },
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!res.ok) {
    throw new Error(`Supabase Storage ga saqlab bo‘lmadi (HTTP ${res.status}).`);
  }
  return record;
}

export async function deleteSupabaseFile(ownerEmail: string, fileId: string): Promise<void> {
  const cfg = getSupabaseConfig();
  if (!cfg) {
    throw new Error('Supabase Storage ulanmagan.');
  }
  const cleanId = String(fileId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanId) throw new Error('Fayl identifikatori noto‘g‘ri.');
  const objectPath = `${ownerNamespace(ownerEmail)}/${cleanId}.json`;
  const res = await fetch(`${cfg.url}/storage/v1/object/${encodeURIComponent(cfg.bucket)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${cfg.serviceRoleKey}`,
      apikey: cfg.serviceRoleKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prefixes: [objectPath] }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`Supabase faylini o‘chirib bo‘lmadi (HTTP ${res.status}).`);
  }
}

// --- Neon Serverless PostgreSQL HTTP SQL client ---

let neonTableInitialized = false;

async function runNeonSql<T = Record<string, unknown>>(
  queryText: string,
  params: unknown[] = [],
): Promise<T[]> {
  const cfg = getNeonConfig();
  if (!cfg) {
    throw new Error('Neon PostgreSQL ulanmagan. Server muhitida NEON_DATABASE_URL ni sozlang.');
  }
  const res = await fetch(cfg.endpointUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Neon-Connection-String': cfg.connectionString,
    },
    body: JSON.stringify({ query: queryText, params }),
    signal: AbortSignal.timeout(15000),
  });

  const payload = (await res.json().catch(() => null)) as {
    rows?: T[];
    message?: string;
    error?: string;
  } | null;

  if (!res.ok) {
    throw new Error(
      `Neon SQL xatoligi (HTTP ${res.status}): ${payload?.message || payload?.error || 'so‘rov bajarilmadi'}`,
    );
  }
  return Array.isArray(payload?.rows) ? payload.rows : [];
}

async function ensureNeonTable(): Promise<void> {
  if (neonTableInitialized) return;
  await runNeonSql(`
    CREATE TABLE IF NOT EXISTS vm_persistent_files (
      id TEXT NOT NULL,
      owner_email TEXT NOT NULL,
      file_name TEXT NOT NULL,
      original_path TEXT NOT NULL,
      content TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (owner_email, id)
    )
  `);
  neonTableInitialized = true;
}

export async function listNeonFiles(ownerEmail: string): Promise<ExternalCloudFileItem[]> {
  await ensureNeonTable();
  const rows = await runNeonSql<{
    id: string;
    file_name: string;
    original_path: string;
    content: string;
    size_bytes: number;
    updated_at: string;
  }>(
    `SELECT id, file_name, original_path, content, size_bytes, updated_at
     FROM vm_persistent_files
     WHERE owner_email = $1
     ORDER BY updated_at DESC
     LIMIT 50`,
    [ownerEmail.trim().toLowerCase()],
  );
  return rows.map((row) => ({
    id: String(row.id),
    provider: 'neon',
    fileName: String(row.file_name),
    originalPath: String(row.original_path),
    content: String(row.content),
    sizeBytes: Number(row.size_bytes || 0),
    updatedAt: String(row.updated_at || new Date().toISOString()),
  }));
}

export async function saveNeonFile(
  ownerEmail: string,
  file: { fileName: string; originalPath: string; content: string; sizeBytes: number },
): Promise<ExternalCloudFileItem> {
  await ensureNeonTable();
  const id = makeKaliFileDocId(file.originalPath);
  const safeEmail = ownerEmail.trim().toLowerCase();
  const safeName = file.fileName.trim().slice(0, 120) || 'file';
  const safePath = file.originalPath.trim().slice(0, 240);
  const safeContent = file.content.slice(0, KALI_FILE_DOC_MAX_CHARS);
  const safeSize = Math.min(
    KALI_FILE_DOC_MAX_CHARS,
    Math.max(0, Math.round(file.sizeBytes || safeContent.length)),
  );

  const rows = await runNeonSql<{ updated_at: string }>(
    `INSERT INTO vm_persistent_files (id, owner_email, file_name, original_path, content, size_bytes, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (owner_email, id)
     DO UPDATE SET
       file_name = EXCLUDED.file_name,
       original_path = EXCLUDED.original_path,
       content = EXCLUDED.content,
       size_bytes = EXCLUDED.size_bytes,
       updated_at = NOW()
     RETURNING updated_at`,
    [id, safeEmail, safeName, safePath, safeContent, safeSize],
  );

  return {
    id,
    provider: 'neon',
    fileName: safeName,
    originalPath: safePath,
    content: safeContent,
    sizeBytes: safeSize,
    updatedAt: String(rows[0]?.updated_at || new Date().toISOString()),
  };
}

export async function deleteNeonFile(ownerEmail: string, fileId: string): Promise<void> {
  await ensureNeonTable();
  const cleanId = String(fileId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanId) throw new Error('Fayl identifikatori noto‘g‘ri.');
  await runNeonSql(
    `DELETE FROM vm_persistent_files WHERE owner_email = $1 AND id = $2`,
    [ownerEmail.trim().toLowerCase(), cleanId],
  );
}
