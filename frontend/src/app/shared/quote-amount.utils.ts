/** Líneas de montos en cotización (suma/resta → total). */
export type QuoteAmountOp = 'add' | 'subtract';

export interface QuoteAmountLine {
  id: string;
  label: string;
  amount: number;
  op: QuoteAmountOp;
}

export const QUOTE_AMOUNT_PRESETS: { label: string; op: QuoteAmountOp }[] = [
  { label: 'Servicio', op: 'add' },
  { label: 'Derechos', op: 'add' },
  { label: 'Subtotal', op: 'add' },
  { label: 'IVA', op: 'add' },
  { label: 'Descuento', op: 'subtract' },
  { label: 'Otro', op: 'add' },
];

let amountSeq = 0;

export function nextAmountId(prefix = 'amt'): string {
  amountSeq += 1;
  return `${prefix}-${amountSeq}`;
}

export function resetAmountSeq() {
  amountSeq = 0;
}

export function createAmountLine(
  label = 'Servicio',
  amount = 0,
  op: QuoteAmountOp = 'add',
): QuoteAmountLine {
  return {
    id: nextAmountId(),
    label,
    amount: Number(amount) || 0,
    op,
  };
}

/** Suma líneas: add suma, subtract resta. Nunca negativo. */
export function sumAmountLines(lines: QuoteAmountLine[]): number {
  const total = (lines || []).reduce((sum, line) => {
    const n = Number(line.amount) || 0;
    return line.op === 'subtract' ? sum - n : sum + n;
  }, 0);
  return Math.max(0, Math.round(total * 100) / 100);
}

/** Payload para API / PDF (items JSON). */
export function amountLinesToItems(lines: QuoteAmountLine[]): {
  label: string;
  name: string;
  price: number;
  op: QuoteAmountOp;
}[] {
  return (lines || [])
    .map((line) => ({
      label: String(line.label || '').trim() || 'Concepto',
      name: String(line.label || '').trim() || 'Concepto',
      price: Number(line.amount) || 0,
      op: (line.op === 'subtract' ? 'subtract' : 'add') as QuoteAmountOp,
    }))
    .filter((line) => line.label);
}

export function amountLinesFromItems(
  items: unknown,
  fallbackAmount = 0,
): QuoteAmountLine[] {
  let arr: unknown[] = [];
  if (typeof items === 'string') {
    try {
      arr = JSON.parse(items);
    } catch {
      arr = [];
    }
  } else if (Array.isArray(items)) {
    arr = items;
  }

  const lines: QuoteAmountLine[] = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const label = String(row['label'] || row['name'] || row['text'] || '').trim();
    if (!label) continue;
    const op: QuoteAmountOp =
      row['op'] === 'subtract' || row['sign'] === -1 || Number(row['price']) < 0
        ? 'subtract'
        : 'add';
    const amount = Math.abs(Number(row['price'] ?? row['amount']) || 0);
    lines.push(createAmountLine(label, amount, op));
  }

  if (!lines.length && fallbackAmount > 0) {
    lines.push(createAmountLine('Servicio', fallbackAmount, 'add'));
  }
  return lines;
}
