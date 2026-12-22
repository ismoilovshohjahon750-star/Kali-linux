import { Activity, Cpu, HardDrive, MemoryStick } from 'lucide-react';

export function LinuxHtopApp() {
  return (
    <div className="w-full h-full bg-[#121216] text-slate-100 p-4 font-mono text-xs overflow-y-auto space-y-4 select-none">
      {/* Meters */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="bg-[#1e1e24] p-3 rounded-xl border border-white/10 space-y-2">
          <div className="flex items-center justify-between text-slate-400">
            <span className="flex items-center gap-1.5"><Cpu className="w-4 h-4 text-sky-400" /> CPU</span>
            <span className="text-sky-300 font-bold">4.2%</span>
          </div>
          <div className="w-full bg-black/40 h-2 rounded-full overflow-hidden">
            <div className="bg-sky-500 h-full w-[4.2%]" />
          </div>
        </div>

        <div className="bg-[#1e1e24] p-3 rounded-xl border border-white/10 space-y-2">
          <div className="flex items-center justify-between text-slate-400">
            <span className="flex items-center gap-1.5"><MemoryStick className="w-4 h-4 text-emerald-400" /> RAM</span>
            <span className="text-emerald-300 font-bold">512 MB / 4096 MB</span>
          </div>
          <div className="w-full bg-black/40 h-2 rounded-full overflow-hidden">
            <div className="bg-emerald-500 h-full w-[12.5%]" />
          </div>
        </div>

        <div className="bg-[#1e1e24] p-3 rounded-xl border border-white/10 space-y-2">
          <div className="flex items-center justify-between text-slate-400">
            <span className="flex items-center gap-1.5"><HardDrive className="w-4 h-4 text-purple-400" /> Disk</span>
            <span className="text-purple-300 font-bold">4.2 GB / 20 GB</span>
          </div>
          <div className="w-full bg-black/40 h-2 rounded-full overflow-hidden">
            <div className="bg-purple-500 h-full w-[21%]" />
          </div>
        </div>
      </div>

      {/* Processes Table */}
      <div className="bg-[#1e1e24] rounded-xl border border-white/10 overflow-hidden">
        <div className="bg-[#16161c] px-3 py-2 border-b border-white/10 text-[11px] font-semibold text-slate-400 flex items-center gap-2">
          <Activity className="w-4 h-4 text-sky-400" />
          <span>Faol Jarayonlar (Processes)</span>
        </div>
        <table className="w-full text-left border-collapse text-[11px]">
          <thead>
            <tr className="border-b border-white/10 text-slate-400">
              <th className="p-2.5">PID</th>
              <th className="p-2.5">USER</th>
              <th className="p-2.5">%CPU</th>
              <th className="p-2.5">%MEM</th>
              <th className="p-2.5">COMMAND</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5 text-slate-300">
            <tr>
              <td className="p-2.5">1</td>
              <td className="p-2.5 text-rose-400">root</td>
              <td className="p-2.5">0.0</td>
              <td className="p-2.5">0.3</td>
              <td className="p-2.5">systemd</td>
            </tr>
            <tr>
              <td className="p-2.5">45</td>
              <td className="p-2.5 text-sky-400">operator</td>
              <td className="p-2.5">0.8</td>
              <td className="p-2.5">0.9</td>
              <td className="p-2.5">bash (WebTerm)</td>
            </tr>
            <tr>
              <td className="p-2.5">89</td>
              <td className="p-2.5 text-sky-400">operator</td>
              <td className="p-2.5">2.4</td>
              <td className="p-2.5">3.5</td>
              <td className="p-2.5">node server.js</td>
            </tr>
            <tr>
              <td className="p-2.5">120</td>
              <td className="p-2.5 text-sky-400">operator</td>
              <td className="p-2.5">0.0</td>
              <td className="p-2.5">1.2</td>
              <td className="p-2.5">weblinux-desktop</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
