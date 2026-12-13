import { Decimal, ZERO } from './decimal'
import { costTotal, postingAmounts, sortByDate, type AccountType, type PriceDB } from './reports'
import type { Amount, Journal, Transaction } from './types'

/** Value of an amount in `ref` on `date`: its own @@ cost when that is in `ref`, else the market rate. */
export function valueAt(a: Amount, ref: string, date: string, db: PriceDB): Decimal | undefined {
  if (a.commodity === ref) return a.qty
  const ct = costTotal(a)
  if (ct && ct.commodity === ref) return ct.qty
  const r = db.rateNear(a.commodity, ref, date)
  return r ? a.qty.times(r) : undefined
}

export interface Flow {
  /** YYYY-MM (or the day YYYY-MM-DD for daily flows, the first day of a stretch for bucketed ones) */
  month: string
  /** account → value in ref (expenses positive, income positive) */
  byAccount: Map<string, Decimal>
  total: Decimal
}

/**
 * Per month, the flows of accounts of one type (X = expenses, R = income) converted to `ref`
 * at the transaction date. Income is returned positive. `include` keeps only some transactions
 * (e.g. those touching my own pockets).
 */
export function monthlyFlows(
  journal: Pick<Journal, 'transactions'>,
  typeOf: (account: string) => AccountType | undefined,
  type: 'X' | 'R',
  ref: string,
  db: PriceDB,
  include: (tx: Transaction) => boolean = () => true
): Map<string, Flow> {
  return flowsBy(journal, typeOf, type, ref, db, include, (date) => date.slice(0, 7))
}

/** Same as monthlyFlows, per day (keyed YYYY-MM-DD). */
export function dailyFlows(
  journal: Pick<Journal, 'transactions'>,
  typeOf: (account: string) => AccountType | undefined,
  type: 'X' | 'R',
  ref: string,
  db: PriceDB,
  include: (tx: Transaction) => boolean = () => true
): Map<string, Flow> {
  return flowsBy(journal, typeOf, type, ref, db, include, (date) => date)
}

function flowsBy(
  journal: Pick<Journal, 'transactions'>,
  typeOf: (account: string) => AccountType | undefined,
  type: 'X' | 'R',
  ref: string,
  db: PriceDB,
  include: (tx: Transaction) => boolean,
  keyOf: (date: string) => string
): Map<string, Flow> {
  const out = new Map<string, Flow>()
  const sign = type === 'R' ? -1 : 1
  for (const tx of journal.transactions) {
    if (!include(tx)) continue
    const amounts = postingAmounts(tx)
    tx.postings.forEach((p, i) => {
      if (typeOf(p.account) !== type) return
      for (const a of amounts[i]) {
        const v = valueAt(a, ref, tx.date, db)
        if (!v) continue
        const month = keyOf(tx.date)
        let f = out.get(month)
        if (!f) out.set(month, (f = { month, byAccount: new Map(), total: ZERO }))
        const q = v.times(sign)
        f.byAccount.set(p.account, (f.byAccount.get(p.account) ?? ZERO).plus(q))
        f.total = f.total.plus(q)
      }
    })
  }
  return out
}

/** Consecutive months (YYYY-MM) ending with `last`, oldest first. */
export function lastMonths(last: string, n: number): string[] {
  const [y, m] = last.split('-').map(Number)
  return Array.from({ length: n }, (_, k) => {
    const d = new Date(Date.UTC(y, m - 1 - (n - 1 - k), 1))
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  })
}

export interface CashFlowRow {
  /** YYYY-MM, or the first day (YYYY-MM-DD) of a day or week */
  month: string
  income: Decimal
  expenses: Decimal
  net: Decimal
}

export function cashFlow(income: Map<string, Flow>, expenses: Map<string, Flow>, months: string[]): CashFlowRow[] {
  return months.map((month) => {
    const i = income.get(month)?.total ?? ZERO
    const e = expenses.get(month)?.total ?? ZERO
    return { month, income: i, expenses: e, net: i.minus(e) }
  })
}

/** Accounts sorted by value for one period (several months summed), largest first. */
export function topAccounts(flows: Map<string, Flow>, months: string[]): { account: string; value: Decimal }[] {
  const sum = new Map<string, Decimal>()
  for (const m of months) for (const [a, v] of flows.get(m)?.byAccount ?? []) sum.set(a, (sum.get(a) ?? ZERO).plus(v))
  return [...sum].map(([account, value]) => ({ account, value })).filter((x) => !x.value.isZero()).sort((a, b) => b.value.cmp(a.value))
}

export interface NetWorthPoint {
  month: string
  /** value in ref at the end of the month */
  value: Decimal
  /** commodities without any rate (excluded from value) */
  missing: string[]
}

/**
 * Worth (sum of the accounts where `inNetWorth` is true, e.g. assets + liabilities) at the end of
 * each month, valued with the rate of that month end.
 */
export function netWorthSeries(
  journal: Pick<Journal, 'transactions'>,
  inNetWorth: (account: string) => boolean,
  months: string[],
  ref: string,
  db: PriceDB
): NetWorthPoint[] {
  return worthAt(journal, inNetWorth, months.map(monthEnd), ref, db).map(({ value, missing }, k) => ({ month: months[k], value, missing }))
}

export interface DayWorthPoint {
  /** YYYY-MM-DD */
  date: string
  /** value in ref at the end of the day */
  value: Decimal
  /** commodities without any rate (excluded from value) */
  missing: string[]
}

/** Same as netWorthSeries, at the end of each day (valued with the rate of that day). */
export function dailyWorthSeries(
  journal: Pick<Journal, 'transactions'>,
  inNetWorth: (account: string) => boolean,
  days: string[],
  ref: string,
  db: PriceDB
): DayWorthPoint[] {
  return worthAt(journal, inNetWorth, days, ref, db).map(({ value, missing }, k) => ({ date: days[k], value, missing }))
}

/** Worth at the end of each date of `ends` (YYYY-MM-DD, oldest first). */
function worthAt(
  journal: Pick<Journal, 'transactions'>,
  inNetWorth: (account: string) => boolean,
  ends: string[],
  ref: string,
  db: PriceDB
): { value: Decimal; missing: string[] }[] {
  const txs = sortByDate(journal.transactions)
  const byC = new Map<string, Decimal>()
  const out: { value: Decimal; missing: string[] }[] = []
  let i = 0
  for (const end of ends) {
    for (; i < txs.length && txs[i].date <= end; i++) {
      const amounts = postingAmounts(txs[i])
      txs[i].postings.forEach((p, k) => {
        if (!inNetWorth(p.account)) return
        for (const a of amounts[k]) byC.set(a.commodity, (byC.get(a.commodity) ?? ZERO).plus(a.qty))
      })
    }
    let value = ZERO
    const missing: string[] = []
    for (const [c, q] of byC) {
      if (q.isZero()) continue
      const r = c === ref ? new Decimal(1) : db.rateNear(c, ref, end)
      if (r) value = value.plus(q.times(r))
      else missing.push(c)
    }
    out.push({ value, missing })
  }
  return out
}

/** Consecutive days (YYYY-MM-DD) ending with `last`, oldest first. */
export function lastDays(last: string, n: number): string[] {
  const [y, m, d] = last.split('-').map(Number)
  return Array.from({ length: n }, (_, k) => new Date(Date.UTC(y, m - 1, d - (n - 1 - k))).toISOString().slice(0, 10))
}

export function monthEnd(month: string): string {
  const [y, m] = month.split('-').map(Number)
  const d = new Date(Date.UTC(y, m, 0))
  return `${month}-${String(d.getUTCDate()).padStart(2, '0')}`
}
