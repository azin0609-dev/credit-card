// 簡單版帳本：每張卡每個月的結帳日、繳款截止日、已繳款項、剩餘欠款、新增卡款。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import * as L from '../../web/ledger.js';

const D = 100;
const TODAY = '2026-12-07';

function setup() {
  const data = L.emptyLedger();
  const id = L.addCard(data, { name: '國泰', statementDay: 25, dueDay: 9, startMonth: '2026-11', initialDebt: 10_000 * D });
  return { data, card: data.cards.find((c) => c.id === id) };
}

describe('月份', () => {
  test('月份工具', () => {
    assert.equal(L.monthOf('2026-12-07'), '2026-12');
    assert.equal(L.addMonth('2026-12', 1), '2027-01');
    assert.equal(L.addMonth('2026-01', -1), '2025-12');
    assert.equal(L.monthLabel('2026-03'), '2026 年 3 月');
    assert.equal(L.firstDay('2026-02'), '2026-02-01');
    assert.equal(L.lastDay('2026-02'), '2026-02-28');
    assert.equal(L.lastDay('2028-02'), '2028-02-29');
    assert.ok(L.isValidMonth('2026-12'));
    assert.ok(!L.isValidMonth('2026-13'));
    assert.ok(!L.isValidMonth('2026-1'));
  });

  test('這個月的結帳日與繳款截止日', () => {
    const card = { statementDay: 25, dueDay: 9 };
    assert.deepEqual(L.monthDates(card, '2026-12', TODAY), {
      closing: '2026-12-25',
      due: '2026-12-09',
      closingIn: 18,
      dueIn: 2,
    });
    // 31 號遇到小月以月底計算
    const d = L.monthDates({ statementDay: 31, dueDay: 30 }, '2027-02', '2027-02-01');
    assert.equal(d.closing, '2027-02-28');
    assert.equal(d.due, '2027-02-28');
  });
});

describe('剩餘欠款', () => {
  test('新卡：目前欠款當作第一個月的起始', () => {
    const { data, card } = setup();
    const s = L.monthSummary(data, card, '2026-11');
    assert.deepEqual(
      { carried: s.carried, charges: s.charges, paid: s.paid, remaining: s.remaining, isStart: s.isStart, adjusted: s.adjusted },
      { carried: 10_000 * D, charges: 0, paid: 0, remaining: 10_000 * D, isStart: true, adjusted: false },
    );
    assert.equal(L.monthSummary(data, card, '2026-10'), null, '開始使用前的月份沒有資料');
  });

  test('剩餘欠款 = 上月結轉 + 新增 − 已繳，並逐月結轉', () => {
    const { data, card } = setup();
    L.addCharge(data, card.id, '2026-11', 3000 * D);
    L.addCharge(data, card.id, '2026-11', 500 * D);
    L.addPayment(data, card.id, '2026-11', { date: '2026-11-09', amount: 10_000 * D, note: '自動扣繳' });
    const nov = L.monthSummary(data, card, '2026-11');
    assert.equal(nov.charges, 3500 * D);
    assert.equal(nov.paid, 10_000 * D);
    assert.equal(nov.remaining, 3500 * D);

    L.addCharge(data, card.id, '2026-12', 1200 * D);
    L.addPayment(data, card.id, '2026-12', { date: '2026-12-05', amount: 2000 * D });
    L.addPayment(data, card.id, '2026-12', { date: '2026-12-01', amount: 1500 * D });
    const dec = L.monthSummary(data, card, '2026-12');
    assert.equal(dec.carried, 3500 * D);
    assert.equal(dec.remaining, 1200 * D);
    assert.deepEqual(
      dec.payments.map((p) => p.date),
      ['2026-12-01', '2026-12-05'],
      '繳款依日期排序',
    );
    assert.ok(!dec.adjusted);

    // 沒有任何紀錄的月份照樣結轉
    assert.equal(L.monthSummary(data, card, '2027-03').remaining, 1200 * D);
  });

  test('直接修改剩餘欠款，之後的月份從新數字接著算', () => {
    const { data, card } = setup();
    L.addCharge(data, card.id, '2026-12', 2000 * D);
    L.addPayment(data, card.id, '2026-12', { date: '2026-12-03', amount: 1000 * D });
    L.setRemaining(data, card, '2026-12', 8888 * D);
    const dec = L.monthSummary(data, card, '2026-12');
    assert.equal(dec.remaining, 8888 * D);
    assert.equal(dec.charges, 2000 * D, '新增卡款不變');
    assert.equal(dec.paid, 1000 * D, '已繳不變');
    assert.ok(dec.adjusted);
    assert.equal(L.monthSummary(data, card, '2027-01').carried, 8888 * D);
  });

  test('修改新增卡款總額、刪除繳款', () => {
    const { data, card } = setup();
    L.addCharge(data, card.id, '2026-12', 999 * D);
    L.setCharges(data, card.id, '2026-12', 300 * D);
    const pid = L.addPayment(data, card.id, '2026-12', { date: '2026-12-02', amount: 100 * D });
    L.deletePayment(data, card.id, '2026-12', pid);
    const dec = L.monthSummary(data, card, '2026-12');
    assert.equal(dec.charges, 300 * D);
    assert.equal(dec.paid, 0);
    assert.equal(dec.remaining, 10_300 * D);
  });

  test('繳款日期必須在那個月', () => {
    const { data, card } = setup();
    assert.throws(
      () => L.addPayment(data, card.id, '2026-12', { date: '2026-11-30', amount: 100 }),
      /2026 年 12 月/,
    );
  });

  test('刪除卡片連同所有月份的紀錄', () => {
    const { data, card } = setup();
    const other = L.addCard(data, { name: '玉山', statementDay: 5, dueDay: 20, startMonth: '2026-12' });
    L.addCharge(data, card.id, '2026-12', 100);
    L.addCharge(data, other, '2026-12', 200);
    L.deleteCard(data, card.id);
    assert.deepEqual(data.cards.map((c) => c.id), [other]);
    assert.equal(data.months['2026-11'], undefined);
    assert.deepEqual(Object.keys(data.months['2026-12']), [String(other)]);
    assert.equal(L.earliestMonth(data, '2026-12'), '2026-12');
  });
});

describe('舊版資料轉換', () => {
  const v1 = () => ({
    version: 1,
    nextId: 9,
    lastBackupAt: '2026-11-20T00:00:00.000Z',
    cards: [
      { id: 1, name: '國泰CUBE', last4: '1234', statementDay: 25, dueDay: 9, creditLimit: 0, minRate: 10, minFloor: 100000 },
      { id: 2, name: '富邦J', statementDay: 5, dueDay: 20, creditLimit: 0, minRate: 10, minFloor: 100000 },
    ],
    transactions: [
      { id: 3, cardId: 1, date: '2026-11-20', amount: 4000 * D },
      { id: 4, cardId: 1, date: '2026-12-02', amount: 1500 * D },
      { id: 5, cardId: 2, date: '2026-12-06', amount: 800 * D },
      { id: 6, cardId: 1, date: '2026-12-20', amount: 999 * D }, // 未來日期，不計入
    ],
    payments: [{ id: 7, cardId: 1, date: '2026-12-01', amount: 3000 * D, note: '網銀' }],
    installments: [{ id: 8, cardId: 2, startDate: '2026-11-10', totalAmount: 1200 * D, periods: 3 }],
    overrides: [],
  });

  test('剩餘欠款等於舊版總欠款，本月繳款與消費帶入', () => {
    const out = L.migrateFromV1(v1(), TODAY);
    assert.equal(out.version, 2);
    assert.equal(out.migratedAt, TODAY);
    assert.equal(out.lastBackupAt, '2026-11-20T00:00:00.000Z');
    assert.deepEqual(
      out.cards.map((c) => [c.id, c.name, c.statementDay, c.dueDay, c.startMonth]),
      [
        [1, '國泰CUBE', 25, 9, '2026-12'],
        [2, '富邦J', 5, 20, '2026-12'],
      ],
    );
    const cube = L.monthSummary(out, out.cards[0], '2026-12');
    // 舊版總欠款：4000 + 1500 − 3000 = 2500
    assert.equal(cube.remaining, 2500 * D);
    assert.equal(cube.charges, 1500 * D);
    assert.equal(cube.paid, 3000 * D);
    assert.ok(cube.isStart && !cube.adjusted, '轉換後的起始欠款不算手動校正');
    assert.deepEqual(cube.payments, [{ id: 7, date: '2026-12-01', amount: 3000 * D, note: '網銀' }]);

    const fubon = L.monthSummary(out, out.cards[1], '2026-12');
    // 800 + 分期 1200（已入帳 11/10、12/10 未到，但都算在總欠款）
    assert.equal(fubon.remaining, 2000 * D);
    assert.equal(fubon.charges, 800 * D);
    assert.ok(out.nextId >= 9);
  });
});
