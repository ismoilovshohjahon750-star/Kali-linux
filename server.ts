import 'dotenv/config';
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { shouldSendToWsClient, type ExecutionTarget } from './src/desktop/bridge.ts';
import type { AppId } from './src/desktop/types.ts';
import { desktopStore } from './src/server/desktopStore.ts';
import { ensureDriveSeeded, makeWinDir } from './src/server/filesystem.ts';
import {
  cleanTemplateDesktopShell,
  getActiveIsoPath,
  getActiveOsPreset,
  getConfiguredDiskUrl,
  getKaliOffloadStatus,
  isPreinstalledDiskOnDisk,
  optimizeKaliLightweight,
  purgeNonKaliIsoFiles,
  readKaliFileForOffload,
  removeLocalKaliFile,
  resetSystemStorageOnDeploy,
  restoreKaliFileFromCloud,
  setCustomPreinstalledDiskUrl,
  stopIsoDownloadProcess,
  triggerKaliIsoDownloadBackground,
  triggerPreinstalledDiskDownloadBackground,
} from './src/server/kaliOffload.ts';
import {
  deleteNeonFile,
  deleteSupabaseFile,
  getPersistentStorageStatus,
  listNeonFiles,
  listSupabaseFiles,
  saveNeonFile,
  saveSupabaseFile,
  updatePersistentStorageConfig,
  type CloudStorageProviderId,
} from './src/server/persistentStorage.ts';
import { normalizeLinuxOsId, type LinuxVmOsId } from './src/utils/qemuLaunchLogic.ts';
import { realLinuxDesktop } from './src/server/realLinuxDesktop.ts';
import { realWin10Bridge } from './src/server/realWin10Bridge.ts';
import { renderDesktopPngBase64 } from './src/server/screenshot.ts';
import {
  buildCSharpPcAgentSource,
  buildExeBuilderBatchScript,
} from './src/server/pcAgentExeBuilder.ts';
import { buildPythonPcAgent } from './src/server/pcAgentPython.ts';
import { buildWindows10AgentPs1 } from './src/server/win10AgentScript.ts';
import {
  checkUnlockRateLimit,
  clearUnlockFailures,
  extractBearerToken,
  getVerifiedSessionUser,
  issueSiteSessionToken,
  recordUnlockFailure,
  revokeSiteSessionToken,
  verifyFirebaseIdTokenWithLookup,
  verifyOperatorCredentials,
  verifySiteSessionToken,
} from './src/server/siteAuth.ts';
import {
  deleteUserNote,
  getUserPersonalization,
  saveUserPersonalization,
  upsertUserNote,
} from './src/server/userProfileStore.ts';

const PORT = Number(process.env.PORT) || 3000;

function readFirebaseApiKey(): string {
  try {
    const raw = fs.readFileSync(path.resolve(process.cwd(), 'firebase-applet-config.json'), 'utf8');
    const parsed = JSON.parse(raw) as { apiKey?: string };
    return String(parsed.apiKey || '').trim();
  } catch {
    return '';
  }
}

const FIREBASE_WEB_API_KEY = readFirebaseApiKey();

function getClientKey(req: express.Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '')
    .split(',')[0]
    .trim();
  return fwd || req.ip || 'local';
}

const PUBLIC_API_PATHS = new Set<string>([
  '/api/health',
  '/api/auth/login',
  '/api/auth/google',
  '/api/auth/me',
  '/api/auth/logout',
  '/api/real-win10-agent.ps1',
  '/api/real-pc-agent.py',
  '/api/real-pc-agent.cs',
  '/api/real-pc-agent-builder.bat',
]);

async function startServer() {
  ensureDriveSeeded();
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '16mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Cache headers for API security
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Require verified session token for protected /api/* routes
  app.use('/api', (req, res, next) => {
    const fullPath = req.originalUrl.split('?')[0];
    if (PUBLIC_API_PATHS.has(fullPath)) {
      next();
      return;
    }
    const token = extractBearerToken(req.headers.authorization);
    const sessionUser = getVerifiedSessionUser(token);
    if (!sessionUser) {
      res.status(401).json({ error: 'Kirish talab qilinadi. Avval tizimga kiring.' });
      return;
    }
    next();
  });

  // --- Operator Authentication & Personalization Routes ---
  app.post('/api/auth/login', (req, res) => {
    const clientKey = getClientKey(req);
    const rate = checkUnlockRateLimit(clientKey);
    if (!rate.allowed) {
      res.status(429).json({
        error: `Juda ko‘p noto‘g‘ri urinish. ${rate.retryAfterSec} soniyadan keyin qayta urining.`,
      });
      return;
    }

    const email = String(req.body?.email || '');
    const password = String(req.body?.password || '');
    const check = verifyOperatorCredentials(email, password);
    if (!check.ok) {
      recordUnlockFailure(clientKey);
      res.status(check.status).json({ error: check.error, reason: check.reason });
      return;
    }

    clearUnlockFailures(clientKey);
    const operator = {
      email: check.operator.email,
      fullName: check.operator.fullName,
      role: check.operator.role,
      authMethod: 'password' as const,
    };
    const { token, expiresAt } = issueSiteSessionToken(undefined, operator);
    const profile = getUserPersonalization(operator.email);
    res.json({
      token,
      expiresAt,
      user: operator,
      profile,
    });
  });

  app.post('/api/auth/google', async (req, res) => {
    const clientKey = getClientKey(req);
    const rate = checkUnlockRateLimit(clientKey);
    if (!rate.allowed) {
      res.status(429).json({
        error: `Juda ko‘p noto‘g‘ri urinish. ${rate.retryAfterSec} soniyadan keyin qayta urining.`,
      });
      return;
    }

    const idToken = String(req.body?.idToken || '');
    try {
      const check = await verifyFirebaseIdTokenWithLookup(idToken, FIREBASE_WEB_API_KEY);
      if (!check.ok) {
        recordUnlockFailure(clientKey);
        res.status(check.status).json({ error: check.error });
        return;
      }

      clearUnlockFailures(clientKey);
      const operator = {
        email: check.operator.email,
        fullName: check.operator.fullName,
        role: check.operator.role,
        authMethod: 'firebase_google' as const,
        firebaseUid: check.operator.firebaseUid,
      };
      const { token, expiresAt } = issueSiteSessionToken(undefined, operator);
      const profile = getUserPersonalization(operator.email);
      res.json({
        token,
        expiresAt,
        user: operator,
        profile,
      });
    } catch {
      res.status(502).json({ error: 'Firebase autentifikatsiyasini tekshirib bo‘lmadi.' });
    }
  });

  app.get('/api/auth/me', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    const user = getVerifiedSessionUser(token);
    if (!user) {
      res.status(401).json({ authenticated: false, error: 'Sessiya faol emas.' });
      return;
    }
    const profile = getUserPersonalization(user.email);
    res.json({ authenticated: true, user, profile });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (token) {
      revokeSiteSessionToken(token);
    }
    res.json({ ok: true });
  });

  app.get('/api/user/profile', (req, res) => {
    const user = getVerifiedSessionUser(extractBearerToken(req.headers.authorization));
    if (!user) {
      res.status(401).json({ error: 'Kirish talab qilinadi.' });
      return;
    }
    res.json({ user, ...getUserPersonalization(user.email) });
  });

  app.put('/api/user/profile', (req, res) => {
    const user = getVerifiedSessionUser(extractBearerToken(req.headers.authorization));
    if (!user) {
      res.status(401).json({ error: 'Kirish talab qilinadi.' });
      return;
    }
    try {
      const updated = saveUserPersonalization(user.email, req.body || {});
      res.json({ ok: true, settings: updated });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/user/notes', (req, res) => {
    const user = getVerifiedSessionUser(extractBearerToken(req.headers.authorization));
    if (!user) {
      res.status(401).json({ error: 'Kirish talab qilinadi.' });
      return;
    }
    try {
      const notes = upsertUserNote(user.email, req.body || {});
      res.json({ ok: true, notes });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/user/notes/:id', (req, res) => {
    const user = getVerifiedSessionUser(extractBearerToken(req.headers.authorization));
    if (!user) {
      res.status(401).json({ error: 'Kirish talab qilinadi.' });
      return;
    }
    try {
      const notes = deleteUserNote(user.email, String(req.params.id || ''));
      res.json({ ok: true, notes });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // --- Desktop & Filesystem REST APIs ---
  app.get('/api/state', (_req, res) => {
    res.json(desktopStore.getState());
  });

  app.get('/api/real-win10/status', (_req, res) => {
    res.json({
      target: realWin10Bridge.getExecutionTarget(),
      agent: realWin10Bridge.getStatus(),
      linux: realLinuxDesktop.getStatus(),
    });
  });

  app.post('/api/real-win10/target', (req, res) => {
    const raw = req.body?.target;
    const target: ExecutionTarget =
      raw === 'real-win10' ? 'real-win10' : raw === 'linux' ? 'linux' : 'sandbox';
    const updated = realWin10Bridge.setExecutionTarget(target);
    res.json({ target: updated });
  });

  app.get('/api/real-win10/frame', (_req, res) => {
    res.json({
      target: realWin10Bridge.getExecutionTarget(),
      status: realWin10Bridge.getStatus(),
      frame: realWin10Bridge.getLatestFrame(),
    });
  });

  app.post('/api/real-win10/disconnect', async (_req, res) => {
    try {
      const result = await realWin10Bridge.disconnectAgent();
      desktopStore.logActivity(
        'system',
        'real_win10_agent',
        'Real Windows PC disconnected',
        'Agent stopped; run JarvisPcAgent-Setup.bat again to reconnect',
        'ok',
        2,
      );
      res.json({
        ok: true,
        ...result,
        status: realWin10Bridge.getStatus(),
        target: realWin10Bridge.getExecutionTarget(),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/linux/status', (_req, res) => {
    res.json({
      status: realLinuxDesktop.getStatus(),
      frame: realLinuxDesktop.getLatestFrame(),
    });
  });

  app.get('/api/linux/frame', (_req, res) => {
    res.json({
      status: realLinuxDesktop.getStatus(),
      frame: realLinuxDesktop.getLatestFrame(),
    });
  });

  const waitForStartupOrCurrent = async (
    promise: Promise<ReturnType<typeof realLinuxDesktop.getStatus>>,
    waitMs = 2500,
  ) => {
    let settled = false;
    const result = await Promise.race([
      promise.then((status) => {
        settled = true;
        return status;
      }),
      new Promise<ReturnType<typeof realLinuxDesktop.getStatus>>((resolve) =>
        setTimeout(() => resolve(realLinuxDesktop.getStatus()), waitMs),
      ),
    ]);
    return { status: result, pending: !settled };
  };

  app.post('/api/linux/start', async (req, res) => {
    try {
      const forceIsoBoot = Boolean(req.body?.forceIsoBoot);
      const resetDisk = Boolean(req.body?.resetDisk);
      const osId = typeof req.body?.osId === 'string' ? normalizeLinuxOsId(req.body.osId) : undefined;
      if (osId) {
        updatePersistentStorageConfig({ osId });
        realLinuxDesktop.notifyStatusChanged();
      }
      const startPromise = realLinuxDesktop.startIsoInstallAndBoot({ forceIsoBoot, resetDisk, osId });
      void startPromise.catch(() => {});
      const { status, pending } = await waitForStartupOrCurrent(startPromise);
      res.status(pending ? 202 : 200).json({ status, pending });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/linux/stop', (_req, res) => {
    const status = realLinuxDesktop.shutdown();
    res.json({ status });
  });

  app.post('/api/linux/restart', async (req, res) => {
    try {
      const forceIsoBoot = Boolean(req.body?.forceIsoBoot);
      const resetDisk = Boolean(req.body?.resetDisk);
      const osId = typeof req.body?.osId === 'string' ? normalizeLinuxOsId(req.body.osId) : undefined;
      if (osId) {
        updatePersistentStorageConfig({ osId });
        realLinuxDesktop.notifyStatusChanged();
      }
      const restartPromise = realLinuxDesktop.restart(forceIsoBoot, resetDisk, osId);
      void restartPromise.catch(() => {});
      const { status, pending } = await waitForStartupOrCurrent(restartPromise);
      res.status(pending ? 202 : 200).json({ status, pending });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/linux/offload/status', async (_req, res) => {
    try {
      res.json(await getKaliOffloadStatus());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/linux/offload/read', (req, res) => {
    try {
      const filePath = String(req.body?.filePath || '');
      res.json(readKaliFileForOffload(filePath));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/linux/offload/remove-local', async (req, res) => {
    try {
      const filePath = String(req.body?.filePath || '');
      const status = await removeLocalKaliFile(filePath);
      res.json({ ok: true, status });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/linux/offload/restore', async (req, res) => {
    try {
      const originalPath = String(req.body?.originalPath || '');
      const content = String(req.body?.content ?? '');
      const status = await restoreKaliFileFromCloud(originalPath, content);
      res.json({ ok: true, status });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/linux/offload/optimize', async (_req, res) => {
    try {
      res.json(await optimizeKaliLightweight());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/linux/vm/start-kali', async (req, res) => {
    try {
      const forceIsoBoot = Boolean(req.body?.forceIsoBoot);
      const resetDisk = Boolean(req.body?.resetDisk);
      const osId = typeof req.body?.osId === 'string' ? normalizeLinuxOsId(req.body.osId) : undefined;
      if (osId) {
        updatePersistentStorageConfig({ osId });
        realLinuxDesktop.notifyStatusChanged();
      }
      const startPromise = realLinuxDesktop.startIsoInstallAndBoot({ forceIsoBoot, resetDisk, osId });
      void startPromise.catch(() => {});
      const { pending } = await waitForStartupOrCurrent(startPromise);
      const status = await getKaliOffloadStatus();
      res.status(pending ? 202 : 200).json({ ok: true, pending, status });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/linux/vm/download-kali', async (req, res) => {
    try {
      const osId = typeof req.body?.osId === 'string' ? normalizeLinuxOsId(req.body.osId) : undefined;
      if (osId) {
        updatePersistentStorageConfig({ osId });
        realLinuxDesktop.notifyStatusChanged();
      }
      const status = await triggerKaliIsoDownloadBackground(osId);
      realLinuxDesktop.notifyIsoDownloadStarted(osId);
      res.json({ ok: true, status });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/linux/vm/disk-url', async (req, res) => {
    try {
      const url = typeof req.body?.url === 'string' ? req.body.url : '';
      const status = await setCustomPreinstalledDiskUrl(url);
      realLinuxDesktop.notifyStatusChanged();
      res.json({ ok: true, status });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/linux/vm/download-disk', async (req, res) => {
    try {
      const forceRedownload = Boolean(req.body?.forceRedownload);
      const status = await triggerPreinstalledDiskDownloadBackground({ forceRedownload });
      res.json({ ok: true, status });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/storage/status', (_req, res) => {
    res.json(getPersistentStorageStatus());
  });

  app.post('/api/storage/config', async (req, res) => {
    try {
      const patch: {
        osId?: LinuxVmOsId;
        ramPercent?: number;
        activeCloudProvider?: CloudStorageProviderId;
      } = {};
      if (typeof req.body?.osId === 'string') {
        patch.osId = normalizeLinuxOsId(req.body.osId);
        await stopIsoDownloadProcess();
      }
      if (typeof req.body?.ramPercent === 'number' && Number.isFinite(req.body.ramPercent)) {
        patch.ramPercent = req.body.ramPercent;
      }
      if (
        req.body?.activeCloudProvider === 'supabase' ||
        req.body?.activeCloudProvider === 'neon' ||
        req.body?.activeCloudProvider === 'firebase'
      ) {
        patch.activeCloudProvider = req.body.activeCloudProvider;
      }
      updatePersistentStorageConfig(patch);
      realLinuxDesktop.notifyStatusChanged();
      const status = await getKaliOffloadStatus();
      res.json({ ok: true, status, linuxStatus: realLinuxDesktop.getStatus() });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/storage/cloud/files', async (req, res) => {
    const user = getVerifiedSessionUser(extractBearerToken(req.headers.authorization));
    if (!user) {
      res.status(401).json({ error: 'Kirish talab qilinadi.' });
      return;
    }
    const provider = String(req.query.provider || '').trim().toLowerCase();
    try {
      if (provider === 'supabase') {
        const files = await listSupabaseFiles(user.email);
        res.json({ ok: true, provider: 'supabase', files });
        return;
      }
      if (provider === 'neon') {
        const files = await listNeonFiles(user.email);
        res.json({ ok: true, provider: 'neon', files });
        return;
      }
      res.status(400).json({ error: 'Noto‘g‘ri bulut provayderi tanlandi.' });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/storage/cloud/offload', async (req, res) => {
    const user = getVerifiedSessionUser(extractBearerToken(req.headers.authorization));
    if (!user) {
      res.status(401).json({ error: 'Kirish talab qilinadi.' });
      return;
    }
    const provider = String(req.body?.provider || '').trim().toLowerCase();
    const filePath = String(req.body?.filePath || '');
    const removeLocal = req.body?.removeLocal !== false;
    try {
      const localFile = readKaliFileForOffload(filePath);
      const saved =
        provider === 'supabase'
          ? await saveSupabaseFile(user.email, localFile)
          : provider === 'neon'
            ? await saveNeonFile(user.email, localFile)
            : null;
      if (!saved) {
        res.status(400).json({ error: 'Faqat supabase yoki neon provayderini tanlash mumkin.' });
        return;
      }
      const status = removeLocal
        ? await removeLocalKaliFile(localFile.originalPath)
        : await getKaliOffloadStatus();
      res.json({ ok: true, file: saved, status });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/storage/cloud/files', async (req, res) => {
    const user = getVerifiedSessionUser(extractBearerToken(req.headers.authorization));
    if (!user) {
      res.status(401).json({ error: 'Kirish talab qilinadi.' });
      return;
    }
    const provider = String(req.body?.provider || req.query.provider || '').trim().toLowerCase();
    const fileId = String(req.body?.fileId || req.query.fileId || '');
    try {
      if (provider === 'supabase') {
        await deleteSupabaseFile(user.email, fileId);
        res.json({ ok: true });
        return;
      }
      if (provider === 'neon') {
        await deleteNeonFile(user.email, fileId);
        res.json({ ok: true });
        return;
      }
      res.status(400).json({ error: 'Noto‘g‘ri bulut provayderi.' });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/linux/vm/download-iso', (_req, res) => {
    const isoPath = getActiveIsoPath();
    const preset = getActiveOsPreset();
    if (fs.existsSync(isoPath)) {
      res.download(isoPath, preset.isoFileName);
      return;
    }
    res.redirect(302, preset.isoUrl);
  });

  app.post('/api/desktop/input', async (req, res) => {
    try {
      const msg = (req.body || {}) as { type?: string; [k: string]: unknown };
      switch (msg.type) {
        case 'user:linux_move':
          await realLinuxDesktop.moveMouse(Number(msg.x ?? 0), Number(msg.y ?? 0));
          break;
        case 'user:linux_mouse_button':
          await realLinuxDesktop.mouseButton(
            msg.action === 'up' ? 'up' : 'down',
            Number(msg.x ?? 0),
            Number(msg.y ?? 0),
            msg.button === 'right' || msg.button === 'middle' ? msg.button : 'left',
          );
          break;
        case 'user:linux_drag':
          await realLinuxDesktop.drag(
            Number(msg.fromX ?? 0),
            Number(msg.fromY ?? 0),
            Number(msg.toX ?? 0),
            Number(msg.toY ?? 0),
            msg.button === 'right' || msg.button === 'middle' ? msg.button : 'left',
          );
          break;
        case 'user:linux_click':
          await realLinuxDesktop.click(
            Number(msg.x ?? 0),
            Number(msg.y ?? 0),
            msg.button === 'right' || msg.button === 'double' ? msg.button : 'left',
          );
          break;
        case 'user:linux_scroll':
          await realLinuxDesktop.scroll(
            Number(msg.x ?? 640),
            Number(msg.y ?? 360),
            Number(msg.deltaY ?? 0),
          );
          break;
        case 'user:linux_type':
          await realLinuxDesktop.typeText(String(msg.text ?? '').slice(0, 16384), Boolean(msg.enter));
          break;
        case 'user:linux_key':
          await realLinuxDesktop.pressKey(String(msg.key ?? 'Return').slice(0, 64));
          break;
        case 'user:real_click':
          if (realWin10Bridge.getStatus().connected) {
            await realWin10Bridge.executeOnAgent('desktop_click', {
              x: Number(msg.x ?? 0),
              y: Number(msg.y ?? 0),
              button: msg.button === 'right' || msg.button === 'double' ? msg.button : 'left',
            });
          }
          break;
        case 'user:real_scroll':
          if (realWin10Bridge.getStatus().connected) {
            await realWin10Bridge.executeOnAgent('desktop_scroll', {
              x: Number(msg.x ?? 640),
              y: Number(msg.y ?? 360),
              direction: Number(msg.deltaY ?? 0) > 0 ? 'down' : 'up',
              clicks: 3,
            });
          }
          break;
        case 'user:real_type':
          if (realWin10Bridge.getStatus().connected) {
            await realWin10Bridge.executeOnAgent('desktop_type', {
              text: String(msg.text ?? ''),
              enter: Boolean(msg.enter),
            });
          }
          break;
        case 'user:real_key':
          if (realWin10Bridge.getStatus().connected) {
            await realWin10Bridge.executeOnAgent('desktop_key', {
              key: String(msg.key ?? 'Enter'),
            });
          }
          break;
        case 'user:real_unlock':
          if (realWin10Bridge.getStatus().connected) {
            const out = await realWin10Bridge.executeOnAgent('unlock_pc', {
              pin: typeof msg.pin === 'string' ? msg.pin : '',
              wake: msg.wake !== false,
            });
            res.json({ ok: true, result: out });
            return;
          }
          res.status(400).json({ ok: false, error: 'Real Windows PC ulangan emas.' });
          return;
        default:
          res.status(400).json({ ok: false, error: 'Unsupported input action' });
          return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/real-win10-agent.ps1', (req, res) => {
    realWin10Bridge.allowReconnect();
    const fwdProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const proto = fwdProto === 'https' || req.protocol === 'https' ? 'wss' : 'ws';
    const host = req.headers.host || `localhost:${PORT}`;
    const state = desktopStore.getState();
    const token = state.authEnabled ? desktopStore.getAuthToken() : null;
    const script = buildWindows10AgentPs1(`${proto}://${host}/agent-ws`, token);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="win10-claude-agent.ps1"');
    res.send(script);
  });

  app.get('/api/real-pc-agent.py', (req, res) => {
    realWin10Bridge.allowReconnect();
    const fwdProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const proto = fwdProto === 'https' || req.protocol === 'https' ? 'wss' : 'ws';
    const host = req.headers.host || `localhost:${PORT}`;
    const state = desktopStore.getState();
    const token = state.authEnabled ? desktopStore.getAuthToken() : null;
    const script = buildPythonPcAgent(`${proto}://${host}/agent-ws`, token);
    res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="real-pc-agent.py"');
    res.send(script);
  });

  app.get('/api/real-pc-agent.cs', (req, res) => {
    realWin10Bridge.allowReconnect();
    const fwdProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const proto = fwdProto === 'https' || req.protocol === 'https' ? 'wss' : 'ws';
    const host = req.headers.host || `localhost:${PORT}`;
    const state = desktopStore.getState();
    const token = state.authEnabled ? desktopStore.getAuthToken() : null;
    const source = buildCSharpPcAgentSource(`${proto}://${host}/agent-ws`, token);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="JarvisPcAgent.cs"');
    res.send(source);
  });

  app.get('/api/real-pc-agent-builder.bat', (req, res) => {
    realWin10Bridge.allowReconnect();
    const fwdProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const httpProto = fwdProto === 'https' || req.protocol === 'https' ? 'https' : 'http';
    const host = req.headers.host || `localhost:${PORT}`;
    const bat = buildExeBuilderBatchScript(`${httpProto}://${host}`);
    res.setHeader('Content-Type', 'application/x-msdos-program; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="JarvisPcAgent-Setup.bat"');
    res.send(bat);
  });



  app.get('/api/screenshot.png', (_req, res) => {
    const base64 = renderDesktopPngBase64(desktopStore.getState());
    const buf = Buffer.from(base64, 'base64');
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buf);
  });

  app.get('/api/fs/list', (req, res) => {
    try {
      const winPath = typeof req.query.path === 'string' ? req.query.path : 'C:\\Users\\Claude\\Desktop';
      res.json(desktopStore.fsList(winPath));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/fs/read', (req, res) => {
    try {
      const winPath = String(req.query.path || '');
      res.json(desktopStore.fsRead(winPath));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/fs/write', (req, res) => {
    try {
      const winPath = String(req.body?.path || '');
      const content = String(req.body?.content ?? '');
      res.json(desktopStore.fsWrite(winPath, content));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/fs/mkdir', (req, res) => {
    try {
      const winPath = String(req.body?.path || '');
      res.json(makeWinDir(winPath));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/fs/delete', (req, res) => {
    try {
      const winPath = String(req.query.path || req.body?.path || '');
      res.json(desktopStore.fsDelete(winPath));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Vite dev middleware or production static serving
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(
      express.static(distPath, {
        maxAge: '1d',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = http.createServer(app);

  // Real-time WebSocket stream on /ws and real Windows 10 Pro agent stream on /agent-ws
  const wss = new WebSocketServer({ noServer: true });
  const wssAgent = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const urlPath = (request.url || '/').split('?')[0];
    if (urlPath === '/ws') {
      const parsed = new URL(request.url || '/', 'http://localhost');
      const token = parsed.searchParams.get('token');
      if (!verifySiteSessionToken(token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else if (urlPath === '/agent-ws') {
      if (realWin10Bridge.isManuallyDisconnected()) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      const state = desktopStore.getState();
      if (state.authEnabled) {
        const parsed = new URL(request.url || '/', 'http://localhost');
        const token = String(parsed.searchParams.get('token') || '');
        const expected = desktopStore.getAuthToken();
        const a = Buffer.from(token, 'utf8');
        const b = Buffer.from(expected, 'utf8');
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
      }
      wssAgent.handleUpgrade(request, socket, head, (ws) => {
        wssAgent.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  const agentWsAlive = new WeakMap<WebSocket, boolean>();
  wssAgent.on('connection', (ws) => {
    agentWsAlive.set(ws, true);
    ws.on('pong', () => agentWsAlive.set(ws, true));
    desktopStore.logActivity(
      'system',
      'real_win10_agent',
      'Windows 10 Pro Agent connected',
      'Live stream & MCP hardware bridge active',
      'ok',
      4,
    );
    realWin10Bridge.attachAgent(ws);
  });

  const broadcastAll = (payloadObj: Record<string, unknown>) => {
    const payload = JSON.stringify(payloadObj);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  };

  const broadcastFrame = (payloadObj: Record<string, unknown>) => {
    const payload = JSON.stringify(payloadObj);
    for (const client of wss.clients) {
      if (shouldSendToWsClient(client.readyState, client.bufferedAmount, 512 * 1024)) {
        client.send(payload);
      }
    }
  };

  const wsAlive = new WeakMap<WebSocket, boolean>();
  const wsHeartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (wsAlive.get(client) === false) {
        client.terminate();
        continue;
      }
      wsAlive.set(client, false);
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    }
    for (const client of wssAgent.clients) {
      if (agentWsAlive.get(client) === false) {
        client.terminate();
        continue;
      }
      agentWsAlive.set(client, false);
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    }
  }, 15000);
  wsHeartbeat.unref();

  realWin10Bridge.onStatus((status) => {
    broadcastAll({ type: 'real_agent_status', status });
  });

  realWin10Bridge.onFrame((frame) => {
    broadcastFrame({ type: 'real_agent_frame', frame });
  });

  realWin10Bridge.onTarget((target) => {
    broadcastAll({ type: 'execution_target', target });
  });

  realLinuxDesktop.onStatus((status) => {
    broadcastAll({ type: 'linux_status', status });
  });

  realLinuxDesktop.onFrame((frame) => {
    broadcastFrame({ type: 'linux_frame', frame });
  });

  const speakerClients = new Set<WebSocket>();
  const micClients = new Set<WebSocket>();
  const linuxStreamClients = new Set<WebSocket>();
  const syncAudioCounts = () => {
    realLinuxDesktop.setAudioSubscriptionCounts(speakerClients.size, micClients.size);
  };
  const syncLinuxStreamCount = () => {
    realLinuxDesktop.setViewerCount(linuxStreamClients.size);
  };

  realLinuxDesktop.onAudio((chunk) => {
    if (speakerClients.size === 0) return;
    const payload = JSON.stringify({ type: 'linux_audio', ...chunk });
    for (const client of speakerClients) {
      if (shouldSendToWsClient(client.readyState, client.bufferedAmount, 128 * 1024)) {
        client.send(payload);
      }
    }
  });

  const broadcastState = () => {
    broadcastAll({ type: 'state', state: desktopStore.getState() });
  };

  let broadcastScheduled = false;
  desktopStore.subscribe(() => {
    if (broadcastScheduled) return;
    broadcastScheduled = true;
    queueMicrotask(() => {
      broadcastScheduled = false;
      broadcastState();
    });
  });

  wss.on('connection', (ws) => {
    wsAlive.set(ws, true);
    ws.on('pong', () => wsAlive.set(ws, true));
    desktopStore.setViewerCount(wss.clients.size);
    ws.send(JSON.stringify({ type: 'state', state: desktopStore.getState() }));
    ws.send(
      JSON.stringify({
        type: 'real_agent_status',
        status: realWin10Bridge.getStatus(),
      }),
    );
    ws.send(
      JSON.stringify({
        type: 'execution_target',
        target: realWin10Bridge.getExecutionTarget(),
      }),
    );
    const lastFrame = realWin10Bridge.getLatestFrame();
    if (lastFrame) {
      ws.send(JSON.stringify({ type: 'real_agent_frame', frame: lastFrame }));
    }

    ws.on('message', (raw) => {
      void (async () => {
        try {
          const msg = JSON.parse(String(raw)) as { type: string; [k: string]: unknown };
          switch (msg.type) {
            case 'user:open_app':
              desktopStore.openApp(
                String(msg.appId) as AppId,
                msg.payload as Record<string, unknown> | undefined,
                'user',
              );
              break;
            case 'user:focus_window':
              desktopStore.focusWin(String(msg.windowId));
              break;
            case 'user:close_window':
              desktopStore.closeWin(String(msg.windowId));
              break;
            case 'user:minimize_window':
              desktopStore.minimizeWin(String(msg.windowId));
              break;
            case 'user:maximize_window':
              desktopStore.maximizeWin(String(msg.windowId));
              break;
            case 'user:move_window':
              desktopStore.moveWin(String(msg.windowId), Number(msg.x), Number(msg.y));
              break;
            case 'user:resize_window':
              desktopStore.resizeWin(String(msg.windowId), Number(msg.width), Number(msg.height));
              break;
            case 'user:toggle_start':
              desktopStore.toggleStartMenu(
                typeof msg.open === 'boolean' ? msg.open : undefined,
              );
              break;
            case 'user:set_wallpaper':
              desktopStore.setWallpaper(String(msg.wallpaperId));
              break;
            case 'user:click':
              desktopStore.clickAt(
                Number(msg.x),
                Number(msg.y),
                msg.button === 'double' || msg.button === 'right' ? msg.button : 'left',
                'user',
              );
              break;
            case 'user:explorer_cd':
              desktopStore.setExplorerPath(String(msg.windowId), String(msg.path));
              break;
            case 'user:notepad_edit':
              desktopStore.updateNotepadContent(
                String(msg.windowId),
                String(msg.content ?? ''),
                typeof msg.filePath === 'string' ? msg.filePath : undefined,
                true,
              );
              break;
            case 'user:notepad_save':
              desktopStore.saveNotepad(String(msg.windowId));
              break;
            case 'user:powershell_run':
              await desktopStore.runPowerShell(String(msg.command ?? ''), String(msg.windowId));
              break;
            case 'user:edge_navigate':
              await desktopStore.navigateEdge(String(msg.url ?? ''), String(msg.windowId));
              break;
            case 'user:paint_stroke':
              desktopStore.addPaintStroke(
                msg.stroke as { color: string; width: number; points: Array<{ x: number; y: number }> },
                false,
                String(msg.windowId),
              );
              break;
            case 'user:paint_clear':
              desktopStore.clearPaint(String(msg.windowId));
              break;
            case 'user:calculator':
              desktopStore.updateCalculator(
                String(msg.windowId),
                String(msg.display ?? '0'),
                String(msg.expression ?? ''),
              );
              break;
            case 'user:settings_section':
              desktopStore.updateSettingsSection(
                String(msg.windowId),
                msg.section === 'personalization' || msg.section === 'mcp'
                  ? msg.section
                  : 'system',
              );
              break;
            case 'user:real_click':
              if (realWin10Bridge.getStatus().connected) {
                await realWin10Bridge.executeOnAgent('desktop_click', {
                  x: Number(msg.x ?? 0),
                  y: Number(msg.y ?? 0),
                  button: msg.button === 'right' || msg.button === 'double' ? msg.button : 'left',
                });
              }
              break;
            case 'user:real_type':
              if (realWin10Bridge.getStatus().connected) {
                await realWin10Bridge.executeOnAgent('desktop_type', {
                  text: String(msg.text ?? ''),
                  enter: Boolean(msg.enter),
                });
              }
              break;
            case 'user:real_scroll':
              if (realWin10Bridge.getStatus().connected) {
                await realWin10Bridge.executeOnAgent('desktop_scroll', {
                  x: Number(msg.x ?? 640),
                  y: Number(msg.y ?? 360),
                  direction: Number(msg.deltaY ?? 0) > 0 ? 'down' : 'up',
                  clicks: 3,
                });
              }
              break;
            case 'user:real_key':
              if (realWin10Bridge.getStatus().connected) {
                await realWin10Bridge.executeOnAgent('desktop_key', {
                  key: String(msg.key ?? 'Enter'),
                });
              }
              break;
            case 'user:real_unlock':
              if (realWin10Bridge.getStatus().connected) {
                await realWin10Bridge.executeOnAgent('unlock_pc', {
                  pin: typeof msg.pin === 'string' ? msg.pin : '',
                  wake: msg.wake !== false,
                });
              }
              break;
            case 'user:linux_move':
              await realLinuxDesktop.moveMouse(Number(msg.x ?? 0), Number(msg.y ?? 0));
              break;
            case 'user:linux_mouse_button':
              await realLinuxDesktop.mouseButton(
                msg.action === 'up' ? 'up' : 'down',
                Number(msg.x ?? 0),
                Number(msg.y ?? 0),
                msg.button === 'right' || msg.button === 'middle' ? msg.button : 'left',
              );
              break;
            case 'user:linux_drag':
              await realLinuxDesktop.drag(
                Number(msg.fromX ?? 0),
                Number(msg.fromY ?? 0),
                Number(msg.toX ?? 0),
                Number(msg.toY ?? 0),
                msg.button === 'right' || msg.button === 'middle' ? msg.button : 'left',
              );
              break;
            case 'user:linux_click':
              await realLinuxDesktop.click(
                Number(msg.x ?? 0),
                Number(msg.y ?? 0),
                msg.button === 'right' || msg.button === 'double' ? msg.button : 'left',
              );
              break;
            case 'user:linux_scroll':
              await realLinuxDesktop.scroll(
                Number(msg.x ?? 640),
                Number(msg.y ?? 360),
                Number(msg.deltaY ?? 0),
              );
              break;
            case 'user:linux_type':
              await realLinuxDesktop.typeText(String(msg.text ?? '').slice(0, 16384), Boolean(msg.enter));
              break;
            case 'user:linux_key':
              await realLinuxDesktop.pressKey(String(msg.key ?? 'Return').slice(0, 64));
              break;
            case 'user:linux_open_app':
              await realLinuxDesktop.openApp(
                String(msg.appId || 'powershell') as AppId,
                msg.payload as { filePath?: string; url?: string } | undefined,
              );
              break;
            case 'user:linux_stream_subscribe':
              if (msg.enabled) {
                linuxStreamClients.add(ws);
                ws.send(
                  JSON.stringify({
                    type: 'linux_status',
                    status: realLinuxDesktop.getStatus(),
                  }),
                );
                const latestLinuxFrame = realLinuxDesktop.getLatestFrame();
                if (latestLinuxFrame) {
                  ws.send(JSON.stringify({ type: 'linux_frame', frame: latestLinuxFrame }));
                }
              } else {
                linuxStreamClients.delete(ws);
              }
              syncLinuxStreamCount();
              break;
            case 'user:linux_audio_subscribe':
              if (msg.enabled) {
                speakerClients.add(ws);
              } else {
                speakerClients.delete(ws);
              }
              syncAudioCounts();
              break;
            case 'user:linux_mic_state':
              if (msg.enabled) {
                micClients.add(ws);
              } else {
                micClients.delete(ws);
              }
              syncAudioCounts();
              break;
            case 'user:linux_mic_audio':
              if (typeof msg.data === 'string' && msg.data.length > 0) {
                if (!micClients.has(ws)) {
                  micClients.add(ws);
                  syncAudioCounts();
                }
                realLinuxDesktop.pushMicAudioBase64(msg.data);
              }
              break;
          }
        } catch {
          // ignore malformed WS frames
        }
      })();
    });

    ws.on('close', () => {
      speakerClients.delete(ws);
      micClients.delete(ws);
      linuxStreamClients.delete(ws);
      syncAudioCounts();
      syncLinuxStreamCount();
      desktopStore.setViewerCount(wss.clients.size);
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    void (async () => {
      const resetResult = await resetSystemStorageOnDeploy().catch((err) => {
        console.error('[Deploy Reset] Storage reset failed:', (err as Error).message);
        return null;
      });
      if (resetResult?.resetPerformed) {
        console.log(
          `[Deploy Reset] Cleared ${resetResult.removedEntries} old storage entries (${resetResult.reason}, id=${resetResult.deployId || 'none'}) — writing fresh state.`,
        );
      }

      const preset = getActiveOsPreset();
      const storage = getPersistentStorageStatus();
      console.log(
        `${preset.name} VM server running on http://0.0.0.0:${PORT} | Persistent: ${storage.volumeProvider} (${storage.mountPath}) | RAM: ${storage.ramAllocation.allocatedRamMb} MB (${storage.ramAllocation.ramPercent}%)`,
      );
      realWin10Bridge.setExecutionTarget('linux');
      realLinuxDesktop.notifyStatusChanged();
      cleanTemplateDesktopShell();
      purgeNonKaliIsoFiles();

      const rawAutoBoot = String(process.env.AUTO_BOOT_VM ?? process.env.AUTO_BOOT_WIN8 ?? '1')
        .trim()
        .toLowerCase();
      const autoBootEnabled = rawAutoBoot !== '0' && rawAutoBoot !== 'false';
      const isProduction = process.env.NODE_ENV === 'production';
      const diskCfg = getConfiguredDiskUrl();

      if (isPreinstalledDiskOnDisk()) {
        if (autoBootEnabled) {
          console.log(`[Linux AutoBoot] Pre-installed disk found -> booting ${preset.name}...`);
          void realLinuxDesktop.startIsoInstallAndBoot().catch((err) => {
            console.error('[Linux AutoBoot] Startup boot failed:', (err as Error).message);
          });
        }
      } else if (diskCfg.url) {
        console.log(`[Linux Disk] Pre-fetching disk from ${diskCfg.source} URL...`);
        void triggerPreinstalledDiskDownloadBackground()
          .then(() => {
            if (autoBootEnabled) {
              void realLinuxDesktop.startIsoInstallAndBoot().catch(() => {});
            }
          })
          .catch((err) => {
            console.error('[Linux Disk] Background prefetch failed:', (err as Error).message);
          });
      } else if (autoBootEnabled && isProduction) {
        console.log(
          `[Linux AutoBoot] Starting ${preset.name} with ${storage.ramAllocation.ramPercent}% persistent storage (${storage.ramAllocation.allocatedRamMb} MB) allocated to RAM...`,
        );
        void realLinuxDesktop.startIsoInstallAndBoot().catch((err) => {
          console.error('[Linux AutoBoot] Startup failed:', (err as Error).message);
        });
      }
    })();
  });

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Received ${signal}, stopping QEMU VM cleanly...`);
    try {
      realLinuxDesktop.shutdown();
    } catch {
      // ignore
    }
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2500).unref();
  };
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

void startServer();
