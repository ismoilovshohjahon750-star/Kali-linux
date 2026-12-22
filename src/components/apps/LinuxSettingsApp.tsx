import { Monitor, Palette } from 'lucide-react';
import type { LinuxDesktopState } from '../../desktop/linuxTypes.ts';
import { LINUX_WALLPAPERS } from '../../desktop/linuxEngine.ts';

interface LinuxSettingsAppProps {
  state: LinuxDesktopState;
  interactive: boolean;
  onSetWallpaper: (wallpaperId: string) => void;
}

export function LinuxSettingsApp({ state, interactive, onSetWallpaper }: LinuxSettingsAppProps) {
  return (
    <div className="w-full h-full bg-[#181820] text-slate-100 p-5 space-y-6 overflow-y-auto select-none text-xs">
      <div>
        <h2 className="text-sm font-bold text-white flex items-center gap-2 mb-3">
          <Palette className="w-4 h-4 text-sky-400" />
          <span>Fon rasmi va mavzu (Wallpapers)</span>
        </h2>
        <div className="grid grid-cols-2 gap-3">
          {LINUX_WALLPAPERS.map((w) => {
            const isSelected = state.wallpaperId === w.id;
            return (
              <button
                key={w.id}
                type="button"
                disabled={!interactive}
                onClick={() => onSetWallpaper(w.id)}
                style={{ background: w.gradient }}
                className={`h-24 rounded-xl p-3 flex flex-col justify-end text-left border transition-all ${
                  isSelected ? 'border-sky-400 ring-2 ring-sky-400/50 shadow-lg' : 'border-white/15 hover:border-white/30'
                }`}
              >
                <span className="font-semibold text-white drop-shadow">{w.name}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="border-t border-white/10 pt-4">
        <h2 className="text-sm font-bold text-white flex items-center gap-2 mb-2">
          <Monitor className="w-4 h-4 text-emerald-400" />
          <span>Tizim Ma\'lumotlari</span>
        </h2>
        <div className="bg-[#1e1e24] p-4 rounded-xl border border-white/10 space-y-2 text-slate-300">
          <div className="flex justify-between">
            <span>Operatsion tizim:</span>
            <span className="font-mono text-white">WebLinux OS 24.10 LTS</span>
          </div>
          <div className="flex justify-between">
            <span>Muhit (Desktop):</span>
            <span className="font-mono text-white">Native React XFCE / GNOME</span>
          </div>
          <div className="flex justify-between">
            <span>Holat:</span>
            <span className="font-mono text-emerald-400 font-semibold">100% Ochiq kodli va Tezkor</span>
          </div>
        </div>
      </div>
    </div>
  );
}
