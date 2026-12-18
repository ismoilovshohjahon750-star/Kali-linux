import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { CornerDownLeft, Delete, Keyboard, Send, X } from 'lucide-react';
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
  hideToggleButton?: boolean;
  /** Controlled visibility for mobile typing bar so accidental blur never closes it. */
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function focusMobileKeyboardInput(el: HTMLInputElement | null, preserveEmpty = false): void {
  if (!el) return;
  if (!preserveEmpty && !el.value) {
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
  hideToggleButton = false,
  isOpen,
  onOpenChange,
}: RemoteScreenKeyboardBridgeProps) {
  const isControlledOpen = typeof isOpen === 'boolean';
  const barVisible = isControlledOpen ? isOpen : keyboardFocused;

  // 'batch' ("Matn") uses a normal native input + Send button — 100% immune to
  // Android Gboard/Samsung/iOS IME composition bugs during Kali Linux install.
  // 'live' streams every keystroke immediately.
  const [inputMode, setInputMode] = useState<'batch' | 'live'>('batch');
  const [sendWithEnter, setSendWithEnter] = useState(false);
  const [viewportBottomOffset, setViewportBottomOffset] = useState(0);

  const composingRef = useRef(false);
  const prevValueRef = useRef<string>(KEYBOARD_SENTINEL);
  const lastEnterAtRef = useRef<number>(0);
  const suppressBlurUntilRef = useRef<number>(0);
  const inputModeRef = useRef<'batch' | 'live'>('batch');
  inputModeRef.current = inputMode;

  // Keep typing bar directly above the open iOS/Android soft keyboard
  useEffect(() => {
    if (!barVisible || typeof window === 'undefined') {
      setViewportBottomOffset(0);
      return;
    }
    const updateOffset = () => {
      const vv = window.visualViewport;
      if (!vv) {
        setViewportBottomOffset(0);
        return;
      }
      const hiddenBottom = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      setViewportBottomOffset(hiddenBottom);
    };
    updateOffset();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', updateOffset);
    vv?.addEventListener('scroll', updateOffset);
    window.addEventListener('resize', updateOffset);
    return () => {
      vv?.removeEventListener('resize', updateOffset);
      vv?.removeEventListener('scroll', updateOffset);
      window.removeEventListener('resize', updateOffset);
    };
  }, [barVisible]);

  // Focus the real visible input shortly after the bar opens so mobile keyboards pop cleanly
  useEffect(() => {
    if (!barVisible) return;
    const raf = requestAnimationFrame(() => {
      const el = inputRef.current;
      if (inputModeRef.current === 'batch' && el && el.value === KEYBOARD_SENTINEL) {
        el.value = '';
      }
      focusMobileKeyboardInput(el, inputModeRef.current === 'batch');
    });
    return () => cancelAnimationFrame(raf);
  }, [barVisible, inputMode, inputRef]);

  const resetLiveToSentinel = useCallback((el: HTMLInputElement | null) => {
    prevValueRef.current = KEYBOARD_SENTINEL;
    if (!el) return;
    el.value = KEYBOARD_SENTINEL;
    try {
      el.setSelectionRange(KEYBOARD_SENTINEL.length, KEYBOARD_SENTINEL.length);
    } catch {
      // ignore selection errors
    }
  }, []);

  const syncLiveValue = useCallback(
    (el: HTMLInputElement | null, forceCompact = false) => {
      if (!el || inputModeRef.current !== 'live') return;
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
            resetLiveToSentinel(el);
            return;
          }
        } else {
          onTypeText(normalized, false);
        }
      }

      if (rawValue.length === 0) {
        resetLiveToSentinel(el);
        return;
      }

      if (!composingRef.current && (forceCompact || rawValue.length > 48)) {
        resetLiveToSentinel(el);
      }
    },
    [backspaceKey, enterKey, onPressKey, onTypeText, resetLiveToSentinel],
  );

  const sendBatchText = useCallback(
    (withEnter: boolean) => {
      const el = inputRef.current;
      const value = el?.value ?? '';
      if (value.length > 0) {
        onTypeText(value, withEnter);
        if (el) el.value = '';
      } else if (withEnter) {
        onPressKey(enterKey);
      }
      suppressBlurUntilRef.current = Date.now() + 250;
      focusMobileKeyboardInput(el, true);
    },
    [enterKey, inputRef, onPressKey, onTypeText],
  );

  const sendLiveEnterOnce = useCallback(
    (el: HTMLInputElement | null) => {
      const now = Date.now();
      if (now - lastEnterAtRef.current < 120) return;
      lastEnterAtRef.current = now;
      composingRef.current = false;
      syncLiveValue(el, false);
      onPressKey(enterKey);
      resetLiveToSentinel(el);
    },
    [enterKey, onPressKey, resetLiveToSentinel, syncLiveValue],
  );

  const handleClose = useCallback(() => {
    composingRef.current = false;
    if (inputRef.current) {
      inputRef.current.value = '';
    }
    prevValueRef.current = KEYBOARD_SENTINEL;
    onOpenChange?.(false);
    onFocusChange(false);
    inputRef.current?.blur();
  }, [inputRef, onFocusChange, onOpenChange]);

  const handleSwitchMode = (nextMode: 'batch' | 'live') => {
    suppressBlurUntilRef.current = Date.now() + 300;
    composingRef.current = false;
    inputModeRef.current = nextMode;
    setInputMode(nextMode);
    if (nextMode === 'live') {
      resetLiveToSentinel(inputRef.current);
    } else if (inputRef.current) {
      inputRef.current.value = '';
      prevValueRef.current = '';
    }
    focusMobileKeyboardInput(inputRef.current, nextMode === 'batch');
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Always stop propagation so RealLinuxView's global window keydown never double-types
    e.stopPropagation();
    if (inputModeRef.current === 'batch') {
      if (e.key === 'Enter' || e.keyCode === 13) {
        e.preventDefault();
        sendBatchText(true);
      }
      return;
    }

    if (e.metaKey) return;
    const isIme =
      composingRef.current ||
      e.nativeEvent.isComposing ||
      e.key === 'Unidentified' ||
      e.keyCode === 229;

    if (e.key === 'Enter' || e.keyCode === 13) {
      e.preventDefault();
      sendLiveEnterOnce(e.currentTarget);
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
      syncLiveValue(e.currentTarget, false);
      onPressKey(backspaceKey);
      resetLiveToSentinel(e.currentTarget);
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
    if (inputModeRef.current === 'batch') {
      const hasText = (inputRef.current?.value.length ?? 0) > 0;
      sendBatchText(sendWithEnter || !hasText);
    } else {
      sendLiveEnterOnce(inputRef.current);
    }
  };

  const ctrlCKey = ctrlKeyCase === 'upper' ? 'Ctrl+C' : 'ctrl+c';
  const spaceKey = specialKeyMap[' '] || 'space';
  const quickKeys: Array<{ label: string; keyName: string; title?: string }> = [
    { label: 'Esc', keyName: specialKeyMap.Escape || 'Escape' },
    { label: 'Tab', keyName: specialKeyMap.Tab || 'Tab' },
    { label: 'Enter ↵', keyName: enterKey },
    { label: 'Bo‘shliq', keyName: spaceKey, title: 'Space' },
    { label: 'Ctrl+C', keyName: ctrlCKey },
    { label: '↑', keyName: specialKeyMap.ArrowUp || 'Up' },
    { label: '↓', keyName: specialKeyMap.ArrowDown || 'Down' },
    { label: '←', keyName: specialKeyMap.ArrowLeft || 'Left' },
    { label: '→', keyName: specialKeyMap.ArrowRight || 'Right' },
  ];

  const handleQuickKey = (keyName: string) => {
    suppressBlurUntilRef.current = Date.now() + 300;
    onPressKey(keyName);
    focusMobileKeyboardInput(inputRef.current, inputModeRef.current === 'batch');
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (inputModeRef.current === 'live') {
      syncLiveValue(e.target, false);
    }
  };

  return (
    <>
      <form
        data-floating-dock="true"
        onSubmit={handleSubmit}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        style={
          barVisible
            ? {
                bottom:
                  viewportBottomOffset > 0
                    ? `${viewportBottomOffset + 6}px`
                    : 'max(0.65rem, env(safe-area-inset-bottom))',
              }
            : undefined
        }
        className={
          barVisible
            ? `fixed left-2.5 ${
                hideToggleButton ? 'right-2.5' : 'right-14'
              } z-40 flex flex-col gap-1.5 rounded-2xl bg-[#0B1220]/96 supports-[backdrop-filter]:backdrop-blur-xl border border-sky-400/40 p-2 shadow-[0_12px_36px_rgba(0,0,0,0.75)]`
            : 'fixed left-0 top-0 w-px h-px overflow-hidden opacity-0 pointer-events-none'
        }
      >
        {/* Row 1: Mode switch + persistent visible input + Send + Close */}
        <div className={barVisible ? 'flex items-center gap-1.5 min-w-0' : 'w-px h-px'}>
          {barVisible && (
            <div className="flex items-center rounded-lg bg-white/8 p-0.5 shrink-0">
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onTouchStart={() => {
                  suppressBlurUntilRef.current = Date.now() + 300;
                }}
                onClick={() => handleSwitchMode('batch')}
                className={`h-8 px-2 rounded-md text-[11px] font-medium whitespace-nowrap cursor-pointer transition-colors ${
                  inputMode === 'batch'
                    ? 'bg-sky-500/30 text-sky-100'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                Matn
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onTouchStart={() => {
                  suppressBlurUntilRef.current = Date.now() + 300;
                }}
                onClick={() => handleSwitchMode('live')}
                className={`h-8 px-2 rounded-md text-[11px] font-medium whitespace-nowrap cursor-pointer transition-colors ${
                  inputMode === 'live'
                    ? 'bg-sky-500/30 text-sky-100'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                Live
              </button>
            </div>
          )}

          <input
            ref={inputRef}
            type="text"
            tabIndex={barVisible ? 0 : -1}
            aria-hidden={!barVisible}
            inputMode="text"
            enterKeyHint="send"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-label={
              inputMode === 'batch'
                ? 'Kali Linux ga yuboriladigan matn'
                : 'Jonli klaviatura kiritish'
            }
            placeholder={
              inputMode === 'batch' ? 'Matn yozing (masalan: kali)' : 'Jonli yozish...'
            }
            onFocus={(e) => {
              if (inputModeRef.current === 'live') {
                if (!e.currentTarget.value) {
                  resetLiveToSentinel(e.currentTarget);
                } else {
                  prevValueRef.current = e.currentTarget.value;
                }
              }
              onFocusChange(true);
              if (isControlledOpen && !barVisible) {
                onOpenChange?.(true);
              }
            }}
            onBlur={() => {
              if (Date.now() < suppressBlurUntilRef.current) {
                focusMobileKeyboardInput(inputRef.current, inputModeRef.current === 'batch');
                return;
              }
              composingRef.current = false;
              if (!isControlledOpen) {
                if (inputModeRef.current === 'live') {
                  resetLiveToSentinel(inputRef.current);
                }
                onFocusChange(false);
              }
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionUpdate={(e) => {
              if (inputModeRef.current === 'live') {
                syncLiveValue(e.currentTarget, false);
              }
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              if (inputModeRef.current === 'live') {
                syncLiveValue(e.currentTarget, true);
              }
            }}
            onChange={handleInputChange}
            onKeyDown={handleKeyDown}
            className={
              barVisible
                ? 'min-w-0 flex-1 h-9 bg-white/[0.08] rounded-lg px-2.5 text-[16px] leading-snug text-white placeholder:text-slate-400 border border-white/15 focus:border-sky-400/70 focus:outline-none'
                : 'w-px h-px text-[16px] border-0 p-0 m-0 bg-transparent text-transparent caret-transparent'
            }
          />

          {barVisible && inputMode === 'batch' && (
            <>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onTouchStart={() => {
                  suppressBlurUntilRef.current = Date.now() + 300;
                }}
                onClick={() => setSendWithEnter((v) => !v)}
                aria-pressed={sendWithEnter}
                title="Yuborishdan keyin Enter bosish"
                className={`inline-flex items-center justify-center h-9 px-2 rounded-lg text-[11px] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  sendWithEnter
                    ? 'bg-sky-500/30 text-sky-100 ring-1 ring-sky-400/60'
                    : 'bg-white/8 text-slate-300 hover:bg-white/15'
                }`}
              >
                +↵
              </button>
              <button
                type="submit"
                onMouseDown={(e) => e.preventDefault()}
                onTouchStart={() => {
                  suppressBlurUntilRef.current = Date.now() + 300;
                }}
                aria-label="Matnni Kali Linux ga yuborish"
                title="Yuborish"
                className="inline-flex items-center justify-center gap-1 h-9 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 active:bg-sky-600 text-slate-950 font-semibold text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <Send className="w-3.5 h-3.5 shrink-0" strokeWidth={2.2} />
                <span className="hidden sm:inline">Yuborish</span>
              </button>
            </>
          )}

          {barVisible && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleClose}
              aria-label="Klaviaturani yopish"
              title="Yopish"
              className="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-white/10 hover:bg-rose-500/30 text-slate-200 cursor-pointer shrink-0 transition-colors"
            >
              <X className="w-4 h-4" strokeWidth={2} />
            </button>
          )}
        </div>

        {/* Row 2: Dedicated Backspace + Quick keys */}
        {barVisible && (
          <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onTouchStart={() => {
                suppressBlurUntilRef.current = Date.now() + 300;
              }}
              onClick={() => handleQuickKey(backspaceKey)}
              aria-label="Backspace"
              title="O‘chirish (Backspace)"
              className="inline-flex items-center justify-center h-8 px-2.5 rounded-lg bg-white/10 hover:bg-white/20 active:bg-sky-500/35 text-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Delete className="w-3.5 h-3.5" strokeWidth={2} />
            </button>
            {quickKeys.map((qk) => (
              <button
                key={qk.label}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onTouchStart={() => {
                  suppressBlurUntilRef.current = Date.now() + 300;
                }}
                onClick={() => handleQuickKey(qk.keyName)}
                title={qk.title || qk.label}
                className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg bg-white/10 hover:bg-white/20 active:bg-sky-500/35 text-[11px] font-medium text-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {qk.label === 'Enter ↵' ? (
                  <CornerDownLeft className="w-3.5 h-3.5" strokeWidth={2} />
                ) : (
                  qk.label
                )}
              </button>
            ))}
          </div>
        )}
      </form>

      {!hideToggleButton && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            if (barVisible) {
              handleClose();
            } else {
              const el = inputRef.current;
              if (inputModeRef.current === 'batch' && el && el.value === KEYBOARD_SENTINEL) {
                el.value = '';
              }
              onOpenChange?.(true);
              onFocusChange(true);
              focusMobileKeyboardInput(el, inputModeRef.current === 'batch');
            }
          }}
          aria-pressed={barVisible}
          aria-label={barVisible ? 'Klaviaturani yopish' : 'Ekran klaviaturasini ochish'}
          title={barVisible ? 'Klaviaturani yopish' : 'Klaviatura'}
          className={`absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] right-3 z-30 inline-flex items-center justify-center w-9 h-9 rounded-full border transition-all duration-150 cursor-pointer ${
            barVisible
              ? 'bg-cyan-500/35 border-cyan-300/75 text-cyan-100 shadow-[0_0_18px_rgba(34,211,238,0.45)]'
              : 'bg-[#0F172A]/85 supports-[backdrop-filter]:bg-white/10 supports-[backdrop-filter]:backdrop-blur-xl border-white/25 text-white/85 hover:text-white hover:bg-white/20 shadow-[0_4px_14px_rgba(0,0,0,0.45)]'
          }`}
        >
          <Keyboard className="w-4 h-4" strokeWidth={1.75} />
        </button>
      )}
    </>
  );
}
