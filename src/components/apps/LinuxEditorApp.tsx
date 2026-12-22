import { useState } from 'react';
import { Save } from 'lucide-react';
import type { LinuxWindow } from '../../desktop/linuxTypes.ts';

interface LinuxEditorAppProps {
  win: LinuxWindow;
  interactive: boolean;
  onSaveFile: (filePath: string, content: string) => void;
}

export function LinuxEditorApp({ win, interactive, onSaveFile }: LinuxEditorAppProps) {
  const filePath = win.payload?.filePath ? String(win.payload.filePath) : '/home/operator/welcome.txt';
  const initialContent = win.payload?.content ? String(win.payload.content) : '';
  const [content, setContent] = useState(initialContent);
  const [savedNotice, setSavedNotice] = useState(false);

  const handleSave = () => {
    onSaveFile(filePath, content);
    setSavedNotice(true);
    setTimeout(() => setSavedNotice(false), 2000);
  };

  return (
    <div className="w-full h-full flex flex-col bg-[#1e1e24] text-slate-100">
      {/* Editor Toolbar */}
      <div className="h-10 border-b border-white/10 px-4 flex items-center justify-between bg-[#141418] shrink-0">
        <div className="font-mono text-xs text-sky-400 truncate">{filePath}</div>
        <div className="flex items-center gap-3">
          {savedNotice && <span className="text-[11px] text-emerald-400 font-medium animate-pulse">Saqlandi!</span>}
          <button
            type="button"
            disabled={!interactive}
            onClick={handleSave}
            className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium transition-colors"
          >
            <Save className="w-3.5 h-3.5" />
            <span>Saqlash</span>
          </button>
        </div>
      </div>

      {/* Editor Textarea */}
      <textarea
        value={content}
        onChange={(e) => setContent(e.target.value)}
        disabled={!interactive}
        className="flex-1 w-full bg-[#181820] text-slate-100 font-mono text-xs p-4 resize-none border-none outline-none leading-relaxed caret-sky-400"
        spellCheck={false}
      />
    </div>
  );
}
