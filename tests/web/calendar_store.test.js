import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { buildIcs, escapeText, firstOccurrence, foldLine, googleCalendarUrl, monthlyRule } from '../../web/calendar.js';
import { addCard, addCharge, addPayment } from '../../web/ledger.js';
import { emptyData, parseBackup, serializeBackup } from '../../web/store.js';

const card = {
  id: 1,
  name: '國泰CUBE',
  last4: '1234',
  statementDay: 25,
  dueDay: 9,
  creditLimit: 0,
  minRate: 10,
  minFloor: 100000,
};

describe('行事曆', () => {
  test('每月重複規則：小月自動改在月底', () => {
    assert.equal(monthlyRule(9), 'FREQ=MONTHLY;BYMONTHDAY=9');
    assert.equal(monthlyRule(28), 'FREQ=MONTHLY;BYMONTHDAY=28');
    assert.equal(monthlyRule(30), 'FREQ=MONTHLY;BYMONTHDAY=28,29,30;BYSETPOS=-1');
    assert.equal(monthlyRule(31), 'FREQ=MONTHLY;BYMONTHDAY=28,29,30,31;BYSETPOS=-1');
  });

  test('第一次出現的日期', () => {
    assert.equal(firstOccurrence(9, '2026-11-02'), '2026-11-09');
    assert.equal(firstOccurrence(1, '2026-11-02'), '2026-12-01');
    assert.equal(firstOccurrence(2, '2026-11-02'), '2026-11-02');
    assert.equal(firstOccurrence(31, '2027-02-10'), '2027-02-28');
  });

  test('文字跳脫與折行', () => {
    assert.equal(escapeText('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
    const long = `SUMMARY:${'信用卡'.repeat(30)}`;
    const folded = foldLine(long);
    const encoder = new TextEncoder();
    for (const line of folded.split('\r\n')) {
      assert.ok(encoder.encode(line).length <= 75, line);
    }
    assert.equal(folded.split('\r\n').map((l, i) => (i ? l.slice(1) : l)).join(''), long);
  });

  test('產生 .ics', () => {
    const ics = buildIcs([card], {
      today: '2026-11-02',
      includeClosing: true,
      alarmDaysBefore: 3,
      now: new Date('2026-11-02T00:00:00Z'),
    });
    assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
    assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
    assert.equal(ics.match(/BEGIN:VEVENT/g).length, 2);
    assert.match(ics, /DTSTART;VALUE=DATE:20261109\r\n/);
    assert.match(ics, /DTEND;VALUE=DATE:20261110\r\n/);
    assert.match(ics, /RRULE:FREQ=MONTHLY;BYMONTHDAY=9\r\n/);
    assert.match(ics, /DTSTART;VALUE=DATE:20261125\r\n/);
    assert.match(ics, /TRIGGER:-P2DT15H\r\n/);
    assert.match(ics, /TRIGGER:PT9H\r\n/);
    assert.equal(ics.match(/BEGIN:VALARM/g).length, 2); // 結帳日事件沒有提醒
    assert.match(ics, /DTSTAMP:20261102T000000Z\r\n/);
  });

  test('提前一天提醒', () => {
    const ics = buildIcs([card], { today: '2026-11-02', alarmDaysBefore: 1 });
    assert.match(ics, /TRIGGER:-PT15H\r\n/);
  });

  test('Google 日曆連結', () => {
    const url = new URL(googleCalendarUrl(card, '2026-11-02'));
    assert.equal(url.hostname, 'calendar.google.com');
    assert.equal(url.searchParams.get('dates'), '20261109/20261110');
    assert.equal(url.searchParams.get('recur'), 'RRULE:FREQ=MONTHLY;BYMONTHDAY=9');
    assert.match(url.searchParams.get('text'), /國泰CUBE/);
  });
});

describe('備份', () => {
  const sample = () => {
    const data = emptyData();
    const id = addCard(data, { name: '國泰CUBE', statementDay: 25, dueDay: 9, startMonth: '2026-11', initialDebt: 500000 });
    addCharge(data, id, '2026-12', 265500);
    addPayment(data, id, '2026-12', { date: '2026-12-03', amount: 100000, note: '自動扣繳' });
    return data;
  };

  test('匯出後可完整匯入', () => {
    const data = sample();
    const restored = parseBackup(serializeBackup(data), '2026-12-07');
    assert.deepEqual(restored.cards, data.cards);
    assert.deepEqual(restored.months, JSON.parse(JSON.stringify(data.months)));
    assert.equal(restored.nextId, data.nextId);
  });

  test('nextId 不會與既有 ID 衝突', () => {
    const data = sample();
    data.nextId = 1;
    assert.equal(parseBackup(JSON.stringify(data), '2026-12-07').nextId, 3);
  });

  test('舊版備份檔會自動轉成新版', () => {
    const v1 = {
      version: 1,
      nextId: 3,
      cards: [{ id: 1, name: '富邦J', statementDay: 5, dueDay: 20, creditLimit: 0, minRate: 10, minFloor: 100000 }],
      transactions: [{ id: 2, cardId: 1, date: '2026-12-06', amount: 80000 }],
      payments: [],
      installments: [],
      overrides: [],
    };
    const out = parseBackup(JSON.stringify(v1), '2026-12-07');
    assert.equal(out.version, 2);
    assert.equal(out.cards[0].name, '富邦J');
    assert.deepEqual(out.months['2026-12'][1], { opening: 0, charges: 80000, payments: [] });
  });

  test('拒絕無效的備份檔', () => {
    const t = '2026-12-07';
    assert.throws(() => parseBackup('不是 JSON', t), /不是有效的 JSON/);
    assert.throws(() => parseBackup('{"version": 99}', t), /不支援的資料版本/);

    const badCard = sample();
    badCard.months['2026-12'][42] = { opening: null, charges: 1, payments: [] };
    assert.throws(() => parseBackup(JSON.stringify(badCard), t), /不存在的卡片/);

    const badDate = sample();
    badDate.months['2026-12'][1].payments[0].date = '2026-11-30';
    assert.throws(() => parseBackup(JSON.stringify(badDate), t), /不在 2026-12/);

    const badAmount = sample();
    badAmount.months['2026-12'][1].charges = 12.5;
    assert.throws(() => parseBackup(JSON.stringify(badAmount), t), /不是有效的數值/);

    const badDay = sample();
    badDay.cards[0].dueDay = 32;
    assert.throws(() => parseBackup(JSON.stringify(badDay), t), /繳款截止日/);

    const dupName = sample();
    dupName.cards.push({ ...dupName.cards[0], id: 99 });
    assert.throws(() => parseBackup(JSON.stringify(dupName), t), /名稱重複/);
  });
});
