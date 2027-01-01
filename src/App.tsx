import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { Cloud, LogOut, RotateCcw, Square, User } from 'lucide-react';
import { KaliCloudOffloadModal } from './components/KaliCloudOffloadModal.tsx';
import { LIQUID_PILL_BTN } from './components/liquidGlass.ts';
import { RealLinuxView } from './components/RealLinuxView.tsx';
import { SiteAuthGate, type AuthSuccessPayload } from './components/SiteAuthGate.tsx';
import type { AuthenticatedOperator } from './desktop/authTypes.ts';
import {
  createInitialLinuxStatus,
  pickNewerFrame,
  type LinuxDesktopStatus,
  type RealAgentFrame,
} from './desktop/bridge.ts';
import {
  auth,
  isAllowedOperatorEmail,
  signOutFirebase,
} from './firebase.ts';
import {
  authFetch,
  getSiteAuthToken,
  setOnUnauthorized,
  setSiteAuthToken,
} from './utils/siteAuthClient.ts';
import { getLinuxOsPreset, type LinuxVmOsId } from './utils/qemuLaunchLogic.ts';

interface LinuxAudioPacket {
  sampleRate: number;
  channels: number;
  data: string;
}

export default function App() {
  const [operator, setOperator] = useState<AuthenticatedOperator | null>(null);
  const [authReady, setAuthReady] = useState(false);

  const [linuxStatus, setLinuxStatus] = useState<LinuxDesktopStatus>(() =>
    createInitialLinuxStatus(),
  );
  const [linuxFrame, setLinuxFrame] = useState<RealAgentFrame | null>(null);
  const [cloudModalOpen, setCloudModalOpen] = useState(false);
  const [startingVm, setStartingVm] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const lastWsFrameAtRef = useRef<number>(0);
  const linuxAudioHandlerRef = useRef<((packet: LinuxAudioPacket) => void) | null>(null);
  const startingVmRef = useRef(false);

  const resetClientSession = useCallback(() => {
    setSiteAuthToken(null);
    setOperator(null);
    setLinuxFrame(null);
    setLinuxStatus(createInitialLinuxStatus());
    wsRef.current?.close();
    wsRef.current = null;
  }, []);

  const handleLogout = useCallback(() => {
    const token = getSiteAuthToken();
    if (token) {
      void fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
    void signOutFirebase();
    resetClientSession();
  }, [resetClientSession]);

  const applyAuthenticatedPayload = useCallback((payload: AuthSuccessPayload) => {
    setSiteAuthToken(payload.token);
    setOperator(payload.user);
  }, []);

  useEffect(() => {
    setOnUnauthorized(() => {
      resetClientSession();
    });
    return () => setOnUnauthorized(null);
  }, [resetClientSession]);

  // Restore existing site session (email+password or Google) before falling back to Firebase auth state
  useEffect(() => {
    let active = true;
    let unsubscribeFb: (() => void) | null = null;

    const attachFirebaseListener = () => {
      unsubscribeFb = onAuthStateChanged(auth, (fbUser) => {
        if (!active) return;
        if (!fbUser) {
          setAuthReady(true);
          return;
        }
        if (!fbUser.email || !fbUser.emailVerified || !isAllowedOperatorEmail(fbUser.email)) {
          void signOutFirebase();
          setAuthReady(true);
          return;
        }
        if (getSiteAuthToken()) {
          setAuthReady(true);
          return;
        }
        void fbUser
          .getIdToken()
          .then((idToken) =>
            fetch('/api/auth/google', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ idToken }),
            }),
          )
          .then((res) => (res.ok ? res.json() : null))
          .then((data: AuthSuccessPayload | null) => {
            if (active && data?.token && data?.user) {
              applyAuthenticatedPayload(data);
            }
          })
          .catch(() => {})
          .finally(() => {
            if (active) setAuthReady(true);
          });
      });
    };

    const existingToken = getSiteAuthToken();
    if (existingToken) {
      void fetch('/api/auth/me', {
        headers: { Authorization: `Bearer ${existingToken}` },
        cache: 'no-store',
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { authenticated?: boolean; user?: AuthenticatedOperator } | null) => {
          if (!active) return;
          if (data?.authenticated && data.user) {
            setOperator(data.user);
            setAuthReady(true);
            return;
          }
          setSiteAuthToken(null);
          attachFirebaseListener();
        })
        .catch(() => {
          if (!active) return;
          setSiteAuthToken(null);
          attachFirebaseListener();
        });
    } else {
      attachFirebaseListener();
    }

    return () => {
      active = false;
      unsubscribeFb?.();
    };
  }, [applyAuthenticatedPayload]);

  const syncLinuxFrame = useCallback(() => {
    if (!getSiteAuthToken()) return;
    authFetch('/api/linux/frame', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: {
        status?: LinuxDesktopStatus;
        frame?: RealAgentFrame | null;
      } | null) => {
        if (!data || !getSiteAuthToken()) return;
        if (data.status) {
          setLinuxStatus(data.status);
          if (!data.status.running && data.status.phase !== 'running') {
            setLinuxFrame(null);
            return;
          }
        }
        if (data.frame) {
          setLinuxFrame((prev) => pickNewerFrame(prev, data.frame ?? null));
          lastWsFrameAtRef.current = Date.now();
        }
      })
      .catch(() => {});
  }, []);

  const handleStartKaliIso = useCallback(async (forceIsoBoot = false, osId?: LinuxVmOsId) => {
    if (startingVmRef.current) return;
    startingVmRef.current = true;
    setStartingVm(true);
    setLinuxStatus((prev) => {
      const preset = getLinuxOsPreset(osId || prev.osId);
      return {
        ...prev,
        osId: preset.id,
        osName: preset.name,
        phase: 'installing',
        stageText: `${preset.name} virtual mashinasi tayyorlanmoqda...`,
        error: null,
      };
    });
    try {
      const res = await authFetch('/api/linux/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceIsoBoot, ...(osId ? { osId } : {}) }),
      });
      const data = (await res.json().catch(() => null)) as {
        status?: LinuxDesktopStatus;
        error?: string;
      } | null;
      if (!res.ok) {
        throw new Error(data?.error || 'Linux virtual mashinasini ishga tushirib bo‘lmadi.');
      }
      if (data?.status) {
        setLinuxStatus(data.status);
      }
      syncLinuxFrame();
    } catch (err) {
      setLinuxStatus((prev) => ({
        ...prev,
        phase: 'error',
        running: false,
        stageText: null,
        error: (err as Error)?.message || 'Virtual mashina ishga tushishda xatolik.',
      }));
    } finally {
      startingVmRef.current = false;
      setStartingVm(false);
    }
  }, [syncLinuxFrame]);

  const autoStartedRef = useRef(false);

  useEffect(() => {
    if (!operator) {
      autoStartedRef.current = false;
      return;
    }
    const token = getSiteAuthToken();
    if (!token) return;

    let active = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    authFetch('/api/linux/status', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { status?: LinuxDesktopStatus; frame?: RealAgentFrame | null } | null) => {
        if (!active || !data) return;
        if (data.status) {
          setLinuxStatus(data.status);
          if (
            !data.status.running &&
            data.status.phase === 'idle' &&
            !autoStartedRef.current
          ) {
            autoStartedRef.current = true;
            void handleStartKaliIso(false);
          }
        }
        if (data.frame) {
          setLinuxFrame((prev) => pickNewerFrame(prev, data.frame ?? null));
          lastWsFrameAtRef.current = Date.now();
        }
      })
      .catch(() => {});

    const connect = () => {
      if (!active || typeof WebSocket === 'undefined') return;
      const currentToken = getSiteAuthToken();
      if (!currentToken) return;
      const existing = wsRef.current;
      if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) {
        return;
      }
      try {
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const socket = new WebSocket(
          `${proto}//${window.location.host}/ws?token=${encodeURIComponent(currentToken)}`,
        );
        wsRef.current = socket;

        socket.onopen = () => {
          if (!active) return;
          lastWsFrameAtRef.current = Date.now();
          socket.send(JSON.stringify({ type: 'user:linux_stream_subscribe', enabled: true }));
        };

        socket.onmessage = (event) => {
          if (!active) return;
          try {
            const msg = JSON.parse(event.data) as Record<string, unknown>;
            if (msg.type === 'linux_frame' && msg.frame) {
              setLinuxFrame((prev) => pickNewerFrame(prev, msg.frame as RealAgentFrame));
              lastWsFrameAtRef.current = Date.now();
            } else if (msg.type === 'linux_status' && msg.status) {
              const next = msg.status as LinuxDesktopStatus;
              setLinuxStatus(next);
              if (!next.running && next.phase !== 'running') {
                setLinuxFrame(null);
              }
            } else if (msg.type === 'linux_audio' && typeof msg.data === 'string') {
              linuxAudioHandlerRef.current?.({
                sampleRate: Number(msg.sampleRate || 24000),
                channels: Number(msg.channels || 1),
                data: msg.data,
              });
            }
          } catch {}
        };

        socket.onclose = () => {
          if (!active) return;
          wsRef.current = null;
          if (getSiteAuthToken()) {
            reconnectTimer = setTimeout(connect, 2500);
          }
        };

        socket.onerror = () => {
          socket.close();
        };
      } catch {
        reconnectTimer = setTimeout(connect, 2500);
      }
    };

    connect();

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        syncLinuxFrame();
        if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
          connect();
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const wsWatchdog = setInterval(() => {
      if (!active || document.visibilityState !== 'visible') return;
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        syncLinuxFrame();
        connect();
      } else if (Date.now() - lastWsFrameAtRef.current > 8000) {
        syncLinuxFrame();
      }
    }, 4000);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearInterval(wsWatchdog);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: 'user:linux_stream_subscribe', enabled: false }));
        } catch {}
      }
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [operator, syncLinuxFrame, handleStartKaliIso]);

  // Keep ISO download percentage and first VM frame updating smoothly every 1.5s
  const shouldPollDownloadProgress = Boolean(
    operator &&
      (linuxStatus.phase === 'installing' ||
        linuxStatus.isoDownloading ||
        (linuxStatus.running && !linuxFrame?.data)),
  );
  useEffect(() => {
    if (!shouldPollDownloadProgress) return;
    let cancelled = false;
    const poll = () => {
      if (cancelled || !getSiteAuthToken()) return;
      void authFetch('/api/linux/status', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { status?: LinuxDesktopStatus; frame?: RealAgentFrame | null } | null) => {
          if (cancelled || !data) return;
          if (data.status) setLinuxStatus(data.status);
          if (data.frame) {
            setLinuxFrame((prev) => pickNewerFrame(prev, data.frame ?? null));
          }
        })
        .catch(() => {});
    };
    const interval = setInterval(poll, 1500);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [shouldPollDownloadProgress]);

  const handleStopKaliIso = useCallback(async () => {
    try {
      const res = await authFetch('/api/linux/stop', { method: 'POST' });
      const data = (await res.json().catch(() => null)) as { status?: LinuxDesktopStatus } | null;
      setLinuxFrame(null);
      setLinuxStatus(data?.status ?? createInitialLinuxStatus());
    } catch {
      setLinuxFrame(null);
      setLinuxStatus(createInitialLinuxStatus());
    }
  }, []);

  const handleRestartKaliIso = useCallback(async () => {
    if (startingVmRef.current) return;
    startingVmRef.current = true;
    setStartingVm(true);
    setLinuxFrame(null);
    setLinuxStatus((prev) => ({
      ...prev,
      running: false,
      phase: 'installing',
      stageText: `${prev.osName || 'Linux'} virtual mashinasi qayta ishga tushirilmoqda...`,
      error: null,
    }));
    try {
      const res = await authFetch('/api/linux/restart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceIsoBoot: false }),
      });
      const data = (await res.json().catch(() => null)) as {
        status?: LinuxDesktopStatus;
        error?: string;
      } | null;
      if (!res.ok) {
        throw new Error(data?.error || 'Virtual mashinani qayta ishga tushirib bo‘lmadi.');
      }
      if (data?.status) {
        setLinuxStatus(data.status);
      }
      syncLinuxFrame();
    } catch (err) {
      setLinuxStatus((prev) => ({
        ...prev,
        phase: 'error',
        running: false,
        stageText: null,
        error: (err as Error)?.message || 'Qayta ishga tushirishda xatolik.',
      }));
    } finally {
      startingVmRef.current = false;
      setStartingVm(false);
    }
  }, [syncLinuxFrame]);

  const httpInputQueueRef = useRef<Promise<void>>(Promise.resolve());

  const sendWs = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return;
    }
    const actionType = String(payload.type || '');
    if (
      actionType === 'user:linux_move' ||
      actionType === 'user:linux_mouse_button' ||
      actionType === 'user:linux_drag' ||
      actionType === 'user:linux_click' ||
      actionType === 'user:linux_scroll' ||
      actionType === 'user:linux_type' ||
      actionType === 'user:linux_key'
    ) {
      httpInputQueueRef.current = httpInputQueueRef.current
        .then(() =>
          authFetch('/api/desktop/input', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }).then(() => undefined),
        )
        .catch(() => {});
    }
  }, []);

  if (!authReady) {
    return (
      <div className="min-h-screen min-h-[100dvh] w-full bg-[#03060C] text-slate-100 flex items-center justify-center p-4">
        <div className="text-xs text-white/60 tracking-wide">Tizim tekshirilmoqda...</div>
      </div>
    );
  }

  if (!operator) {
    return <SiteAuthGate onAuthenticated={applyAuthenticatedPayload} />;
  }

  return (
    <div className="h-screen h-[100dvh] w-screen w-full flex flex-col bg-[#03060C] text-slate-100 overflow-hidden">
      <header
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.currentTarget.scrollLeft += e.deltaY;
          }
        }}
        className="h-12 w-full bg-[#070B14]/95 supports-[backdrop-filter]:bg-[#070B14]/90 supports-[backdrop-filter]:backdrop-blur-md border-b border-white/10 overflow-x-auto overflow-y-hidden no-scrollbar touch-pan-x touch-scroll-x shrink-0"
      >
        <div className="h-full min-w-full w-max px-3 sm:px-5 flex items-center justify-between gap-8">
          <div className="flex items-center gap-2 text-xs text-white/85 whitespace-nowrap shrink-0">
            <User className="w-3.5 h-3.5 text-slate-400 shrink-0" strokeWidth={1.75} />
            <span className="font-medium text-white truncate max-w-[180px]">
              {operator.fullName}
            </span>
          </div>

          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            {linuxStatus.running && (
              <>
                <button
                  type="button"
                  onClick={() => void handleRestartKaliIso()}
                  disabled={startingVm}
                  aria-label="Linux VM ni qayta ishga tushirish"
                  title="Virtual mashinani qayta ishga tushirish"
                  className={LIQUID_PILL_BTN}
                >
                  <RotateCcw className="w-3 h-3 text-sky-300 relative z-10" strokeWidth={2} />
                  <span className="relative z-10 whitespace-nowrap">Qayta yuklash</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleStopKaliIso()}
                  aria-label="Linux VM ni to‘xtatish"
                  className={LIQUID_PILL_BTN}
                >
                  <Square className="w-3 h-3 text-rose-300 relative z-10" strokeWidth={2} />
                  <span className="relative z-10 whitespace-nowrap">To‘xtatish</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setCloudModalOpen(true)}
              aria-label="Doimiy Xotira"
              title="Doimiy xotira (Railway / Supabase / Neon), RAM boshqaruvi va Core Linux 15 (18 MB) sozlamalari"
              className={LIQUID_PILL_BTN}
            >
              <Cloud className="w-3.5 h-3.5 text-cyan-200 relative z-10" strokeWidth={1.75} />
              <span className="relative z-10 whitespace-nowrap">Doimiy Xotira</span>
            </button>
            <button
              type="button"
              onClick={handleLogout}
              aria-label="Chiqish"
              title="Tizimdan chiqish"
              className={LIQUID_PILL_BTN}
            >
              <LogOut className="w-3.5 h-3.5 text-white/90 relative z-10" strokeWidth={1.75} />
              <span className="relative z-10 whitespace-nowrap">Chiqish</span>
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 min-h-0 flex flex-col overflow-hidden">
        <RealLinuxView
          status={linuxStatus}
          frame={linuxFrame}
          starting={startingVm}
          allowRotate={true}
          onStart={() => void handleStartKaliIso(false)}
          onMoveAt={(x, y) => sendWs({ type: 'user:linux_move', x, y })}
          onMouseButton={(action, x, y, button) =>
            sendWs({ type: 'user:linux_mouse_button', action, x, y, button })
          }
          onDrag={(fromX, fromY, toX, toY, button) =>
            sendWs({ type: 'user:linux_drag', fromX, fromY, toX, toY, button })
          }
          onClickAt={(x, y, button) => sendWs({ type: 'user:linux_click', x, y, button })}
          onScrollAt={(x, y, deltaY) => sendWs({ type: 'user:linux_scroll', x, y, deltaY })}
          onTypeText={(text, enter) => sendWs({ type: 'user:linux_type', text, enter })}
          onPressKey={(key) => sendWs({ type: 'user:linux_key', key })}
          registerAudioHandler={(handler) => {
            linuxAudioHandlerRef.current = handler;
          }}
          onSpeakerToggle={(enabled) => sendWs({ type: 'user:linux_audio_subscribe', enabled })}
          onMicStateChange={(enabled) => sendWs({ type: 'user:linux_mic_state', enabled })}
          onMicAudio={(data) => sendWs({ type: 'user:linux_mic_audio', data })}
          onRetry={() => void handleStartKaliIso(false)}
          onRestart={() => void handleRestartKaliIso()}
        />
      </main>

      <KaliCloudOffloadModal
        open={cloudModalOpen}
        operatorEmail={operator.email}
        operatorName={operator.fullName}
        onVmStarted={() => {
          setCloudModalOpen(false);
          syncLinuxFrame();
        }}
        onClose={() => setCloudModalOpen(false)}
      />
    </div>
  );
}
