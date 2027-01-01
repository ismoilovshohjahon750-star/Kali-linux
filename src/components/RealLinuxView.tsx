import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Keyboard,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Minus,
  MousePointer2,
  Play,
  Plus,
  RotateCcw,
  Touchpad,
  Volume2,
  VolumeX,
} from 'lucide-react';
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
import {
  clampPanOffset,
  clampScreenPoint,
  clampZoom,
  computeMidpoint,
  computePinchDistance,
  computeTouchpadDelta,
  computeZoomedPanForAnchor,
  MAX_REMOTE_ZOOM,
  MIN_REMOTE_ZOOM,
  type Point2D,
} from '../utils/remotePointer.ts';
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
  onMoveAt?: (x: number, y: number) => void;
  onMouseButton?: (
    action: 'down' | 'up',
    x: number,
    y: number,
    button: 'left' | 'right' | 'middle',
  ) => void;
  onDrag?: (
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    button: 'left' | 'right' | 'middle',
  ) => void;
  onClickAt: (x: number, y: number, button: 'left' | 'right' | 'double') => void;
  onScrollAt: (x: number, y: number, deltaY: number) => void;
  onTypeText: (text: string, enter: boolean) => void;
  onPressKey: (key: string) => void;
  registerAudioHandler?: (handler: ((packet: AudioPacket) => void) | null) => void;
  onSpeakerToggle?: (enabled: boolean) => void;
  onMicStateChange?: (enabled: boolean) => void;
  onMicAudio?: (base64Pcm: string) => void;
  onRetry?: () => void;
  onRestart?: () => void;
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
  onMoveAt,
  onMouseButton,
  onDrag,
  onClickAt,
  onScrollAt,
  onTypeText,
  onPressKey,
  registerAudioHandler,
  onSpeakerToggle,
  onMicStateChange,
  onMicAudio,
  onRetry,
  onRestart,
}: RealLinuxViewProps) {
  const lastWheelAt = useRef(0);
  const lastMoveEmitAt = useRef(0);
  const lastPointerTypeRef = useRef<string>('');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const mobileInputRef = useRef<HTMLInputElement | null>(null);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [pointerMode, setPointerMode] = useState<'direct' | 'touchpad'>('direct');
  const [dragLocked, setDragLocked] = useState(false);
  const [dockExpanded, setDockExpanded] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<Point2D>({ x: 0, y: 0 });
  const [cursor, setCursor] = useState<Point2D>({ x: 640, y: 360 });
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [cssFullscreen, setCssFullscreen] = useState(false);
  const [speakerEnabled, setSpeakerEnabled] = useState(true);
  const [micEnabled, setMicEnabled] = useState(false);
  const [audioNotice, setAudioNotice] = useState<string | null>(null);

  const zoomRef = useRef(1);
  zoomRef.current = zoom;
  const panRef = useRef<Point2D>({ x: 0, y: 0 });
  panRef.current = pan;
  const cursorRef = useRef<Point2D>({ x: 640, y: 360 });
  cursorRef.current = cursor;
  const dragLockedRef = useRef(false);
  dragLockedRef.current = dragLocked;
  const pointerModeRef = useRef<'direct' | 'touchpad'>('direct');
  pointerModeRef.current = pointerMode;

  const activePointersRef = useRef<Map<number, Point2D>>(new Map());
  const pinchStateRef = useRef<{
    startDist: number;
    startZoom: number;
    lastMid: Point2D;
    startMid: Point2D;
    startedAt: number;
    moved: boolean;
  } | null>(null);
  const singleGestureRef = useRef<{
    pointerId: number;
    pointerType: string;
    button: number;
    isPanning: boolean;
    startClient: Point2D;
    lastClient: Point2D;
    startGuest: Point2D;
    startedAt: number;
    moved: boolean;
    longPressFired: boolean;
    mouseDownSent: boolean;
    longPressTimer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const lastTouchpadTapAtRef = useRef(0);
  const suppressNextClickRef = useRef(false);

  const onMoveAtRef = useRef(onMoveAt);
  onMoveAtRef.current = onMoveAt;
  const onMouseButtonRef = useRef(onMouseButton);
  onMouseButtonRef.current = onMouseButton;
  const onDragRef = useRef(onDrag);
  onDragRef.current = onDrag;
  const onClickAtRef = useRef(onClickAt);
  onClickAtRef.current = onClickAt;
  const onScrollAtRef = useRef(onScrollAt);
  onScrollAtRef.current = onScrollAt;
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
    keyboardFocused || keyboardOpen,
    prevPortraitRef.current,
    screenW,
    screenH,
  );
  prevPortraitRef.current = isPortrait;

  const availW = isPortrait ? boxSize.height : boxSize.width;
  const availH = isPortrait ? boxSize.width : boxSize.height;
  const scale = Math.max(0.1, Math.min(availW / screenW, availH / screenH));
  const fitW = Math.floor(screenW * scale);
  const fitH = Math.floor(screenH * scale);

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

  const isFullscreen = nativeFullscreen || cssFullscreen;

  const fitWRef = useRef(fitW);
  fitWRef.current = fitW;
  const fitHRef = useRef(fitH);
  fitHRef.current = fitH;
  const screenWRef = useRef(screenW);
  screenWRef.current = screenW;
  const screenHRef = useRef(screenH);
  screenHRef.current = screenH;
  const boxSizeRef = useRef(boxSize);
  boxSizeRef.current = boxSize;
  const isPortraitRef = useRef(isPortrait);
  isPortraitRef.current = isPortrait;

  // Keep pan clamped when viewport or orientation changes
  useEffect(() => {
    setPan((prev) =>
      clampPanOffset(prev.x, prev.y, fitW, fitH, boxSize.width, boxSize.height, zoom, isPortrait),
    );
  }, [boxSize.height, boxSize.width, fitH, fitW, isPortrait, zoom]);

  // Sync browser Fullscreen API state
  useEffect(() => {
    const handleFsChange = () => {
      const fsEl =
        document.fullscreenElement ||
        (document as unknown as { webkitFullscreenElement?: Element }).webkitFullscreenElement;
      const active = Boolean(fsEl && containerRef.current && fsEl === containerRef.current);
      setNativeFullscreen(active);
      if (active) setCssFullscreen(false);
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    document.addEventListener('webkitfullscreenchange', handleFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFsChange);
      document.removeEventListener('webkitfullscreenchange', handleFsChange);
    };
  }, []);

  // Release any latched drag button on unmount
  useEffect(() => {
    return () => {
      if (dragLockedRef.current) {
        onMouseButtonRef.current?.('up', cursorRef.current.x, cursorRef.current.y, 'left');
      }
      const g = singleGestureRef.current;
      if (g?.longPressTimer) clearTimeout(g.longPressTimer);
    };
  }, []);

  const releaseDragLockIfActive = useCallback(() => {
    if (dragLockedRef.current) {
      dragLockedRef.current = false;
      setDragLocked(false);
      onMouseButtonRef.current?.('up', cursorRef.current.x, cursorRef.current.y, 'left');
    }
  }, []);

  const toggleDragLock = useCallback(() => {
    const cur = cursorRef.current;
    if (dragLockedRef.current) {
      dragLockedRef.current = false;
      setDragLocked(false);
      onMouseButtonRef.current?.('up', cur.x, cur.y, 'left');
    } else {
      dragLockedRef.current = true;
      setDragLocked(true);
      onMouseButtonRef.current?.('down', cur.x, cur.y, 'left');
    }
  }, []);

  const togglePointerMode = useCallback(() => {
    setPointerMode((prev) => {
      if (prev === 'touchpad') {
        releaseDragLockIfActive();
        return 'direct';
      }
      return 'touchpad';
    });
  }, [releaseDragLockIfActive]);

  const applyZoom = useCallback((nextZoomRaw: number, anchorClient?: Point2D) => {
    const prevZoom = zoomRef.current;
    const nextZoom = clampZoom(nextZoomRaw, MIN_REMOTE_ZOOM, MAX_REMOTE_ZOOM);
    if (nextZoom <= 1.001) {
      zoomRef.current = 1;
      panRef.current = { x: 0, y: 0 };
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const containerRect = containerRef.current?.getBoundingClientRect();
    const anchorX =
      anchorClient && containerRect
        ? anchorClient.x - (containerRect.left + containerRect.width / 2)
        : 0;
    const anchorY =
      anchorClient && containerRect
        ? anchorClient.y - (containerRect.top + containerRect.height / 2)
        : 0;
    const nextPan = computeZoomedPanForAnchor({
      anchorX,
      anchorY,
      prevZoom,
      nextZoom,
      prevPanX: panRef.current.x,
      prevPanY: panRef.current.y,
      fitW: fitWRef.current,
      fitH: fitHRef.current,
      containerW: boxSizeRef.current.width,
      containerH: boxSizeRef.current.height,
      rotated: isPortraitRef.current,
    });
    zoomRef.current = nextZoom;
    panRef.current = nextPan;
    setZoom(nextZoom);
    setPan(nextPan);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current;
    if (!el) return;
    if (nativeFullscreen) {
      try {
        await document.exitFullscreen?.();
      } catch {
        setNativeFullscreen(false);
      }
      return;
    }
    if (cssFullscreen) {
      setCssFullscreen(false);
      return;
    }
    const reqFs =
      el.requestFullscreen ||
      (el as unknown as { webkitRequestFullscreen?: () => Promise<void> }).webkitRequestFullscreen;
    if (typeof reqFs === 'function') {
      try {
        await reqFs.call(el);
        return;
      } catch {
        // Fallback for iOS Safari or restricted iframe contexts
      }
    }
    setCssFullscreen(true);
  }, [cssFullscreen, nativeFullscreen]);

  const mapClientCoords = useCallback((clientX: number, clientY: number): Point2D => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return cursorRef.current;
    return mapClientPointToScreen(
      clientX,
      clientY,
      rect,
      screenWRef.current,
      screenHRef.current,
      isPortraitRef.current,
    );
  }, []);

  const emitThrottledMove = useCallback((x: number, y: number, force = false) => {
    const clamped = clampScreenPoint(x, y, screenWRef.current, screenHRef.current);
    cursorRef.current = clamped;
    setCursor(clamped);
    const now = Date.now();
    if (!force && now - lastMoveEmitAt.current < 35) return;
    lastMoveEmitAt.current = now;
    onMoveAtRef.current?.(clamped.x, clamped.y);
  }, []);

  // Attach non-passive wheel listener so Ctrl+Wheel zooms the VM instead of the browser page
  useEffect(() => {
    if (!isLiveScreenActive) return;
    const el = containerRef.current;
    if (!el) return;

    const handleWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement | null)?.closest('[data-floating-dock="true"]')) {
        return;
      }
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
        applyZoom(zoomRef.current * factor, { x: e.clientX, y: e.clientY });
        return;
      }
      const now = Date.now();
      if (now - lastWheelAt.current < 70) return;
      lastWheelAt.current = now;
      const pt =
        pointerModeRef.current === 'touchpad'
          ? cursorRef.current
          : mapClientCoords(e.clientX, e.clientY);
      onScrollAtRef.current(pt.x, pt.y, e.deltaY);
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [applyZoom, isLiveScreenActive, mapClientCoords]);

  const clearLongPress = () => {
    const g = singleGestureRef.current;
    if (g?.longPressTimer) {
      clearTimeout(g.longPressTimer);
      g.longPressTimer = null;
    }
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isLiveScreenActive) return;
    lastPointerTypeRef.current = e.pointerType || '';
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore pointer capture failures
    }

    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Multi-touch gesture (pinch-to-zoom, 2-finger pan/scroll, 2-finger tap right-click)
    if (activePointersRef.current.size === 2) {
      clearLongPress();
      const g = singleGestureRef.current;
      if (g?.mouseDownSent) {
        onMouseButtonRef.current?.('up', cursorRef.current.x, cursorRef.current.y, 'left');
      }
      singleGestureRef.current = null;
      const pts = Array.from(activePointersRef.current.values());
      const mid = computeMidpoint(pts[0], pts[1]);
      pinchStateRef.current = {
        startDist: Math.max(10, computePinchDistance(pts[0], pts[1])),
        startZoom: zoomRef.current,
        lastMid: mid,
        startMid: mid,
        startedAt: Date.now(),
        moved: false,
      };
      return;
    }

    if (activePointersRef.current.size > 2) return;

    const startGuest = mapClientCoords(e.clientX, e.clientY);
    const isPanGesture =
      (e.button === 1 || (e.shiftKey && zoomRef.current > 1.001)) && e.pointerType === 'mouse';

    // Ignore secondary button down here (handled by contextmenu on desktop)
    if (e.pointerType === 'mouse' && e.button === 2) {
      return;
    }

    const gesture = {
      pointerId: e.pointerId,
      pointerType: e.pointerType || 'mouse',
      button: e.button,
      isPanning: isPanGesture,
      startClient: { x: e.clientX, y: e.clientY },
      lastClient: { x: e.clientX, y: e.clientY },
      startGuest,
      startedAt: Date.now(),
      moved: false,
      longPressFired: false,
      mouseDownSent: false,
      longPressTimer: null as ReturnType<typeof setTimeout> | null,
    };

    if (!isPanGesture && pointerModeRef.current === 'direct') {
      if (e.pointerType === 'mouse' && e.button === 0) {
        cursorRef.current = startGuest;
        setCursor(startGuest);
        if (onMouseButtonRef.current) {
          onMouseButtonRef.current('down', startGuest.x, startGuest.y, 'left');
          gesture.mouseDownSent = true;
        }
      } else if (e.pointerType === 'touch' || e.pointerType === 'pen') {
        gesture.longPressTimer = setTimeout(() => {
          const cur = singleGestureRef.current;
          if (!cur || cur.pointerId !== e.pointerId || cur.moved) return;
          cur.longPressFired = true;
          suppressNextClickRef.current = true;
          try {
            navigator.vibrate?.(18);
          } catch {
            // ignore unsupported vibration API
          }
          onClickAtRef.current(cur.startGuest.x, cur.startGuest.y, 'right');
        }, 500);
      }
    }

    singleGestureRef.current = gesture;
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activePointersRef.current.has(e.pointerId)) {
      // Hovering PC mouse in direct mode moves cursor smoothly without holding button
      if (
        e.pointerType === 'mouse' &&
        pointerModeRef.current === 'direct' &&
        e.buttons === 0 &&
        onMoveAtRef.current
      ) {
        const pt = mapClientCoords(e.clientX, e.clientY);
        cursorRef.current = pt;
      }
      return;
    }
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Two-finger pinch-zoom / pan / scroll
    if (activePointersRef.current.size === 2 && pinchStateRef.current) {
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.max(10, computePinchDistance(pts[0], pts[1]));
      const mid = computeMidpoint(pts[0], pts[1]);
      const st = pinchStateRef.current;
      const midDx = mid.x - st.lastMid.x;
      const midDy = mid.y - st.lastMid.y;
      const distRatio = dist / st.startDist;
      const totalMove = Math.hypot(mid.x - st.startMid.x, mid.y - st.startMid.y);
      if (totalMove > 8 || Math.abs(distRatio - 1) > 0.06) {
        st.moved = true;
      }

      if (Math.abs(distRatio - 1) > 0.05 || zoomRef.current > 1.001) {
        const nextZoom = clampZoom(st.startZoom * distRatio, MIN_REMOTE_ZOOM, MAX_REMOTE_ZOOM);
        const containerRect = containerRef.current?.getBoundingClientRect();
        const anchorX = containerRect
          ? mid.x - (containerRect.left + containerRect.width / 2)
          : 0;
        const anchorY = containerRect
          ? mid.y - (containerRect.top + containerRect.height / 2)
          : 0;
        const zoomedPan = computeZoomedPanForAnchor({
          anchorX,
          anchorY,
          prevZoom: zoomRef.current,
          nextZoom,
          prevPanX: panRef.current.x + midDx,
          prevPanY: panRef.current.y + midDy,
          fitW: fitWRef.current,
          fitH: fitHRef.current,
          containerW: boxSizeRef.current.width,
          containerH: boxSizeRef.current.height,
          rotated: isPortraitRef.current,
        });
        zoomRef.current = nextZoom;
        panRef.current = zoomedPan;
        setZoom(nextZoom);
        setPan(zoomedPan);
      } else if (Math.abs(midDy) > 10 && pointerModeRef.current === 'touchpad') {
        const now = Date.now();
        if (now - lastWheelAt.current >= 70) {
          lastWheelAt.current = now;
          onScrollAtRef.current(cursorRef.current.x, cursorRef.current.y, -midDy * 2);
        }
      }
      st.lastMid = mid;
      return;
    }

    const g = singleGestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;

    const dx = e.clientX - g.lastClient.x;
    const dy = e.clientY - g.lastClient.y;
    const totalDist = Math.hypot(e.clientX - g.startClient.x, e.clientY - g.startClient.y);
    g.lastClient = { x: e.clientX, y: e.clientY };

    if (totalDist > 8 && !g.moved) {
      g.moved = true;
      clearLongPress();
    }

    if (g.isPanning) {
      const nextPan = clampPanOffset(
        panRef.current.x + dx,
        panRef.current.y + dy,
        fitWRef.current,
        fitHRef.current,
        boxSizeRef.current.width,
        boxSizeRef.current.height,
        zoomRef.current,
        isPortraitRef.current,
      );
      panRef.current = nextPan;
      setPan(nextPan);
      return;
    }

    if (pointerModeRef.current === 'touchpad') {
      const delta = computeTouchpadDelta({
        dx,
        dy,
        fitW: fitWRef.current,
        fitH: fitHRef.current,
        screenWidth: screenWRef.current,
        screenHeight: screenHRef.current,
        zoom: zoomRef.current,
        rotated: isPortraitRef.current,
        sensitivity: g.pointerType === 'mouse' ? 1.1 : 1.35,
      });
      emitThrottledMove(cursorRef.current.x + delta.x, cursorRef.current.y + delta.y, false);
      return;
    }

    // Direct mode drag
    if (g.mouseDownSent) {
      const pt = mapClientCoords(e.clientX, e.clientY);
      emitThrottledMove(pt.x, pt.y, false);
    } else if (g.moved && (g.pointerType === 'touch' || g.pointerType === 'pen') && !g.longPressFired) {
      const pt = mapClientCoords(e.clientX, e.clientY);
      if (onMouseButtonRef.current) {
        onMouseButtonRef.current('down', g.startGuest.x, g.startGuest.y, 'left');
        g.mouseDownSent = true;
      }
      emitThrottledMove(pt.x, pt.y, false);
    }
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    // Two-finger tap -> Right Click!
    if (pinchStateRef.current) {
      const st = pinchStateRef.current;
      if (activePointersRef.current.size === 0) {
        const elapsed = Date.now() - st.startedAt;
        pinchStateRef.current = null;
        if (!st.moved && elapsed < 300) {
          const target =
            pointerModeRef.current === 'touchpad'
              ? cursorRef.current
              : mapClientCoords(st.startMid.x, st.startMid.y);
          onClickAtRef.current(target.x, target.y, 'right');
        }
      }
      return;
    }

    const g = singleGestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    clearLongPress();
    singleGestureRef.current = null;

    if (g.isPanning) return;

    if (pointerModeRef.current === 'touchpad') {
      const elapsed = Date.now() - g.startedAt;
      if (g.moved) {
        emitThrottledMove(cursorRef.current.x, cursorRef.current.y, true);
        return;
      }
      if (elapsed < 320) {
        const now = Date.now();
        if (now - lastTouchpadTapAtRef.current < 320) {
          lastTouchpadTapAtRef.current = 0;
          onClickAtRef.current(cursorRef.current.x, cursorRef.current.y, 'double');
        } else {
          lastTouchpadTapAtRef.current = now;
          if (!dragLockedRef.current) {
            onClickAtRef.current(cursorRef.current.x, cursorRef.current.y, 'left');
          } else {
            // Tapping while Drag-Lock is active releases the held button cleanly
            releaseDragLockIfActive();
          }
        }
      }
      return;
    }

    // Direct mode release
    if (g.longPressFired) return;

    const endPt = mapClientCoords(e.clientX, e.clientY);
    if (g.mouseDownSent) {
      emitThrottledMove(endPt.x, endPt.y, true);
      onMouseButtonRef.current?.('up', endPt.x, endPt.y, 'left');
      if (g.pointerType === 'touch' || g.pointerType === 'pen') {
        if (!g.moved) {
          onClickAtRef.current(endPt.x, endPt.y, 'left');
        }
      } else {
        suppressNextClickRef.current = true;
      }
      return;
    }

    if (!g.moved && (g.pointerType === 'touch' || g.pointerType === 'pen')) {
      onClickAtRef.current(endPt.x, endPt.y, 'left');
      const openKeyboard = shouldOpenRemoteTouchKeyboard({
        pointerType: g.pointerType,
        touchCapable: isTouchCapableEnvironment(),
        x: endPt.x,
        y: endPt.y,
        screenRegions: frame?.screenRegions,
      });
      if (openKeyboard || keyboardOpen || keyboardFocused) {
        if (openKeyboard && !keyboardOpen) {
          setKeyboardOpen(true);
        }
        focusMobileKeyboardInput(mobileInputRef.current, true);
      } else {
        containerRef.current?.focus({ preventScroll: true });
      }
    }
  };

  const handleStagePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    clearLongPress();
    const g = singleGestureRef.current;
    if (g?.pointerId === e.pointerId) {
      if (g.mouseDownSent) {
        onMouseButtonRef.current?.('up', cursorRef.current.x, cursorRef.current.y, 'left');
      }
      singleGestureRef.current = null;
    }
    if (activePointersRef.current.size < 2) {
      pinchStateRef.current = null;
    }
  };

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
  const isWaitingForFirstFrame = status.running && !frame?.data && !status.error;
  const showDownloadCard =
    showDownloadProgress && !status.isoReady && progressPct !== null;
  const ramPct = status.ramStoragePercent ?? 60;
  const allocatedRamLabel = status.allocatedRamMb ? `${status.allocatedRamMb} MB RAM` : `${ramPct}% RAM`;

  const cursorInvScale = 1 / Math.max(1, Math.sqrt(zoom));

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      aria-label={`${activePreset.name} Screen`}
      className={`${
        cssFullscreen ? 'fixed inset-0 z-50 w-screen h-[100dvh]' : 'relative flex-1 min-h-0 w-full'
      } flex items-center justify-center bg-[#03060C] overflow-hidden focus:outline-none select-none`}
    >
      {!showLauncher && frame?.data ? (
        <>
          <div
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={handleStagePointerUp}
            onPointerCancel={handleStagePointerCancel}
            onContextMenu={(e) => {
              e.preventDefault();
              if (pointerMode === 'touchpad') {
                onClickAt(cursor.x, cursor.y, 'right');
              } else {
                const pt = mapClientCoords(e.clientX, e.clientY);
                onClickAt(pt.x, pt.y, 'right');
              }
            }}
            onDoubleClick={(e) => {
              if (lastPointerTypeRef.current === 'mouse' && pointerMode === 'direct') {
                const pt = mapClientCoords(e.clientX, e.clientY);
                onClickAt(pt.x, pt.y, 'double');
              }
            }}
            onClick={(e) => {
              if (suppressNextClickRef.current) {
                suppressNextClickRef.current = false;
                return;
              }
              if (lastPointerTypeRef.current === 'mouse' && pointerMode === 'direct') {
                if (keyboardFocused && !keyboardOpen) {
                  mobileInputRef.current?.blur();
                }
                containerRef.current?.focus({ preventScroll: true });
              }
              void e;
            }}
            style={{ touchAction: 'none' }}
            className={`absolute inset-0 flex items-center justify-center overflow-hidden ${
              pointerMode === 'touchpad' ? 'cursor-crosshair' : 'cursor-default'
            }`}
          >
            <div
              ref={stageRef}
              style={{
                width: `${fitW}px`,
                height: `${fitH}px`,
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})${isPortrait ? ' rotate(90deg)' : ''}`,
                transformOrigin: 'center center',
              }}
              className="relative shrink-0 will-change-transform"
            >
              <img
                src={`data:${frame.mimeType};base64,${frame.data}`}
                alt={`${activePreset.name} live display`}
                draggable={false}
                decoding="async"
                className="w-full h-full block select-none pointer-events-none"
              />

              {pointerMode === 'touchpad' && (
                <div
                  aria-hidden="true"
                  style={{
                    left: `${(cursor.x / Math.max(1, screenW)) * 100}%`,
                    top: `${(cursor.y / Math.max(1, screenH)) * 100}%`,
                    transform: `translate(-2px, -2px) scale(${cursorInvScale})`,
                    transformOrigin: 'top left',
                  }}
                  className="pointer-events-none absolute z-10"
                >
                  <svg
                    width="22"
                    height="22"
                    viewBox="0 0 24 24"
                    className="drop-shadow-[0_2px_4px_rgba(0,0,0,0.85)]"
                  >
                    <path
                      d="M3 2l7.5 19 3.1-7.4L21 10.5 3 2z"
                      fill={dragLocked ? '#38bdf8' : '#ffffff'}
                      stroke="#0f172a"
                      strokeWidth="1.75"
                      strokeLinejoin="round"
                    />
                  </svg>
                  {dragLocked && (
                    <span className="absolute -top-1.5 -left-1.5 w-3 h-3 rounded-full border-2 border-sky-300 bg-sky-400/30" />
                  )}
                </div>
              )}
            </div>
          </div>

          {audioSupported && audioNotice && (
            <div
              role="status"
              aria-live="polite"
              data-floating-dock="true"
              className="absolute bottom-[calc(max(0.65rem,env(safe-area-inset-bottom))+4rem)] left-1/2 -translate-x-1/2 z-30 px-3 py-1.5 rounded-lg bg-[#0B1220]/92 border border-amber-300/35 text-[11px] font-medium text-amber-100 shadow-[0_6px_20px_rgba(0,0,0,0.5)] whitespace-nowrap"
            >
              {audioNotice}
            </div>
          )}

          {/* Compact Floating Control Dock (hidden while mobile soft keyboard input bar is open) */}
          {!keyboardOpen && !keyboardFocused && (
            dockExpanded ? (
              <div
                data-floating-dock="true"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                className="fixed bottom-[max(0.65rem,env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 z-30 flex flex-col items-center gap-1.5 max-w-[calc(100vw-1rem)]"
              >
                {pointerMode === 'touchpad' && (
                  <div className="flex items-center gap-1 px-1.5 py-1 rounded-xl bg-[#0B1220]/88 supports-[backdrop-filter]:backdrop-blur-xl border border-white/15 shadow-[0_8px_24px_rgba(0,0,0,0.55)]">
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => onClickAt(cursor.x, cursor.y, 'left')}
                      className="h-8 px-2.5 rounded-lg bg-white/8 hover:bg-white/16 active:bg-sky-500/30 text-[11px] font-medium text-slate-100 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                    >
                      Chap
                    </button>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => onClickAt(cursor.x, cursor.y, 'right')}
                      className="h-8 px-2.5 rounded-lg bg-white/8 hover:bg-white/16 active:bg-sky-500/30 text-[11px] font-medium text-slate-100 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                    >
                      O‘ng
                    </button>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => onClickAt(cursor.x, cursor.y, 'double')}
                      className="h-8 px-2 rounded-lg bg-white/8 hover:bg-white/16 active:bg-sky-500/30 text-[11px] font-medium text-slate-100 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                    >
                      2×
                    </button>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={toggleDragLock}
                      aria-pressed={dragLocked}
                      title="Sichqoncha tugmasini ushlab turish (sudrash uchun)"
                      className={`h-8 px-2.5 rounded-lg text-[11px] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                        dragLocked
                          ? 'bg-sky-500/30 text-sky-100 ring-1 ring-sky-400/70'
                          : 'bg-white/8 hover:bg-white/16 text-slate-100'
                      }`}
                    >
                      {dragLocked ? 'Drag · Faol' : 'Drag'}
                    </button>
                  </div>
                )}

                <nav
                  aria-label="VM boshqaruv paneli"
                  className="flex items-center gap-0.5 sm:gap-1 p-1 rounded-2xl bg-[#0B1220]/88 supports-[backdrop-filter]:backdrop-blur-xl border border-white/15 shadow-[0_10px_30px_rgba(0,0,0,0.65)] overflow-x-auto no-scrollbar max-w-[calc(100vw-1rem)]"
                >
                  {/* Direct vs Touchpad mode toggle */}
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={togglePointerMode}
                    aria-pressed={pointerMode === 'touchpad'}
                    aria-label={pointerMode === 'touchpad' ? 'To‘g‘ridan-to‘g‘ri bosish rejimi' : 'Touchpad rejimi'}
                    title={pointerMode === 'touchpad' ? 'Touchpad faol (bosib rejimni almashtirish)' : 'Touchpad rejimi'}
                    className={`inline-flex items-center justify-center gap-1 h-9 px-2.5 rounded-xl text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      pointerMode === 'touchpad'
                        ? 'bg-sky-500/28 text-sky-100 ring-1 ring-sky-400/60'
                        : 'text-slate-200 hover:bg-white/12'
                    }`}
                  >
                    {pointerMode === 'touchpad' ? (
                      <Touchpad className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                    ) : (
                      <MousePointer2 className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                    )}
                    <span className="hidden sm:inline">
                      {pointerMode === 'touchpad' ? 'Touchpad' : 'Kursor'}
                    </span>
                  </button>

                  <span className="w-px h-5 bg-white/12 mx-0.5 shrink-0" aria-hidden="true" />

                  {/* Zoom controls */}
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyZoom(zoom - 0.5)}
                    disabled={zoom <= MIN_REMOTE_ZOOM}
                    aria-label="Kichraytirish"
                    title="Kichraytirish"
                    className="inline-flex items-center justify-center w-8 h-9 rounded-xl text-slate-200 hover:bg-white/12 disabled:opacity-35 shrink-0 cursor-pointer transition-colors"
                  >
                    <Minus className="w-3.5 h-3.5" strokeWidth={2} />
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyZoom(1)}
                    aria-label="Zoomni 100% ga qaytarish"
                    title="100% ga qaytarish"
                    className="h-9 px-1.5 rounded-xl text-[11px] font-mono-tabular font-medium text-slate-200 hover:bg-white/12 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyZoom(zoom + 0.5)}
                    disabled={zoom >= MAX_REMOTE_ZOOM}
                    aria-label="Kattalashtirish"
                    title="Kattalashtirish"
                    className="inline-flex items-center justify-center w-8 h-9 rounded-xl text-slate-200 hover:bg-white/12 disabled:opacity-35 shrink-0 cursor-pointer transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" strokeWidth={2} />
                  </button>

                  <span className="w-px h-5 bg-white/12 mx-0.5 shrink-0" aria-hidden="true" />

                  {/* Enter quick key */}
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => onPressKey('Return')}
                    aria-label="Enter yuborish"
                    title="Enter ↵"
                    className="inline-flex items-center justify-center gap-1 h-9 px-2.5 rounded-xl bg-sky-500/20 hover:bg-sky-500/35 text-sky-200 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                  >
                    <CornerDownLeft className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />
                    <span className="hidden sm:inline">Enter</span>
                  </button>

                  {/* Unified Keyboard toggle */}
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setKeyboardOpen(true);
                      setKeyboardFocused(true);
                      focusMobileKeyboardInput(mobileInputRef.current, true);
                    }}
                    aria-label="Klaviaturani ochish"
                    title="Klaviatura"
                    className="inline-flex items-center justify-center w-9 h-9 rounded-xl text-slate-200 hover:bg-white/12 shrink-0 cursor-pointer transition-colors"
                  >
                    <Keyboard className="w-4 h-4" strokeWidth={1.75} />
                  </button>

                  {/* Audio controls when backend audio is active */}
                  {audioSupported && (
                    <>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void handleToggleMic()}
                        aria-pressed={micEnabled}
                        aria-label={micEnabled ? 'Mikrofonni o‘chirish' : 'Mikrofonni ulash'}
                        title={micEnabled ? 'Mikrofon yoqilgan' : 'Mikrofonni ulash'}
                        className={`inline-flex items-center justify-center w-9 h-9 rounded-xl shrink-0 cursor-pointer transition-colors ${
                          micEnabled
                            ? 'bg-emerald-500/28 text-emerald-100'
                            : 'text-slate-200 hover:bg-white/12'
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
                        className={`inline-flex items-center justify-center w-9 h-9 rounded-xl shrink-0 cursor-pointer transition-colors ${
                          speakerEnabled
                            ? 'bg-cyan-500/25 text-cyan-100'
                            : 'text-slate-200 hover:bg-white/12'
                        }`}
                      >
                        {speakerEnabled ? (
                          <Volume2 className="w-4 h-4" strokeWidth={1.75} />
                        ) : (
                          <VolumeX className="w-4 h-4" strokeWidth={1.75} />
                        )}
                      </button>
                    </>
                  )}

                  {/* Fullscreen toggle */}
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void toggleFullscreen()}
                    aria-pressed={isFullscreen}
                    aria-label={isFullscreen ? 'To‘liq ekrandan chiqish' : 'To‘liq ekran'}
                    title={isFullscreen ? 'To‘liq ekrandan chiqish' : 'To‘liq ekran'}
                    className={`inline-flex items-center justify-center w-9 h-9 rounded-xl shrink-0 cursor-pointer transition-colors ${
                      isFullscreen
                        ? 'bg-sky-500/28 text-sky-100'
                        : 'text-slate-200 hover:bg-white/12'
                    }`}
                  >
                    {isFullscreen ? (
                      <Minimize2 className="w-4 h-4" strokeWidth={1.75} />
                    ) : (
                      <Maximize2 className="w-4 h-4" strokeWidth={1.75} />
                    )}
                  </button>

                  {/* Collapse dock */}
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setDockExpanded(false)}
                    aria-label="Panelni yashirish"
                    title="Panelni yashirish"
                    className="inline-flex items-center justify-center w-8 h-9 rounded-xl text-slate-400 hover:text-slate-100 hover:bg-white/12 shrink-0 cursor-pointer transition-colors"
                  >
                    <ChevronDown className="w-4 h-4" strokeWidth={1.75} />
                  </button>
                </nav>
              </div>
            ) : (
              <button
                type="button"
                data-floating-dock="true"
                onMouseDown={(e) => e.preventDefault()}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  setDockExpanded(true);
                }}
                aria-label="Boshqaruv panelini ochish"
                title="Boshqaruv paneli"
                className="fixed bottom-[max(0.65rem,env(safe-area-inset-bottom))] right-3 z-30 inline-flex items-center gap-1.5 h-9 px-3 rounded-xl bg-[#0B1220]/82 supports-[backdrop-filter]:backdrop-blur-xl border border-white/15 text-xs font-medium text-slate-100 hover:bg-[#0B1220] shadow-[0_8px_24px_rgba(0,0,0,0.55)] cursor-pointer transition-colors"
              >
                <ChevronUp className="w-3.5 h-3.5 text-sky-300" strokeWidth={2} />
                <span>Panel</span>
              </button>
            )
          )}

          <RemoteScreenKeyboardBridge
            inputRef={mobileInputRef}
            keyboardFocused={keyboardFocused}
            onFocusChange={setKeyboardFocused}
            isOpen={keyboardOpen}
            onOpenChange={(open) => {
              setKeyboardOpen(open);
              if (!open) {
                setKeyboardFocused(false);
              }
            }}
            specialKeyMap={SPECIAL_KEY_MAP}
            enterKey="Return"
            backspaceKey="BackSpace"
            ctrlKeyCase="lower"
            altF4Key="alt+F4"
            onTypeText={onTypeText}
            onPressKey={onPressKey}
            hideToggleButton={true}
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

          {isWaitingForFirstFrame ? (
            <div className="w-full max-w-sm space-y-4" role="status" aria-live="polite">
              <div className="inline-flex items-center justify-center gap-2 text-sm font-medium text-sky-200">
                <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" strokeWidth={1.75} />
                <span>{activePreset.shortName} ekrani ulanmoqda...</span>
              </div>
              <p className="text-xs text-slate-400">
                Virtual mashina ishlayapti, birinchi kadr kutilmoqda. Agar ekran uzoq ko‘rinmasa, qayta boshlang.
              </p>
              <button
                type="button"
                onClick={onRestart || onRetry || onStart}
                className="inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-slate-100 font-medium text-xs transition-colors duration-150 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" strokeWidth={2} />
                <span>Qayta yuklash</span>
              </button>
            </div>
          ) : showDownloadProgress ? (
            <div className="w-full max-w-sm space-y-3.5" role="status" aria-live="polite">
              {showDownloadCard && progressPct !== null && (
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
                      {(status.isoTotalBytes || activePreset.expectedBytes) > 0
                        ? `${formatBytesCompact(downloadedBytes)} / ${formatBytesCompact(totalBytes)}`
                        : formatBytesCompact(downloadedBytes)}
                    </span>
                    {speedLabel ? (
                      <span className="text-cyan-300/90 font-medium">{speedLabel}</span>
                    ) : (
                      <span>{progressPct < 100 ? 'Yuklanmoqda...' : 'Tayyor'}</span>
                    )}
                  </div>
                </div>
              )}

              {!showDownloadCard && (
                <div className="inline-flex items-center justify-center gap-2 text-sm font-medium text-sky-200">
                  <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" strokeWidth={1.75} />
                  <span>
                    {status.preinstalledDiskMode
                      ? 'Tayyor disk ishga tushirilmoqda...'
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
