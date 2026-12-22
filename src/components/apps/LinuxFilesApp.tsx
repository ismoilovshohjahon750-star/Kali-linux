import { useState } from 'react';
import { FileCode, FileText, Folder, HardDrive, Trash2 } from 'lucide-react';
import type { LinuxDesktopState, LinuxWindow } from '../../desktop/linuxTypes.ts';

interface LinuxFilesAppProps {
  win: LinuxWindow;
  state: LinuxDesktopState;
  interactive: boolean;
  onCd: (path: string) => void;
  onOpenFile: (filePath: string, content: string) => void;
  onRm: (path: string) => void;
  onMkdir: (name: string) => void;
  onTouch: (name: string) => void;
}

export function LinuxFilesApp({
  state,
  interactive,
  onCd,
  onOpenFile,
  onRm,
  onMkdir,
  onTouch,
}: LinuxFilesAppProps) {
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [newModal, setNewModal] = useState<'file' | 'dir' | null>(null);
  const [newName, setNewName] = useState('');

  const currentPath = state.currentPath;
  const currentDir = state.filesystem[currentPath] || {};
  const entries = Object.values(currentDir);

  const handleCreate = () => {
    if (!newName.trim()) return;
    if (newModal === 'file') {
      onTouch(newName.trim());
    } else if (newModal === 'dir') {
      onMkdir(newName.trim());
    }
    setNewModal(null);
    setNewName('');
  };

  return (
    <div className="w-full h-full flex bg-[#181820] text-slate-100 text-xs select-none">
      {/* Sidebar */}
      <div className="w-48 bg-[#121216] border-r border-white/10 p-3 space-y-1 shrink-0">
        <div className="text-[11px] font-semibold text-slate-400 px-2 py-1 uppercase tracking-wider">Joylashuv</div>
        <button
          type="button"
          onClick={() => onCd('/home/operator')}
          className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-left transition-colors ${
            currentPath === '/home/operator' ? 'bg-sky-600/30 text-sky-200' : 'hover:bg-white/10 text-slate-300'
          }`}
        >
          <HardDrive className="w-4 h-4 text-sky-400 shrink-0" />
          <span>Home (~/operator)</span>
        </button>
        <button
          type="button"
          onClick={() => onCd('/home/operator/Projects')}
          className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-left transition-colors ${
            currentPath === '/home/operator/Projects' ? 'bg-sky-600/30 text-sky-200' : 'hover:bg-white/10 text-slate-300'
          }`}
        >
          <Folder className="w-4 h-4 text-amber-400 shrink-0" />
          <span>Projects</span>
        </button>
        <button
          type="button"
          onClick={() => onCd('/home/operator/Documents')}
          className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-left transition-colors ${
            currentPath === '/home/operator/Documents' ? 'bg-sky-600/30 text-sky-200' : 'hover:bg-white/10 text-slate-300'
          }`}
        >
          <Folder className="w-4 h-4 text-amber-400 shrink-0" />
          <span>Documents</span>
        </button>
        <button
          type="button"
          onClick={() => onCd('/etc')}
          className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-left transition-colors ${
            currentPath === '/etc' ? 'bg-sky-600/30 text-sky-200' : 'hover:bg-white/10 text-slate-300'
          }`}
        >
          <Folder className="w-4 h-4 text-indigo-400 shrink-0" />
          <span>/etc (System)</span>
        </button>
      </div>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0 bg-[#1e1e24]">
        {/* Toolbar */}
        <div className="h-11 border-b border-white/10 px-4 flex items-center justify-between gap-3 shrink-0">
          <div className="font-mono text-slate-300 text-xs px-2.5 py-1 bg-black/30 rounded border border-white/15 truncate">
            {currentPath}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!interactive}
              onClick={() => setNewModal('file')}
              className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-medium transition-colors"
            >
              + Yangi Fayl
            </button>
            <button
              type="button"
              disabled={!interactive}
              onClick={() => setNewModal('dir')}
              className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-slate-200 font-medium transition-colors"
            >
              + Papka
            </button>
            {selectedName && (
              <button
                type="button"
                disabled={!interactive}
                onClick={() => {
                  onRm(selectedName);
                  setSelectedName(null);
                }}
                className="p-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/40 text-rose-300 transition-colors"
                title="O'chirish"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* File Grid */}
        <div className="flex-1 p-4 overflow-y-auto grid grid-cols-4 sm:grid-cols-6 gap-3 content-start">
          {entries.map((item) => {
            const isSelected = selectedName === item.name;
            return (
              <div
                key={item.name}
                onClick={() => setSelectedName(item.name)}
                onDoubleClick={() => {
                  if (item.type === 'dir') {
                    const next = currentPath === '/' ? `/${item.name}` : `${currentPath}/${item.name}`;
                    onCd(next);
                  } else if (item.type === 'file') {
                    onOpenFile(`${currentPath}/${item.name}`, item.content || '');
                  }
                }}
                className={`flex flex-col items-center justify-center p-3 rounded-xl border text-center cursor-pointer transition-all ${
                  isSelected
                    ? 'bg-sky-500/30 border-sky-400/80 shadow-lg'
                    : 'bg-white/5 border-white/10 hover:bg-white/10 hover:border-white/20'
                }`}
              >
                {item.type === 'dir' ? (
                  <Folder className="w-10 h-10 text-amber-400 mb-1.5" />
                ) : item.name.endsWith('.py') || item.name.endsWith('.js') ? (
                  <FileCode className="w-10 h-10 text-sky-400 mb-1.5" />
                ) : (
                  <FileText className="w-10 h-10 text-slate-300 mb-1.5" />
                )}
                <span className="truncate w-full text-slate-200 font-medium">{item.name}</span>
                <span className="text-[10px] text-slate-400 mt-0.5">{item.type === 'dir' ? 'Papka' : `${item.size || 0} bayt`}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* New Item Modal */}
      {newModal && (
        <div className="absolute inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-[#242430] border border-white/20 rounded-2xl p-5 w-full max-w-sm space-y-4 shadow-2xl">
            <h3 className="text-sm font-semibold text-white">
              {newModal === 'file' ? 'Yangi fayl yaratish' : 'Yangi papka yaratish'}
            </h3>
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={newModal === 'file' ? 'masalan: script.py' : 'masalan: Documents'}
              className="w-full px-3 py-2 bg-black/40 border border-white/15 rounded-xl text-slate-100 text-xs focus:outline-none focus:border-sky-400"
              autoFocus
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setNewModal(null)}
                className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-slate-200 text-xs font-medium"
              >
                Bekor qilish
              </button>
              <button
                type="button"
                onClick={handleCreate}
                className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium"
              >
                Yaratish
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
