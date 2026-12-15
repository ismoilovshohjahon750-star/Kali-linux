import { exec, execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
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
  cleanTemplateDesktopShell,
  ensureKaliIsoDownloaded,
  ensureQemuInstalled,
} from './kaliOffload.ts';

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

  private hasIsoOnDisk(): boolean {
    try {
      return fs.existsSync(KALI_ISO_PATH) && fs.statSync(KALI_ISO_PATH).size > 700 * 1024 * 1024;
    } catch {
      return false;
    }
  }

  getStatus(): LinuxDesktopStatus {
    return {
      ...this.status,
      isoReady: this.hasIsoOnDisk(),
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

  setViewerCount(count: number): void {
    const nextCount = Math.max(0, Math.floor(count));
    this.viewerCount = nextCount;

    if (nextCount > 0) {
      if (this.ffmpegIdleTimer) {
        clearTimeout(this.ffmpegIdleTimer);
        this.ffmpegIdleTimer = null;
      }
      if (this.status.running && !this.ffmpegProc) {
        this.startFfmpegGrabber();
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
      const tmpSnap = '/tmp/kali_iso_x11_snap.jpg';
      await execFileAsync('scrot', ['-o', '-q', '80', tmpSnap], { env: this.env() });
      const buf = fs.readFileSync(tmpSnap);
      this.emitFrame(buf, true);
    } catch {
      // ignore transient scrot errors
    }
  }

  private env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      DISPLAY,
      HOME: '/root',
    };
  }

  private spawnSafe(cmd: string, args: string[], opts: SpawnOptions): ChildProcess {
    const child = spawn(cmd, args, opts);
    child.on('error', (err) => {
      console.error(`[Kali QEMU] Spawn error (${cmd}):`, (err as Error).message);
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
      await execFileAsync('xdotool', ['windowactivate', this.qemuWindowId], { env: this.env() });
    } catch {
      // ignore if window already focused or closed
    }
  }

  private async stopLegacyDesktopShellProcesses(): Promise<void> {
    cleanTemplateDesktopShell();
    const stale = ['xfdesktop', 'xfce4-panel', 'xfwm4', 'xfsettingsd', 'pcmanfm', 'tint2', 'openbox'];
    for (const procName of stale) {
      await execFileAsync('pkill', ['-x', procName]).catch(() => {});
    }
  }

  async startIsoInstallAndBoot(opts?: { forceIsoBoot?: boolean }): Promise<LinuxDesktopStatus> {
    if (this.status.running && this.qemuProc && this.qemuProc.exitCode === null) {
      return this.getStatus();
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }

    this.startingPromise = (async () => {
      try {
        this.latestFrame = null;
        this.lastBroadcastJpeg = null;
        this.qemuWindowId = null;

        this.status = {
          ...createInitialLinuxStatus(this.hasIsoOnDisk()),
          phase: 'installing',
          stageText: 'Virtual mashina muhiti tayyorlanmoqda...',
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

        this.status = {
          ...this.status,
          phase: 'installing',
          stageText: 'Kali Linux 2026.3 ISO fayli tekshirilmoqda...',
        };
        this.emitStatus();

        await ensureKaliIsoDownloaded();
        if (!this.hasIsoOnDisk()) {
          throw new Error('Kali Linux 2026.3 ISO fayli topilmadi yoki to‘liq yuklanmadi.');
        }

        this.status = {
          ...this.status,
          isoReady: true,
          phase: 'installing',
          stageText: 'Haqiqiy Kali Linux ISO o‘rnatish jarayoni ishga tushirilmoqda...',
        };
        this.emitStatus();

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

        const env = this.env();
        await execFileAsync('xsetroot', ['-solid', ROOT_BG_HEX, '-cursor_name', 'left_ptr'], { env }).catch(() => {});

        // Determine whether Kali has already been installed onto qcow2 disk or should boot ISO installer
        let diskSizeBytes = 0;
        try {
          if (fs.existsSync(KALI_DISK_PATH)) {
            diskSizeBytes = fs.statSync(KALI_DISK_PATH).size;
          }
        } catch {
          diskSizeBytes = 0;
        }
        const bootFlag = resolveQemuBootOrder(diskSizeBytes, Boolean(opts?.forceIsoBoot));

        // Kill any stray Kali QEMU process so only one clean managed instance runs
        await execFileAsync('pkill', ['-f', '^qemu-system-x86_64.*kali-linux-2026\\.3-installer-netinst-amd64\\.iso']).catch(
          () => {},
        );
        await new Promise((r) => setTimeout(r, 150));

        const startedAt = Date.now();
        let qemuEarlyExit: number | null = null;
        const qemuProc = this.spawnSafe(
          'qemu-system-x86_64',
          [
            '-name',
            'Kali Linux 2026.3',
            '-m',
            '1024',
            '-smp',
            '2',
            '-accel',
            'tcg,thread=multi',
            '-cpu',
            'qemu64',
            '-cdrom',
            KALI_ISO_PATH,
            '-drive',
            `file=${KALI_DISK_PATH},format=qcow2,if=ide`,
            '-boot',
            bootFlag,
            '-usb',
            '-device',
            'usb-tablet',
            '-vga',
            'std',
            '-display',
            'gtk,gl=off,show-menubar=off,zoom-to-fit=on',
            '-full-screen',
            '-net',
            'nic,model=e1000',
            '-net',
            'user',
          ],
          { env, stdio: 'ignore' },
        );
        this.qemuProc = qemuProc;

        qemuProc.once('exit', (code) => {
          qemuEarlyExit = code ?? 0;
          if (this.qemuProc === qemuProc) {
            this.qemuProc = null;
            this.qemuWindowId = null;
            this.cleanupStreamingProcesses();
            const failedEarly = Date.now() - startedAt < 4000 && code !== 0 && code !== null;
            this.latestFrame = null;
            this.lastBroadcastJpeg = null;
            this.status = {
              ...createInitialLinuxStatus(this.hasIsoOnDisk()),
              phase: failedEarly ? 'error' : 'idle',
              error: failedEarly ? `QEMU virtual mashina to‘xtab qoldi (kod: ${code}).` : null,
            };
            this.emitStatus();
          }
        });

        // Wait for QEMU GTK window to map onto bare Xvfb :99 and fill 1280x720 fullscreen
        for (let i = 0; i < 45; i++) {
          if (qemuEarlyExit !== null) {
            throw new Error(`QEMU ishga tushishda to‘xtab qoldi (kod: ${qemuEarlyExit}).`);
          }
          if (qemuProc.pid) {
            try {
              const { stdout } = await execFileAsync(
                'xdotool',
                ['search', '--onlyvisible', '--pid', String(qemuProc.pid)],
                { env },
              );
              const wid = stdout
                .trim()
                .split(/\s+/)
                .filter(Boolean)
                .pop();
              if (wid) {
                this.qemuWindowId = wid;
                await execFileAsync(
                  'xdotool',
                  ['windowmove', wid, '0', '0', 'windowsize', wid, String(SCREEN_W), String(SCREEN_H), 'windowactivate', wid],
                  { env },
                ).catch(() => {});
                break;
              }
            } catch {
              // window not visible yet
            }
          }
          await new Promise((r) => setTimeout(r, 200));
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

        await this.captureScreenshotFrame(true).catch(() => {});
        if (bootFlag === 'once=d') {
          setTimeout(() => {
            if (this.status.running) {
              void this.focusQemuWindow()
                .then(() => execFileAsync('xdotool', ['key', 'Shift_L'], { env: this.env() }))
                .then(() => this.pushLiveFrame(120))
                .catch(() => {});
            }
          }, 2200).unref?.();
        }
        setTimeout(() => {
          if (this.status.running) {
            void this.captureScreenshotFrame(true).catch(() => {});
          }
        }, 1200).unref?.();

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
    return `Typed ${text.length} chars into Kali VM`;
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
    return this.startIsoInstallAndBoot().then(() => 'Kali Linux ISO VM started');
  }

  async captureScreenshotFrame(fresh = false): Promise<RealAgentFrame> {
    if (!this.status.running) {
      throw new Error('Kali Linux VM hali ishga tushirilmagan.');
    }
    if (!fresh && this.latestFrame?.data && Date.now() - this.lastCapturedAt < 500) {
      return this.latestFrame;
    }
    if (fresh) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const tmpSnap = '/tmp/kali_iso_x11_snap.jpg';
    await execFileAsync('scrot', ['-o', '-q', '80', tmpSnap], { env: this.env() });
    const buf = fs.readFileSync(tmpSnap);
    return this.emitFrame(buf, true);
  }

  async restart(forceIsoBoot = false): Promise<LinuxDesktopStatus> {
    this.shutdown();
    await new Promise((r) => setTimeout(r, 250));
    return this.startIsoInstallAndBoot({ forceIsoBoot });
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

  private cleanupAllProcesses(): void {
    this.cleanupStreamingProcesses();
    const q = this.qemuProc;
    this.qemuProc = null;
    this.qemuWindowId = null;
    if (q) {
      q.kill('SIGTERM');
      setTimeout(() => {
        if (q.exitCode === null) q.kill('SIGKILL');
      }, 1500).unref();
    }
    const xvfb = this.xvfbProc;
    this.xvfbProc = null;
    xvfb?.kill('SIGTERM');
  }

  shutdown(): LinuxDesktopStatus {
    this.status = createInitialLinuxStatus(this.hasIsoOnDisk());
    this.cleanupAllProcesses();
    this.latestFrame = null;
    this.lastBroadcastJpeg = null;
    this.emitStatus();
    return this.getStatus();
  }
}

export const realLinuxDesktop = new RealLinuxDesktopManager();
