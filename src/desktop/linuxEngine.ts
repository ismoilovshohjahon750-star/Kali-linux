import type { LinuxAppId, LinuxDesktopIcon, LinuxDesktopState, LinuxWindow } from './linuxTypes.ts';

export const VIRTUAL_LINUX_WIDTH = 1280;
export const VIRTUAL_LINUX_HEIGHT = 720;
export const LINUX_TASKBAR_HEIGHT = 40;
export const LINUX_TITLEBAR_HEIGHT = 36;

export const LINUX_DESKTOP_ICONS: LinuxDesktopIcon[] = [
  { id: 'icon-terminal', appId: 'terminal', label: 'Terminal', iconName: 'terminal', x: 24, y: 24 },
  { id: 'icon-files', appId: 'files', label: 'Fayllar', iconName: 'folder', x: 24, y: 120 },
  { id: 'icon-editor', appId: 'editor', label: 'Matn muharriri', iconName: 'edit', x: 24, y: 216 },
  { id: 'icon-htop', appId: 'htop', label: 'Tizim Monitori', iconName: 'activity', x: 24, y: 312 },
  { id: 'icon-settings', appId: 'settings', label: 'Sozlamalar', iconName: 'settings', x: 24, y: 408 },
];

export const INITIAL_LINUX_FILESYSTEM: Record<string, Record<string, import('./linuxTypes.ts').FileItem>> = {
  '/home/operator': {
    'welcome.txt': {
      name: 'welcome.txt',
      type: 'file',
      content: 'Salom! WebLinux Desktop-ga xush kelibsiz.\nBu to\'liq ochiq kodli (Open Source) brauzer ichidagi Linux muhiti.\nTerminal yordamida buyruqlar bajarishingiz, fayllar yaratishingiz va boshqarishingiz mumkin.',
      size: 180,
      updatedAt: '2026-12-21 23:00',
    },
    'Projects': {
      name: 'Projects',
      type: 'dir',
    },
    'Documents': {
      name: 'Documents',
      type: 'dir',
    },
    'script.py': {
      name: 'script.py',
      type: 'file',
      content: '# Python skripti namunasi\ndef greet(name):\n    print(f"Salom, {name}!")\n\ngreet("Operator")',
      size: 95,
      updatedAt: '2026-12-21 23:00',
    },
  },
  '/home/operator/Projects': {
    'app.js': {
      name: 'app.js',
      type: 'file',
      content: 'console.log("WebLinux OS is running successfully!");\n',
      size: 52,
      updatedAt: '2026-12-21 23:00',
    },
  },
  '/home/operator/Documents': {
    'notes.md': {
      name: 'notes.md',
      type: 'file',
      content: '# Ish rejalari\n- [x] WebLinux Desktop yaratish\n- [ ] Terminal kompyuter imkoniyatlarini kengaytirish',
      size: 88,
      updatedAt: '2026-12-21 23:00',
    },
  },
  '/etc': {
    'hostname': {
      name: 'hostname',
      type: 'file',
      content: 'weblinux-os\n',
      size: 12,
      updatedAt: '2026-12-21 23:00',
    },
    'os-release': {
      name: 'os-release',
      type: 'file',
      content: 'NAME="WebLinux OS"\nVERSION="24.10 LTS"\nID=weblinux\nHOME_URL="https://github.com/linux"\n',
      size: 86,
      updatedAt: '2026-12-21 23:00',
    },
  },
};

export function createInitialLinuxState(): LinuxDesktopState {
  return {
    windows: [
      {
        id: 'win-terminal-1',
        appId: 'terminal',
        title: 'operator@weblinux: ~',
        x: 180,
        y: 80,
        width: 720,
        height: 460,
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
    filesystem: INITIAL_LINUX_FILESYSTEM,
    currentPath: '/home/operator',
  };
}

export const LINUX_WALLPAPERS = [
  { id: 'ubuntu-purple', name: 'Ubuntu Aubergine', gradient: 'linear-gradient(135deg, #5e2750 0%, #2c001e 100%)', hex: '#5e2750' },
  { id: 'kali-dark', name: 'Kali Cyber Dark', gradient: 'linear-gradient(135deg, #0d1b2a 0%, #1b263b 100%)', hex: '#0d1b2a' },
  { id: 'deepin-blue', name: 'Deepin Ocean', gradient: 'linear-gradient(135deg, #0072ff 0%, #00c6ff 100%)', hex: '#0072ff' },
  { id: 'mint-green', name: 'Mint Emerald', gradient: 'linear-gradient(135deg, #134e5e 0%, #71b280 100%)', hex: '#134e5e' },
];
