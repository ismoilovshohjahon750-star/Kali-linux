import { useCallback, useRef, type FormEvent, type KeyboardEvent, type RefObject } from 'react';
import { Keyboard, X } from 'lucide-react';
import {
  computeIncrementalKeyboardDiff,
  KEYBOARD_SENTINEL,
} from '../utils/remoteKeyboard.ts';

interface RemoteScreenKeyboardBridgeProps {
  inputRef: RefObject<HTMLInputElement | null>;
  keyboardFocused: boolean;
  onFocusChange: (focused: boolean) => void;
  specialKeyMap: Record<string, string>;
  enterKey: string;
  backspaceKey: string;
  ctrlKeyCase?: 'lower' | 'upper';
  altF4Key: string;
  onTypeText: (text: string, enter: boolean) => void;
  onPressKey: (key: string) => void;
}

export function focusMobileKeyboardInput(el: HTMLInputElement | null): void {
  if (!el) return;
  if (!el.value) {
    el.value = KEYBOARD_SENTINEL;
  }
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
  try {
    const pos = el.value.length;
    el.setSelectionRange(pos, pos);
  } catch {
    // ignore selection range errors on unsupported inputs
  }
}

export function RemoteScreenKeyboardBridge({
  inputRef,
  keyboardFocused,
  onFocusChange,
  specialKeyMap,
  enterKey,
  backspaceKey,
  ctrlKeyCase = 'lower',
  altF4Key,
  onTypeText,
  onPressKey,
}: RemoteScreenKeyboardBridgeProps) {
  const composingRef = useRef(false);
  const prevValueRef = useRef<string>(KEYBOARD_SENTINEL);
  const lastEnterAtRef = useRef<number>(0);
  const suppressBlurUntilRef = useRef<number>(0);

  const resetToSentinel = useCallback((el: HTMLInputElement | null) => {
    prevValueRef.current = KEYBOARD_SENTINEL;
    if (!el) return;
    el.value = KEYBOARD_SENTINEL;
    try {
      el.setSelectionRange(KEYBOARD_SENTINEL.length, KEYBOARD_SENTINEL.length);
    } catch {
      // ignore selection errors
    }
  }, []);

  const syncInputValue = useCallback(
    (el: HTMLInputElement | null, forceCompact = false) => {
      if (!el) return;
      const rawValue = el.value;
      const diff = computeIncrementalKeyboardDiff(prevValueRef.current, rawValue);
      prevValueRef.current = rawValue;

      if (diff.backspaceCount > 0) {
        for (let i = 0; i < diff.backspaceCount; i += 1) {
          onPressKey(backspaceKey);
        }
      }

      if (diff.insertText.length > 0) {
        const normalized = diff.insertText.replace(/\r\n/g, '\n');
        if (normalized.endsWith('\n')) {
          const body = normalized.slice(0, -1);
          if (body.length > 0) {
            onTypeText(body, true);
          } else {
            onPressKey(enterKey);
          }
          lastEnterAtRef.current = Date.now();
          if (!composingRef.current) {
            resetToSentinel(el);
            return;
          }
        } else {
          onTypeText(normalized, false);
        }
      }

      // Keep sentinel present if the user backspaced all the way to empty so
      // subsequent Backspace presses on Android/iOS soft keyboards still register.
      if (rawValue.length === 0) {
        resetToSentinel(el);
        return;
      }

      // Periodically compact long non-composing buffers to avoid huge input values.
      if (!composingRef.current && (forceCompact || rawValue.length > 48)) {
        resetToSentinel(el);
      }
    },
    [backspaceKey, enterKey, onPressKey, onTypeText, resetToSentinel],
  );

  const sendEnterOnce = useCallback(
    (el: HTMLInputElement | null) => {
      const now = Date.now();
      if (now - lastEnterAtRef.current < 120) return;
      lastEnterAtRef.current = now;
      composingRef.current = false;
      syncInputValue(el, false);
      onPressKey(enterKey);
      resetToSentinel(el);
    },
    [enterKey, onPressKey, resetToSentinel, syncInputValue],
  );

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.metaKey) return;
    const isIme =
      composingRef.current ||
      e.nativeEvent.isComposing ||
      e.key === 'Unidentified' ||
      e.keyCode === 229;

    if (e.key === 'Enter' || e.keyCode === 13) {
      e.preventDefault();
      sendEnterOnce(e.currentTarget);
      return;
    }

    if (isIme) return;
    if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return;

    if (e.ctrlKey && e.key.length === 1) {
      e.preventDefault();
      const ch = ctrlKeyCase === 'upper' ? e.key.toUpperCase() : e.key.toLowerCase();
      onPressKey(`${ctrlKeyCase === 'upper' ? 'Ctrl' : 'ctrl'}+${ch}`);
      return;
    }

    if (e.altKey && (e.key === 'F4' || e.key === 'Tab')) {
      e.preventDefault();
      onPressKey(e.key === 'F4' ? altF4Key : `${ctrlKeyCase === 'upper' ? 'Alt' : 'alt'}+Tab`);
      return;
    }

    if (e.key === 'Backspace') {
      e.preventDefault();
      syncInputValue(e.currentTarget, false);
      onPressKey(backspaceKey);
      resetToSentinel(e.currentTarget);
      return;
    }

    if (e.key === ' ') return;

    const mapped = specialKeyMap[e.key];
    if (mapped) {
      e.preventDefault();
      onPressKey(mapped);
    }
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    sendEnterOnce(inputRef.current);
  };

  const ctrlCKey = ctrlKeyCase === 'upper' ? 'Ctrl+C' : 'ctrl+c';
  const quickKeys: Array<{ label: string; keyName: string }> = [
    { label: 'Esc', keyName: specialKeyMap.Escape || 'Escape' },
    { label: 'Tab', keyName: specialKeyMap.Tab || 'Tab' },
    { label: 'Ctrl+C', keyName: ctrlCKey },
    { label: '↑', keyName: specialKeyMap.ArrowUp || 'Up' },
    { label: '↓', keyName: specialKeyMap.ArrowDown || 'Down' },
    { label: '←', keyName: specialKeyMap.ArrowLeft || 'Left' },
    { label: '→', keyName: specialKeyMap.ArrowRight || 'Right' },
  ];

  return (
    <>
      <form
        onSubmit={handleSubmit}
        className={
          keyboardFocused
            ? 'fixed bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-3 right-14 z-30 flex items-center gap-1.5 rounded-xl bg-[#0B1220]/95 supports-[backdrop-filter]:bg-[#0B1220]/85 supports-[backdrop-filter]:backdrop-blur-xl border border-cyan-400/40 px-2 py-1.5 shadow-[0_10px_28px_rgba(0,0,0,0.65)]'
            : 'fixed bottom-[max(0.75rem,env(safe-area-inset-bottom))] right-3 w-9 h-9 overflow-hidden opacity-[0.01] z-10'
        }
      >
        <input
          ref={inputRef}
          type="text"
          defaultValue={KEYBOARD_SENTINEL}
          inputMode="text"
          enterKeyHint="send"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-label="Ekran klaviaturasi kiritish"
          placeholder="Shu yerga yozing..."
          className={
            keyboardFocused
              ? 'min-w-[84px] flex-1 bg-white/[0.06] rounded-lg px-2.5 py-1 text-[16px] leading-snug text-white placeholder:text-slate-400 border border-white/15 focus:border-cyan-400/60 focus:outline-none'
              : 'w-full h-full bg-transparent text-[16px] text-transparent caret-transparent border-0 outline-none p-0 m-0'
          }
          onFocus={(e) => {
            if (!e.currentTarget.value) {
              resetToSentinel(e.currentTarget);
            } else {
              prevValueRef.current = e.currentTarget.value;
            }
            onFocusChange(true);
          }}
          onBlur={() => {
            if (Date.now() < suppressBlurUntilRef.current) {
              focusMobileKeyboardInput(inputRef.current);
              return;
            }
            composingRef.current = false;
            resetToSentinel(inputRef.current);
            onFocusChange(false);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionUpdate={(e) => {
            syncInputValue(e.currentTarget, false);
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            syncInputValue(e.currentTarget, true);
          }}
          onChange={(e) => {
            syncInputValue(e.currentTarget, false);
          }}
          onKeyDown={handleKeyDown}
        />

        {keyboardFocused && (
          <div className="flex items-center gap-1 overflow-x-auto no-scrollbar shrink-0">
            {quickKeys.map((qk) => (
              <button
                key={qk.label}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onTouchStart={() => {
                  suppressBlurUntilRef.current = Date.now() + 300;
                }}
                onClick={() => {
                  onPressKey(qk.keyName);
                  focusMobileKeyboardInput(inputRef.current);
                }}
                className="px-2 py-1 rounded-md bg-white/10 hover:bg-white/20 active:bg-cyan-500/35 border border-white/15 text-[11px] font-medium text-slate-100 whitespace-nowrap cursor-pointer"
              >
                {qk.label}
              </button>
            ))}
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => inputRef.current?.blur()}
              aria-label="Klaviaturani yopish"
              title="Yopish"
              className="inline-flex items-center justify-center w-7 h-7 rounded-md bg-white/10 hover:bg-rose-500/30 border border-white/15 text-slate-200 cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" strokeWidth={2} />
            </button>
          </div>
        )}
      </form>

      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (keyboardFocused) {
            inputRef.current?.blur();
          } else {
            focusMobileKeyboardInput(inputRef.current);
          }
        }}
        aria-pressed={keyboardFocused}
        aria-label={keyboardFocused ? 'Klaviaturani yopish' : 'Ekran klaviaturasini ochish'}
        title={keyboardFocused ? 'Klaviaturani yopish' : 'Klaviatura'}
        className={`absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] right-3 z-30 inline-flex items-center justify-center w-9 h-9 rounded-full border transition-all duration-150 cursor-pointer ${
          keyboardFocused
            ? 'bg-cyan-500/35 border-cyan-300/75 text-cyan-100 shadow-[0_0_18px_rgba(34,211,238,0.45)]'
            : 'bg-[#0F172A]/85 supports-[backdrop-filter]:bg-white/10 supports-[backdrop-filter]:backdrop-blur-xl border-white/25 text-white/85 hover:text-white hover:bg-white/20 shadow-[0_4px_14px_rgba(0,0,0,0.45)]'
        }`}
      >
        <Keyboard className="w-4 h-4" strokeWidth={1.75} />
      </button>
    </>
  );
}
