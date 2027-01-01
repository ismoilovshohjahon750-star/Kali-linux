import { exec, execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { promisify } from 'node:util';
import {
  buildNonInteractiveAptInstallCmd,
  createInitialLinuxStatus,
  resolveQemuBootOrder,
  shouldBroadcastFrame,
  type LinuxDesktopStatus,
  type RealAgentFrame,
} from '../desktop/bridge.ts';
import type { AppId } from '../desktop/types.ts';
import {
  cleanTemplateDesktopShell,
  ensureKaliIsoDownloaded,
  ensureQemuInstalled,
  ensureWin8DiskReady,
  getActiveDiskPath,
  getActiveIsoPath,
  getActiveOsId,
  getActiveOsPreset,
  getActiveRamBackingPath,
  getConfiguredDiskBus,
  getConfiguredDiskUrl,
  isDiskDownloadActive,
  isIsoDownloadActive,
  isPreinstalledDiskOnDisk,
  readDiskDownloadProgress,
  readIsoDownloadError,
  readIsoTotalBytes,
  readMemInfoMb,
  resetWin8DiskForReinstall,
  triggerKaliIsoDownloadBackground,
  triggerPreinstalledDiskDownloadBackground,
} from './kaliOffload.ts';
import { getPersistentStorageStatus } from './persistentStorage.ts';
import {
  DEFAULT_LINUX_OS_ID,
  buildQemuLaunchProfiles,
  computeIsoDownloadPercent,
  computeSafeGuestRamMb,
  extractQemuErrorDetail,
  formatDiskDownloadStageText,
  formatIsoDownloadStageText,
  isLinuxIsoComplete,
  isPreinstalledDiskReady,
  parseIsoDownloadError,
  type LinuxVmOsId,
} from '../utils/qemuLaunchLogic.ts';
import {
  buildQmpSendKeyCommand,
  charToQmpKeyChord,
  keyNameToQmpKeyChord,
} from '../utils/qemuQmpKeymap.ts';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const DISPLAY = ':99';
const SCREEN_W = 1280;
const SCREEN_H = 720;
const ROOT_BG_HEX = '#03060C';
const QMP_SOCKET_PATH = '/tmp/kali-qemu-qmp.sock';
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const FRAME_KEEPALIVE_MS = 6000;
const FFMPEG_IDLE_GRACE_MS = 15000;

type StatusListener = (status: LinuxDesktopStatus) => void;
type FrameListener = (frame: RealAgentFrame) => void;
export interface LinuxAudioChunk {
  sampleRate: number;
  channels: number;
  data: string;
}
type AudioListener = (chunk: LinuxAudioChunk) => void;

class RealLinuxDesktopManager {
  private status: LinuxDesktopStatus = this.buildBaseStatus();
  private latestFrame: RealAgentFrame | null = null;
  private statusListeners = new Set<StatusListener>();
  private frameListeners = new Set<FrameListener>();
  private audioListeners = new Set<AudioListener>();

  private xvfbProc: ChildProcess | null = null;
  private qemuProc: ChildProcess | null = null;
  private qemuWindowId: string | null = null;
  private ffmpegProc: ChildProcess | null = null;
  private viewerCount = 0;
  private ffmpegIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private ffmpegRespawnTimer: ReturnType<typeof setTimeout> | null = null;
  private bootTimers: Array<ReturnType<typeof setTimeout>> = [];
  private frameTimes: number[] = [];
  private lastBroadcastJpeg: Buffer | null = null;
  private lastBroadcastAt = 0;
  private lastCapturedAt = 0;
  private startingPromise: Promise<LinuxDesktopStatus> | null = null;
  private installCorePromise: Promise<boolean> | null = null;
  private aptQueue: Promise<unknown> = Promise.resolve();
  private isoDownloadWatcher: ReturnType<typeof setInterval> | null = null;
  private isoDownloadAutoBoot = false;
  private lastIsoPartBytes = 0;
  private lastIsoPartAt = 0;
  private isoDownloadSpeedBps = 0;
  private windowFitWatchdog: ReturnType<typeof setInterval> | null = null;
  private intentionalStop = false;
  private captureInFlight: Promise<RealAgentFrame> | null = null;
  private inputQueue: Promise<unknown> = Promise.resolve();
  private qmpSocket: net.Socket | null = null;
  private qmpConnectPromise: Promise<net.Socket | null> | null = null;
  private qmpBuffer = '';
  private qmpReady = false;
  private qmpPendingResolvers: Array<{
    resolve: (msg: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  private readLiveIsoProgress(osOverride?: LinuxVmOsId): {
    isoReady: boolean;
    downloadedBytes: number;
    totalBytes: number;
    percent: number;
  } {
    const osId = getActiveOsId(osOverride);
    const preset = getActiveOsPreset(osId);
    const isoPath = getActiveIsoPath(osId);
    const totalBytes = readIsoTotalBytes(osId);
    try {
      if (fs.existsSync(isoPath)) {
        const st = fs.statSync(isoPath);
        const meetsExpected = totalBytes <= 0 || st.size >= totalBytes;
        if (st.isFile() && isLinuxIsoComplete(st.size, osId) && meetsExpected) {
          return {
            isoReady: true,
            downloadedBytes: st.size,
            totalBytes: Math.max(totalBytes, st.size),
            percent: 100,
          };
        }
      }
      const partPath = `${isoPath}.part`;
      if (fs.existsSync(partPath)) {
        const st = fs.statSync(partPath);
        if (st.isFile() && st.size > 0) {
          return {
            isoReady: false,
            downloadedBytes: st.size,
            totalBytes,
            percent: computeIsoDownloadPercent(st.size, totalBytes, false),
          };
        }
      }
    } catch {
      // ignore transient stat errors
    }
    return {
      isoReady: false,
      downloadedBytes: 0,
      totalBytes,
      percent: 0,
    };
  }

  private buildBaseStatus(osOverride?: LinuxVmOsId): LinuxDesktopStatus {
    const osId = getActiveOsId(osOverride);
    const preset = getActiveOsPreset(osId);
    const storage = getPersistentStorageStatus(osId);
    const isoProgress = this.readLiveIsoProgress(osId);
    const mem = readMemInfoMb();
    const availRamMb = mem.availableRamMb || mem.totalRamMb || 1024;
    const vmRamMb =
      preset.id === 'corelinux' && availRamMb <= 768
        ? 128
        : availRamMb <= 512
          ? 192
          : computeSafeGuestRamMb(availRamMb, preset.maxRamMb);
    return {
      ...createInitialLinuxStatus(isoProgress.isoReady, osId),
      osId: preset.id,
      osName: preset.name,
      isoReady: isoProgress.isoReady,
      isoDownloading: Boolean(this.isoDownloadWatcher) && !isoProgress.isoReady,
      isoDownloadPercent: isoProgress.isoReady ? 100 : isoProgress.downloadedBytes > 0 ? isoProgress.percent : null,
      isoDownloadedBytes: isoProgress.downloadedBytes,
      isoTotalBytes: isoProgress.totalBytes,
      isoDownloadSpeedBps: this.isoDownloadSpeedBps,
      allocatedRamMb: vmRamMb,
      ramStoragePercent: 0,
      persistentStorageProvider: storage.volumeProvider,
      cloudStorageProvider: storage.activeCloudProvider,
    };
  }

  private hasIsoOnDisk(osOverride?: LinuxVmOsId): boolean {
    return this.readLiveIsoProgress(osOverride).isoReady;
  }

  private isPreinstalledDiskMode(): boolean {
    return Boolean(getConfiguredDiskUrl().url) || isPreinstalledDiskOnDisk();
  }

  getStatus(): LinuxDesktopStatus {
    const osId = getActiveOsId();
    const preset = getActiveOsPreset(osId);
    const storage = getPersistentStorageStatus(osId);
    const preinstalledDiskMode = this.isPreinstalledDiskMode();
    const isoProgress = this.readLiveIsoProgress(osId);
    const diskProgress = preinstalledDiskMode ? readDiskDownloadProgress(osId) : null;
    const diskReady = preinstalledDiskMode ? isPreinstalledDiskOnDisk(osId) : false;

    const downloadedBytes = preinstalledDiskMode
      ? diskReady
        ? diskProgress?.totalBytes || preset.expectedBytes
        : diskProgress?.partSizeBytes || 0
      : isoProgress.downloadedBytes;
    const totalBytes = preinstalledDiskMode
      ? Math.max(diskProgress?.totalBytes || preset.expectedBytes, downloadedBytes || 1)
      : isoProgress.totalBytes;
    const isComplete = preinstalledDiskMode ? diskReady : isoProgress.isoReady;
    const isoDownloading = Boolean(this.isoDownloadWatcher) && !isComplete;
    const isoDownloadPercent = isComplete
      ? 100
      : isoDownloading || downloadedBytes > 0
        ? computeIsoDownloadPercent(downloadedBytes, totalBytes, false)
        : null;

    const mem = readMemInfoMb();
    const availRamMb = mem.availableRamMb || mem.totalRamMb || 1024;
    const vmRamMb =
      preset.id === 'corelinux' && availRamMb <= 768
        ? 128
        : availRamMb <= 512
          ? 192
          : computeSafeGuestRamMb(availRamMb, preset.maxRamMb);
    return {
      ...this.status,
      osId: preset.id,
      osName: preset.name,
      allocatedRamMb: this.status.running && this.status.allocatedRamMb ? this.status.allocatedRamMb : vmRamMb,
      ramStoragePercent: 0,
      persistentStorageProvider: storage.volumeProvider,
      cloudStorageProvider: storage.activeCloudProvider,
      isoReady: isComplete,
      isoDownloading,
      isoDownloadPercent,
      isoDownloadedBytes: downloadedBytes,
      isoTotalBytes: totalBytes,
      isoDownloadSpeedBps: isoDownloading ? this.isoDownloadSpeedBps : 0,
      preinstalledDiskMode,
      vmRunning: Boolean(this.qemuProc && this.qemuProc.exitCode === null),
    };
  }

  getLatestFrame(): RealAgentFrame | null {
    return this.latestFrame;
  }

  onStatus(fn: StatusListener): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  onFrame(fn: FrameListener): () => void {
    this.frameListeners.add(fn);
    return () => this.frameListeners.delete(fn);
  }

  onAudio(fn: AudioListener): () => void {
    this.audioListeners.add(fn);
    return () => this.audioListeners.delete(fn);
  }

  private emitStatus() {
    const snap = this.getStatus();
    for (const fn of this.statusListeners) fn(snap);
  }

  notifyStatusChanged(): void {
    this.emitStatus();
  }

  setViewerCount(count: number): void {
    const prevCount = this.viewerCount;
    const nextCount = Math.max(0, Math.floor(count));
    this.viewerCount = nextCount;

    if (nextCount > 0) {
      if (this.ffmpegIdleTimer) {
        clearTimeout(this.ffmpegIdleTimer);
        this.ffmpegIdleTimer = null;
      }
      if (this.status.running) {
        if (!this.ffmpegProc) {
          this.startFfmpegGrabber();
        }
        if (prevCount === 0) {
          void this.captureScreenshotFrame(true).catch(() => {});
        }
      }
      return;
    }

    if (this.ffmpegIdleTimer) {
      clearTimeout(this.ffmpegIdleTimer);
    }
    this.ffmpegIdleTimer = setTimeout(() => {
      this.ffmpegIdleTimer = null;
      if (this.viewerCount === 0 && this.ffmpegProc) {
        const proc = this.ffmpegProc;
        this.ffmpegProc = null;
        this.frameTimes = [];
        proc.kill('SIGTERM');
        if (this.status.fps !== 0) {
          this.status = { ...this.status, fps: 0 };
          this.emitStatus();
        }
      }
    }, FFMPEG_IDLE_GRACE_MS);
    this.ffmpegIdleTimer.unref?.();
  }

  setAudioSubscriptionCounts(_speakerCount: number, _micCount: number): void {
    // Pure QEMU ISO mode streams video directly.
  }

  pushMicAudioBase64(_base64Pcm: string): void {
    // Unused in bare QEMU ISO mode.
  }

  private emitFrame(jpeg: Buffer, force = false): RealAgentFrame {
    const now = Date.now();
    this.lastCapturedAt = now;
    const shouldEmit =
      force ||
      !this.latestFrame ||
      shouldBroadcastFrame(
        this.lastBroadcastJpeg,
        jpeg,
        now - this.lastBroadcastAt,
        FRAME_KEEPALIVE_MS,
      );

    if (!shouldEmit && this.latestFrame) {
      return this.latestFrame;
    }

    const frame: RealAgentFrame = {
      mimeType: 'image/jpeg',
      width: SCREEN_W,
      height: SCREEN_H,
      data: jpeg.toString('base64'),
      cursorX: 0,
      cursorY: 0,
      timestamp: now,
    };
    this.latestFrame = frame;
    this.lastBroadcastJpeg = Buffer.from(jpeg);
    this.lastBroadcastAt = now;
    for (const fn of this.frameListeners) fn(frame);
    return frame;
  }

  private async pushLiveFrame(delayMs = 80): Promise<void> {
    if (!this.status.running) return;
    try {
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (!this.status.running) return;
      if (this.ffmpegProc && Date.now() - this.lastCapturedAt < 220) {
        return;
      }
      await this.captureScreenshotFrame(true);
    } catch {
      // ignore transient scrot errors
    }
  }

  private env(extra?: Record<string, string>): NodeJS.ProcessEnv {
    try {
      fs.mkdirSync('/tmp/runtime-root', { recursive: true, mode: 0o700 });
    } catch {
      // ignore
    }
    return {
      ...process.env,
      DISPLAY,
      HOME: '/root',
      XDG_RUNTIME_DIR: '/tmp/runtime-root',
      ...(extra ?? {}),
    };
  }

  private clearIsoDownloadWatcher(): void {
    if (this.isoDownloadWatcher) {
      clearInterval(this.isoDownloadWatcher);
      this.isoDownloadWatcher = null;
    }
    this.isoDownloadAutoBoot = false;
    this.isoDownloadSpeedBps = 0;
  }

  notifyIsoDownloadStarted(osId: LinuxVmOsId = DEFAULT_LINUX_OS_ID): void {
    if (this.hasIsoOnDisk(osId)) {
      this.emitStatus();
      return;
    }
    if (!this.isoDownloadWatcher) {
      this.startIsoDownloadWatcher(false, osId, false);
    } else {
      this.emitStatus();
    }
  }

  private startIsoDownloadWatcher(
    forceIsoBoot: boolean,
    osId: LinuxVmOsId,
    autoBootOnComplete = true,
  ): void {
    this.clearIsoDownloadWatcher();
    this.isoDownloadAutoBoot = autoBootOnComplete;
    const preset = getActiveOsPreset(osId);
    const isoPath = getActiveIsoPath(osId);
    const partPath = `${isoPath}.part`;
    let lastLoggedAt = 0;
    let autoResumeCount = 0;

    try {
      this.lastIsoPartBytes = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    } catch {
      this.lastIsoPartBytes = 0;
    }
    this.lastIsoPartAt = Date.now();
    this.isoDownloadSpeedBps = 0;

    const updateProgress = async () => {
      if (this.hasIsoOnDisk(osId)) {
        const shouldAutoBoot = this.isoDownloadAutoBoot;
        const liveIso = this.readLiveIsoProgress(osId);
        this.clearIsoDownloadWatcher();
        this.status = {
          ...this.status,
          isoReady: true,
          isoDownloading: false,
          isoDownloadPercent: 100,
          isoDownloadedBytes: liveIso.downloadedBytes,
          isoTotalBytes: liveIso.totalBytes,
          isoDownloadSpeedBps: 0,
          stageText: shouldAutoBoot
            ? `${preset.name} ISO tayyor (100%) — ishga tushirilmoqda...`
            : `${preset.name} ISO tayyor (100%).`,
          error: null,
        };
        this.emitStatus();
        if (shouldAutoBoot) {
          console.log(
            `[Linux VM] ${preset.name} ISO tayyor -> ish stolini ishga tushirish boshlanmoqda...`,
          );
          void this.startIsoInstallAndBoot({ forceIsoBoot, osId }).catch(() => {});
        }
        return;
      }

      let partBytes = 0;
      try {
        if (fs.existsSync(partPath)) {
          partBytes = fs.statSync(partPath).size;
        }
      } catch {
        partBytes = 0;
      }

      const now = Date.now();
      const elapsedSec = (now - this.lastIsoPartAt) / 1000;
      if (elapsedSec >= 0.5) {
        const deltaBytes = partBytes - this.lastIsoPartBytes;
        if (deltaBytes > 0) {
          const instantBps = deltaBytes / elapsedSec;
          this.isoDownloadSpeedBps =
            this.isoDownloadSpeedBps > 0
              ? Math.round(this.isoDownloadSpeedBps * 0.65 + instantBps * 0.35)
              : Math.round(instantBps);
        } else if (elapsedSec >= 3) {
          this.isoDownloadSpeedBps = 0;
        }
        this.lastIsoPartBytes = partBytes;
        this.lastIsoPartAt = now;
      }

      const active = await isIsoDownloadActive();
      if (!active && !this.hasIsoOnDisk(osId)) {
        if (fs.existsSync(isoPath) && this.hasIsoOnDisk(osId)) {
          const shouldAutoBoot = this.isoDownloadAutoBoot;
          this.clearIsoDownloadWatcher();
          if (shouldAutoBoot) {
            console.log(`[Linux VM] ${preset.name} ISO tayyor -> ishga tushirilmoqda...`);
            void this.startIsoInstallAndBoot({ forceIsoBoot, osId }).catch(() => {});
          } else {
            this.emitStatus();
          }
          return;
        }
        const errMarker = readIsoDownloadError(osId);
        if (errMarker) {
          this.clearIsoDownloadWatcher();
          this.status = {
            ...this.buildBaseStatus(osId),
            phase: 'error',
            running: false,
            isoDownloading: false,
            stageText: null,
            error: parseIsoDownloadError(errMarker, preset.name),
          };
          this.emitStatus();
          return;
        }
        if (autoResumeCount < 3) {
          autoResumeCount += 1;
          console.warn(
            `[Linux VM] ${preset.name} ISO yuklash qayta davom ettirilmoqda (${autoResumeCount}/3)...`,
          );
          try {
            await triggerKaliIsoDownloadBackground(osId);
          } catch (resumeErr) {
            this.clearIsoDownloadWatcher();
            this.status = {
              ...this.buildBaseStatus(osId),
              phase: 'error',
              running: false,
              isoDownloading: false,
              stageText: null,
              error: (resumeErr as Error).message,
            };
            this.emitStatus();
          }
          return;
        }
        this.clearIsoDownloadWatcher();
        this.status = {
          ...this.buildBaseStatus(osId),
          phase: 'error',
          running: false,
          isoDownloading: false,
          stageText: null,
          error: `${preset.name} ISO yuklab olish to‘xtab qoldi. Qayta boshlash tugmasini bosing.`,
        };
        this.emitStatus();
        return;
      }

      const resolvedTotal = readIsoTotalBytes(osId);
      const stageText = formatIsoDownloadStageText(partBytes, osId, resolvedTotal);
      if (now - lastLoggedAt >= 20000) {
        lastLoggedAt = now;
        console.log(`[Linux VM] ${stageText}`);
      }

      this.status = {
        ...this.status,
        phase: this.isoDownloadAutoBoot ? 'installing' : this.status.phase,
        running: false,
        isoReady: false,
        isoDownloading: true,
        isoDownloadPercent: computeIsoDownloadPercent(partBytes, resolvedTotal, false),
        isoDownloadedBytes: partBytes,
        isoTotalBytes: resolvedTotal,
        isoDownloadSpeedBps: this.isoDownloadSpeedBps,
        stageText,
        error: null,
      };
      this.emitStatus();
    };

    void updateProgress();
    this.isoDownloadWatcher = setInterval(() => {
      void updateProgress();
    }, 1000);
    this.isoDownloadWatcher.unref?.();
  }

  private startDiskDownloadWatcher(osId: LinuxVmOsId): void {
    this.clearIsoDownloadWatcher();

    const updateProgress = async () => {
      if (isPreinstalledDiskOnDisk(osId)) {
        this.clearIsoDownloadWatcher();
        void this.startIsoInstallAndBoot({ osId }).catch(() => {});
        return;
      }

      const { partSizeBytes, totalBytes } = readDiskDownloadProgress(osId);
      const active = await isDiskDownloadActive();
      if (!active && !isPreinstalledDiskOnDisk(osId)) {
        this.clearIsoDownloadWatcher();
        this.status = {
          ...this.buildBaseStatus(osId),
          phase: 'error',
          error:
            'Tayyor Linux diski (.qcow2) yuklab olish to‘xtab qoldi. Havolani tekshiring va qayta boshlang.',
        };
        this.emitStatus();
        return;
      }

      this.status = {
        ...this.status,
        phase: 'installing',
        running: false,
        isoReady: false,
        stageText: formatDiskDownloadStageText(partSizeBytes, totalBytes),
        error: null,
      };
      this.emitStatus();
    };

    void updateProgress();
    this.isoDownloadWatcher = setInterval(() => {
      void updateProgress();
    }, 2500);
    this.isoDownloadWatcher.unref?.();
  }

  private spawnSafe(cmd: string, args: string[], opts: SpawnOptions): ChildProcess {
    const child = spawn(cmd, args, opts);
    child.on('error', (err) => {
      console.error(`[Linux QEMU] Spawn error (${cmd}):`, (err as Error).message);
    });
    return child;
  }

  private async hasBinary(name: string): Promise<boolean> {
    try {
      await execFileAsync('which', [name], { env: process.env });
      return true;
    } catch {
      return false;
    }
  }

  private runShellNoStdin(command: string, timeoutMs = 240000): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn('bash', ['-lc', command], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          DEBIAN_FRONTEND: 'noninteractive',
          DEBCONF_NONINTERACTIVE_SEEN: 'true',
          NEEDRESTART_MODE: 'a',
          UCF_FORCE_CONFFOLD: '1',
        },
      });
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`Timeout after ${timeoutMs}ms: ${stderr.slice(-300)}`));
      }, timeoutMs);

      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-8192);
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(stderr.trim() || `Exit code ${code}`));
          return;
        }
        resolve();
      });
    });
  }

  private enqueueApt<T>(task: () => Promise<T>): Promise<T> {
    const run = this.aptQueue.then(task, task);
    this.aptQueue = run.catch(() => {});
    return run;
  }

  private async hasMinimalDisplayBinaries(): Promise<boolean> {
    const required = ['Xvfb', 'xdotool', 'scrot', 'xdpyinfo', 'xsetroot', 'ffmpeg'];
    const checks = await Promise.all(required.map((bin) => this.hasBinary(bin)));
    return checks.every(Boolean);
  }

  async checkInstalled(): Promise<boolean> {
    if (await this.hasMinimalDisplayBinaries()) {
      return true;
    }
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      this.status = {
        ...this.status,
        phase: 'error',
        running: false,
        stageText: null,
        error:
          'Xvfb / xdotool / scrot dasturlari ushbu muhitda o‘rnatilmagan va root ruxsati yo‘q. Docker / Render muhitida ishga tushiring.',
      };
      this.emitStatus();
      return false;
    }
    if (this.installCorePromise) return this.installCorePromise;

    this.installCorePromise = this.enqueueApt(async () => {
      try {
        if (await this.hasMinimalDisplayBinaries()) return true;
        await this.runShellNoStdin(
          buildNonInteractiveAptInstallCmd([
            'xvfb',
            'xdotool',
            'scrot',
            'x11-utils',
            'x11-xserver-utils',
            'ffmpeg',
          ]),
          240000,
        );
        return await this.hasMinimalDisplayBinaries();
      } catch (err) {
        this.status = {
          ...this.status,
          phase: 'error',
          running: false,
          error: `X11 / FFmpeg o‘rnatish xatoligi: ${(err as Error).message.slice(0, 240)}`,
        };
        this.emitStatus();
        return false;
      } finally {
        this.installCorePromise = null;
      }
    });

    return this.installCorePromise;
  }

  private enqueueInput<T>(task: () => Promise<T>): Promise<T> {
    const run = this.inputQueue.then(task, task);
    this.inputQueue = run.catch(() => {});
    return run;
  }

  private closeQmpSocket(removeFile = false): void {
    const sock = this.qmpSocket;
    this.qmpSocket = null;
    this.qmpConnectPromise = null;
    this.qmpReady = false;
    this.qmpBuffer = '';

    const pending = this.qmpPendingResolvers.splice(0, this.qmpPendingResolvers.length);
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('QMP socket closed'));
    }

    if (sock && !sock.destroyed) {
      try {
        sock.destroy();
      } catch {
        // ignore socket destroy error
      }
    }

    if (removeFile) {
      try {
        fs.rmSync(QMP_SOCKET_PATH, { force: true });
      } catch {
        // ignore stale socket cleanup error
      }
    }
  }

  private handleQmpLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if ('event' in parsed) {
      return;
    }
    const next = this.qmpPendingResolvers.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve(parsed);
    }
  }

  private waitNextQmpResponse(timeoutMs = 1500): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.qmpPendingResolvers.indexOf(entry);
          if (idx >= 0) this.qmpPendingResolvers.splice(idx, 1);
          reject(new Error('QMP response timeout'));
        }, timeoutMs),
      };
      entry.timer.unref?.();
      this.qmpPendingResolvers.push(entry);
    });
  }

  private ensureQmpConnected(): Promise<net.Socket | null> {
    if (!this.qemuProc || this.qemuProc.exitCode !== null) {
      return Promise.resolve(null);
    }
    if (this.qmpSocket && !this.qmpSocket.destroyed && this.qmpReady) {
      return Promise.resolve(this.qmpSocket);
    }
    if (this.qmpConnectPromise) {
      return this.qmpConnectPromise;
    }
    if (!fs.existsSync(QMP_SOCKET_PATH)) {
      return Promise.resolve(null);
    }

    const connectTask = new Promise<net.Socket | null>((resolve) => {
      let settled = false;
      const finish = (sock: net.Socket | null) => {
        if (settled) return;
        settled = true;
        this.qmpConnectPromise = null;
        resolve(sock);
      };

      const socket = net.createConnection(QMP_SOCKET_PATH);
      this.qmpSocket = socket;
      this.qmpBuffer = '';
      this.qmpReady = false;

      const greetingPromise = this.waitNextQmpResponse(1500);

      socket.on('data', (chunk: Buffer) => {
        this.qmpBuffer += chunk.toString('utf8');
        let idx = this.qmpBuffer.indexOf('\n');
        while (idx !== -1) {
          const line = this.qmpBuffer.slice(0, idx);
          this.qmpBuffer = this.qmpBuffer.slice(idx + 1);
          this.handleQmpLine(line);
          idx = this.qmpBuffer.indexOf('\n');
        }
      });

      socket.on('error', () => {
        if (this.qmpSocket === socket) {
          this.closeQmpSocket(false);
        }
        finish(null);
      });

      socket.on('close', () => {
        if (this.qmpSocket === socket) {
          this.closeQmpSocket(false);
        }
        finish(null);
      });

      void greetingPromise
        .then(async (greeting) => {
          if (!('QMP' in greeting) || this.qmpSocket !== socket || socket.destroyed) {
            this.closeQmpSocket(false);
            finish(null);
            return;
          }
          const capsPromise = this.waitNextQmpResponse(1500);
          socket.write('{"execute":"qmp_capabilities"}\n');
          const capsResp = await capsPromise;
          if ('return' in capsResp && this.qmpSocket === socket && !socket.destroyed) {
            this.qmpReady = true;
            finish(socket);
            return;
          }
          this.closeQmpSocket(false);
          finish(null);
        })
        .catch(() => {
          if (this.qmpSocket === socket) {
            this.closeQmpSocket(false);
          }
          finish(null);
        });
    });

    this.qmpConnectPromise = connectTask;
    return connectTask;
  }

  private async sendQmpCommand(
    payload: object,
    timeoutMs = 1500,
  ): Promise<boolean> {
    const socket = await this.ensureQmpConnected();
    if (!socket || socket.destroyed || !this.qmpReady) return false;
    try {
      const respPromise = this.waitNextQmpResponse(timeoutMs);
      socket.write(`${JSON.stringify(payload)}\n`);
      const resp = await respPromise;
      return 'return' in resp;
    } catch {
      this.closeQmpSocket(false);
      return false;
    }
  }

  private async sendQmpKeyChord(chord: string[], holdTimeMs = 18): Promise<boolean> {
    if (!chord.length) return false;
    return this.sendQmpCommand(buildQmpSendKeyCommand(chord, holdTimeMs));
  }

  private async focusQemuWindow(): Promise<void> {
    const env = this.env();
    this.qemuWindowId = null;
    if (this.qemuProc?.pid) {
      try {
        const { stdout } = await execFileAsync(
          'xdotool',
          ['search', '--onlyvisible', '--pid', String(this.qemuProc.pid)],
          { env },
        );
        const found = stdout.trim().split(/\s+/).filter(Boolean).pop();
        if (found) {
          this.qemuWindowId = found;
        }
      } catch {
        // ignore
      }
    }
    if (!this.qemuWindowId) {
      const targetTitle = getActiveOsPreset().windowTitle;
      try {
        const { stdout } = await execFileAsync(
          'xdotool',
          ['search', '--onlyvisible', '--name', targetTitle],
          { env },
        );
        const found = stdout.trim().split(/\s+/).filter(Boolean).pop();
        if (found) {
          this.qemuWindowId = found;
        }
      } catch {
        // ignore
      }
    }
    if (!this.qemuWindowId) return;
    try {
      await execFileAsync('xdotool', ['windowfocus', this.qemuWindowId], { env });
    } catch {
      try {
        await execFileAsync('xdotool', ['windowactivate', this.qemuWindowId], { env });
      } catch {
        // ignore
      }
    }
  }

  private async fitAndFocusQemuWindow(wid: string, envOverride?: NodeJS.ProcessEnv): Promise<void> {
    const env = envOverride ?? this.env();
    try {
      await execFileAsync(
        'xdotool',
        ['windowmove', wid, '0', '0', 'windowsize', wid, String(SCREEN_W), String(SCREEN_H)],
        { env },
      );
    } catch {
      // ignore transient X11 errors
    }
    try {
      await execFileAsync('xdotool', ['windowfocus', wid], { env });
    } catch {
      // ignore
    }
  }

  private clearWindowFitWatchdog(): void {
    if (this.windowFitWatchdog) {
      clearInterval(this.windowFitWatchdog);
      this.windowFitWatchdog = null;
    }
  }

  private startWindowFitWatchdog(): void {
    this.clearWindowFitWatchdog();
    this.windowFitWatchdog = setInterval(() => {
      if (!this.status.running || !this.qemuProc || this.qemuProc.exitCode !== null) {
        this.clearWindowFitWatchdog();
        return;
      }
      const wid = this.qemuWindowId;
      if (!wid) return;
      void execFileAsync('xdotool', ['getwindowgeometry', wid], { env: this.env() })
        .then(({ stdout }) => {
          const match = stdout.match(/Geometry:\s+(\d+)x(\d+)/);
          const posMatch = stdout.match(/Position:\s+(-?\d+),(-?\d+)/);
          const w = match ? Number(match[1]) : 0;
          const h = match ? Number(match[2]) : 0;
          const x = posMatch ? Number(posMatch[1]) : 0;
          const y = posMatch ? Number(posMatch[2]) : 0;
          if (w !== SCREEN_W || h !== SCREEN_H || x !== 0 || y !== 0) {
            return this.fitAndFocusQemuWindow(wid);
          }
        })
        .catch(() => {});
    }, 3500);
    this.windowFitWatchdog.unref?.();
  }

  private async stopLegacyDesktopShellProcesses(): Promise<void> {
    cleanTemplateDesktopShell();
    const stale = ['xfdesktop', 'xfce4-panel', 'xfwm4', 'xfsettingsd', 'pcmanfm', 'tint2', 'openbox'];
    for (const procName of stale) {
      await execFileAsync('pkill', ['-x', procName]).catch(() => {});
    }
  }

  async startIsoInstallAndBoot(opts?: {
    forceIsoBoot?: boolean;
    resetDisk?: boolean;
    osId?: LinuxVmOsId;
  }): Promise<LinuxDesktopStatus> {
    const activeOsId = getActiveOsId(opts?.osId);
    const preset = getActiveOsPreset(activeOsId);

    if (opts?.resetDisk) {
      this.shutdown();
      await new Promise((r) => setTimeout(r, 250));
    }
    if (this.status.running && this.qemuProc && this.qemuProc.exitCode === null) {
      return this.getStatus();
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }
    if (this.isoDownloadWatcher && !opts?.forceIsoBoot && !opts?.resetDisk) {
      this.isoDownloadAutoBoot = true;
      return this.getStatus();
    }

    this.intentionalStop = false;
    this.startingPromise = (async () => {
      try {
        this.latestFrame = null;
        this.lastBroadcastJpeg = null;
        this.qemuWindowId = null;
        this.frameTimes = [];
        this.lastCapturedAt = 0;

        const isoPath = getActiveIsoPath(activeOsId);
        const diskPath = getActiveDiskPath(activeOsId);
        const startMem = readMemInfoMb();
        const startVmRamMb = computeSafeGuestRamMb(
          startMem.availableRamMb || startMem.totalRamMb || 1024,
          preset.maxRamMb,
        );

        this.status = {
          ...this.buildBaseStatus(activeOsId),
          phase: 'installing',
          stageText: opts?.resetDisk
            ? `${preset.name} virtual diski tozalanmoqda...`
            : `${preset.name} muhiti tayyorlanmoqda (${startVmRamMb} MB konteyner RAM)...`,
        };
        this.emitStatus();

        await this.stopLegacyDesktopShellProcesses();

        const displayOk = await this.checkInstalled();
        if (!displayOk) {
          throw new Error(this.status.error || 'Ekran va oqim paketlarini tayyorlab bo‘lmadi.');
        }

        this.status = {
          ...this.status,
          phase: 'installing',
          stageText: `QEMU virtualizator va ${preset.name} virtual diski tayyorlanmoqda...`,
        };
        this.emitStatus();

        await ensureQemuInstalled();
        if (this.intentionalStop) {
          this.cleanupAllProcesses();
          return this.getStatus();
        }

        const diskCfg = getConfiguredDiskUrl();
        const usePreinstalledDisk =
          !opts?.forceIsoBoot &&
          !opts?.resetDisk &&
          (Boolean(diskCfg.url) || isPreinstalledDiskOnDisk(activeOsId));

        if (usePreinstalledDisk) {
          this.status = {
            ...this.status,
            phase: 'installing',
            stageText: 'Tayyor Linux diski (.qcow2) tekshirilmoqda...',
          };
          this.emitStatus();

          if (!isPreinstalledDiskOnDisk(activeOsId)) {
            await triggerPreinstalledDiskDownloadBackground({ osId: activeOsId });
            const progress = readDiskDownloadProgress(activeOsId);
            this.status = {
              ...this.status,
              phase: 'installing',
              running: false,
              isoReady: false,
              stageText: formatDiskDownloadStageText(progress.partSizeBytes, progress.totalBytes),
              error: null,
            };
            this.emitStatus();
            this.startDiskDownloadWatcher(activeOsId);
            return this.getStatus();
          }

          this.clearIsoDownloadWatcher();
          this.status = {
            ...this.status,
            isoReady: true,
            phase: 'installing',
            stageText: `Tayyor ${preset.name} diski ishga tushirilmoqda...`,
          };
          this.emitStatus();
        } else {
          this.status = {
            ...this.status,
            phase: 'installing',
            stageText: `${preset.name} ISO fayli tekshirilmoqda...`,
          };
          this.emitStatus();

          await ensureKaliIsoDownloaded(activeOsId);
          if (!this.hasIsoOnDisk(activeOsId)) {
            const partPath = `${isoPath}.part`;
            let partBytes = 0;
            try {
              if (fs.existsSync(partPath)) partBytes = fs.statSync(partPath).size;
            } catch {
              partBytes = 0;
            }
            this.status = {
              ...this.status,
              phase: 'installing',
              running: false,
              isoReady: false,
              stageText: formatIsoDownloadStageText(partBytes, activeOsId),
              error: null,
            };
            this.emitStatus();
            this.startIsoDownloadWatcher(Boolean(opts?.forceIsoBoot), activeOsId);
            return this.getStatus();
          }

          this.clearIsoDownloadWatcher();

          this.status = {
            ...this.status,
            isoReady: true,
            phase: 'installing',
            stageText: `${preset.name} (${startVmRamMb} MB konteyner RAM) ishga tushirilmoqda...`,
          };
          this.emitStatus();
        }

        // Reset bare Xvfb :99
        await execFileAsync('pkill', ['-f', `Xvfb ${DISPLAY}`]).catch(() => {});
        await new Promise((r) => setTimeout(r, 150));
        try {
          fs.rmSync('/tmp/.X99-lock', { force: true });
          fs.rmSync('/tmp/.X11-unix/X99', { force: true });
        } catch {
          // ignore
        }

        let xvfbExited: number | null = null;
        this.xvfbProc = this.spawnSafe(
          'Xvfb',
          [
            DISPLAY,
            '-screen',
            '0',
            `${SCREEN_W}x${SCREEN_H}x24`,
            '-ac',
            '+extension',
            'GLX',
            '+render',
            '-noreset',
          ],
          { stdio: 'ignore' },
        );
        this.xvfbProc.once('exit', (code) => {
          xvfbExited = code ?? 1;
        });

        let xReady = false;
        for (let i = 0; i < 30; i++) {
          if (xvfbExited !== null) {
            throw new Error(`Xvfb ekran serveri ishga tushmadi (kod: ${xvfbExited}).`);
          }
          try {
            await execFileAsync('xdpyinfo', [], { env: this.env() });
            xReady = true;
            break;
          } catch {
            await new Promise((r) => setTimeout(r, 120));
          }
        }
        if (!xReady) {
          throw new Error('Xvfb :99 displey ulanishiga javob bermadi.');
        }
        if (this.intentionalStop) {
          this.cleanupAllProcesses();
          return this.getStatus();
        }

        const baseEnv = this.env();
        await execFileAsync('xsetroot', ['-solid', ROOT_BG_HEX, '-cursor_name', 'left_ptr'], {
          env: baseEnv,
        }).catch(() => {});

        // Kill any stray QEMU process holding the qcow2 write lock before checking/creating disk
        await execFileAsync('pkill', ['-x', 'qemu-system-x86_64']).catch(() => {});
        for (let w = 0; w < 10; w++) {
          const alive = await execAsync('pgrep -x qemu-system-x86_64 || true')
            .then((r) => Boolean(r.stdout.trim()))
            .catch(() => false);
          if (!alive) break;
          await new Promise((r) => setTimeout(r, 150));
        }
        await execFileAsync('pkill', ['-9', '-x', 'qemu-system-x86_64']).catch(() => {});
        await new Promise((r) => setTimeout(r, 100));

        // Verify, reset, or create healthy qcow2 virtual disk on persistent storage
        if (opts?.resetDisk) {
          try {
            await resetWin8DiskForReinstall(activeOsId);
          } catch (diskErr) {
            throw new Error(`Virtual diskni tozalab bo‘lmadi: ${(diskErr as Error).message}`);
          }
        } else if (usePreinstalledDisk) {
          try {
            await execFileAsync('qemu-img', ['info', diskPath], { timeout: 10000 });
          } catch (diskErr) {
            throw new Error(
              `Tayyor Linux diski shikastlangan yoki qcow2 formatida emas: ${(diskErr as Error).message}`,
            );
          }
        } else {
          try {
            await ensureWin8DiskReady(activeOsId);
          } catch (diskErr) {
            throw new Error(`Virtual diskni yaratib bo‘lmadi: ${(diskErr as Error).message}`);
          }
        }

        let diskSizeBytes = 0;
        try {
          if (fs.existsSync(diskPath)) {
            diskSizeBytes = fs.statSync(diskPath).size;
          }
        } catch {
          diskSizeBytes = 0;
        }

        const bootFlag = usePreinstalledDisk
          ? 'order=cd'
          : resolveQemuBootOrder(diskSizeBytes, Boolean(opts?.forceIsoBoot));

        let isoSizeBytes = 0;
        if (!usePreinstalledDisk) {
          try {
            if (fs.existsSync(isoPath)) {
              isoSizeBytes = fs.statSync(isoPath).size;
            }
          } catch {
            isoSizeBytes = 0;
          }
        }

        // Always run QEMU in direct container RAM (never allocate qemu-ram.bin on persistent disk).
        this.cleanupRamBackingFile();
        const freshStorage = getPersistentStorageStatus(activeOsId);
        const memInfo = readMemInfoMb();
        const availRamMb = memInfo.availableRamMb || memInfo.totalRamMb || 1024;
        const profiles = buildQemuLaunchProfiles({
          isoPath: usePreinstalledDisk ? null : isoPath,
          diskPath,
          bootFlag,
          availableRamMb: availRamMb,
          allocatedRamMb: undefined,
          forceDiskBackedRam: false,
          disableDiskBackedRam: true,
          maxGuestRamMb: preset.id === 'corelinux' && availRamMb <= 768 ? 128 : preset.maxRamMb,
          osName: preset.windowTitle,
          cpuCount: Math.max(1, Math.min(2, os.cpus().length || 2)),
          ramBackingPath: freshStorage.ramBackingPath,
          isoSizeBytes,
          diskBus: getConfiguredDiskBus(),
          qmpSocketPath: QMP_SOCKET_PATH,
        });

        let launchedProc: ChildProcess | null = null;
        let launchedRamMb = profiles[0]?.ramMb ?? computeSafeGuestRamMb(availRamMb, preset.maxRamMb);
        let lastErrorDetail = 'kod: 1';

        for (let attemptIdx = 0; attemptIdx < profiles.length; attemptIdx++) {
          if (this.intentionalStop) {
            this.cleanupAllProcesses();
            return this.getStatus();
          }
          const profile = profiles[attemptIdx];
          const qemuEnv = this.env(profile.extraEnv);
          let qemuEarlyExit: number | null = null;
          let qemuStderr = '';

          this.closeQmpSocket(true);
          this.cleanupRamBackingFile();

          const qemuProc = this.spawnSafe('qemu-system-x86_64', profile.args, {
            env: qemuEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          this.qemuProc = qemuProc;

          qemuProc.stderr?.on('data', (chunk) => {
            const text = chunk.toString('utf8');
            qemuStderr = (qemuStderr + text).slice(-2500);
            console.error(`[QEMU ${profile.label} stderr]`, text.trim());
          });
          qemuProc.stdout?.on('data', (chunk) => {
            console.log(`[QEMU ${profile.label} stdout]`, chunk.toString('utf8').trim());
          });

          qemuProc.once('exit', (code, signal) => {
            qemuEarlyExit = code ?? (signal ? 137 : 0);
            if (this.qemuProc === qemuProc) {
              this.qemuProc = null;
              this.qemuWindowId = null;
              this.closeQmpSocket(true);
              this.clearWindowFitWatchdog();
              this.cleanupStreamingProcesses();
              this.cleanupRamBackingFile();
              const isPostBootExit = launchedProc === qemuProc;
              if (isPostBootExit) {
                this.latestFrame = null;
                this.lastBroadcastJpeg = null;
                const crashed =
                  !this.intentionalStop && (Boolean(signal) || (code !== null && code !== 0));
                const detailMsg =
                  signal === 'SIGKILL'
                    ? activeOsId !== 'corelinux' && (memInfo.totalRamMb || 0) < 768
                      ? 'xotira yetishmasligi (OOM / SIGKILL) — Core Linux 15 (18 MB, 128 MB RAM) ga o‘ting'
                      : 'xotira yetishmasligi (OOM / SIGKILL)'
                    : signal
                      ? `signal: ${signal}`
                      : extractQemuErrorDetail(qemuStderr, code);
                this.status = {
                  ...this.buildBaseStatus(activeOsId),
                  phase: crashed ? 'error' : 'idle',
                  error: crashed
                    ? `QEMU virtual mashina kutilmaganda to‘xtadi (${detailMsg}).`
                    : null,
                };
                this.emitStatus();
              }
            }
          });

          // Wait for QEMU window to map onto Xvfb :99 and fill 1280x720
          let mappedWindow = false;
          for (let i = 0; i < 45; i++) {
            if (qemuEarlyExit !== null) {
              lastErrorDetail = extractQemuErrorDetail(qemuStderr, qemuEarlyExit);
              console.warn(
                `[QEMU ${profile.label}] exited early (${lastErrorDetail}), trying fallback if available.`,
              );
              break;
            }
            if (qemuProc.pid) {
              try {
                let wid: string | undefined;
                try {
                  const { stdout } = await execFileAsync(
                    'xdotool',
                    ['search', '--onlyvisible', '--pid', String(qemuProc.pid)],
                    { env: qemuEnv },
                  );
                  wid = stdout.trim().split(/\s+/).filter(Boolean).pop();
                } catch {
                  const { stdout } = await execFileAsync(
                    'xdotool',
                    ['search', '--onlyvisible', '--name', preset.windowTitle],
                    { env: qemuEnv },
                  );
                  wid = stdout.trim().split(/\s+/).filter(Boolean).pop();
                }

                if (wid) {
                  this.qemuWindowId = wid;
                  mappedWindow = true;
                  await this.fitAndFocusQemuWindow(wid, qemuEnv);
                  break;
                }
              } catch {
                // window not visible yet
              }
            }
            await new Promise((r) => setTimeout(r, 200));
          }

          if (qemuEarlyExit === null) {
            launchedProc = qemuProc;
            launchedRamMb = profile.ramMb;
            if (!mappedWindow) {
              console.warn(
                `[QEMU ${profile.label}] running (pid ${qemuProc.pid}) without xdotool wid match.`,
              );
            }
            break;
          }

          if (this.qemuProc === qemuProc) {
            this.qemuProc = null;
          }
          await new Promise((r) => setTimeout(r, 200));
        }

        if (!launchedProc) {
          throw new Error(`QEMU ishga tushishda to‘xtab qoldi (${lastErrorDetail}).`);
        }
        if (this.intentionalStop) {
          this.cleanupAllProcesses();
          return this.getStatus();
        }

        if (this.viewerCount > 0) {
          this.startFfmpegGrabber();
        }

        this.status = {
          ...this.status,
          available: true,
          running: true,
          vmRunning: true,
          isoReady: true,
          osId: preset.id,
          osName: preset.name,
          allocatedRamMb: launchedRamMb,
          ramStoragePercent: 0,
          persistentStorageProvider: freshStorage.volumeProvider,
          cloudStorageProvider: freshStorage.activeCloudProvider,
          phase: 'running',
          stageText: null,
          error: null,
        };
        this.emitStatus();

        this.startWindowFitWatchdog();
        await this.captureScreenshotFrame(true).catch(() => {});

        // Automatically press Return at Kali Linux installer boot menu so Graphical Install starts immediately
        const shouldPressBootEnter =
          !usePreinstalledDisk &&
          (bootFlag === 'once=d' || !isPreinstalledDiskReady(diskSizeBytes));
        this.clearBootTimers();
        if (shouldPressBootEnter) {
          for (const delay of [3500, 6500]) {
            const t = setTimeout(() => {
              if (this.status.running && !this.intentionalStop) {
                void this.pressKey('Return').catch(() => {});
              }
            }, delay);
            t.unref?.();
            this.bootTimers.push(t);
          }
        }
        for (const refreshDelay of [800, 2000, 5000, 12000, 20000]) {
          const t = setTimeout(() => {
            if (this.status.running && !this.intentionalStop) {
              void this.captureScreenshotFrame(true).catch(() => {});
            }
          }, refreshDelay);
          t.unref?.();
          this.bootTimers.push(t);
        }

        return this.getStatus();
      } catch (err) {
        this.cleanupAllProcesses();
        this.latestFrame = null;
        this.lastBroadcastJpeg = null;
        this.status = {
          ...this.buildBaseStatus(activeOsId),
          phase: 'error',
          stageText: null,
          error: (err as Error).message,
        };
        this.emitStatus();
        return this.getStatus();
      } finally {
        this.startingPromise = null;
      }
    })();

    return this.startingPromise;
  }

  async ensureStarted(): Promise<LinuxDesktopStatus> {
    return this.startIsoInstallAndBoot();
  }

  private startFfmpegGrabber(): void {
    if (this.ffmpegProc) {
      const prev = this.ffmpegProc;
      this.ffmpegProc = null;
      prev.kill('SIGTERM');
    }

    const ff = this.spawnSafe(
      'ffmpeg',
      [
        '-loglevel',
        'error',
        '-threads',
        '1',
        '-fflags',
        'nobuffer',
        '-f',
        'x11grab',
        '-draw_mouse',
        '1',
        '-framerate',
        '8',
        '-video_size',
        `${SCREEN_W}x${SCREEN_H}`,
        '-i',
        DISPLAY,
        '-q:v',
        '10',
        '-flush_packets',
        '1',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ],
      { env: this.env(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    this.ffmpegProc = ff;

    let buffer = Buffer.alloc(0);

    ff.stdout?.on('data', (chunk: Buffer) => {
      if (!this.status.running || this.ffmpegProc !== ff) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 4 * 1024 * 1024) {
        buffer = Buffer.alloc(0);
        return;
      }
      while (true) {
        const start = buffer.indexOf(JPEG_SOI);
        if (start === -1) {
          buffer = Buffer.alloc(0);
          break;
        }
        const end = buffer.indexOf(JPEG_EOI, start + 2);
        if (end === -1) {
          if (start > 0) buffer = buffer.subarray(start);
          break;
        }
        const jpeg = buffer.subarray(start, end + 2);
        buffer = buffer.subarray(end + 2);
        if (!this.status.running || this.ffmpegProc !== ff) return;

        const now = Date.now();
        this.frameTimes = [...this.frameTimes.filter((t) => now - t < 2000), now];
        const fps = Math.round((this.frameTimes.length / 2) * 10) / 10;

        this.emitFrame(jpeg, false);
        if (Math.abs(this.status.fps - fps) >= 1) {
          this.status = { ...this.status, fps };
          this.emitStatus();
        }
      }
    });

    ff.on('exit', () => {
      if (this.status.running && this.ffmpegProc === ff) {
        this.ffmpegProc = null;
        if (this.viewerCount > 0 && !this.intentionalStop) {
          if (this.ffmpegRespawnTimer) {
            clearTimeout(this.ffmpegRespawnTimer);
          }
          this.ffmpegRespawnTimer = setTimeout(() => {
            this.ffmpegRespawnTimer = null;
            if (this.status.running && this.viewerCount > 0 && !this.ffmpegProc && !this.intentionalStop) {
              this.startFfmpegGrabber();
            }
          }, 1000);
          this.ffmpegRespawnTimer.unref?.();
        }
      }
    });
  }

  private clampCoord(val: number, max: number): number {
    return Number.isFinite(val) ? Math.max(0, Math.min(max, Math.round(val))) : 0;
  }

  async moveMouse(x: number, y: number): Promise<string> {
    if (!this.status.running) return 'VM is not running';
    return this.enqueueInput(async () => {
      if (!this.status.running) return 'VM is not running';
      const cx = this.clampCoord(x, SCREEN_W - 1);
      const cy = this.clampCoord(y, SCREEN_H - 1);
      await execFileAsync('xdotool', ['mousemove', String(cx), String(cy)], {
        env: this.env(),
      });
      void this.pushLiveFrame(40);
      return `Moved cursor to (${cx}, ${cy})`;
    });
  }

  async mouseButton(
    action: 'down' | 'up',
    x: number,
    y: number,
    button: 'left' | 'right' | 'middle' = 'left',
  ): Promise<string> {
    if (!this.status.running) return 'VM is not running';
    return this.enqueueInput(async () => {
      if (!this.status.running) return 'VM is not running';
      const cx = this.clampCoord(x, SCREEN_W - 1);
      const cy = this.clampCoord(y, SCREEN_H - 1);
      const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
      await this.focusQemuWindow();
      await execFileAsync('xdotool', ['mousemove', String(cx), String(cy)], {
        env: this.env(),
      });
      const subCmd = action === 'down' ? 'mousedown' : 'mouseup';
      await execFileAsync('xdotool', [subCmd, btnNum], { env: this.env() });
      void this.pushLiveFrame(60);
      return `Mouse ${button} ${action} at (${cx}, ${cy})`;
    });
  }

  async drag(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    button: 'left' | 'right' | 'middle' = 'left',
  ): Promise<string> {
    if (!this.status.running) return 'VM is not running';
    return this.enqueueInput(async () => {
      if (!this.status.running) return 'VM is not running';
      const x1 = this.clampCoord(fromX, SCREEN_W - 1);
      const y1 = this.clampCoord(fromY, SCREEN_H - 1);
      const x2 = this.clampCoord(toX, SCREEN_W - 1);
      const y2 = this.clampCoord(toY, SCREEN_H - 1);
      const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
      await this.focusQemuWindow();
      await execFileAsync(
        'xdotool',
        [
          'mousemove',
          String(x1),
          String(y1),
          'mousedown',
          btnNum,
          'mousemove',
          String(x2),
          String(y2),
          'mouseup',
          btnNum,
        ],
        { env: this.env() },
      );
      void this.pushLiveFrame(80);
      return `Dragged ${button} from (${x1}, ${y1}) to (${x2}, ${y2})`;
    });
  }

  async click(
    x: number,
    y: number,
    button: 'left' | 'right' | 'middle' | 'double' = 'left',
  ): Promise<string> {
    if (!this.status.running) return 'VM is not running';
    return this.enqueueInput(async () => {
      if (!this.status.running) return 'VM is not running';
      const cx = this.clampCoord(x, SCREEN_W - 1);
      const cy = this.clampCoord(y, SCREEN_H - 1);
      await this.focusQemuWindow();
      await execFileAsync('xdotool', ['mousemove', String(cx), String(cy)], { env: this.env() });
      await new Promise((r) => setTimeout(r, 30));
      const clickArgs =
        button === 'right'
          ? ['click', '3']
          : button === 'middle'
            ? ['click', '2']
            : button === 'double'
              ? ['click', '--repeat', '2', '--delay', '80', '1']
              : ['click', '1'];
      await execFileAsync('xdotool', clickArgs, { env: this.env() });
      void this.pushLiveFrame(80);
      return `${button} click at (${cx}, ${cy})`;
    });
  }

  async scroll(x: number, y: number, deltaY: number): Promise<void> {
    if (!this.status.running) return;
    await this.enqueueInput(async () => {
      if (!this.status.running) return;
      const cx = this.clampCoord(x, SCREEN_W - 1);
      const cy = this.clampCoord(y, SCREEN_H - 1);
      const btn = Number.isFinite(deltaY) && deltaY > 0 ? '5' : '4';
      await this.focusQemuWindow();
      await execFileAsync('xdotool', ['mousemove', String(cx), String(cy), 'click', btn], {
        env: this.env(),
      });
      void this.pushLiveFrame(60);
    });
  }

  private async fallbackXdotoolTypeText(text: string, enter: boolean): Promise<void> {
    await this.focusQemuWindow();
    const lines = text.split(/\r?\n/);
    const env = this.env();
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) {
        let sent = false;
        if (this.qemuWindowId) {
          try {
            await execFileAsync(
              'xdotool',
              ['type', '--window', this.qemuWindowId, '--clearmodifiers', '--delay', '28', '--', lines[i]],
              { env },
            );
            sent = true;
          } catch {
            this.qemuWindowId = null;
          }
        }
        if (!sent) {
          await execFileAsync(
            'xdotool',
            ['type', '--clearmodifiers', '--delay', '28', '--', lines[i]],
            { env },
          );
        }
      }
      if (i < lines.length - 1 || enter) {
        let keySent = false;
        if (this.qemuWindowId) {
          try {
            await execFileAsync('xdotool', ['key', '--window', this.qemuWindowId, '--clearmodifiers', 'Return'], { env });
            keySent = true;
          } catch {
            this.qemuWindowId = null;
          }
        }
        if (!keySent) {
          await execFileAsync('xdotool', ['key', '--clearmodifiers', 'Return'], { env });
        }
      }
    }
  }

  async typeText(text: string, enter = false): Promise<string> {
    if (!this.status.running) return 'VM is not running';
    return this.enqueueInput(async () => {
      if (!this.status.running) return 'VM is not running';
      const normalized = text.replace(/\r\n/g, '\n');
      const qmpSock = await this.ensureQmpConnected();

      if (!qmpSock) {
        await this.fallbackXdotoolTypeText(normalized, enter);
        void this.pushLiveFrame(60);
        return `Typed ${text.length} chars via X11 into ${this.status.osName}`;
      }

      let fallbackChunk = '';
      const flushFallbackChunk = async () => {
        if (!fallbackChunk) return;
        const toSend = fallbackChunk;
        fallbackChunk = '';
        await this.fallbackXdotoolTypeText(toSend, false);
      };

      for (let i = 0; i < normalized.length; i += 1) {
        const ch = normalized[i];
        const chord = charToQmpKeyChord(ch);
        if (chord) {
          await flushFallbackChunk();
          const ok = await this.sendQmpKeyChord(chord, 28);
          if (!ok) {
            await this.fallbackXdotoolTypeText(normalized.slice(i), enter);
            void this.pushLiveFrame(60);
            return `Typed ${text.length} chars (QMP→X11 fallback) into ${this.status.osName}`;
          }
          if (i < normalized.length - 1 || enter) {
            await new Promise((r) => setTimeout(r, 22));
          }
        } else {
          fallbackChunk += ch;
        }
      }
      await flushFallbackChunk();

      if (enter) {
        const ok = await this.sendQmpKeyChord(['ret'], 30);
        if (!ok) {
          await this.focusQemuWindow();
          const widArgs = this.qemuWindowId ? ['--window', this.qemuWindowId] : [];
          await execFileAsync('xdotool', ['key', ...widArgs, '--clearmodifiers', 'Return'], {
            env: this.env(),
          });
        }
      }

      void this.pushLiveFrame(60);
      return `Typed ${text.length} chars via QMP into ${this.status.osName}`;
    });
  }

  async pressKey(key: string): Promise<string> {
    if (!this.status.running) return 'VM is not running';
    return this.enqueueInput(async () => {
      if (!this.status.running) return 'VM is not running';
      const qmpChord = keyNameToQmpKeyChord(key);
      if (qmpChord) {
        const sent = await this.sendQmpKeyChord(qmpChord, 20);
        if (sent) {
          void this.pushLiveFrame(60);
          return `Pressed QMP key ${key}`;
        }
      }

      await this.focusQemuWindow();
      const keyMap: Record<string, string> = {
        enter: 'Return',
        return: 'Return',
        tab: 'Tab',
        escape: 'Escape',
        esc: 'Escape',
        backspace: 'BackSpace',
        delete: 'Delete',
        del: 'Delete',
        space: 'space',
        up: 'Up',
        arrowup: 'Up',
        down: 'Down',
        arrowdown: 'Down',
        left: 'Left',
        arrowleft: 'Left',
        right: 'Right',
        arrowright: 'Right',
        home: 'Home',
        end: 'End',
        pageup: 'Prior',
        pagedown: 'Next',
        'alt+f4': 'alt+F4',
        'alt+tab': 'alt+Tab',
      };
      const raw = key.trim();
      const lower = raw.toLowerCase();
      let mapped = keyMap[lower];
      if (!mapped) {
        const parts = raw
          .split('+')
          .map((p) => p.trim())
          .filter(Boolean);
        if (parts.length > 1) {
          mapped = parts
            .map((p, idx) => {
              const pl = p.toLowerCase();
              if (idx < parts.length - 1) {
                if (pl === 'control' || pl === 'ctrl') return 'ctrl';
                if (pl === 'shift') return 'shift';
                if (pl === 'alt') return 'alt';
                return pl;
              }
              return keyMap[pl] || (p.length === 1 ? p.toLowerCase() : p);
            })
            .join('+');
        } else {
          mapped = /^f\d{1,2}$/i.test(raw) ? raw.toUpperCase() : raw;
        }
      }
      const env = this.env();
      let keySent = false;
      if (this.qemuWindowId) {
        try {
          await execFileAsync('xdotool', ['key', '--window', this.qemuWindowId, '--clearmodifiers', mapped], { env });
          keySent = true;
        } catch {
          this.qemuWindowId = null;
        }
      }
      if (!keySent) {
        await execFileAsync('xdotool', ['key', '--clearmodifiers', mapped], { env });
      }
      void this.pushLiveFrame(60);
      return `Pressed X11 key ${mapped}`;
    });
  }

  async openApp(_app: AppId | string, _payload?: { filePath?: string; url?: string }): Promise<string> {
    return this.startIsoInstallAndBoot().then(() => `${this.status.osName} started`);
  }

  async captureScreenshotFrame(fresh = false): Promise<RealAgentFrame> {
    if (!this.status.running) {
      throw new Error(`${this.status.osName} hali ishga tushirilmagan.`);
    }
    if (!fresh && this.latestFrame?.data && Date.now() - this.lastCapturedAt < 500) {
      return this.latestFrame;
    }
    if (this.captureInFlight) {
      return this.captureInFlight;
    }
    const task = (async () => {
      if (fresh) {
        await new Promise((r) => setTimeout(r, 80));
      }
      const tmpSnap = `/tmp/linux_x11_snap_${process.pid}_${Date.now()}.jpg`;
      try {
        await execFileAsync('scrot', ['-o', '-q', '80', tmpSnap], { env: this.env() });
        const buf = fs.readFileSync(tmpSnap);
        return this.emitFrame(buf, true);
      } finally {
        try {
          fs.rmSync(tmpSnap, { force: true });
        } catch {
          // ignore
        }
      }
    })();
    this.captureInFlight = task;
    try {
      return await task;
    } finally {
      if (this.captureInFlight === task) {
        this.captureInFlight = null;
      }
    }
  }

  async restart(
    forceIsoBoot = false,
    resetDisk = false,
    osId?: LinuxVmOsId,
  ): Promise<LinuxDesktopStatus> {
    this.shutdown();
    await new Promise((r) => setTimeout(r, 250));
    return this.startIsoInstallAndBoot({ forceIsoBoot, resetDisk, osId });
  }

  private clearBootTimers(): void {
    for (const timer of this.bootTimers) {
      clearTimeout(timer);
    }
    this.bootTimers = [];
  }

  private cleanupStreamingProcesses(): void {
    if (this.ffmpegIdleTimer) {
      clearTimeout(this.ffmpegIdleTimer);
      this.ffmpegIdleTimer = null;
    }
    if (this.ffmpegRespawnTimer) {
      clearTimeout(this.ffmpegRespawnTimer);
      this.ffmpegRespawnTimer = null;
    }
    const ff = this.ffmpegProc;
    this.ffmpegProc = null;
    ff?.kill('SIGTERM');
  }

  private cleanupRamBackingFile(): void {
    try {
      fs.rmSync(getActiveRamBackingPath(), { force: true });
    } catch {
      // ignore
    }
  }

  private cleanupAllProcesses(): void {
    this.clearBootTimers();
    this.closeQmpSocket(true);
    this.clearWindowFitWatchdog();
    this.cleanupStreamingProcesses();
    const q = this.qemuProc;
    this.qemuProc = null;
    this.qemuWindowId = null;
    if (q) {
      q.kill('SIGTERM');
      setTimeout(() => {
        if (q.exitCode === null) q.kill('SIGKILL');
        this.cleanupRamBackingFile();
      }, 1500).unref();
    } else {
      this.cleanupRamBackingFile();
    }
    const xvfb = this.xvfbProc;
    this.xvfbProc = null;
    xvfb?.kill('SIGTERM');
  }

  shutdown(): LinuxDesktopStatus {
    this.intentionalStop = true;
    this.clearIsoDownloadWatcher();
    this.frameTimes = [];
    this.lastCapturedAt = 0;
    this.status = this.buildBaseStatus();
    this.cleanupAllProcesses();
    this.latestFrame = null;
    this.lastBroadcastJpeg = null;
    this.emitStatus();
    return this.getStatus();
  }
}

export const realLinuxDesktop = new RealLinuxDesktopManager();
