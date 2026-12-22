import { useEffect, useRef, useState } from 'react';
import { Activity, Edit, Folder, Maximize2, Minimize2, Minus, Search, Settings, Terminal, Volume2, Wifi, X } from 'lucide-react';
import {
  LINUX_DESKTOP_ICONS,
  LINUX_TASKBAR_HEIGHT,
  LINUX_TITLEBAR_HEIGHT,
  LINUX_WALLPAPERS,
  VIRTUAL_LINUX_HEIGHT,
  VIRTUAL_LINUX_WIDTH,
} from '../desktop/linuxEngine.ts';
import type { LinuxAppId, LinuxDesktopState, LinuxWindow } from '../desktop/linuxTypes.ts';
import { LinuxTerminalApp } from './apps/LinuxTerminalApp.tsx';
import { LinuxFilesApp } from './apps/LinuxFilesApp.tsx';
import { LinuxEditorApp } from './apps/LinuxEditorApp.tsx';
import { LinuxHtopApp } from './apps/LinuxHtopApp.tsx';
import { LinuxSettingsApp } from './apps/LinuxSettingsApp.tsx';

interface WebLinuxDesktopProps {
  interactive?: boolean;
}

export function WebLinuxDesktop({ interactive = true }: WebLinuxDesktopProps) {
  const [state, setState] = useState<LinuxDesktopState>(() => ({
    windows: [
      {
        id: 'win-term-1',
        appId: 'terminal',
        title: 'operator@weblinux: ~',
        x: 160,
        y: 60,
        width: 760,
        height: 480,
        zIndex: 10,
        minimized: false,
        maximized: false,
        focused: true,
      },
    ],
    nextZIndex: 11,
    startMenuOpen: false,
    wallpaperId: 'ubuntu-purple',
    theme: 'ubuntu',
    filesystem: {
      '/home/operator': {
        'welcome.txt': {
          name: 'welcome.txt',
          type: 'file',
          content: 'Salom! WebLinux OS ga xush kelibsiz.\nBu brauzerda to\'liq ishlaydigan ochiq kodli Linux ish stolidir.',
          size: 96,
          updatedAt: '2026-12-21 23:00',
        },
        'Projects': { name: 'Projects', type: 'dir' },
        'Documents': { name: 'Documents', type: 'dir' },
      },
      '/home/operator/Projects': {
        'app.js': { name: 'app.js', type: 'file', content: 'console.log("Hello WebLinux");', size: 34, updatedAt: '2026-12-21 23:00' },
      },
      '/home/operator/Documents': {
        'notes.md': { name: 'notes.md', type: 'file', content: '# My Notes\n- Build WebLinux', size: 30, updatedAt: '2026-12-21 23:00' },
      },
      '/etc': {
        'hostname': { name: 'hostname', type: 'file', content: 'weblinux\n', size: 9, updatedAt: '2026-12-21 23:00' },
      },
    },
    currentPath: '/home/operator',
  }));

  const containerRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [selectedIconId, setSelectedIconId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [clockNow, setClockNow] = useState(() => new Date());

  const dragRef = useRef<{
    type: 'move' | 'resize';
    windowId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    origW: number;
    origH: number;
  } | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setClockNow(new Date()), 15000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateScale = () => {
      const rect = el.getBoundingClientRect();
      const availW = Math.max(200, rect.width - 16);
      const availH = Math.max(150, rect.height - 16);
      const s = Math.min(availW / VIRTUAL_LINUX_WIDTH, availH / VIRTUAL_LINUX_HEIGHT);
      setScale(Math.max(0.25, Math.min(s, 1.4)));
    };
    updateScale();
    const ro = new ResizeObserver(updateScale);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dx = (e.clientX - d.startClientX) / scale;
      const dy = (e.clientY - d.startClientY) / scale;
      setState((prev) => ({
        ...prev,
        windows: prev.windows.map((w) => {
          if (w.id !== d.windowId) return w;
          if (d.type === 'move') {
            return { ...w, x: Math.max(0, d.origX + dx), y: Math.max(0, d.origY + dy) };
          } else {
            return { ...w, width: Math.max(300, d.origW + dx), height: Math.max(200, d.origH + dy) };
          }
        }),
      }));
    };
    const handlePointerUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, [scale]);

  const openApp = (appId: LinuxAppId, payload?: Record<string, unknown>) => {
    setState((prev) => {
      const existing = prev.windows.find((w) => w.appId === appId && !payload);
      if (existing) {
        return {
          ...prev,
          startMenuOpen: false,
          nextZIndex: prev.nextZIndex + 1,
          windows: prev.windows.map((w) => ({
            ...w,
            focused: w.id === existing.id,
            minimized: w.id === existing.id ? false : w.minimized,
            zIndex: w.id === existing.id ? prev.nextZIndex + 1 : w.zIndex,
          })),
        };
      }

      const titles: Record<LinuxAppId, string> = {
        terminal: 'operator@weblinux: ~',
        files: 'Fayllar (Files)',
        editor: payload?.filePath ? String(payload.filePath) : 'Matn muharriri',
        htop: 'Tizim Monitori (htop)',
        settings: 'Sozlamalar (Settings)',
        browser: 'Web Brauzer',
        calculator: 'Kalkulyator',
      };

      const newWin: LinuxWindow = {
        id: `win-${appId}-${Date.now()}`,
        appId,
        title: titles[appId] || 'Oyna',
        x: 120 + (prev.windows.length * 30) % 200,
        y: 60 + (prev.windows.length * 30) % 150,
        width: appId === 'terminal' ? 760 : 700,
        height: appId === 'terminal' ? 480 : 440,
        zIndex: prev.nextZIndex + 1,
        minimized: false,
        maximized: false,
        focused: true,
        payload,
      };

      return {
        ...prev,
        startMenuOpen: false,
        nextZIndex: prev.nextZIndex + 1,
        windows: prev.windows.map((w) => ({ ...w, focused: false })).concat(newWin),
      };
    });
  };

  const focusWindow = (windowId: string) => {
    setState((prev) => ({
      ...prev,
      nextZIndex: prev.nextZIndex + 1,
      windows: prev.windows.map((w) => ({
        ...w,
        focused: w.id === windowId,
        minimized: w.id === windowId ? false : w.minimized,
        zIndex: w.id === windowId ? prev.nextZIndex + 1 : w.zIndex,
      })),
    }));
  };

  const closeWindow = (windowId: string) => {
    setState((prev) => ({
      ...prev,
      windows: prev.windows.filter((w) => w.id !== windowId),
    }));
  };

  const minimizeWindow = (windowId: string) => {
    setState((prev) => ({
      ...prev,
      windows: prev.windows.map((w) => (w.id === windowId ? { ...w, minimized: true, focused: false } : w)),
    }));
  };

  const maximizeWindow = (windowId: string) => {
    setState((prev) => ({
      ...prev,
      windows: prev.windows.map((w) => (w.id === windowId ? { ...w, maximized: !w.maximized } : w)),
    }));
  };

  const wallpaper = LINUX_WALLPAPERS.find((w) => w.id === state.wallpaperId) || LINUX_WALLPAPERS[0];
  const visibleWindows = [...state.windows].filter((w) => !w.minimized).sort((a, b) => a.zIndex - b.zIndex);

  const timeStr = clockNow.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dateStr = clockNow.toLocaleDateString([], { month: 'short', day: 'numeric' });

  return (
    <div
      ref={containerRef}
      className="relative flex-1 w-full h-full min-h-[300px] flex items-center justify-center bg-[#050508] overflow-hidden p-2"
    >
      <div
        style={{
          width: VIRTUAL_LINUX_WIDTH * scale,
          height: VIRTUAL_LINUX_HEIGHT * scale,
        }}
        className="relative shrink-0 shadow-2xl border border-slate-800/80 rounded-xl overflow-hidden"
      >
        <div
          style={{
            width: VIRTUAL_LINUX_WIDTH,
            height: VIRTUAL_LINUX_HEIGHT,
            transform: `scale(${scale})`,
            background: wallpaper.gradient,
          }}
          onClick={() => {
            setSelectedIconId(null);
            if (state.startMenuOpen) setState((p) => ({ ...p, startMenuOpen: false }));
          }}
          className="absolute top-0 left-0 origin-top-left select-none overflow-hidden"
        >
          {/* Top Panel (GNOME / XFCE Style) */}
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ height: 36, zIndex: 900 }}
            className="absolute top-0 left-0 right-0 bg-[#121216]/90 backdrop-blur-md border-b border-white/10 px-4 flex items-center justify-between text-white text-xs font-medium"
          >
            <div className="flex items-center gap-4">
              <button
                type="button"
                onClick={() => setState((p) => ({ ...p, startMenuOpen: !p.startMenuOpen }))}
                className="flex items-center gap-2 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 transition-colors"
              >
                <div className="w-4 h-4 rounded-full bg-gradient-to-tr from-amber-500 to-orange-500" />
                <span className="font-semibold">Applications</span>
              </button>
              <div className="hidden sm:flex items-center gap-3 text-slate-300">
                <span className="cursor-pointer hover:text-white" onClick={() => openApp('terminal')}>Terminal</span>
                <span className="cursor-pointer hover:text-white" onClick={() => openApp('files')}>Fayllar</span>
                <span className="cursor-pointer hover:text-white" onClick={() => openApp('htop')}>Monitor</span>
              </div>
            </div>

            <div className="flex items-center gap-3 text-slate-200">
              <Wifi className="w-3.5 h-3.5" />
              <Volume2 className="w-3.5 h-3.5" />
              <div className="font-mono text-slate-100">{dateStr} {timeStr}</div>
            </div>
          </div>

          {/* Desktop Icons */}
          <div className="absolute inset-0 top-[36px] bottom-[44px] pointer-events-none p-3 flex flex-col flex-wrap gap-4">
            {LINUX_DESKTOP_ICONS.map((icon) => {
              const selected = selectedIconId === icon.id;
              return (
                <button
                  key={icon.id}
                  type="button"
                  style={{ left: icon.x, top: icon.y }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedIconId(icon.id);
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if (interactive) openApp(icon.appId);
                  }}
                  className={`pointer-events-auto absolute w-20 h-20 flex flex-col items-center justify-center gap-1 p-1 rounded-xl text-center transition-all ${
                    selected ? 'bg-sky-500/30 border border-sky-400/80 shadow' : 'border border-transparent hover:bg-white/10'
                  }`}
                >
                  {icon.appId === 'terminal' && <Terminal className="w-8 h-8 text-emerald-400" />}
                  {icon.appId === 'files' && <Folder className="w-8 h-8 text-amber-400" />}
                  {icon.appId === 'editor' && <Edit className="w-8 h-8 text-sky-400" />}
                  {icon.appId === 'htop' && <Activity className="w-8 h-8 text-rose-400" />}
                  {icon.appId === 'settings' && <Settings className="w-8 h-8 text-indigo-400" />}
                  <span className="text-[11px] leading-tight text-white drop-shadow truncate w-full">{icon.label}</span>
                </button>
              );
            })}
          </div>

          {/* Open Windows */}
          {visibleWindows.map((win) => {
            const z = win.zIndex + 10;
            return (
              <div
                key={win.id}
                style={{
                  left: win.maximized ? 0 : win.x,
                  top: win.maximized ? 36 : win.y,
                  width: win.maximized ? VIRTUAL_LINUX_WIDTH : win.width,
                  height: win.maximized ? VIRTUAL_LINUX_HEIGHT - 36 - LINUX_TASKBAR_HEIGHT : win.height,
                  zIndex: z,
                }}
                onMouseDown={() => {
                  if (interactive && !win.focused) focusWindow(win.id);
                }}
                className={`absolute flex flex-col bg-[#1e1e24] rounded-xl overflow-hidden shadow-2xl border ${
                  win.focused ? 'border-sky-400/80 ring-1 ring-sky-400/40' : 'border-white/15'
                }`}
              >
                {/* Titlebar */}
                <div
                  style={{ height: LINUX_TITLEBAR_HEIGHT }}
                  onPointerDown={(e) => {
                    if (!interactive || win.maximized) return;
                    focusWindow(win.id);
                    if ((e.target as HTMLElement).closest('button')) return;
                    dragRef.current = {
                      type: 'move',
                      windowId: win.id,
                      startClientX: e.clientX,
                      startClientY: e.clientY,
                      origX: win.x,
                      origY: win.y,
                      origW: win.width,
                      origH: win.height,
                    };
                  }}
                  onDoubleClick={() => maximizeWindow(win.id)}
                  className={`flex items-center justify-between px-3 shrink-0 select-none cursor-grab active:cursor-grabbing ${
                    win.focused ? 'bg-[#282832] text-white' : 'bg-[#181820] text-slate-400'
                  } border-b border-white/10`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {win.appId === 'terminal' && <Terminal className="w-4 h-4 text-emerald-400" />}
                    {win.appId === 'files' && <Folder className="w-4 h-4 text-amber-400" />}
                    {win.appId === 'editor' && <Edit className="w-4 h-4 text-sky-400" />}
                    {win.appId === 'htop' && <Activity className="w-4 h-4 text-rose-400" />}
                    {win.appId === 'settings' && <Settings className="w-4 h-4 text-indigo-400" />}
                    <span className="text-xs font-semibold truncate">{win.title}</span>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => minimizeWindow(win.id)}
                      className="w-7 h-7 rounded-lg hover:bg-white/10 flex items-center justify-center text-slate-300"
                    >
                      <Minus className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => maximizeWindow(win.id)}
                      className="w-7 h-7 rounded-lg hover:bg-white/10 flex items-center justify-center text-slate-300"
                    >
                      <Maximize2 className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => closeWindow(win.id)}
                      className="w-7 h-7 rounded-lg hover:bg-rose-500/30 flex items-center justify-center text-slate-300 hover:text-rose-300"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* App Content */}
                <div className="flex-1 min-h-0 relative overflow-hidden">
                  {win.appId === 'terminal' && (
                    <LinuxTerminalApp
                      win={win}
                      state={state}
                      interactive={interactive}
                      onExecuteCommand={() => {}}
                      onCd={(path) => {
                        setState((p) => ({ ...p, currentPath: path }));
                      }}
                      onMkdir={(name) => {
                        setState((p) => {
                          const cur = p.currentPath;
                          const nextFs = { ...p.filesystem };
                          if (!nextFs[cur]) nextFs[cur] = {};
                          nextFs[cur][name] = { name, type: 'dir' };
                          if (!nextFs[cur === '/' ? `/${name}` : `${cur}/${name}`]) {
                            nextFs[cur === '/' ? `/${name}` : `${cur}/${name}`] = {};
                          }
                          return { ...p, filesystem: nextFs };
                        });
                      }}
                      onTouch={(name) => {
                        setState((p) => {
                          const cur = p.currentPath;
                          const nextFs = { ...p.filesystem };
                          if (!nextFs[cur]) nextFs[cur] = {};
                          nextFs[cur][name] = { name, type: 'file', content: '', size: 0, updatedAt: '2026-12-21' };
                          return { ...p, filesystem: nextFs };
                        });
                      }}
                      onRm={(name) => {
                        setState((p) => {
                          const cur = p.currentPath;
                          const nextFs = { ...p.filesystem };
                          if (nextFs[cur]) {
                            const copy = { ...nextFs[cur] };
                            delete copy[name];
                            nextFs[cur] = copy;
                          }
                          return { ...p, filesystem: nextFs };
                        });
                      }}
                    />
                  )}
                  {win.appId === 'files' && (
                    <LinuxFilesApp
                      win={win}
                      state={state}
                      interactive={interactive}
                      onCd={(path) => setState((p) => ({ ...p, currentPath: path }))}
                      onOpenFile={(filePath, content) => openApp('editor', { filePath, content })}
                      onRm={(name) => {
                        setState((p) => {
                          const cur = p.currentPath;
                          const nextFs = { ...p.filesystem };
                          if (nextFs[cur]) {
                            const copy = { ...nextFs[cur] };
                            delete copy[name];
                            nextFs[cur] = copy;
                          }
                          return { ...p, filesystem: nextFs };
                        });
                      }}
                      onMkdir={(name) => {
                        setState((p) => {
                          const cur = p.currentPath;
                          const nextFs = { ...p.filesystem };
                          if (!nextFs[cur]) nextFs[cur] = {};
                          nextFs[cur][name] = { name, type: 'dir' };
                          return { ...p, filesystem: nextFs };
                        });
                      }}
                      onTouch={(name) => {
                        setState((p) => {
                          const cur = p.currentPath;
                          const nextFs = { ...p.filesystem };
                          if (!nextFs[cur]) nextFs[cur] = {};
                          nextFs[cur][name] = { name, type: 'file', content: '', size: 0, updatedAt: '2026-12-21' };
                          return { ...p, filesystem: nextFs };
                        });
                      }}
                    />
                  )}
                  {win.appId === 'editor' && (
                    <LinuxEditorApp
                      win={win}
                      interactive={interactive}
                      onSaveFile={(filePath, content) => {
                        setState((p) => {
                          const nextFs = { ...p.filesystem };
                          for (const dirPath of Object.keys(nextFs)) {
                            if (nextFs[dirPath]) {
                              const dirFiles = nextFs[dirPath];
                              for (const fileName of Object.keys(dirFiles)) {
                                const full = dirPath === '/' ? `/${fileName}` : `${dirPath}/${fileName}`;
                                if (full === filePath || dirFiles[fileName]?.name === filePath.split('/').pop()) {
                                  dirFiles[fileName] = {
                                    ...(dirFiles[fileName] as import('../desktop/linuxTypes.ts').FileItem),
                                    content,
                                    size: content.length,
                                  };
                                }
                              }
                            }
                          }
                          return { ...p, filesystem: nextFs };
                        });
                      }}
                    />
                  )}
                  {win.appId === 'htop' && <LinuxHtopApp />}
                  {win.appId === 'settings' && (
                    <LinuxSettingsApp
                      state={state}
                      interactive={interactive}
                      onSetWallpaper={(wallpaperId) => setState((p) => ({ ...p, wallpaperId }))}
                    />
                  )}
                </div>

                {/* Resize Grip */}
                {!win.maximized && interactive && (
                  <div
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      dragRef.current = {
                        type: 'resize',
                        windowId: win.id,
                        startClientX: e.clientX,
                        startClientY: e.clientY,
                        origX: win.x,
                        origY: win.y,
                        origW: win.width,
                        origH: win.height,
                      };
                    }}
                    className="absolute right-0 bottom-0 w-4 h-4 cursor-nwse-resize"
                  />
                )}
              </div>
            );
          })}

          {/* Start Menu Overlay */}
          {state.startMenuOpen && (
            <div
              onClick={(e) => e.stopPropagation()}
              style={{ bottom: LINUX_TASKBAR_HEIGHT, left: 0, width: 380, height: 420, zIndex: 950 }}
              className="absolute bg-[#181820]/95 backdrop-blur-xl border border-white/15 rounded-tr-2xl shadow-2xl p-4 flex flex-col gap-3 text-slate-100"
            >
              <div className="flex items-center gap-2 bg-black/40 px-3 py-2 rounded-xl border border-white/10">
                <Search className="w-4 h-4 text-slate-400" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Dasturlarni qidirish..."
                  className="w-full bg-transparent text-xs text-white outline-none placeholder:text-slate-400"
                  autoFocus
                />
              </div>

              <div className="flex-1 overflow-y-auto space-y-1">
                {[
                  { appId: 'terminal' as const, label: 'Terminal', icon: Terminal, color: 'text-emerald-400' },
                  { appId: 'files' as const, label: 'Fayllar (Files)', icon: Folder, color: 'text-amber-400' },
                  { appId: 'editor' as const, label: 'Matn Muharriri', icon: Edit, color: 'text-sky-400' },
                  { appId: 'htop' as const, label: 'Tizim Monitori', icon: Activity, color: 'text-rose-400' },
                  { appId: 'settings' as const, label: 'Sozlamalar', icon: Settings, color: 'text-indigo-400' },
                ]
                  .filter((a) => a.label.toLowerCase().includes(searchQuery.toLowerCase()))
                  .map((app) => {
                    const IconComp = app.icon;
                    return (
                      <button
                        key={app.appId}
                        type="button"
                        onClick={() => openApp(app.appId)}
                        className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-white/10 transition-colors text-left"
                      >
                        <IconComp className={`w-5 h-5 ${app.color}`} />
                        <span className="font-medium text-xs">{app.label}</span>
                      </button>
                    );
                  })}
              </div>
            </div>
          )}

          {/* Bottom Taskbar */}
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ height: LINUX_TASKBAR_HEIGHT, zIndex: 900 }}
            className="absolute bottom-0 left-0 right-0 bg-[#121216]/95 backdrop-blur-md border-t border-white/10 px-3 flex items-center justify-between text-white"
          >
            <div className="flex items-center gap-1.5 h-full overflow-x-auto">
              <button
                type="button"
                onClick={() => setState((p) => ({ ...p, startMenuOpen: !p.startMenuOpen }))}
                className="w-9 h-9 rounded-xl bg-white/10 hover:bg-white/20 flex items-center justify-center transition-colors"
              >
                <div className="w-4 h-4 rounded-full bg-gradient-to-tr from-amber-500 to-orange-500" />
              </button>

              {state.windows.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => {
                    if (w.focused && !w.minimized) {
                      minimizeWindow(w.id);
                    } else {
                      focusWindow(w.id);
                    }
                  }}
                  className={`h-8 px-3 rounded-xl flex items-center gap-2 text-xs transition-colors truncate max-w-[140px] ${
                    w.focused && !w.minimized ? 'bg-sky-600/40 border border-sky-400/60 text-white' : 'bg-white/5 hover:bg-white/10 text-slate-300'
                  }`}
                >
                  <span className="truncate">{w.title}</span>
                </button>
              ))}
            </div>

            <div className="flex items-center gap-3 text-xs text-slate-300 shrink-0">
              <div className="font-mono">{timeStr}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
