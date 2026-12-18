import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Mic, MicOff, Play, RotateCcw, Volume2, VolumeX } from 'lucide-react';
import {
  mapClientPointToScreen,
  shouldShowCenteredStartButton,
  type LinuxDesktopStatus,
  type RealAgentFrame,
} from '../desktop/bridge.ts';
import {
  base64ToFloat32Pcm,
  downsampleFloat32ToInt16,
  int16ToBase64,
} from '../utils/remoteAudio.ts';
import {
  isTouchCapableEnvironment,
  resolveKeyboardLockedPortrait,
  shouldCaptureGlobalRemoteKey,
  shouldOpenRemoteTouchKeyboard,
} from '../utils/remoteKeyboard.ts';
import { formatBytesCompact } from '../utils/kaliOffloadLogic.ts';
import {
  extractStagePercent,
  formatDownloadSpeed,
  getLinuxOsPreset,
} from '../utils/qemuLaunchLogic.ts';
import {
  focusMobileKeyboardInput,
  RemoteScreenKeyboardBridge,
} from './RemoteScreenKeyboardBridge.tsx';

interface AudioPacket {
  sampleRate: number;
  channels: number;
  data: string;
}

interface RealLinuxViewProps {
  status: LinuxDesktopStatus;
  frame: RealAgentFrame | null;
  starting?: boolean;
  allowRotate?: boolean;
  onStart: () => void;
  onClickAt: (x: number, y: number, button: 'left' | 'right' | 'double') => void;
  onScrollAt: (x: number, y: number, deltaY: number) => void;
  onTypeText: (text: string, enter: boolean) => void;
  onPressKey: (key: string) => void;
  registerAudioHandler?: (handler: ((packet: AudioPacket) => void) | null) => void;
  onSpeakerToggle?: (enabled: boolean) => void;
  onMicStateChange?: (enabled: boolean) => void;
  onMicAudio?: (base64Pcm: string) => void;
  onRetry?: () => void;
}

const SPECIAL_KEY_MAP: Record<string, string> = {
  Enter: 'Return',
  Escape: 'Escape',
  Backspace: 'BackSpace',
  Tab: 'Tab',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'Prior',
  PageDown: 'Next',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  F1: 'F1',
  F2: 'F2',
  F3: 'F3',
  F4: 'F4',
  F5: 'F5',
  F6: 'F6',
  F7: 'F7',
  F8: 'F8',
  F9: 'F9',
  F10: 'F10',
  F11: 'F11',
  F12: 'F12',
  ' ': 'space',
};

export function RealLinuxView({
  status,
  frame,
  starting = false,
  allowRotate = true,
  onStart,
  onClickAt,
  onScrollAt,
  onTypeText,
  onPressKey,
  registerAudioHandler,
  onSpeakerToggle,
  onMicStateChange,
  onMicAudio,
  onRetry,
}: RealLinuxViewProps) {
  const lastWheelAt = useRef(0);
  const lastPointerTypeRef = useRef<string>('');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mobileInputRef = useRef<HTMLInputElement | null>(null);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const [speakerEnabled, setSpeakerEnabled] = useState(true);
  const [micEnabled, setMicEnabled] = useState(false);
  const [audioNotice, setAudioNotice] = useState<string | null>(null);
  const speakerEnabledRef = useRef(true);
  const speakerCtxRef = useRef<AudioContext | null>(null);
  const nextPlayTimeRef = useRef(0);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micCtxRef = useRef<AudioContext | null>(null);
  const micProcRef = useRef<ScriptProcessorNode | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micGainRef = useRef<GainNode | null>(null);

  const registerAudioHandlerRef = useRef(registerAudioHandler);
  registerAudioHandlerRef.current = registerAudioHandler;
  const onSpeakerToggleRef = useRef(onSpeakerToggle);
  onSpeakerToggleRef.current = onSpeakerToggle;
  const onMicStateChangeRef = useRef(onMicStateChange);
  onMicStateChangeRef.current = onMicStateChange;
  const onMicAudioRef = useRef(onMicAudio);
  onMicAudioRef.current = onMicAudio;

  const prevPortraitRef = useRef(false);
  const [boxSize, setBoxSize] = useState({ width: 1280, height: 720 });

  const showAudioNotice = useCallback((msg: string) => {
    setAudioNotice(msg);
    setTimeout(() => {
      setAudioNotice((cur) => (cur === msg ? null : cur));
    }, 3500);
  }, []);

  const ensureSpeakerAudioContext = useCallback((): AudioContext | null => {
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;

    if (!speakerCtxRef.current || speakerCtxRef.current.state === 'closed') {
      try {
        speakerCtxRef.current = new AudioCtx({ latencyHint: 'interactive' });
      } catch {
        speakerCtxRef.current = new AudioCtx();
      }
      nextPlayTimeRef.current = speakerCtxRef.current.currentTime + 0.05;
    }
    if (speakerCtxRef.current.state === 'suspended') {
      void speakerCtxRef.current.resume().catch(() => {});
    }
    return speakerCtxRef.current;
  }, []);

  const stopMicCapture = useCallback(() => {
    try {
      micProcRef.current?.disconnect();
    } catch {}
    try {
      micSourceRef.current?.disconnect();
    } catch {}
    try {
      micGainRef.current?.disconnect();
    } catch {}
    micProcRef.current = null;
    micSourceRef.current = null;
    micGainRef.current = null;

    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        track.stop();
      }
      micStreamRef.current = null;
    }
    if (micCtxRef.current) {
      void micCtxRef.current.close().catch(() => {});
      micCtxRef.current = null;
    }
    setMicEnabled(false);
    onMicStateChangeRef.current?.(false);
  }, []);

  const stopSpeakerPlayback = useCallback(() => {
    speakerEnabledRef.current = false;
    setSpeakerEnabled(false);
    nextPlayTimeRef.current = 0;
    if (speakerCtxRef.current) {
      void speakerCtxRef.current.close().catch(() => {});
      speakerCtxRef.current = null;
    }
    onSpeakerToggleRef.current?.(false);
  }, []);

  const audioSupported = Boolean(status.audioReady);

  // Only subscribe to speaker audio and unlock AudioContext when backend audio is active
  useEffect(() => {
    if (!audioSupported) return;
    onSpeakerToggleRef.current?.(true);

    const unlockOnGesture = () => {
      if (!speakerEnabledRef.current) return;
      ensureSpeakerAudioContext();
    };
    window.addEventListener('pointerdown', unlockOnGesture, { passive: true });
    window.addEventListener('touchend', unlockOnGesture, { passive: true });
    window.addEventListener('click', unlockOnGesture, { passive: true });
    window.addEventListener('keydown', unlockOnGesture, { passive: true });

    return () => {
      window.removeEventListener('pointerdown', unlockOnGesture);
      window.removeEventListener('touchend', unlockOnGesture);
      window.removeEventListener('click', unlockOnGesture);
      window.removeEventListener('keydown', unlockOnGesture);
    };
  }, [audioSupported, ensureSpeakerAudioContext]);

  useEffect(() => {
    const reg = registerAudioHandlerRef.current;
    if (!reg) return;
    reg((packet) => {
      if (!speakerEnabledRef.current) return;
      const ctx = ensureSpeakerAudioContext();
      if (!ctx || ctx.state !== 'running') return;

      const samples = base64ToFloat32Pcm(packet.data);
      if (samples.length === 0) return;

      const sampleRate = packet.sampleRate || 24000;
      const audioBuffer = ctx.createBuffer(1, samples.length, sampleRate);
      audioBuffer.copyToChannel(new Float32Array(samples), 0);

      const src = ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(ctx.destination);

      const now = ctx.currentTime;
      if (nextPlayTimeRef.current < now - 0.02 || nextPlayTimeRef.current > now + 0.45) {
        nextPlayTimeRef.current = now + 0.05;
      } else if (nextPlayTimeRef.current < now) {
        nextPlayTimeRef.current = now + 0.005;
      }
      src.start(nextPlayTimeRef.current);
      nextPlayTimeRef.current += audioBuffer.duration;
    });
    return () => registerAudioHandlerRef.current?.(null);
  }, [ensureSpeakerAudioContext]);

  // Clean up Speaker & Mic only when RealLinuxView truly unmounts
  useEffect(() => {
    return () => {
      stopSpeakerPlayback();
      stopMicCapture();
    };
  }, [stopMicCapture, stopSpeakerPlayback]);

  const handleToggleSpeaker = () => {
    if (speakerEnabledRef.current) {
      stopSpeakerPlayback();
      return;
    }
    speakerEnabledRef.current = true;
    setSpeakerEnabled(true);
    const ctx = ensureSpeakerAudioContext();
    if (!ctx) {
      showAudioNotice('Brauzer audio ijroni qo‘llamaydi.');
      return;
    }
    onSpeakerToggleRef.current?.(true);
  };

  const handleToggleMic = async () => {
    if (micEnabled) {
      stopMicCapture();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      showAudioNotice('Mikrofon faqat HTTPS yoki localhost muhitida ishlaydi.');
      return;
    }
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      showAudioNotice('Brauzer AudioContext ni qo‘llamaydi.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(1024, 1, 1);
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;

      processor.onaudioprocess = (ev) => {
        const input = ev.inputBuffer.getChannelData(0);
        const pcm = downsampleFloat32ToInt16(input, ctx.sampleRate, 16000);
        if (pcm.length > 0) {
          onMicAudioRef.current?.(int16ToBase64(pcm));
        }
      };

      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(ctx.destination);

      micStreamRef.current = stream;
      micCtxRef.current = ctx;
      micSourceRef.current = source;
      micProcRef.current = processor;
      micGainRef.current = silentGain;
      setMicEnabled(true);
      onMicStateChangeRef.current?.(true);
    } catch {
      stopMicCapture();
      showAudioNotice('Mikrofonga ruxsat berilmadi yoki qurilma topilmadi.');
    }
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      setBoxSize({
        width: el.clientWidth || window.innerWidth || 1280,
        height: el.clientHeight || window.innerHeight || 720,
      });
    };
    update();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(update);
      ro.observe(el);
    }
    window.addEventListener('resize', update);
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    vv?.addEventListener('resize', update);

    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', update);
      vv?.removeEventListener('resize', update);
    };
  }, []);

  const hadFrameRef = useRef(false);
  useEffect(() => {
    const hasFrame = Boolean(frame?.data);
    if (hasFrame && !hadFrameRef.current) {
      containerRef.current?.focus({ preventScroll: true });
    }
    hadFrameRef.current = hasFrame;
  }, [frame?.data]);

  const showLauncher = shouldShowCenteredStartButton(status, Boolean(frame?.data));
  const isLiveScreenActive = !showLauncher && Boolean(frame?.data);
  const isInstalling = starting || status.phase === 'installing';
  const screenW = frame?.width || status.screenWidth || 1280;
  const screenH = frame?.height || status.screenHeight || 720;

  // Keep Linux screen horizontal (landscape) unless stacked vertically with J.A.R.V.I.S.,
  // and freeze rotation while the mobile virtual keyboard shrinks viewport height.
  const isPortrait = resolveKeyboardLockedPortrait(
    allowRotate,
    boxSize.width,
    boxSize.height,
    keyboardFocused,
    prevPortraitRef.current,
  );
  prevPortraitRef.current = isPortrait;

  const availW = isPortrait ? boxSize.height : boxSize.width;
  const availH = isPortrait ? boxSize.width : boxSize.height;
  const scale = Math.max(0.1, Math.min(availW / screenW, availH / screenH));
  const fitW = Math.floor(screenW * scale);
  const fitH = Math.floor(screenH * scale);

  const mapCoords = (e: React.MouseEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return mapClientPointToScreen(e.clientX, e.clientY, rect, screenW, screenH, isPortrait);
  };

  const onTypeTextRef = useRef(onTypeText);
  onTypeTextRef.current = onTypeText;
  const onPressKeyRef = useRef(onPressKey);
  onPressKeyRef.current = onPressKey;

  // Direct PC keyboard & paste capture whenever the live Kali screen is visible
  // so users can type immediately even without clicking the canvas or after toolbar actions.
  useEffect(() => {
    if (!isLiveScreenActive) return;

    const hasOpenModal = () =>
      Boolean(document.querySelector('[role="dialog"], [aria-modal="true"]'));

    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (!shouldCaptureGlobalRemoteKey(e.target, mobileInputRef.current, hasOpenModal())) {
        return;
      }
      if (e.isComposing || e.keyCode === 229) return;
      if (e.metaKey) return;
      if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return;

      // Allow Ctrl+V / Ctrl+Shift+V to trigger browser paste so clipboard text types into Kali
      if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'v') {
        return;
      }

      if (e.ctrlKey && !e.altKey && e.key.length === 1) {
        e.preventDefault();
        onPressKeyRef.current(`ctrl+${e.key.toLowerCase()}`);
        return;
      }

      if (e.altKey && (e.key === 'F4' || e.key === 'Tab')) {
        e.preventDefault();
        onPressKeyRef.current(`alt+${e.key}`);
        return;
      }

      if (e.shiftKey && /^F\d{1,2}$/.test(e.key)) {
        e.preventDefault();
        onPressKeyRef.current(`shift+${e.key}`);
        return;
      }

      const mapped = SPECIAL_KEY_MAP[e.key];
      if (mapped) {
        e.preventDefault();
        onPressKeyRef.current(mapped);
        return;
      }

      if (e.key.length === 1 && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        onTypeTextRef.current(e.key, false);
      }
    };

    const handleWindowPaste = (e: ClipboardEvent) => {
      if (!shouldCaptureGlobalRemoteKey(e.target, mobileInputRef.current, hasOpenModal())) {
        return;
      }
      const pasted = e.clipboardData?.getData('text/plain') || '';
      if (pasted.length > 0) {
        e.preventDefault();
        onTypeTextRef.current(pasted, false);
      }
    };

    window.addEventListener('keydown', handleWindowKeyDown);
    window.addEventListener('paste', handleWindowPaste);
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown);
      window.removeEventListener('paste', handleWindowPaste);
    };
  }, [isLiveScreenActive]);

  const rawProgressPct =
    typeof status.isoDownloadPercent === 'number' && Number.isFinite(status.isoDownloadPercent)
      ? status.isoDownloadPercent
      : extractStagePercent(status.stageText);
  const progressPct =
    rawProgressPct !== null
      ? Math.max(0, Math.min(100, Math.round(rawProgressPct)))
      : status.isoDownloading
        ? 0
        : null;
  const activePreset = getLinuxOsPreset(status.osId);
  const downloadedBytes = Math.max(0, status.isoDownloadedBytes ?? 0);
  const totalBytes = Math.max(1, status.isoTotalBytes || activePreset.expectedBytes);
  const speedLabel = formatDownloadSpeed(status.isoDownloadSpeedBps ?? 0);
  const showDownloadProgress = isInstalling || Boolean(status.isoDownloading);
  const ramPct = status.ramStoragePercent ?? 60;
  const allocatedRamLabel = status.allocatedRamMb ? `${status.allocatedRamMb} MB RAM` : `${ramPct}% RAM`;

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      aria-label={`${activePreset.name} Screen`}
      className="relative flex-1 min-h-0 w-full flex items-center justify-center bg-[#03060C] overflow-hidden focus:outline-none"
    >
      {!showLauncher && frame?.data ? (
        <>
          <img
            src={`data:${frame.mimeType};base64,${frame.data}`}
            alt={`${activePreset.name} live display`}
            draggable={false}
            decoding="async"
            style={{
              width: `${fitW}px`,
              height: `${fitH}px`,
              maxWidth: 'none',
              maxHeight: 'none',
              touchAction: 'manipulation',
              transform: isPortrait ? 'rotate(90deg)' : undefined,
            }}
            onPointerDown={(e) => {
              lastPointerTypeRef.current = e.pointerType || '';
            }}
            onClick={(e) => {
              const { x, y } = mapCoords(e);
              onClickAt(x, y, 'left');
              const pointerType = lastPointerTypeRef.current;
              const isTouchPointer =
                pointerType === 'touch' ||
                pointerType === 'pen' ||
                (!pointerType && isTouchCapableEnvironment());
              const openKeyboard = shouldOpenRemoteTouchKeyboard({
                pointerType,
                touchCapable: isTouchCapableEnvironment(),
                x,
                y,
                screenRegions: frame?.screenRegions,
              });
              if (openKeyboard || (keyboardFocused && isTouchPointer)) {
                focusMobileKeyboardInput(mobileInputRef.current);
              } else {
                if (keyboardFocused) {
                  mobileInputRef.current?.blur();
                }
                containerRef.current?.focus({ preventScroll: true });
              }
            }}
            onDoubleClick={(e) => {
              const { x, y } = mapCoords(e);
              onClickAt(x, y, 'double');
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              const { x, y } = mapCoords(e);
              onClickAt(x, y, 'right');
            }}
            onWheel={(e) => {
              const now = Date.now();
              if (now - lastWheelAt.current < 80) return;
              lastWheelAt.current = now;
              const { x, y } = mapCoords(e);
              onScrollAt(x, y, e.deltaY);
            }}
            className="shrink-0 select-none cursor-default"
          />

          {audioSupported && audioNotice && (
            <div
              role="status"
              aria-live="polite"
              className="absolute bottom-14 right-3 z-20 px-3 py-1.5 rounded-full bg-[#0B1220]/90 border border-amber-300/35 text-[11px] font-medium text-amber-100 shadow-[0_6px_20px_rgba(0,0,0,0.5)]"
            >
              {audioNotice}
            </div>
          )}

          {!keyboardFocused && (
            <div className="absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-3 z-20 flex items-center gap-2">
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPressKey('Return')}
                title="Enter tugmasini yuborish (Davom etish)"
                className="px-3 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold text-xs transition-all shadow-[0_4px_12px_rgba(14,165,233,0.3)] cursor-pointer"
              >
                Enter ↵
              </button>
            </div>
          )}

          {audioSupported && (
            <div className="absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] right-14 z-20 flex items-center gap-2">
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleToggleMic()}
                aria-pressed={micEnabled}
                aria-label={micEnabled ? 'Mikrofonni o‘chirish' : 'Mikrofonni ulash'}
                title={micEnabled ? 'Mikrofon yoqilgan' : 'Mikrofonni ulash'}
                className={`inline-flex items-center justify-center w-9 h-9 rounded-full border transition-all duration-150 cursor-pointer ${
                  micEnabled
                    ? 'bg-emerald-500/35 border-emerald-300/75 text-emerald-100'
                    : 'bg-[#0F172A]/85 border-white/25 text-white/85 hover:text-white hover:bg-white/20'
                }`}
              >
                {micEnabled ? (
                  <Mic className="w-4 h-4" strokeWidth={1.75} />
                ) : (
                  <MicOff className="w-4 h-4" strokeWidth={1.75} />
                )}
              </button>

              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleToggleSpeaker}
                aria-pressed={speakerEnabled}
                aria-label={speakerEnabled ? 'Ovozni o‘chirish' : 'Ovozni yoqish'}
                title={speakerEnabled ? 'Ovoz yoqilgan' : 'Ovozni eshitish'}
                className={`inline-flex items-center justify-center w-9 h-9 rounded-full border transition-all duration-150 cursor-pointer ${
                  speakerEnabled
                    ? 'bg-cyan-500/35 border-cyan-300/75 text-cyan-100'
                    : 'bg-[#0F172A]/85 border-white/25 text-white/85 hover:text-white hover:bg-white/20'
                }`}
              >
                {speakerEnabled ? (
                  <Volume2 className="w-4 h-4" strokeWidth={1.75} />
                ) : (
                  <VolumeX className="w-4 h-4" strokeWidth={1.75} />
                )}
              </button>
            </div>
          )}

          <RemoteScreenKeyboardBridge
            inputRef={mobileInputRef}
            keyboardFocused={keyboardFocused}
            onFocusChange={setKeyboardFocused}
            specialKeyMap={SPECIAL_KEY_MAP}
            enterKey="Return"
            backspaceKey="BackSpace"
            ctrlKeyCase="lower"
            altF4Key="alt+F4"
            onTypeText={onTypeText}
            onPressKey={onPressKey}
          />
        </>
      ) : (
        <div className="w-full max-w-md px-6 py-10 flex flex-col items-center text-center gap-6">
          <div className="space-y-2">
            <h1 className="text-3xl sm:text-4xl font-semibold tracking-tight text-white text-balance">
              {activePreset.name}
            </h1>
            <p className="text-xs sm:text-sm text-slate-400">
              {status.preinstalledDiskMode ? (
                <>
                  {activePreset.diskFileName}
                  <span aria-hidden="true"> · </span>
                  <span>Tayyor disk</span>
                </>
              ) : (
                <>
                  {activePreset.isoFileName}
                  <span aria-hidden="true"> · </span>
                  <span className="font-mono-tabular">{activePreset.sizeLabel}</span>
                </>
              )}
              <span aria-hidden="true"> · </span>
              <span className="text-sky-300/90 font-medium">
                {ramPct}% xotira → {allocatedRamLabel}
              </span>
            </p>
          </div>

          {showDownloadProgress ? (
            <div className="w-full max-w-sm space-y-3.5" role="status" aria-live="polite">
              {progressPct !== null && (
                <div className="rounded-2xl bg-white/[0.04] border border-sky-400/25 px-4 py-3.5 space-y-2.5 text-left">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="inline-flex items-center gap-2 text-xs font-medium text-sky-200">
                      <Loader2
                        className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none shrink-0"
                        strokeWidth={2}
                      />
                      <span>
                        {status.preinstalledDiskMode
                          ? 'Tayyor disk yuklanmoqda'
                          : progressPct >= 100
                            ? 'ISO yuklandi — ishga tushirilmoqda'
                            : 'ISO fayli yuklanmoqda'}
                      </span>
                    </span>
                    <span className="text-2xl font-bold font-mono-tabular text-sky-300 leading-none">
                      {progressPct}%
                    </span>
                  </div>

                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={progressPct}
                    aria-label="ISO fayli yuklanish foizi"
                    className="w-full h-2.5 rounded-full bg-white/10 overflow-hidden"
                  >
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-sky-500 to-cyan-300 transition-all duration-500"
                      style={{ width: `${Math.max(progressPct, progressPct > 0 ? 2 : 0)}%` }}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400 font-mono-tabular">
                    <span>
                      {formatBytesCompact(downloadedBytes)} / {formatBytesCompact(totalBytes)}
                    </span>
                    {speedLabel ? (
                      <span className="text-cyan-300/90 font-medium">{speedLabel}</span>
                    ) : (
                      <span>{progressPct < 100 ? 'Ulanmoqda...' : 'Tayyor'}</span>
                    )}
                  </div>
                </div>
              )}

              {progressPct === null && (
                <div className="inline-flex items-center justify-center gap-2 text-sm font-medium text-sky-200">
                  <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" strokeWidth={1.75} />
                  <span>
                    {status.preinstalledDiskMode
                      ? 'Tayyor disk yuklanmoqda...'
                      : `${activePreset.shortName} ishga tushirilmoqda...`}
                  </span>
                </div>
              )}

              <p className="text-xs text-slate-400">
                {status.stageText ||
                  (status.preinstalledDiskMode
                    ? `Tayyor ${activePreset.name} diski ishga tushirishga tayyorlanmoqda...`
                    : `${activePreset.name} muhiti tayyorlanmoqda...`)}
              </p>
            </div>
          ) : status.error ? (
            <div className="space-y-4 w-full">
              <p role="alert" className="text-xs text-rose-200 bg-rose-500/15 border border-rose-400/35 rounded-xl px-4 py-3 break-words">
                {status.error}
              </p>
              <button
                type="button"
                onClick={onRetry || onStart}
                className="inline-flex items-center justify-center gap-2 px-7 py-3 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300 whitespace-nowrap"
              >
                <RotateCcw className="w-4 h-4" strokeWidth={2} />
                <span>Qayta boshlash</span>
              </button>
            </div>
          ) : (
            <div className="w-full max-w-sm flex flex-col items-center gap-4">
              {!status.isoReady && downloadedBytes > 0 && progressPct !== null && (
                <div className="w-full rounded-xl bg-white/[0.04] border border-white/12 px-3.5 py-2.5 space-y-1.5 text-left">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-slate-300">Yuklab olingan qism</span>
                    <span className="font-mono-tabular font-semibold text-sky-300">{progressPct}%</span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-sky-400"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <div className="text-[10px] text-slate-400 font-mono-tabular">
                    {formatBytesCompact(downloadedBytes)} / {formatBytesCompact(totalBytes)}
                  </div>
                </div>
              )}
              <button
                type="button"
                onClick={onStart}
                className="inline-flex items-center justify-center gap-2.5 px-8 py-3.5 rounded-xl bg-sky-500 hover:bg-sky-400 active:scale-[0.99] text-slate-950 font-semibold text-base transition-all duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300 shadow-[0_8px_30px_rgba(14,165,233,0.28)] whitespace-nowrap"
              >
                <Play className="w-4 h-4 fill-current" strokeWidth={2} />
                <span>Ishga tushirish</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
