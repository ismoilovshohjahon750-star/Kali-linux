export const KALI_FILE_MAX_BYTES = 60000;
export const KALI_FILE_DOC_MAX_CHARS = 65536;

const BLOCKED_PATH_PREFIXES = [
  '/root/.config',
  '/root/.ssh',
  '/root/.dbus',
  '/root/.local',
  '/root/.themes',
  '/root/.cache',
  '/root/VM',
];

const BLOCKED_EXTENSIONS = new Set([
  '.iso',
  '.qcow2',
  '.img',
  '.vmdk',
  '.vdi',
  '.desktop',
  '.bin',
  '.exe',
]);

export function basenamePosix(posixPath: string): string {
  const clean = String(posixPath || '').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function extnamePosix(fileName: string): string {
  const base = basenamePosix(fileName);
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx) : '';
}

export function normalizePosixRootPath(inputPath: string): string | null {
  const raw = String(inputPath || '').trim();
  if (!raw || raw.includes('\0') || raw.length > 240 || !raw.startsWith('/')) return null;

  const segments = raw.split('/');
  const resolved: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
      continue;
    }
    resolved.push(seg);
  }
  const normalized = '/' + resolved.join('/');
  if (!normalized.startsWith('/root/') || normalized === '/root/') return null;
  return normalized;
}

export function isSafeKaliOffloadPath(inputPath: string): boolean {
  const normalized = normalizePosixRootPath(inputPath);
  if (!normalized) return false;

  for (const prefix of BLOCKED_PATH_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return false;
    }
  }

  const base = basenamePosix(normalized);
  if (!base || base.startsWith('.bash') || base.startsWith('.gtkrc') || base === '.asoundrc' || base === '.profile') {
    return false;
  }

  const ext = extnamePosix(base).toLowerCase();
  if (BLOCKED_EXTENSIONS.has(ext)) {
    return false;
  }

  return true;
}

export function isSafeKaliRestorePath(inputPath: string): boolean {
  if (!isSafeKaliOffloadPath(inputPath)) return false;
  const normalized = normalizePosixRootPath(inputPath);
  if (!normalized) return false;
  return (
    normalized === '/root/README_Kali.txt' ||
    normalized === '/root/jarvis-kali-agent.sh' ||
    normalized.startsWith('/root/Projects/') ||
    normalized.startsWith('/root/Downloads/') ||
    normalized.startsWith('/root/Desktop/')
  );
}

export function makeKaliFileDocId(originalPath: string): string {
  const clean = String(originalPath || '').trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < clean.length; i++) {
    hash ^= clean.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const hex = (hash >>> 0).toString(16).padStart(8, '0');
  const base = basenamePosix(clean || 'file')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'kali_file';
  return `kf_${base}_${hex}`;
}

export function formatBytesCompact(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe < 1024) return `${Math.round(safe)} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  if (safe < 1024 * 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
  return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
