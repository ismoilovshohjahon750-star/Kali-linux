import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildQmpSendKeyCommand,
  charToQmpKeyChord,
  keyNameToQmpKeyChord,
} from './qemuQmpKeymap.ts';

test('charToQmpKeyChord maps lowercase, uppercase, digits, whitespace, and US symbols', () => {
  assert.deepEqual(charToQmpKeyChord('a'), ['a']);
  assert.deepEqual(charToQmpKeyChord('Z'), ['shift', 'z']);
  assert.deepEqual(charToQmpKeyChord('7'), ['7']);
  assert.deepEqual(charToQmpKeyChord(' '), ['spc']);
  assert.deepEqual(charToQmpKeyChord('\n'), ['ret']);
  assert.deepEqual(charToQmpKeyChord('-'), ['minus']);
  assert.deepEqual(charToQmpKeyChord('_'), ['shift', 'minus']);
  assert.deepEqual(charToQmpKeyChord('/'), ['slash']);
  assert.deepEqual(charToQmpKeyChord('?'), ['shift', 'slash']);
  assert.deepEqual(charToQmpKeyChord('@'), ['shift', '2']);
  assert.deepEqual(charToQmpKeyChord(':'), ['shift', 'semicolon']);
  // Non-ASCII characters return null so caller falls back cleanly to xdotool
  assert.equal(charToQmpKeyChord('ў'), null);
  assert.equal(charToQmpKeyChord(''), null);
});

test('keyNameToQmpKeyChord maps named keys, space, function keys, and modifier chords', () => {
  assert.deepEqual(keyNameToQmpKeyChord('Return'), ['ret']);
  assert.deepEqual(keyNameToQmpKeyChord('BackSpace'), ['backspace']);
  assert.deepEqual(keyNameToQmpKeyChord('Escape'), ['esc']);
  assert.deepEqual(keyNameToQmpKeyChord('Tab'), ['tab']);
  assert.deepEqual(keyNameToQmpKeyChord('ArrowUp'), ['up']);
  assert.deepEqual(keyNameToQmpKeyChord('Prior'), ['pgup']);
  assert.deepEqual(keyNameToQmpKeyChord('Next'), ['pgdn']);
  assert.deepEqual(keyNameToQmpKeyChord(' '), ['spc']);
  assert.deepEqual(keyNameToQmpKeyChord('space'), ['spc']);
  assert.deepEqual(keyNameToQmpKeyChord('F12'), ['f12']);
  assert.deepEqual(keyNameToQmpKeyChord('ctrl+c'), ['ctrl', 'c']);
  assert.deepEqual(keyNameToQmpKeyChord('Ctrl+Shift+V'), ['ctrl', 'shift', 'v']);
  assert.deepEqual(keyNameToQmpKeyChord('alt+F4'), ['alt', 'f4']);
  assert.deepEqual(keyNameToQmpKeyChord('alt+Tab'), ['alt', 'tab']);
  assert.equal(keyNameToQmpKeyChord(''), null);
});

test('buildQmpSendKeyCommand constructs valid QEMU QMP send-key payload with clamped hold-time', () => {
  const cmd = buildQmpSendKeyCommand(['ctrl', 'c'], 20);
  assert.deepEqual(cmd, {
    execute: 'send-key',
    arguments: {
      keys: [
        { type: 'qcode', data: 'ctrl' },
        { type: 'qcode', data: 'c' },
      ],
      'hold-time': 20,
    },
  });

  assert.equal(buildQmpSendKeyCommand(['ret'], 2).arguments['hold-time'], 10);
  assert.equal(buildQmpSendKeyCommand(['ret'], 500).arguments['hold-time'], 200);
});
