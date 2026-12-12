import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { LogOut, User } from 'lucide-react';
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

  const wsRef = useRef<WebSocket | null>(null);
  const lastWsFrameAtRef = useRef<number>(0);
  const linuxAudioHandlerRef = useRef<((packet: LinuxAudioPacket) => void) | null>(null);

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

  // Restore Firebase Google session if already signed in and allowlisted
  useEffect(() => {
    let active = true;
    const unsubscribe = onAuthStateChanged(auth, (fbUser) => {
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

    return () => {
      active = false;
      unsubscribe();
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
        if (!data) return;
        if (data.status) setLinuxStatus(data.status);
        if (data.frame) {
          setLinuxFrame((prev) => pickNewerFrame(prev, data.frame ?? null));
          lastWsFrameAtRef.current = Date.now();
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!operator) return;
    const token = getSiteAuthToken();
    if (!token) return;

    let active = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    authFetch('/api/linux/status', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { status?: LinuxDesktopStatus; frame?: RealAgentFrame | null } | null) => {
        if (!active || !data) return;
        if (data.status) setLinuxStatus(data.status);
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
          socket.send(JSON.stringify({ type: 'user:linux_audio_subscribe', enabled: true }));
        };

        socket.onmessage = (event) => {
          if (!active) return;
          try {
            const msg = JSON.parse(event.data) as Record<string, unknown>;
            if (msg.type === 'linux_frame' && msg.frame) {
              setLinuxFrame((prev) => pickNewerFrame(prev, msg.frame as RealAgentFrame));
              lastWsFrameAtRef.current = Date.now();
            } else if (msg.type === 'linux_status' && msg.status) {
              setLinuxStatus(msg.status as LinuxDesktopStatus);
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
      clearInterval(wsWatchdog);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: 'user:linux_stream_subscribe', enabled: false }));
        } catch {}
      }
      wsRef.current?.close();
    };
  }, [operator, syncLinuxFrame]);

  const sendWs = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return;
    }
    const actionType = String(payload.type || '');
    if (
      actionType === 'user:linux_click' ||
      actionType === 'user:linux_scroll' ||
      actionType === 'user:linux_type' ||
      actionType === 'user:linux_key'
    ) {
      void authFetch('/api/desktop/input', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => {});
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
        <div className="h-full min-w-full w-max px-2.5 sm:px-4 flex items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 text-xs text-white/80 shrink-0">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.06] border border-cyan-300/35">
              <User className="w-3.5 h-3.5 text-white/85" strokeWidth={1.75} />
              <span className="font-medium text-white truncate max-w-[160px]">
                {operator.fullName}
              </span>
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            <button
              type="button"
              onClick={handleLogout}
              aria-label="Chiqish"
              title="Tizimdan chiqish"
              className={LIQUID_PILL_BTN}
            >
              <LogOut className="w-3.5 h-3.5 text-white/90 relative z-10" strokeWidth={1.75} />
              <span className="relative z-10">Chiqish</span>
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 min-h-0 flex flex-col overflow-hidden">
        <RealLinuxView
          status={linuxStatus}
          frame={linuxFrame}
          allowRotate={true}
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
          onRetry={() => {
            void authFetch('/api/linux/restart', { method: 'POST' })
              .then((r) => (r.ok ? r.json() : null))
              .then((data: { status?: LinuxDesktopStatus } | null) => {
                if (data?.status) setLinuxStatus(data.status);
              })
              .catch(() => {});
          }}
        />
      </main>
    </div>
  );
}
