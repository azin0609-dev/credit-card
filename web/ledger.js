// 簡單版帳本：以「月份」為單位。
// 每張卡每個月只記三件事：當月新增卡款（總額）、當月已繳款項（每筆可註記日期）、剩餘欠款。
// 剩餘欠款 = 上月結轉 + 當月新增卡款 − 當月已繳款項；也可以直接改成銀行帳單上的數字。
// 金額一律以「分」為單位的整數；日期為 'YYYY-MM-DD'，月份為 'YYYY-MM'。

import { clampDay, daysBetween, daysInMonth, shiftMonth, snapshotFor } from './billing.js';

export const LEDGER_VERSION = 2;

const pad2 = (n) => String(n).padStart(2, '0');

export function emptyLedger() {
  return { version: LEDGER_VERSION, nextId: 1, cards: [], months: {}, lastBackupAt: null, migratedAt: null };
}

// ---------------------------------------------------------------- 月份
export function monthOf(date) {
  return date.slice(0, 7);
}

export function isValidMonth(key) {
  if (typeof key !== 'string' || !/^\d{4}-\d{2}$/.test(key)) return false;
  const m = Number(key.slice(5));
  return m >= 1 && m <= 12;
}

export function addMonth(key, delta) {
  const [y, m] = key.split('-').map(Number);
  const [ny, nm] = shiftMonth(y, m, delta);
  return `${ny}-${pad2(nm)}`;
}

export function monthLabel(key) {
  const [y, m] = key.split('-').map(Number);
  return `${y} 年 ${m} 月`;
}

export function firstDay(key) {
  return `${key}-01`;
}

export function lastDay(key) {
  const [y, m] = key.split('-').map(Number);
  return `${key}-${pad2(daysInMonth(y, m))}`;
}

// ---------------------------------------------------------------- 計算
export function entryFor(data, cardId, month) {
  const e = data.months?.[month]?.[cardId];
  return { opening: e?.opening ?? null, charges: e?.charges ?? 0, payments: e?.payments ?? [] };
}

const sum = (list) => list.reduce((a, p) => a + p.amount, 0);

/**
 * 某張卡某個月的帳。卡片開始使用前的月份回傳 null。
 * isStart：卡片開始使用的第一個月（carried 是起始欠款）。
 * adjusted：之後的月份手動改過剩餘欠款。
 * @returns {{ month, carried, charges, paid, remaining, payments, isStart, adjusted }}
 */
export function monthSummary(data, card, month) {
  if (!isValidMonth(month) || month < card.startMonth) return null;
  let balance = 0;
  for (let m = card.startMonth; ; m = addMonth(m, 1)) {
    const e = entryFor(data, card.id, m);
    const carried = e.opening ?? balance;
    const paid = sum(e.payments);
    const remaining = carried + e.charges - paid;
    if (m === month) {
      return {
        month,
        carried,
        charges: e.charges,
        paid,
        remaining,
        payments: [...e.payments].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id)),
        isStart: m === card.startMonth,
        adjusted: e.opening !== null && m !== card.startMonth,
      };
    }
    balance = remaining;
  }
}

/** 這個月的結帳日、繳款截止日，以及距離今天幾天（負數表示已過）。 */
export function monthDates(card, month, today) {
  const [y, m] = month.split('-').map(Number);
  const closing = clampDay(y, m, card.statementDay);
  const due = clampDay(y, m, card.dueDay);
  return { closing, due, closingIn: daysBetween(today, closing), dueIn: daysBetween(today, due) };
}

/** 所有卡片中最早的月份（月份切換的下限）。 */
export function earliestMonth(data, fallback) {
  return data.cards.reduce((min, c) => (c.startMonth < min ? c.startMonth : min), fallback);
}

// ---------------------------------------------------------------- 修改（直接改 data）
export function takeId(data) {
  const id = data.nextId;
  data.nextId += 1;
  return id;
}

function ensureEntry(data, cardId, month) {
  data.months[month] ??= {};
  data.months[month][cardId] ??= { opening: null, charges: 0, payments: [] };
  return data.months[month][cardId];
}

export function addCard(data, { name, statementDay, dueDay, startMonth, initialDebt = 0 }) {
  const id = takeId(data);
  data.cards.push({ id, name, statementDay, dueDay, startMonth });
  if (initialDebt) ensureEntry(data, id, startMonth).opening = initialDebt;
  return id;
}

export function deleteCard(data, cardId) {
  data.cards = data.cards.filter((c) => c.id !== cardId);
  for (const month of Object.keys(data.months)) {
    delete data.months[month][cardId];
    if (!Object.keys(data.months[month]).length) delete data.months[month];
  }
}

export function addCharge(data, cardId, month, amount) {
  ensureEntry(data, cardId, month).charges += amount;
}

export function setCharges(data, cardId, month, total) {
  ensureEntry(data, cardId, month).charges = total;
}

export function addPayment(data, cardId, month, { date, amount, note = '' }) {
  if (monthOf(date) !== month) throw new Error(`繳款日期必須在 ${monthLabel(month)} 內`);
  const id = takeId(data);
  ensureEntry(data, cardId, month).payments.push({ id, date, amount, note });
  return id;
}

export function deletePayment(data, cardId, month, paymentId) {
  const e = ensureEntry(data, cardId, month);
  e.payments = e.payments.filter((p) => p.id !== paymentId);
}

/** 把這個月的剩餘欠款直接改成 target（調整上月結轉，讓公式仍然成立）。 */
export function setRemaining(data, card, month, target) {
  const s = monthSummary(data, card, month);
  if (!s) throw new Error('這張卡在這個月還沒開始使用');
  ensureEntry(data, card.id, month).opening = target - s.charges + s.paid;
}

// ---------------------------------------------------------------- 舊版資料轉換
/**
 * 把舊版（v1，有帳單週期、分期等）資料轉成簡單版。
 * 每張卡：剩餘欠款 = 舊版「總欠款」；本月已繳 = 本月的繳款紀錄；本月新增 = 本月的消費紀錄合計。
 */
export function migrateFromV1(v1, today) {
  const month = monthOf(today);
  const out = emptyLedger();
  out.lastBackupAt = v1.lastBackupAt ?? null;
  out.migratedAt = today;
  let maxId = 0;
  for (const card of v1.cards) {
    const inMonth = (r) => r.cardId === card.id && monthOf(r.date) === month && r.date <= today;
    const charges = v1.transactions.filter(inMonth).reduce((a, t) => a + t.amount, 0);
    const payments = v1.payments
      .filter(inMonth)
      .map((p) => ({ id: p.id, date: p.date, amount: p.amount, note: p.note || '' }));
    const debt = snapshotFor(v1, card, today).totalDebt;
    out.cards.push({
      id: card.id,
      name: card.name,
      statementDay: card.statementDay,
      dueDay: card.dueDay,
      startMonth: month,
    });
    out.months[month] ??= {};
    out.months[month][card.id] = { opening: debt - charges + sum(payments), charges, payments };
    maxId = Math.max(maxId, card.id, ...payments.map((p) => p.id));
  }
  out.nextId = Math.max(v1.nextId ?? 1, maxId + 1);
  return out;
}
