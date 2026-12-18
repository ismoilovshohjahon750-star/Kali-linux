import type { DesktopWindow } from '../../desktop/types.ts';

interface CalculatorAppProps {
  win: DesktopWindow;
  interactive: boolean;
  onUpdate: (windowId: string, display: string, expression: string) => void;
}

const KEYS = [
  ['C', 'CE', '⌫', '/'],
  ['7', '8', '9', '*'],
  ['4', '5', '6', '-'],
  ['1', '2', '3', '+'],
  ['+/-', '0', '.', '='],
];

function evaluateArithmeticExpression(raw: string): number {
  const input = raw.replace(/\s+/g, '');
  if (!input || input.length > 200) throw new Error('Invalid expression');
  let pos = 0;

  const parseExpression = (): number => {
    let left = parseTerm();
    while (pos < input.length && (input[pos] === '+' || input[pos] === '-')) {
      const op = input[pos++];
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };

  const parseTerm = (): number => {
    let left = parseFactor();
    while (pos < input.length && (input[pos] === '*' || input[pos] === '/')) {
      const op = input[pos++];
      const right = parseFactor();
      if (op === '/') {
        if (right === 0) return NaN;
        left /= right;
      } else {
        left *= right;
      }
    }
    return left;
  };

  const parseFactor = (): number => {
    if (input[pos] === '+') {
      pos++;
      return parseFactor();
    }
    if (input[pos] === '-') {
      pos++;
      return -parseFactor();
    }
    if (input[pos] === '(') {
      pos++;
      const value = parseExpression();
      if (input[pos] !== ')') throw new Error('Unmatched parenthesis');
      pos++;
      return value;
    }
    const start = pos;
    let sawDot = false;
    while (pos < input.length && ((input[pos] >= '0' && input[pos] <= '9') || input[pos] === '.')) {
      if (input[pos] === '.') {
        if (sawDot) throw new Error('Invalid number');
        sawDot = true;
      }
      pos++;
    }
    if (pos === start) throw new Error('Unexpected token');
    const num = Number(input.slice(start, pos));
    if (!Number.isFinite(num)) throw new Error('Invalid number');
    return num;
  };

  const result = parseExpression();
  if (pos !== input.length) throw new Error('Unexpected trailing input');
  return result;
}

export function CalculatorApp({ win, interactive, onUpdate }: CalculatorAppProps) {
  const calc = win.calculator || { display: '0', expression: '' };

  const handlePress = (key: string) => {
    if (!interactive) return;
    if (key === 'C') {
      onUpdate(win.id, '0', '');
      return;
    }
    if (key === 'CE') {
      onUpdate(win.id, '0', calc.expression);
      return;
    }
    if (key === '⌫') {
      const next = calc.display.length > 1 ? calc.display.slice(0, -1) : '0';
      onUpdate(win.id, next, calc.expression);
      return;
    }
    if (key === '+/-') {
      if (calc.display === '0') return;
      onUpdate(
        win.id,
        calc.display.startsWith('-') ? calc.display.slice(1) : `-${calc.display}`,
        calc.expression,
      );
      return;
    }
    if (['+', '-', '*', '/'].includes(key)) {
      onUpdate(win.id, '0', `${calc.expression}${calc.display} ${key} `);
      return;
    }
    if (key === '=') {
      try {
        const expr = `${calc.expression}${calc.display}`.replace(/[^0-9+\-*/.() ]/g, '');
        const result = evaluateArithmeticExpression(expr);
        const formatted = Number.isFinite(result) ? String(Number(result.toFixed(8))) : 'Error';
        onUpdate(win.id, formatted, '');
      } catch {
        onUpdate(win.id, 'Error', '');
      }
      return;
    }
    if (key === '.') {
      if (calc.display.includes('.')) return;
      onUpdate(win.id, `${calc.display}.`, calc.expression);
      return;
    }
    const next = calc.display === '0' || calc.display === 'Error' ? key : `${calc.display}${key}`;
    onUpdate(win.id, next, calc.expression);
  };

  return (
    <div className="flex flex-col h-full bg-[#F3F3F3] text-slate-900 p-2 select-none">
      <div className="px-2 py-3 text-right">
        <div className="text-[11px] text-slate-500 font-mono-tabular h-4 truncate">
          {calc.expression}
        </div>
        <div className="text-3xl font-semibold font-mono-tabular truncate">{calc.display}</div>
      </div>

      <div className="grid grid-rows-5 gap-1 flex-1">
        {KEYS.map((row, rIdx) => (
          <div key={rIdx} className="grid grid-cols-4 gap-1">
            {row.map((k) => {
              const isEq = k === '=';
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => handlePress(k)}
                  className={`rounded-sm text-sm font-medium transition-colors ${
                    isEq
                      ? 'bg-[#0078D4] text-white hover:bg-[#0063B1]'
                      : 'bg-white border border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {k}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
