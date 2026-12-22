/** Líneas de montos en cotización (cantidad × precio unitario → total). */
export type QuoteAmountOp = 'add' | 'subtract';

export interface QuoteAmountLine {
  id: string;
  label: string;
  quantity: number;
  unitPrice: number;
  /** Subtotal de la línea: cantidad × precio unitario. */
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

function roundMoney(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function normalizeQuantity(value: unknown): number {
  const n = Math.round(Number(value) || 1);
  return n >= 1 ? n : 1;
}

export function lineSubtotal(line: Pick<QuoteAmountLine, 'quantity' | 'unitPrice' | 'amount'>): number {
  const qty = normalizeQuantity(line.quantity);
  const unit = Math.abs(Number(line.unitPrice ?? line.amount) || 0);
  return roundMoney(qty * unit);
}

export function syncAmountLine(line: QuoteAmountLine): void {
  line.quantity = normalizeQuantity(line.quantity);
  line.unitPrice = Math.abs(Number(line.unitPrice) || 0);
  line.amount = lineSubtotal(line);
}

export function createAmountLine(
  label = 'Servicio',
  unitPrice = 0,
  op: QuoteAmountOp = 'add',
  quantity = 1,
): QuoteAmountLine {
  const line: QuoteAmountLine = {
    id: nextAmountId(),
    label,
    quantity: normalizeQuantity(quantity),
    unitPrice: Math.abs(Number(unitPrice) || 0),
    amount: 0,
    op,
  };
  syncAmountLine(line);
  return line;
}

/** Suma líneas: add suma, subtract resta. Nunca negativo. */
export function sumAmountLines(lines: QuoteAmountLine[]): number {
  const total = (lines || []).reduce((sum, line) => {
    const n = lineSubtotal(line);
    return line.op === 'subtract' ? sum - n : sum + n;
  }, 0);
  return Math.max(0, roundMoney(total));
}

/** Payload para API / PDF (items JSON). `price` sigue siendo el subtotal de la línea. */
export function amountLinesToItems(lines: QuoteAmountLine[]): {
  label: string;
  name: string;
  quantity: number;
  unitPrice: number;
  price: number;
  op: QuoteAmountOp;
}[] {
  return (lines || [])
    .map((line) => {
      const quantity = normalizeQuantity(line.quantity);
      const unitPrice = Math.abs(Number(line.unitPrice) || 0);
      const price = lineSubtotal({ ...line, quantity, unitPrice });
      const label = String(line.label || '').trim() || 'Concepto';
      return {
        label,
        name: label,
        quantity,
        unitPrice,
        price,
        op: (line.op === 'subtract' ? 'subtract' : 'add') as QuoteAmountOp,
      };
    })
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
    const quantity = normalizeQuantity(row['quantity'] ?? row['qty'] ?? 1);
    const storedPrice = Math.abs(Number(row['price'] ?? row['amount']) || 0);
    const storedUnit = Math.abs(Number(row['unitPrice'] ?? row['unit_price']) || 0);
    const unitPrice = storedUnit > 0
      ? storedUnit
      : (quantity > 1 && storedPrice > 0 ? roundMoney(storedPrice / quantity) : storedPrice);
    lines.push(createAmountLine(label, unitPrice, op, quantity));
  }

  if (!lines.length && fallbackAmount > 0) {
    lines.push(createAmountLine('Servicio', fallbackAmount, 'add'));
  }
  return lines;
}
