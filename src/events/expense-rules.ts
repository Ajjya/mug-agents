import type { ExpenseCategory, ExpenseLine } from '../domain/event.schema.js';

/**
 * M5 §4: the rules of the non-employee expense report, in code, each beside the form's own wording. The wording is
 * quoted from row 10 of "MUG (Same currency) - FY27 Non-Employee Expense Report.xlsx", typos included, so the next
 * person can see where each rule came from:
 *
 *   Travel Costs            "Limited to taxi, train or bus"         (a flag on the line)
 *   Other Expenses          "Must have been preaproved via the Event Activation Form"   (a flag on the line)
 *
 * Nothing here calls a model, and nothing here interprets a receipt: one receipt is one line, its amount the printed
 * total. Reimbursability is NOT derived from item names, or from anything else: every line the tool writes is
 * reimbursable, and the organiser decides otherwise in the database. It is not the tool's business.
 */
export const FORM_WORDING = {
  travel: 'Limited to taxi, train or bus',
  other: 'Must have been preaproved via the Event Activation Form',
} as const;

/** The form's column headings, in the form's order. */
export const CATEGORY_HEADINGS: Record<ExpenseCategory, string> = {
  travel: 'Travel Costs',
  food_beverage: 'Event Food & Beverages',
  other: 'Other Expenses',
};

// ---- the rules on one expense line --------------------------------------------------------------------

export interface RuleResult {
  /** The line is recorded, but the organiser must look at it. Each in the form's own words. */
  flags: string[];
}

const TRAVEL_OK = /\b(?:taxi|t[áa]xi|train|comboio|bus|autocarro)\b/i;

export interface LineFacts {
  category: ExpenseCategory;
  description: string;
}

/**
 * The form's two rules that are flags, applied on adding a line:
 *  - travel whose description is not taxi, train or bus: FLAGGED, not refused;
 *  - other: a warning that it must have been pre-approved via the Activation Form.
 * Neither decides reimbursability.
 */
export function applyRules(line: LineFacts): RuleResult {
  const r: RuleResult = { flags: [] };
  if (line.category === 'travel' && !TRAVEL_OK.test(line.description))
    r.flags.push(`travel is "${FORM_WORDING.travel}": "${line.description}" is none of them`);
  if (line.category === 'other') r.flags.push(`other expenses: "${FORM_WORDING.other}"`);
  return r;
}

// ---- amounts: printed text -> cents, by an explicit rule ------------------------------------------------

/**
 * A printed amount ("13,20", "EUR 13,20", "Eur 187,40", "1.234,56", "12.30") in cents. The decimal separator is the
 * LAST "," or "." followed by exactly two digits at the end; any other separators are thousands. A currency word or
 * sign is ignored. Anything else is undefined: an amount is never guessed.
 */
export function printedToCents(printed: string): number | undefined {
  const s = printed
    .replace(/€|\bEUR\b|\bEur\b|\beur\b/g, '')
    .replace(/^[-\s]+|\s+$/g, '')
    .trim();
  const m = /^(\d{1,3}(?:[.\s]\d{3})+|\d+)[.,](\d{2})$/.exec(s);
  if (!m?.[1] || !m[2]) return undefined;
  const whole = Number(m[1].replace(/[.\s]/g, ''));
  return whole * 100 + Number(m[2]);
}

/**
 * An amount as the organiser TYPES it: "12", "12€", "€12", "12,5", "12€30", "1,234.56", besides every printed form.
 * "1,234" alone is not taken: it is twelve hundred to some and a slip for 1,23 to others. A receipt's own print goes
 * through `printedToCents`, which stays strict.
 */
export function typedToCents(typed: string): number | undefined {
  const printed = printedToCents(typed);
  if (printed !== undefined) return printed;
  const s = typed
    .trim()
    .replace(/^(\d+)\s?€\s?(\d{2})$/, '$1,$2')
    .replace(/€|\b(?:eur|euros?)\b|(?<=\d)(?:eur|euros?|e)$/gi, '')
    .trim()
    .replace(/[.,]-+$/, '');
  const m =
    /^(\d+)(?:[.,](\d{1,2}))?$/.exec(s) ??
    /^(\d{1,3}(?:,\d{3})+)\.(\d{1,2})$/.exec(s) ??
    /^(\d{1,3}(?:[.\s]\d{3})+),(\d{1,2})$/.exec(s);
  if (!m?.[1]) return undefined;
  return Number(m[1].replace(/\D/g, '')) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

export function centsToText(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const a = Math.abs(cents);
  return `${sign}${String(Math.floor(a / 100))}.${String(a % 100).padStart(2, '0')}`;
}

// ---- dates: an explicit order, never inferred -----------------------------------------------------------

export const DATE_ORDERS = ['dmy', 'mdy', 'ymd'] as const;
export type DateOrder = (typeof DATE_ORDERS)[number];

/**
 * A printed date to ISO, by an EXPLICIT order. `2026-11-04` (four-digit year first) is unambiguous and read as
 * year-month-day whatever the order given. Anything else needs `order`: with none, undefined. Day and month are never
 * told apart by their values ("13" cannot be a month) — that is inference, and "04-11" is where it goes wrong.
 */
export function parsePrintedDate(
  printed: string,
  order: DateOrder | undefined,
): string | undefined {
  const iso = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/.exec(printed);
  let y: number;
  let mo: number;
  let d: number;
  if (iso?.[1] && iso[2] && iso[3]) {
    [y, mo, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  } else {
    const m = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})\b/.exec(printed);
    if (!m?.[1] || !m[2] || !m[3] || order === undefined || order === 'ymd') return undefined;
    const [a, b] = [Number(m[1]), Number(m[2])];
    [d, mo] = order === 'dmy' ? [a, b] : [b, a];
    y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  }
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d)
    return undefined;
  return dt.toISOString().slice(0, 10);
}

/** ISO day -> the form's "EXPENSE DATE (MM/DD/YY)". Produced only when the form is. */
export function formDate(isoDay: string): string {
  const [y, m, d] = isoDay.split('-');
  return `${m ?? '??'}/${d ?? '??'}/${(y ?? '????').slice(2)}`;
}

// ---- the merchant on the form: the fiscal name, or the ride platform ----------------------------------

/**
 * A ride invoice is issued in the DRIVER'S company name, which changes with every ride ("Sample Transportes Lda",
 * "Barnaby Fog Unipessoal Lda"). The form shows the platform instead, by rule: a travel receipt whose text
 * prints a ride platform's name as a word shows that platform; the printed legal name stays on the line as the
 * receipt's own value (`receipt.merchant`). Every other receipt shows its fiscal name as printed.
 */
const RIDE_PLATFORMS: { name: string; words: RegExp }[] = [
  { name: 'Bolt', words: /\bBolt\b/i },
  { name: 'Uber', words: /\bUber\b/i },
  { name: 'FREE NOW', words: /\bFREE\s?NOW\b/i },
  { name: 'Cabify', words: /\bCabify\b/i },
];

export interface FormMerchant {
  /** What the form shows. */
  merchant: string;
  /** The rule, and the printed text it matched; absent when the form shows the fiscal name as printed. */
  rule?: string;
}

export function formMerchant(
  printedMerchant: string,
  category: ExpenseCategory | undefined,
  receiptText: string,
): FormMerchant {
  if (category !== 'travel') return { merchant: printedMerchant };
  for (const p of RIDE_PLATFORMS) {
    const line = receiptText.split('\n').find((l) => p.words.test(l));
    if (line)
      return {
        merchant: p.name,
        rule: `a ride invoice shows the platform: the receipt prints "${line.trim().slice(0, 80)}"`,
      };
  }
  return { merchant: printedMerchant };
}

// ---- the category, from printed words -------------------------------------------------------------------

/**
 * The form's column, from the merchant and the item names, by printed words only. A taxi or ride invoice is travel;
 * a supermarket or restaurant is food and beverages. A ride is read from the item names (a ride operator's company
 * name says nothing); a supermarket from the merchant only (an item can carry the shop's brand: "ICED TEA
 * CONTINENTE"); a restaurant from the merchant, then the items ("Pizza Marguerita"). Nothing decides "other": it is
 * never derived.
 */
const CATEGORY_WORDS: {
  category: ExpenseCategory;
  what: string;
  order: ('items' | 'merchant')[];
  words: RegExp;
}[] = [
  {
    category: 'travel',
    what: 'a taxi or ride',
    order: ['items', 'merchant'],
    words:
      /\b(?:viagem|TVDE|t[áa]xi|taxi|ride|corrida|portagem|comboio|train|autocarro|bus|metro)\b/i,
  },
  {
    category: 'food_beverage',
    what: 'a supermarket',
    order: ['merchant'],
    words:
      /\b(?:hipermercados?|supermercados?|minipre[çc]o|pingo doce|lidl|aldi|mercadona|auchan|continente|intermarch[ée]|supermarket)\b/i,
  },
  {
    category: 'food_beverage',
    what: 'a restaurant or food',
    order: ['merchant', 'items'],
    words:
      /\b(?:restaurante?s?|pizz?aria|pizzas?|snack[- ]?bar|tasca|cervejaria|pastelaria|padaria|sandes|hamb[úu]rguer|burger|sushi|catering|refei[çc][ãa]o|menu)\b/i,
  },
];

export interface CategoryReason {
  category: ExpenseCategory;
  /** The rule, in words, and the printed text it matched. */
  rule: string;
}

export function categoryOf(
  merchant: string | undefined,
  items: readonly string[],
): CategoryReason | { ambiguous: string } | undefined {
  const hits: CategoryReason[] = [];
  for (const c of CATEGORY_WORDS) {
    for (const where of c.order) {
      const text =
        where === 'items'
          ? items.find((t) => c.words.test(t))
          : merchant && c.words.test(merchant)
            ? merchant
            : undefined;
      if (text === undefined) continue;
      hits.push({
        category: c.category,
        rule: `${where === 'items' ? 'item' : 'merchant'} "${text}" names ${c.what}`,
      });
      break;
    }
  }
  const kinds = new Set(hits.map((h) => h.category));
  if (kinds.size > 1) return { ambiguous: hits.map((h) => h.rule).join('; ') };
  return hits[0];
}

// ---- totals: computed, never typed ---------------------------------------------------------------------

export interface ExpenseTotals {
  currency: string | undefined;
  reimbursableCents: number;
  nonReimbursableCents: number;
  perCategoryCents: Record<ExpenseCategory, number>;
  /** More than one currency: the form is "Same currency", so this is reported, never summed across. */
  mixedCurrencies: boolean;
}

/** The report's totals. There is no field to type a total into: they are always this function of the lines. */
export function expenseTotals(lines: readonly ExpenseLine[]): ExpenseTotals {
  const t: ExpenseTotals = {
    currency: lines[0]?.currency,
    reimbursableCents: 0,
    nonReimbursableCents: 0,
    perCategoryCents: { travel: 0, food_beverage: 0, other: 0 },
    mixedCurrencies: new Set(lines.map((l) => l.currency)).size > 1,
  };
  for (const l of lines) {
    if (l.reimbursable) t.reimbursableCents += l.amountCents;
    else t.nonReimbursableCents += l.amountCents;
    t.perCategoryCents[l.category] += l.amountCents;
  }
  return t;
}
