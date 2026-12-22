import { useEffect, useRef, useState } from 'react';
import type { LinuxDesktopState, LinuxWindow } from '../../desktop/linuxTypes.ts';

interface LinuxTerminalAppProps {
  win: LinuxWindow;
  state: LinuxDesktopState;
  interactive: boolean;
  onExecuteCommand: (command: string, currentPath: string) => void;
  onCd: (path: string) => void;
  onMkdir: (path: string) => void;
  onTouch: (path: string) => void;
  onRm: (path: string) => void;
}

interface HistoryItem {
  type: 'input' | 'output' | 'error';
  text: string;
}

export function LinuxTerminalApp({
  win,
  state,
  interactive,
  onCd,
  onMkdir,
  onTouch,
  onRm,
}: LinuxTerminalAppProps) {
  const [history, setHistory] = useState<HistoryItem[]>([
    { type: 'output', text: 'WebLinux Terminal v24.10 (x86_64-pc-linux-gnu)\nType "help" to see available commands.' },
  ]);
  const [inputVal, setInputVal] = useState('');
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const currentPath = win.payload?.currentPath ? String(win.payload.currentPath) : state.currentPath;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [history]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      const trimmed = inputVal.trim();
      if (!trimmed && history.length > 0) {
        setHistory((prev) => [...prev, { type: 'input', text: `${currentPath} $ ` }]);
        setInputVal('');
        return;
      }
      if (trimmed) {
        setCmdHistory((prev) => [...prev, trimmed]);
        setHistoryIndex(-1);
      }

      const newHistory = [...history, { type: 'input' as const, text: `${currentPath} $ ${trimmed}` }];

      // Parse command
      const parts = trimmed.split(' ');
      const cmd = parts[0]?.toLowerCase();
      const args = parts.slice(1);

      if (cmd === 'clear') {
        setHistory([]);
        setInputVal('');
        return;
      } else if (cmd === 'help') {
        newHistory.push({
          type: 'output',
          text: 'Available commands:\n  help        - Show this help message\n  ls [-la]    - List directory contents\n  cd <dir>    - Change directory\n  pwd         - Print working directory\n  cat <file>  - Display file contents\n  mkdir <dir> - Create directory\n  touch <file>- Create empty file\n  rm <file>   - Remove file\n  echo <text> - Print text\n  uname [-a]  - Print system info\n  whoami      - Print current user\n  htop        - Open System Monitor\n  clear       - Clear terminal screen\n  date        - Print current date and time\n  neofetch    - Show system logo and specs',
        });
      } else if (cmd === 'pwd') {
        newHistory.push({ type: 'output', text: currentPath });
      } else if (cmd === 'whoami') {
        newHistory.push({ type: 'output', text: 'operator' });
      } else if (cmd === 'uname') {
        newHistory.push({
          type: 'output',
          text: args.includes('-a')
            ? 'Linux weblinux 6.8.0-45-generic #45-Ubuntu SMP PREO x86_64 GNU/Linux'
            : 'Linux',
        });
      } else if (cmd === 'date') {
        newHistory.push({ type: 'output', text: new Date().toUTCString() });
      } else if (cmd === 'echo') {
        newHistory.push({ type: 'output', text: args.join(' ') });
      } else if (cmd === 'ls') {
        const dirObj = state.filesystem[currentPath] || {};
        const items = Object.values(dirObj);
        const listing = items.map((i) => (i.type === 'dir' ? `${i.name}/` : i.name)).join('   ');
        newHistory.push({ type: 'output', text: listing || '(empty directory)' });
      } else if (cmd === 'cd') {
        const target = args[0] || '~';
        let next = currentPath;
        if (target === '..' || target === '../') {
          const segs = currentPath.split('/').filter(Boolean);
          segs.pop();
          next = '/' + segs.join('/');
          if (next === '') next = '/';
        } else if (target === '~' || target === '/home/operator') {
          next = '/home/operator';
        } else if (target.startsWith('/')) {
          next = target;
        } else {
          next = currentPath === '/' ? `/${target}` : `${currentPath}/${target}`;
        }
        if (state.filesystem[next] || next === '/home/operator') {
          onCd(next);
          newHistory.push({ type: 'output', text: '' });
        } else {
          newHistory.push({ type: 'error', text: `cd: ${target}: No such file or directory` });
        }
      } else if (cmd === 'cat') {
        const fileName = args[0];
        const dirObj = state.filesystem[currentPath] || {};
        const file = dirObj[fileName || ''];
        if (file && file.type === 'file') {
          newHistory.push({ type: 'output', text: file.content || '' });
        } else {
          newHistory.push({ type: 'error', text: `cat: ${fileName || ''}: No such file` });
        }
      } else if (cmd === 'mkdir') {
        const dirName = args[0];
        if (dirName) {
          onMkdir(dirName);
          newHistory.push({ type: 'output', text: '' });
        } else {
          newHistory.push({ type: 'error', text: 'mkdir: missing operand' });
        }
      } else if (cmd === 'touch') {
        const fileName = args[0];
        if (fileName) {
          onTouch(fileName);
          newHistory.push({ type: 'output', text: '' });
        } else {
          newHistory.push({ type: 'error', text: 'touch: missing file operand' });
        }
      } else if (cmd === 'rm') {
        const fileName = args[0];
        if (fileName) {
          onRm(fileName);
          newHistory.push({ type: 'output', text: '' });
        } else {
          newHistory.push({ type: 'error', text: 'rm: missing operand' });
        }
      } else if (cmd === 'neofetch') {
        newHistory.push({
          type: 'output',
          text: '       /\\             operator@weblinux\n      /  \\            -----------------\n     /\\   \\           OS: WebLinux OS 24.10 LTS x86_64\n    /      \\          Host: Virtual Browser Machine\n   / /\\     \\         Kernel: 6.8.0-45-generic\n  / /  \\     \\        Uptime: 4 hours, 20 mins\n / /    \\     \\       Shell: bash 5.2.21\n/_/      \\_.___\\      Terminal: WebTerm 2.4\n                      CPU: Emulated vCPU (2.4GHz)\n                      RAM: 512MB / 4096MB',
        });
      } else if (cmd === 'htop' || cmd === 'top') {
        newHistory.push({
          type: 'output',
          text: 'PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND\n  1 root      20   0  162400  12400   8200 S   0.0   0.3   0:02.14 systemd\n 45 operator  20   0  428000  38200  21400 S   1.2   0.9   0:14.22 bash\n 89 operator  20   0 1820000 142000  64000 S   3.4   3.5   1:05.10 node server.js\n120 operator  20   0  620400  48200  31200 S   0.0   1.2   0:00.84 weblinux-desktop',
        });
      } else if (trimmed) {
        newHistory.push({ type: 'error', text: `bash: ${cmd}: command not found. Type "help" for available commands.` });
      }

      setHistory(newHistory);
      setInputVal('');
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (cmdHistory.length === 0) return;
      const nextIdx = historyIndex < cmdHistory.length - 1 ? historyIndex + 1 : historyIndex;
      setHistoryIndex(nextIdx);
      setInputVal(cmdHistory[cmdHistory.length - 1 - nextIdx] || '');
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (historyIndex > 0) {
        const nextIdx = historyIndex - 1;
        setHistoryIndex(nextIdx);
        setInputVal(cmdHistory[cmdHistory.length - 1 - nextIdx] || '');
      } else if (historyIndex === 0) {
        setHistoryIndex(-1);
        setInputVal('');
      }
    }
  };

  return (
    <div
      onClick={() => inputRef.current?.focus()}
      className="w-full h-full bg-[#1e1e1e] text-[#f8f8f2] font-mono text-xs p-3 overflow-y-auto select-text flex flex-col cursor-text"
    >
      <div className="space-y-1.5 flex-1">
        {history.map((item, idx) => (
          <div key={idx} className={item.type === 'error' ? 'text-rose-400 whitespace-pre-wrap' : 'whitespace-pre-wrap'}>
            {item.text}
          </div>
        ))}
        <div className="flex items-center gap-1.5 pt-1">
          <span className="text-emerald-400 font-semibold">{currentPath} $</span>
          <input
            ref={inputRef}
            type="text"
            disabled={!interactive}
            value={inputVal}
            onChange={(e) => setInputVal(e.target.value)}
            onKeyDown={handleKeyDown}
            className="flex-1 bg-transparent border-none outline-none text-slate-100 font-mono text-xs caret-emerald-400"
            autoFocus
          />
        </div>
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
