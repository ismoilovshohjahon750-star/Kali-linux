import { exec, execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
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
  KALI_DISK_PATH,
  KALI_ISO_PATH,
  KALI_RAM_BACKING_PATH,
  cleanTemplateDesktopShell,
  ensureAutounattendFloppyReady,
  ensureKaliIsoDownloaded,
  ensureQemuInstalled,
  ensureWin8DiskReady,
  getConfiguredDiskBus,
  getConfiguredDiskUrl,
  isDiskDownloadActive,
  isIsoDownloadActive,
  isPreinstalledDiskOnDisk,
  readDiskDownloadProgress,
  readMemInfoMb,
  resetWin8DiskForReinstall,
  triggerKaliIsoDownloadBackground,
  triggerPreinstalledDiskDownloadBackground,
} from './kaliOffload.ts';
import {
  buildQemuLaunchProfiles,
  extractQemuErrorDetail,
  formatDiskDownloadStageText,
  formatIsoDownloadStageText,
  isPreinstalledDiskReady,
  isWin8IsoComplete,
} from '../utils/qemuLaunchLogic.ts';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const DISPLAY = ':99';
const SCREEN_W = 1280;
const SCREEN_H = 720;
const ROOT_BG_HEX = '#03060C';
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
  private status: LinuxDesktopStatus = createInitialLinuxStatus(this.hasIsoOnDisk());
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
  private frameTimes: number[] = [];
  private lastBroadcastJpeg: Buffer | null = null;
  private lastBroadcastAt = 0;
  private lastCapturedAt = 0;
  private startingPromise: Promise<LinuxDesktopStatus> | null = null;
  private installCorePromise: Promise<boolean> | null = null;
  private aptQueue: Promise<unknown> = Promise.resolve();
  private isoDownloadWatcher: ReturnType<typeof setInterval> | null = null;
  private windowFitWatchdog: ReturnType<typeof setInterval> | null = null;
  private intentionalStop = false;
  private captureInFlight: Promise<RealAgentFrame> | null = null;

  private hasIsoOnDisk(): boolean {
    try {
      return fs.existsSync(KALI_ISO_PATH) && isWin8IsoComplete(fs.statSync(KALI_ISO_PATH).size);
    } catch {
      return false;
    }
  }

  private isPreinstalledDiskMode(): boolean {
    return Boolean(getConfiguredDiskUrl().url) || isPreinstalledDiskOnDisk();
  }

  getStatus(): LinuxDesktopStatus {
    const preinstalledDiskMode = this.isPreinstalledDiskMode();
    return {
      ...this.status,
      isoReady: preinstalledDiskMode ? isPreinstalledDiskOnDisk() : this.hasIsoOnDisk(),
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
    // Pure QEMU ISO mode streams video directly; PulseAudio template shell removed.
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
      shouldBroadcastFrame(this.lastBroadcastJpeg, jpeg, now - this.lastBroadcastAt, FRAME_KEEPALIVE_MS);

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
  }

  private startIsoDownloadWatcher(forceIsoBoot: boolean): void {
    this.clearIsoDownloadWatcher();
    const partPath = `${KALI_ISO_PATH}.part`;
    let lastLoggedAt = 0;
    let autoResumeCount = 0;

    const updateProgress = async () => {
      if (this.hasIsoOnDisk()) {
        this.clearIsoDownloadWatcher();
        console.log('[Win8 Deploy] Windows 8.1 ISO tayyor -> avto-o‘rnatish va ish stolini ishga tushirish boshlanmoqda...');
        void this.startIsoInstallAndBoot({ forceIsoBoot }).catch(() => {});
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

      const active = await isIsoDownloadActive();
      if (!active && !this.hasIsoOnDisk()) {
        // Re-check once more in case mv just completed
        if (fs.existsSync(KALI_ISO_PATH) && this.hasIsoOnDisk()) {
          this.clearIsoDownloadWatcher();
          console.log('[Win8 Deploy] Windows 8.1 ISO tayyor -> avto-o‘rnatish boshlanmoqda...');
          void this.startIsoInstallAndBoot({ forceIsoBoot }).catch(() => {});
          return;
        }
        // Automatically resume background download up to 5 times on transient archive.org disconnects
        if (autoResumeCount < 5) {
          autoResumeCount += 1;
          console.warn(
            `[Win8 Deploy] ISO yuklash jarayoni qayta davom ettirilmoqda (${autoResumeCount}/5)...`,
          );
          await triggerKaliIsoDownloadBackground().catch(() => {});
          return;
        }
        this.clearIsoDownloadWatcher();
        this.status = {
          ...createInitialLinuxStatus(false),
          phase: 'error',
          error: 'Windows 8 ISO yuklab olish to‘xtab qoldi. Qayta boshlash tugmasini bosing.',
        };
        this.emitStatus();
        return;
      }

      const stageText = formatIsoDownloadStageText(partBytes);
      const now = Date.now();
      if (now - lastLoggedAt >= 30000) {
        lastLoggedAt = now;
        console.log(`[Win8 Deploy] ${stageText}`);
      }

      this.status = {
        ...this.status,
        phase: 'installing',
        running: false,
        isoReady: false,
        stageText,
        error: null,
      };
      this.emitStatus();
    };

    setTimeout(() => {
      if (this.isoDownloadWatcher) {
        void updateProgress();
      }
    }, 1200).unref?.();
    this.isoDownloadWatcher = setInterval(() => {
      void updateProgress();
    }, 2500);
    this.isoDownloadWatcher.unref?.();
  }

  private startDiskDownloadWatcher(): void {
    this.clearIsoDownloadWatcher();

    const updateProgress = async () => {
      if (isPreinstalledDiskOnDisk()) {
        this.clearIsoDownloadWatcher();
        void this.startIsoInstallAndBoot().catch(() => {});
        return;
      }

      const { partSizeBytes, totalBytes } = readDiskDownloadProgress();
      const active = await isDiskDownloadActive();
      if (!active && !isPreinstalledDiskOnDisk()) {
        this.clearIsoDownloadWatcher();
        this.status = {
          ...createInitialLinuxStatus(false),
          phase: 'error',
          error:
            'Tayyor Windows 8.1 diski (.qcow2) yuklab olish to‘xtab qoldi. Havolani tekshiring va qayta boshlang.',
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
      console.error(`[Win8 QEMU] Spawn error (${cmd}):`, (err as Error).message);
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

  private async focusQemuWindow(): Promise<void> {
    if (!this.qemuWindowId) return;
    try {
      await execFileAsync('xdotool', ['windowfocus', this.qemuWindowId], { env: this.env() });
    } catch {
      // ignore if window already focused or closed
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
  }): Promise<LinuxDesktopStatus> {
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
      return this.getStatus();
    }

    this.intentionalStop = false;
    this.startingPromise = (async () => {
      try {
        this.latestFrame = null;
        this.lastBroadcastJpeg = null;
        this.qemuWindowId = null;

        this.status = {
          ...createInitialLinuxStatus(this.hasIsoOnDisk()),
          phase: 'installing',
          stageText: opts?.resetDisk
            ? 'Virtual disk tozalanmoqda va qayta o‘rnatish tayyorlanmoqda...'
            : 'Virtual mashina muhiti tayyorlanmoqda...',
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
          stageText: 'QEMU virtualizator va virtual disk tayyorlanmoqda...',
        };
        this.emitStatus();

        await ensureQemuInstalled();

        const diskCfg = getConfiguredDiskUrl();
        const usePreinstalledDisk =
          !opts?.forceIsoBoot &&
          !opts?.resetDisk &&
          (Boolean(diskCfg.url) || isPreinstalledDiskOnDisk());

        if (usePreinstalledDisk) {
          this.status = {
            ...this.status,
            phase: 'installing',
            stageText: 'Tayyor Windows 8.1 diski (.qcow2) tekshirilmoqda...',
          };
          this.emitStatus();

          if (!isPreinstalledDiskOnDisk()) {
            await triggerPreinstalledDiskDownloadBackground();
            const progress = readDiskDownloadProgress();
            this.status = {
              ...this.status,
              phase: 'installing',
              running: false,
              isoReady: false,
              stageText: formatDiskDownloadStageText(progress.partSizeBytes, progress.totalBytes),
              error: null,
            };
            this.emitStatus();
            this.startDiskDownloadWatcher();
            return this.getStatus();
          }

          this.clearIsoDownloadWatcher();
          this.status = {
            ...this.status,
            isoReady: true,
            phase: 'installing',
            stageText: 'Tayyor Windows 8.1 diski ishga tushirilmoqda...',
          };
          this.emitStatus();
        } else {
          this.status = {
            ...this.status,
            phase: 'installing',
            stageText: 'Windows 8 ISO fayli tekshirilmoqda...',
          };
          this.emitStatus();

          await ensureKaliIsoDownloaded().catch(() => {});
          if (!this.hasIsoOnDisk()) {
            const partPath = `${KALI_ISO_PATH}.part`;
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
              stageText: formatIsoDownloadStageText(partBytes),
              error: null,
            };
            this.emitStatus();
            this.startIsoDownloadWatcher(Boolean(opts?.forceIsoBoot));
            return this.getStatus();
          }

          this.clearIsoDownloadWatcher();

          this.status = {
            ...this.status,
            isoReady: true,
            phase: 'installing',
            stageText: 'Windows 8 virtual mashinasi ishga tushirilmoqda...',
          };
          this.emitStatus();
        }

        // Reset bare Xvfb :99 without any fake XFCE/Openbox window manager or wallpaper template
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
          [DISPLAY, '-screen', '0', `${SCREEN_W}x${SCREEN_H}x24`, '-ac', '+extension', 'GLX', '+render', '-noreset'],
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

        const baseEnv = this.env();
        await execFileAsync('xsetroot', ['-solid', ROOT_BG_HEX, '-cursor_name', 'left_ptr'], { env: baseEnv }).catch(
          () => {},
        );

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

        // Always verify, reset, or create a healthy qcow2 virtual disk before spawning QEMU
        if (opts?.resetDisk) {
          try {
            await resetWin8DiskForReinstall();
          } catch (diskErr) {
            throw new Error(`Virtual diskni tozalab bo‘lmadi: ${(diskErr as Error).message}`);
          }
        } else if (usePreinstalledDisk) {
          try {
            await execFileAsync('qemu-img', ['info', KALI_DISK_PATH], { timeout: 10000 });
          } catch (diskErr) {
            throw new Error(
              `Tayyor Windows 8.1 diski shikastlangan yoki qcow2 formatida emas: ${(diskErr as Error).message}`,
            );
          }
        } else {
          try {
            await ensureWin8DiskReady();
          } catch (diskErr) {
            throw new Error(`Virtual diskni yaratib bo‘lmadi: ${(diskErr as Error).message}`);
          }
        }

        let diskSizeBytes = 0;
        try {
          if (fs.existsSync(KALI_DISK_PATH)) {
            diskSizeBytes = fs.statSync(KALI_DISK_PATH).size;
          }
        } catch {
          diskSizeBytes = 0;
        }

        let unattendFloppyPath: string | null = null;
        if (!usePreinstalledDisk && (!isPreinstalledDiskReady(diskSizeBytes) || opts?.resetDisk)) {
          this.status = {
            ...this.status,
            phase: 'installing',
            stageText: 'Windows 8.1 avto-o‘rnatish konfiguratsiyasi tayyorlanmoqda...',
          };
          this.emitStatus();
          unattendFloppyPath = await ensureAutounattendFloppyReady(KALI_ISO_PATH).catch(() => null);
        }

        // When Autounattend floppy is attached on an empty disk, use order=cd (disk0 bootindex=1, cd0 bootindex=2)
        // so SeaBIOS falls through to CD on first boot, then automatically boots Windows from disk0 across reboots.
        const bootFlag =
          usePreinstalledDisk || Boolean(unattendFloppyPath)
            ? 'order=cd'
            : resolveQemuBootOrder(diskSizeBytes, Boolean(opts?.forceIsoBoot));

        let isoSizeBytes = 0;
        if (!usePreinstalledDisk) {
          try {
            if (fs.existsSync(KALI_ISO_PATH)) {
              isoSizeBytes = fs.statSync(KALI_ISO_PATH).size;
            }
          } catch {
            isoSizeBytes = 0;
          }
        }

        const memInfo = readMemInfoMb();
        const profiles = buildQemuLaunchProfiles({
          isoPath: usePreinstalledDisk ? null : KALI_ISO_PATH,
          diskPath: KALI_DISK_PATH,
          bootFlag,
          availableRamMb: memInfo.availableRamMb || memInfo.totalRamMb || 2048,
          cpuCount: Math.max(1, Math.min(2, os.cpus().length || 2)),
          ramBackingPath: KALI_RAM_BACKING_PATH,
          isoSizeBytes,
          diskBus: getConfiguredDiskBus(),
          floppyPath: unattendFloppyPath,
        });

        let launchedProc: ChildProcess | null = null;
        let lastErrorDetail = 'kod: 1';

        for (let attemptIdx = 0; attemptIdx < profiles.length; attemptIdx++) {
          const profile = profiles[attemptIdx];
          const qemuEnv = this.env(profile.extraEnv);
          let qemuEarlyExit: number | null = null;
          let qemuStderr = '';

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
              this.clearWindowFitWatchdog();
              this.cleanupStreamingProcesses();
              this.cleanupRamBackingFile();
              const isPostBootExit = launchedProc === qemuProc;
              if (isPostBootExit) {
                this.latestFrame = null;
                this.lastBroadcastJpeg = null;
                const crashed = !this.intentionalStop && (Boolean(signal) || (code !== null && code !== 0));
                const detailMsg =
                  signal === 'SIGKILL'
                    ? 'xotira yetishmasligi (OOM / SIGKILL)'
                    : signal
                      ? `signal: ${signal}`
                      : extractQemuErrorDetail(qemuStderr, code);
                this.status = {
                  ...createInitialLinuxStatus(this.hasIsoOnDisk()),
                  phase: crashed ? 'error' : 'idle',
                  error: crashed ? `QEMU virtual mashina kutilmaganda to‘xtadi (${detailMsg}).` : null,
                };
                this.emitStatus();
              }
            }
          });

          // Wait for QEMU window to map onto Xvfb :99 and fill 1280x720 fullscreen
          let mappedWindow = false;
          for (let i = 0; i < 45; i++) {
            if (qemuEarlyExit !== null) {
              lastErrorDetail = extractQemuErrorDetail(qemuStderr, qemuEarlyExit);
              console.warn(`[QEMU ${profile.label}] exited early (${lastErrorDetail}), trying fallback if available.`);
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
                  // fallback to window name search (e.g. SDL/GTK parent mismatch)
                  const { stdout } = await execFileAsync(
                    'xdotool',
                    ['search', '--onlyvisible', '--name', 'Windows 8'],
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
            if (!mappedWindow) {
              console.warn(`[QEMU ${profile.label}] running (pid ${qemuProc.pid}) without xdotool wid match.`);
            }
            break;
          }

          // Clean up failed process before trying next fallback profile
          if (this.qemuProc === qemuProc) {
            this.qemuProc = null;
          }
          await new Promise((r) => setTimeout(r, 200));
        }

        if (!launchedProc) {
          throw new Error(`QEMU ishga tushishda to‘xtab qoldi (${lastErrorDetail}).`);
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
          phase: 'running',
          stageText: null,
          error: null,
        };
        this.emitStatus();

        this.startWindowFitWatchdog();
        await this.captureScreenshotFrame(true).catch(() => {});
        const shouldPressCdBootKey =
          !usePreinstalledDisk &&
          (bootFlag === 'once=d' || !isPreinstalledDiskReady(diskSizeBytes));
        if (shouldPressCdBootKey) {
          for (const delay of [2200, 4400]) {
            setTimeout(() => {
              if (this.status.running) {
                void this.focusQemuWindow()
                  .then(() => execFileAsync('xdotool', ['key', 'space'], { env: this.env() }))
                  .then(() => this.pushLiveFrame(120))
                  .catch(() => {});
              }
            }, delay).unref?.();
          }
        }
        for (const refreshDelay of [1200, 12000, 30000]) {
          setTimeout(() => {
            if (this.status.running) {
              void this.captureScreenshotFrame(true).catch(() => {});
            }
          }, refreshDelay).unref?.();
        }

        return this.getStatus();
      } catch (err) {
        this.cleanupAllProcesses();
        this.latestFrame = null;
        this.lastBroadcastJpeg = null;
        this.status = {
          ...createInitialLinuxStatus(this.hasIsoOnDisk()),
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
        if (this.viewerCount > 0) {
          setTimeout(() => {
            if (this.status.running && this.viewerCount > 0 && !this.ffmpegProc) {
              this.startFfmpegGrabber();
            }
          }, 1000);
        }
      }
    });
  }

  async moveMouse(x: number, y: number): Promise<string> {
    if (!this.status.running) return 'VM is not running';
    const cx = Math.max(0, Math.min(SCREEN_W - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(SCREEN_H - 1, Math.round(y)));
    await execFileAsync('xdotool', ['mousemove', '--sync', String(cx), String(cy)], { env: this.env() });
    await this.pushLiveFrame(40);
    return `Moved cursor to (${cx}, ${cy})`;
  }

  async click(
    x: number,
    y: number,
    button: 'left' | 'right' | 'middle' | 'double' = 'left',
  ): Promise<string> {
    if (!this.status.running) return 'VM is not running';
    const cx = Math.max(0, Math.min(SCREEN_W - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(SCREEN_H - 1, Math.round(y)));
    await this.focusQemuWindow();
    await execFileAsync('xdotool', ['mousemove', String(cx), String(cy)], { env: this.env() });
    await new Promise((r) => setTimeout(r, 35));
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
  }

  async scroll(x: number, y: number, deltaY: number): Promise<void> {
    if (!this.status.running) return;
    const cx = Math.max(0, Math.min(SCREEN_W - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(SCREEN_H - 1, Math.round(y)));
    const btn = deltaY > 0 ? '5' : '4';
    await this.focusQemuWindow();
    await execFileAsync('xdotool', ['mousemove', String(cx), String(cy), 'click', btn], {
      env: this.env(),
    });
    void this.pushLiveFrame(60);
  }

  async typeText(text: string, enter = false): Promise<string> {
    if (!this.status.running) return 'VM is not running';
    await this.focusQemuWindow();
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) {
        await execFileAsync('xdotool', ['type', '--clearmodifiers', '--delay', '15', '--', lines[i]], {
          env: this.env(),
        });
      }
      if (i < lines.length - 1 || enter) {
        await execFileAsync('xdotool', ['key', 'Return'], { env: this.env() });
      }
    }
    await this.pushLiveFrame(80);
    return `Typed ${text.length} chars into Windows 8.1 VM`;
  }

  async pressKey(key: string): Promise<string> {
    if (!this.status.running) return 'VM is not running';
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
      const parts = raw.split('+').map((p) => p.trim()).filter(Boolean);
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
    await execFileAsync('xdotool', ['key', mapped], { env: this.env() });
    await this.pushLiveFrame(80);
    return `Pressed X11 key ${mapped}`;
  }

  async openApp(_app: AppId | string, _payload?: { filePath?: string; url?: string }): Promise<string> {
    return this.startIsoInstallAndBoot().then(() => 'Windows 8.1 VM started');
  }

  async captureScreenshotFrame(fresh = false): Promise<RealAgentFrame> {
    if (!this.status.running) {
      throw new Error('Windows 8.1 VM hali ishga tushirilmagan.');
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
      const tmpSnap = `/tmp/win8_x11_snap_${process.pid}_${Date.now()}.jpg`;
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

  async restart(forceIsoBoot = false, resetDisk = false): Promise<LinuxDesktopStatus> {
    this.shutdown();
    await new Promise((r) => setTimeout(r, 250));
    return this.startIsoInstallAndBoot({ forceIsoBoot, resetDisk });
  }

  private cleanupStreamingProcesses(): void {
    if (this.ffmpegIdleTimer) {
      clearTimeout(this.ffmpegIdleTimer);
      this.ffmpegIdleTimer = null;
    }
    const ff = this.ffmpegProc;
    this.ffmpegProc = null;
    ff?.kill('SIGTERM');
  }

  private cleanupRamBackingFile(): void {
    try {
      fs.rmSync(KALI_RAM_BACKING_PATH, { force: true });
    } catch {
      // ignore
    }
  }

  private cleanupAllProcesses(): void {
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
    this.status = createInitialLinuxStatus(this.hasIsoOnDisk());
    this.cleanupAllProcesses();
    this.latestFrame = null;
    this.lastBroadcastJpeg = null;
    this.emitStatus();
    return this.getStatus();
  }
}

export const realLinuxDesktop = new RealLinuxDesktopManager();
