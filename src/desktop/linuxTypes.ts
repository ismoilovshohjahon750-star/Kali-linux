export type LinuxAppId = 'terminal' | 'files' | 'editor' | 'htop' | 'settings' | 'browser' | 'calculator';

export interface LinuxWindow {
  id: string;
  appId: LinuxAppId;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  minimized: boolean;
  maximized: boolean;
  focused: boolean;
  payload?: Record<string, unknown>;
}

export interface LinuxDesktopIcon {
  id: string;
  appId: LinuxAppId;
  label: string;
  iconName: string;
  x: number;
  y: number;
}

export interface FileItem {
  name: string;
  type: 'file' | 'dir';
  content?: string;
  size?: number;
  updatedAt?: string;
}

export interface LinuxDesktopState {
  windows: LinuxWindow[];
  nextZIndex: number;
  startMenuOpen: boolean;
  wallpaperId: string;
  theme: 'ubuntu' | 'dark' | 'nord';
  filesystem: Record<string, Record<string, FileItem>>;
  currentPath: string;
}
