// 資料儲存：全部存在這支手機瀏覽器的 localStorage，不會上傳到任何伺服器。
// 新版（簡單版）存在 credit-card-data-v2；舊版資料（credit-card-data-v1）第一次開啟時自動轉換，
// 舊資料本身原封不動保留，可在「設定」下載。

import { isValidDate } from './billing.js';
import { LEDGER_VERSION, emptyLedger, isValidMonth, migrateFromV1, monthOf } from './ledger.js';

export const STORAGE_KEY = 'credit-card-data-v2';
export const LEGACY_KEY = 'credit-card-data-v1';

export const emptyData = emptyLedger;

// ---------------------------------------------------------------- 驗證工具
class InvalidData extends Error {}

const fail = (msg) => {
  throw new InvalidData(msg);
};
const str = (v, field) => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') fail(`${field} 必須是文字`);
  return v.slice(0, 200);
};
const int = (v, field, { min = -Infinity, max = Infinity } = {}) => {
  if (!Number.isSafeInteger(v) || v < min || v > max) fail(`${field} 不是有效的數值：${v}`);
  return v;
};
const day = (v, field) => int(v, field, { min: 1, max: 31 });
const dateField = (v, field) => {
  if (!isValidDate(v)) fail(`${field} 不是有效的日期：${v}`);
  return v;
};
const arr = (v, field) => {
  if (!Array.isArray(v)) fail(`缺少 ${field} 資料`);
  return v;
};

// ---------------------------------------------------------------- 新版（v2）
function normalizeV2(raw) {
  if (!raw || typeof raw !== 'object') fail('檔案內容不是有效的備份資料');
  if (raw.version !== LEDGER_VERSION) fail(`不支援的資料版本：${raw.version}`);
  const names = new Set();
  const cards = arr(raw.cards, 'cards').map((c) => {
    const name = str(c.name, '卡片名稱').trim();
    if (!name) fail('卡片名稱不可為空白');
    if (names.has(name)) fail(`卡片名稱重複：${name}`);
    names.add(name);
    if (!isValidMonth(c.startMonth)) fail(`卡片開始月份無效：${c.startMonth}`);
    return {
      id: int(c.id, '卡片 ID', { min: 1 }),
      name,
      statementDay: day(c.statementDay, '結帳日'),
      dueDay: day(c.dueDay, '繳款截止日'),
      startMonth: c.startMonth,
    };
  });
  const cardIds = new Set(cards.map((c) => c.id));
  if (cardIds.size !== cards.length) fail('卡片 ID 重複');

  if (!raw.months || typeof raw.months !== 'object' || Array.isArray(raw.months)) fail('缺少 months 資料');
  const ids = [...cardIds];
  const months = {};
  for (const [month, byCard] of Object.entries(raw.months)) {
    if (!isValidMonth(month)) fail(`月份無效：${month}`);
    if (!byCard || typeof byCard !== 'object') fail(`${month} 的資料格式錯誤`);
    for (const [key, e] of Object.entries(byCard)) {
      const cardId = Number(key);
      if (!cardIds.has(cardId)) fail(`紀錄指向不存在的卡片：${key}`);
      if (!e || typeof e !== 'object') fail(`${month} 的資料格式錯誤`);
      const payments = arr(e.payments ?? [], 'payments').map((p) => {
        const date = dateField(p.date, '繳款日期');
        if (monthOf(date) !== month) fail(`繳款日期 ${date} 不在 ${month}`);
        const id = int(p.id, '繳款 ID', { min: 1 });
        ids.push(id);
        return { id, date, amount: int(p.amount, '繳款金額', { min: 1 }), note: str(p.note, '備註') };
      });
      months[month] ??= {};
      months[month][cardId] = {
        opening: e.opening === null || e.opening === undefined ? null : int(e.opening, '剩餘欠款'),
        charges: int(e.charges ?? 0, '新增卡款'),
        payments,
      };
    }
  }
  if (new Set(ids).size !== ids.length) fail('紀錄 ID 重複');
  return {
    version: LEDGER_VERSION,
    nextId: Math.max(int(raw.nextId ?? 1, 'nextId', { min: 1 }), ...ids.map((id) => id + 1), 1),
    cards,
    months,
    lastBackupAt: typeof raw.lastBackupAt === 'string' ? raw.lastBackupAt : null,
    migratedAt: typeof raw.migratedAt === 'string' ? raw.migratedAt : null,
  };
}

// ---------------------------------------------------------------- 舊版（v1）驗證，只用於轉換
function normalizeV1(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== 1) fail('不是舊版資料');
  const cards = arr(raw.cards, 'cards').map((c) => {
    const name = str(c.name, '卡片名稱').trim();
    if (!name) fail('卡片名稱不可為空白');
    const minRate = Number(c.minRate ?? 10);
    return {
      id: int(c.id, '卡片 ID', { min: 1 }),
      name,
      bank: str(c.bank, '銀行'),
      last4: str(c.last4, '末四碼'),
      creditLimit: int(c.creditLimit ?? 0, '信用額度', { min: 0 }),
      statementDay: day(c.statementDay, '結帳日'),
      dueDay: day(c.dueDay, '繳款截止日'),
      minRate: Number.isFinite(minRate) ? minRate : 10,
      minFloor: int(c.minFloor ?? 100000, '最低應繳下限', { min: 0 }),
      note: str(c.note, '備註'),
    };
  });
  const cardIds = new Set(cards.map((c) => c.id));
  const cardId = (v) => {
    if (!cardIds.has(v)) fail(`紀錄指向不存在的卡片：${v}`);
    return v;
  };
  return {
    version: 1,
    nextId: Number.isSafeInteger(raw.nextId) ? raw.nextId : 1,
    cards,
    transactions: arr(raw.transactions, 'transactions').map((t) => ({
      id: int(t.id, '消費 ID', { min: 1 }),
      cardId: cardId(t.cardId),
      date: dateField(t.date, '消費日期'),
      amount: int(t.amount, '消費金額'),
      description: str(t.description, '說明'),
      category: str(t.category, '類別'),
    })),
    payments: arr(raw.payments, 'payments').map((p) => ({
      id: int(p.id, '繳款 ID', { min: 1 }),
      cardId: cardId(p.cardId),
      date: dateField(p.date, '繳款日期'),
      amount: int(p.amount, '繳款金額', { min: 1 }),
      note: str(p.note, '備註'),
    })),
    installments: arr(raw.installments ?? [], 'installments').map((i) => ({
      id: int(i.id, '分期 ID', { min: 1 }),
      cardId: cardId(i.cardId),
      startDate: dateField(i.startDate, '分期首期日期'),
      totalAmount: int(i.totalAmount, '分期總額', { min: 1 }),
      periods: int(i.periods, '分期期數', { min: 1, max: 360 }),
      description: str(i.description, '說明'),
    })),
    overrides: arr(raw.overrides ?? [], 'overrides').map((o) => ({
      cardId: cardId(o.cardId),
      closingDate: dateField(o.closingDate, '結帳日'),
      balance: o.balance === null || o.balance === undefined ? null : int(o.balance, '應繳總額'),
      minPayment: o.minPayment === null || o.minPayment === undefined ? null : int(o.minPayment, '最低應繳', { min: 0 }),
    })),
    lastBackupAt: typeof raw.lastBackupAt === 'string' ? raw.lastBackupAt : null,
  };
}

// ---------------------------------------------------------------- 備份
/** 解析匯入的備份檔；舊版備份會自動轉成新版。格式錯誤時丟出含中文說明的 Error。 */
export function parseBackup(text, today) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('檔案不是有效的 JSON 備份檔');
  }
  try {
    if (raw && raw.version === 1) return migrateFromV1(normalizeV1(raw), today);
    return normalizeV2(raw);
  } catch (err) {
    if (err instanceof InvalidData) throw new Error(`備份檔內容有誤：${err.message}`);
    throw err;
  }
}

export function serializeBackup(data) {
  return JSON.stringify({ ...data, exportedAt: new Date().toISOString() }, null, 2);
}

// ---------------------------------------------------------------- 讀寫
export function storageAvailable() {
  try {
    const probe = '__ccm_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return true;
  } catch {
    return false;
  }
}

/** 舊版原始資料（若有）。 */
export function legacyRaw() {
  try {
    return localStorage.getItem(LEGACY_KEY);
  } catch {
    return null;
  }
}

/**
 * 讀取資料。回傳 { data, error, corrupted, corruptedKey, migrated }。
 * 資料損毀時保留原始內容不覆寫；沒有新版資料但有舊版資料時自動轉換（舊版保留不動）。
 */
export function load(today) {
  let raw;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    return { data: emptyData(), error: '無法讀取瀏覽器儲存空間（可能是無痕模式）。' };
  }
  if (raw) {
    try {
      return { data: normalizeV2(JSON.parse(raw)), error: null };
    } catch (err) {
      return { data: emptyData(), error: `資料讀取失敗：${err.message}`, corrupted: raw, corruptedKey: STORAGE_KEY };
    }
  }
  const legacy = legacyRaw();
  if (!legacy) return { data: emptyData(), error: null };
  try {
    const v1 = normalizeV1(JSON.parse(legacy));
    if (!v1.cards.length) return { data: emptyData(), error: null };
    const data = migrateFromV1(v1, today);
    save(data);
    return { data, error: null, migrated: true };
  } catch (err) {
    return {
      data: emptyData(),
      error: `舊版資料轉換失敗：${err.message}`,
      corrupted: legacy,
      corruptedKey: LEGACY_KEY,
    };
  }
}

export function save(data) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}
