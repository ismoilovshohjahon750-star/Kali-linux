/**
 * Maps text characters and X11/browser key names into native QEMU QMP `send-key`
 * QKeyCode chords so keyboard input goes directly into the guest OS hardware
 * (bypassing flaky X11/GTK focus and XTest keymap issues).
 */

export interface QmpKeyValue {
  type: 'qcode';
  data: string;
}

export interface QmpSendKeyCommand {
  execute: 'send-key';
  arguments: {
    keys: QmpKeyValue[];
    'hold-time': number;
  };
}

const CHAR_TO_QCODE: Record<string, string[]> = {
  ' ': ['spc'],
  '\t': ['tab'],
  '\n': ['ret'],
  '\r': ['ret'],
  '-': ['minus'],
  '=': ['equal'],
  '[': ['bracket_left'],
  ']': ['bracket_right'],
  '\\': ['backslash'],
  ';': ['semicolon'],
  "'": ['apostrophe'],
  '`': ['grave_accent'],
  ',': ['comma'],
  '.': ['dot'],
  '/': ['slash'],
  '!': ['shift', '1'],
  '@': ['shift', '2'],
  '#': ['shift', '3'],
  $: ['shift', '4'],
  '%': ['shift', '5'],
  '^': ['shift', '6'],
  '&': ['shift', '7'],
  '*': ['shift', '8'],
  '(': ['shift', '9'],
  ')': ['shift', '0'],
  _: ['shift', 'minus'],
  '+': ['shift', 'equal'],
  '{': ['shift', 'bracket_left'],
  '}': ['shift', 'bracket_right'],
  '|': ['shift', 'backslash'],
  ':': ['shift', 'semicolon'],
  '"': ['shift', 'apostrophe'],
  '~': ['shift', 'grave_accent'],
  '<': ['shift', 'comma'],
  '>': ['shift', 'dot'],
  '?': ['shift', 'slash'],
};

const NAMED_KEY_TO_QCODE: Record<string, string> = {
  enter: 'ret',
  return: 'ret',
  ret: 'ret',
  tab: 'tab',
  escape: 'esc',
  esc: 'esc',
  backspace: 'backspace',
  delete: 'delete',
  del: 'delete',
  insert: 'insert',
  space: 'spc',
  spc: 'spc',
  up: 'up',
  arrowup: 'up',
  down: 'down',
  arrowdown: 'down',
  left: 'left',
  arrowleft: 'left',
  right: 'right',
  arrowright: 'right',
  home: 'home',
  end: 'end',
  prior: 'pgup',
  pageup: 'pgup',
  pgup: 'pgup',
  next: 'pgdn',
  pagedown: 'pgdn',
  pgdn: 'pgdn',
  f1: 'f1',
  f2: 'f2',
  f3: 'f3',
  f4: 'f4',
  f5: 'f5',
  f6: 'f6',
  f7: 'f7',
  f8: 'f8',
  f9: 'f9',
  f10: 'f10',
  f11: 'f11',
  f12: 'f12',
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  shift: 'shift',
  super: 'meta_l',
  meta: 'meta_l',
  capslock: 'caps_lock',
  minus: 'minus',
  equal: 'equal',
  slash: 'slash',
  backslash: 'backslash',
  comma: 'comma',
  period: 'dot',
  dot: 'dot',
  semicolon: 'semicolon',
  apostrophe: 'apostrophe',
  grave: 'grave_accent',
  bracketleft: 'bracket_left',
  bracketright: 'bracket_right',
};

/**
 * Converts a single character into a QEMU QKeyCode chord, or null if non-ASCII
 * (caller can fall back to xdotool for non-ASCII glyphs).
 */
export function charToQmpKeyChord(ch: string): string[] | null {
  if (!ch || ch.length !== 1) return null;
  if (ch >= 'a' && ch <= 'z') return [ch];
  if (ch >= 'A' && ch <= 'Z') return ['shift', ch.toLowerCase()];
  if (ch >= '0' && ch <= '9') return [ch];
  return CHAR_TO_QCODE[ch] ?? null;
}

/**
 * Converts a key or modifier chord string (e.g. "Return", "ctrl+c", "alt+F4", "BackSpace", "a")
 * into a QEMU QKeyCode chord, or null if unrecognized.
 */
export function keyNameToQmpKeyChord(rawKey: string): string[] | null {
  if (rawKey === ' ') return ['spc'];
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) return null;

  if (trimmed.length === 1) {
    return charToQmpKeyChord(trimmed);
  }

  const lower = trimmed.toLowerCase();
  const direct = NAMED_KEY_TO_QCODE[lower];
  if (direct) return [direct];

  if (trimmed.includes('+')) {
    const parts = trimmed
      .split('+')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length < 2) return null;

    const chord: string[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      const pl = part.toLowerCase();
      if (i < parts.length - 1) {
        const mod = NAMED_KEY_TO_QCODE[pl];
        if (!mod) return null;
        if (!chord.includes(mod)) chord.push(mod);
      } else {
        const mapped =
          NAMED_KEY_TO_QCODE[pl] ??
          (part.length === 1 ? charToQmpKeyChord(part) : null);
        if (!mapped) return null;
        if (Array.isArray(mapped)) {
          for (const k of mapped) {
            if (!chord.includes(k)) chord.push(k);
          }
        } else if (!chord.includes(mapped)) {
          chord.push(mapped);
        }
      }
    }
    return chord.length > 0 ? chord : null;
  }

  return null;
}

/**
 * Builds a QEMU QMP `send-key` JSON payload for a QKeyCode chord.
 */
export function buildQmpSendKeyCommand(chord: string[], holdTimeMs = 25): QmpSendKeyCommand {
  return {
    execute: 'send-key',
    arguments: {
      keys: chord.map((qcode) => ({ type: 'qcode', data: qcode })),
      'hold-time': Math.max(10, Math.min(200, Math.round(holdTimeMs))),
    },
  };
}
