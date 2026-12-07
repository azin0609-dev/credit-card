// 信用卡管理 App（簡單版）：每張卡每個月只看五件事——
// 結帳日、繳款截止日、當月已繳款項、剩餘欠款、當月新增卡款。
// 資料只存在這支手機（localStorage）。

import {
  amountToInput,
  daysBetween,
  formatAmount as money,
  isValidDate,
  parseAmount,
  parts,
  todayString,
} from './billing.js';
import { buildIcs, googleCalendarUrl } from './calendar.js';
import { cardColorName, cardStyle, dinoSvg, footprintSvg } from './dino.js';
import * as ledger from './ledger.js';
import * as store from './store.js';

const APP_VERSION = '2.0.0';
const BACKUP_REMIND_DAYS = 30;
const DUE_SOON_DAYS = 5;
const UI_PREFS_KEY = 'credit-card-ui-v1';
const DRAFTS_KEY = 'credit-card-drafts-v2';
const DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const appEl = document.getElementById('app');
const navEl = document.getElementById('nav');
const toastEl = document.getElementById('toast');

const canStore = store.storageAvailable();
const loaded = store.load(todayString());
let data = loaded.data;
const loadError = loaded.error;
const corruptedRaw = loaded.corrupted ?? null;
const corruptedKey = loaded.corruptedKey ?? null;

// ---------------------------------------------------------------- 小工具
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const today = () => todayString();
const thisMonth = () => ledger.monthOf(today());
const cardById = (id) => data.cards.find((c) => c.id === id);
const WEEKDAYS = '日一二三四五六';

function shortDate(s) {
  const [, m, d] = parts(s);
  return `${m}/${d}`;
}

function readPrefs() {
  try {
    return JSON.parse(localStorage.getItem(UI_PREFS_KEY) || '{}');
  } catch {
    return {};
  }
}

function writePrefs(patch) {
  try {
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify({ ...readPrefs(), ...patch }));
  } catch {
    /* 無法儲存偏好設定不影響使用 */
  }
}

const isStandalone = () =>
  window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isIOS = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

let toastTimer;
function toast(message, tone = 'ok') {
  toastEl.textContent = message;
  toastEl.className = `toast ${tone}`;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, tone === 'error' ? 5000 : 3000);
}

function downloadFile(name, type, text) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ---------------------------------------------------------------- 表單草稿
// 填到一半跳去別的頁面、切到別的 App 或關掉重開，內容都會保留；儲存成功或按「取消」才清除。
let submittingDraftKey = null;
let openForm = null; // 目前展開的卡片內小表單，例如 'pay:3:2026-12'
let focusAfterRender = null;

function readDrafts() {
  try {
    return JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}');
  } catch {
    return {};
  }
}

function writeDrafts(drafts) {
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
  } catch {
    /* 無法儲存草稿不影響使用 */
  }
}

function hasDraft(key) {
  const d = readDrafts()[key];
  return Boolean(d && Date.now() - (d.savedAt || 0) <= DRAFT_TTL_MS);
}

function formValues(form) {
  const values = {};
  for (const el of form.elements) {
    if (!el.name || el.type === 'submit' || el.type === 'button') continue;
    values[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  }
  return values;
}

function saveDraft(form) {
  const key = form.dataset.draft;
  if (!key) return;
  const drafts = readDrafts();
  drafts[key] = { savedAt: Date.now(), values: formValues(form) };
  writeDrafts(drafts);
}

function clearDraft(key) {
  const drafts = readDrafts();
  if (key in drafts) {
    delete drafts[key];
    writeDrafts(drafts);
  }
}

function restoreDraft(form) {
  const key = form.dataset.draft;
  const draft = readDrafts()[key];
  if (!draft?.values) return;
  if (Date.now() - (draft.savedAt || 0) > DRAFT_TTL_MS) {
    clearDraft(key);
    return;
  }
  const initial = formValues(form);
  const differs = Object.entries(draft.values).some(([k, v]) => k in initial && initial[k] !== v);
  if (!differs) return;
  for (const el of form.elements) {
    if (!el.name || !(el.name in draft.values)) continue;
    const v = draft.values[el.name];
    if (el.type === 'checkbox') el.checked = Boolean(v);
    else if (el.tagName === 'SELECT') {
      if ([...el.options].some((o) => o.value === v)) el.value = v;
    } else el.value = v;
  }
  form.insertAdjacentHTML('afterbegin', `<div class="draft-note" role="status">已恢復你上次還沒儲存的內容</div>`);
}

// ---------------------------------------------------------------- 儲存
let persistenceRequested = false;
function persist() {
  if (corruptedRaw) throw new Error('資料讀取失敗，為了不覆蓋原始資料，目前無法儲存。');
  if (!canStore) return; // 無痕模式：只存在記憶體
  store.save(data);
  if (!persistenceRequested && navigator.storage?.persist) {
    persistenceRequested = true;
    navigator.storage.persist().catch(() => {});
  }
}

/** 修改資料並儲存；失敗時還原。 */
function commit(mutate, message, nextHash) {
  const before = JSON.stringify(data);
  try {
    mutate(data);
    persist();
  } catch (err) {
    data = JSON.parse(before);
    toast(err.message, 'error');
    return false;
  }
  if (submittingDraftKey) {
    clearDraft(submittingDraftKey);
    if (openForm === submittingDraftKey) openForm = null;
  }
  if (message) toast(message);
  if (nextHash && location.hash !== nextHash) location.hash = nextHash;
  else render();
  return true;
}

// ---------------------------------------------------------------- 共用畫面元件
function header(title, { back = null, sub = '' } = {}) {
  return `
    <header class="page-head">
      ${
        back
          ? `<a class="back" href="${back}" aria-label="返回"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></a>`
          : ''
      }
      <div>
        <h1>${esc(title)}</h1>
        ${sub ? `<p class="sub">${sub}</p>` : ''}
      </div>
    </header>`;
}

function kv(rows) {
  return `<dl class="kv">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
}

function banners() {
  if (!canStore) {
    return `<div class="banner danger">無法使用瀏覽器儲存空間（可能是無痕模式），關閉頁面後資料會消失。請改用一般模式開啟。</div>`;
  }
  if (loadError && !corruptedRaw) return `<div class="banner danger">${esc(loadError)}</div>`;
  return '';
}

function installHint() {
  if (isStandalone() || readPrefs().hideInstallHint) return '';
  const how = isIOS()
    ? '用 Safari 開啟本頁，點網址列的「≡」或「⋯」→「分享」→「加入主畫面」（舊版 iOS 直接點下方「分享」按鈕）。'
    : '點瀏覽器選單（⋮）→「安裝應用程式」或「加到主畫面」。';
  return `<div class="banner info">
    <div><strong>建議加到手機主畫面</strong><br>${how}加到主畫面後開啟更快，資料也較不會被瀏覽器清除。</div>
    <button class="link" data-action="hide-install-hint">知道了</button>
  </div>`;
}

function backupHint() {
  if (!data.cards.length) return '';
  const last = data.lastBackupAt;
  const days = last ? daysBetween(last.slice(0, 10), today()) : null;
  if (days !== null && days < BACKUP_REMIND_DAYS) return '';
  return `<a class="banner warn" href="#/settings">
    <div><strong>${days === null ? '還沒有備份過資料' : `已經 ${days} 天沒有備份`}</strong><br>
    資料只存在這支手機，換手機或清除瀏覽器資料就會不見。點這裡匯出備份檔。</div></a>`;
}

function migrationNotice() {
  if (!data.migratedAt || readPrefs().migrationNoticeSeen) return '';
  return `<div class="banner ok">
    <div><strong>已經換成簡單版了！</strong><br>
    每張卡的「剩餘欠款」帶入了舊版的總欠款，這個月的繳款和消費也都在。請對一下金額，不對就按「修改剩餘欠款」直接改。舊版的完整紀錄還留著，可以到「設定」下載。</div>
    <button class="link" data-action="hide-migration-notice">知道了</button>
  </div>`;
}

// ---------------------------------------------------------------- 本月
function helperMessage(rows, month, t) {
  if (month !== ledger.monthOf(t)) {
    return {
      tone: 'info',
      color: 'sky',
      mood: 'calm',
      title: `這是 ${ledger.monthLabel(month)} 的紀錄`,
      sub: '可以補記或修改；剩餘欠款會一路結轉到之後的月份。',
    };
  }
  const dueSoon = rows
    .filter((r) => r.s.remaining > 0 && r.d.dueIn >= 0 && r.d.dueIn <= DUE_SOON_DAYS)
    .sort((a, b) => a.d.dueIn - b.d.dueIn);
  if (dueSoon.length) {
    const r = dueSoon[0];
    const name = esc(r.card.name);
    const more = dueSoon.length > 1 ? `，另有 ${dueSoon.length - 1} 張也快到了` : '';
    return {
      tone: 'warn',
      color: 'butter',
      mood: 'worried',
      title: r.d.dueIn === 0 ? `${name} 今天繳款截止！` : `${name} 還有 ${r.d.dueIn} 天繳款截止`,
      sub: `剩餘欠款 ${money(r.s.remaining)}${more}`,
    };
  }
  const owed = rows.reduce((a, r) => a + Math.max(r.s.remaining, 0), 0);
  if (owed > 0) {
    const paid = rows.reduce((a, r) => a + r.s.paid, 0);
    return {
      tone: 'info',
      color: 'mint',
      mood: 'calm',
      title: paid ? `這個月已經繳了 ${money(paid)}` : '這個月還沒有繳款紀錄',
      sub: `剩餘欠款共 ${money(owed)}`,
    };
  }
  return { tone: 'ok', color: 'mint', mood: 'happy', title: '目前沒有欠款', sub: '好棒！刷卡後記得來加一筆。' };
}

function moneyInput(name, value = '', extra = '') {
  return `<input name="${name}" inputmode="decimal" autocomplete="off" placeholder="0" value="${esc(value)}" ${extra}>`;
}

function formActions(key, submitLabel) {
  return `<div class="form-actions">
      <button type="button" class="btn" data-action="close-form" data-key="${esc(key)}">取消</button>
      <button type="submit" class="btn primary">${submitLabel}</button>
    </div>`;
}

/** 卡片內展開的小表單；沒有展開（也沒有草稿）時回傳 null。 */
function inlineForm(kind, card, month, s, t) {
  const key = `${kind}:${card.id}:${month}`;
  if (openForm !== key && !hasDraft(key)) return null;
  const attrs = `class="inline-form" data-form="${kind}" data-draft="${key}" data-card="${card.id}" data-month="${month}" novalidate`;
  if (kind === 'pay') {
    const first = ledger.firstDay(month);
    const last = ledger.lastDay(month);
    const def = t >= first && t <= last ? t : t > last ? last : first;
    return `<form ${attrs}>
        <div class="two">
          <label>繳款金額${moneyInput('amount')}</label>
          <label>日期<input name="date" type="date" value="${def}" min="${first}" max="${last}"></label>
        </div>
        <label>備註<input name="note" maxlength="40" placeholder="選填，例如：自動扣繳"></label>
        ${formActions(key, '儲存')}
      </form>`;
  }
  if (kind === 'charge') {
    return `<form ${attrs}>
        <label>這次刷了多少？${moneyInput('amount')}</label>
        <p class="hint">會加到這個月的新增卡款裡。退款可以輸入負數，例如 -300。</p>
        ${formActions(key, '加上')}
      </form>`;
  }
  if (kind === 'chargeset') {
    return `<form ${attrs}>
        <label>這個月新增卡款總額${moneyInput('amount', amountToInput(s.charges))}</label>
        ${formActions(key, '儲存')}
      </form>`;
  }
  return `<form ${attrs}>
      <label>剩餘欠款${moneyInput('amount', amountToInput(s.remaining))}</label>
      <p class="hint">照銀行或網銀上的數字填。之後的月份會從這個數字接著算。</p>
      ${formActions(key, '儲存')}
    </form>`;
}

function openButton(kind, card, month, label, cls = 'btn small') {
  return `<button type="button" class="${cls}" data-action="open-form" data-key="${kind}:${card.id}:${month}">${label}</button>`;
}

function cardBlock({ card, s, d }, month, t) {
  const isCurrent = month === ledger.monthOf(t);
  const owes = s.remaining > 0;
  const dueTone =
    isCurrent && owes && d.dueIn >= 0 && d.dueIn <= 3 ? 'danger' : isCurrent && owes && d.dueIn >= 0 && d.dueIn <= DUE_SOON_DAYS ? 'warn' : '';
  const closingWhen = d.closingIn === 0 ? '今天' : d.closingIn > 0 ? `${d.closingIn} 天後` : '已過';
  const dueWhen = d.dueIn === 0 ? '今天截止' : d.dueIn > 0 ? `剩 ${d.dueIn} 天` : '已過';

  const payList = s.payments.length
    ? `<ul class="pay-list">${s.payments
        .map(
          (p) => `<li>
            <span class="pay-date">${shortDate(p.date)}</span>
            <span class="pay-note">${esc(p.note)}</span>
            <span class="num">${money(p.amount)}</span>
            <button type="button" class="icon-btn" data-action="delete-payment" data-card="${card.id}" data-month="${month}" data-id="${p.id}" aria-label="刪除這筆繳款">✕</button>
          </li>`,
        )
        .join('')}</ul>`
    : '<p class="empty">這個月還沒有繳款紀錄</p>';

  const payForm = inlineForm('pay', card, month, s, t);
  const remainForm = inlineForm('remain', card, month, s, t);
  const chargeForm = inlineForm('charge', card, month, s, t) ?? inlineForm('chargeset', card, month, s, t);

  return `<section class="cardbox" id="card-${card.id}" style="${cardStyle(card)}">
      <header class="cardbox-head">
        <span class="avatar">${dinoSvg({ color: cardColorName(card), mood: dueTone ? 'worried' : owes ? 'calm' : 'happy', head: true })}</span>
        <h2>${esc(card.name)}</h2>
        <a class="btn small ghost" href="#/card/edit/${card.id}">編輯</a>
      </header>

      <div class="dates">
        <div class="date-box">
          <small>結帳日</small>
          <strong>${shortDate(d.closing)}</strong>
          <span>每月 ${card.statementDay} 日${isCurrent ? `・${closingWhen}` : ''}</span>
        </div>
        <div class="date-box ${dueTone}">
          <small>繳款截止日</small>
          <strong>${shortDate(d.due)}</strong>
          <span>每月 ${card.dueDay} 日${isCurrent ? `・${dueWhen}` : ''}</span>
        </div>
      </div>

      <div class="item">
        <div class="item-head"><h3>當月已繳款項</h3><strong class="num">${money(s.paid)}</strong></div>
        ${payList}
        ${payForm ?? openButton('pay', card, month, '＋ 記錄繳款', 'btn small primary')}
      </div>

      <div class="item remain">
        <div class="item-head"><h3>剩餘欠款</h3><strong class="num big ${owes ? '' : 'clear'}">${money(s.remaining)}</strong></div>
        <p class="calc">${s.isStart ? '起始欠款' : '上月結轉'} ${money(s.carried)} ＋ 本月新增 ${money(s.charges)} − 本月已繳 ${money(s.paid)}${
          s.adjusted ? '（已手動校正）' : ''
        }</p>
        ${remainForm ?? openButton('remain', card, month, '修改剩餘欠款', 'link small')}
      </div>

      <div class="item">
        <div class="item-head"><h3>當月新增卡款</h3><strong class="num">${money(s.charges)}</strong></div>
        ${
          chargeForm ??
          `<div class="btn-row">${openButton('charge', card, month, '＋ 加一筆', 'btn small')}${openButton(
            'chargeset',
            card,
            month,
            '修改總額',
            'link small',
          )}</div>`
        }
      </div>
    </section>`;
}

function viewMonth(requested) {
  const t = today();
  const current = ledger.monthOf(t);
  if (!data.cards.length) {
    return `${banners()}
      <section class="hero">
        <div class="hero-art">${footprintSvg()}${footprintSvg()}${dinoSvg({ color: 'mint', mood: 'happy', holding: true })}</div>
        <h1>我的信用卡</h1>
        <p>每張卡每個月只看五件事：結帳日、繳款截止日、當月已繳款項、剩餘欠款、當月新增卡款。</p>
        <p class="muted small">資料只存在這支手機，不會上傳到任何地方。家人各自在自己的手機使用，資料互不相通。</p>
        <a class="btn primary block" href="#/card/new">新增第一張卡</a>
        <button class="btn block" data-action="pick-import">從備份檔還原</button>
      </section>
      ${installHint()}`;
  }

  const earliest = ledger.earliestMonth(data, current);
  let month = ledger.isValidMonth(requested) ? requested : current;
  if (month > current) month = current;
  if (month < earliest) month = earliest;

  const rows = data.cards
    .map((card) => ({ card, s: ledger.monthSummary(data, card, month), d: ledger.monthDates(card, month, t) }))
    .filter((r) => r.s);
  const helper = helperMessage(rows, month, t);
  const totalRemaining = rows.reduce((a, r) => a + r.s.remaining, 0);
  const totalPaid = rows.reduce((a, r) => a + r.s.paid, 0);
  const totalCharges = rows.reduce((a, r) => a + r.s.charges, 0);

  const prev = month > earliest ? `#/m/${ledger.addMonth(month, -1)}` : null;
  const next = month < current ? `#/m/${ledger.addMonth(month, 1)}` : null;
  const arrow = (href, label, glyph) =>
    href
      ? `<a class="mbtn" href="${href}" aria-label="${label}">${glyph}</a>`
      : `<span class="mbtn disabled" aria-hidden="true">${glyph}</span>`;

  return `${banners()}
    ${migrationNotice()}
    ${header('我的信用卡', { sub: `今天 ${shortDate(t)}（${WEEKDAYS[new Date().getDay()]}）` })}
    <nav class="month-switch" aria-label="切換月份">
      ${arrow(prev, '上個月', '‹')}
      <strong>${ledger.monthLabel(month)}</strong>
      ${arrow(next, '下個月', '›')}
    </nav>
    ${month !== current ? `<p class="back-today"><a class="link small" href="#/">回到本月</a></p>` : ''}
    <section class="helper">
      <div class="helper-dino">${dinoSvg({ color: helper.color, mood: helper.mood })}</div>
      <div class="bubble ${helper.tone}" role="status"><strong>${helper.title}</strong><span>${helper.sub}</span></div>
    </section>
    <section class="stats">
      <div><small>剩餘欠款合計</small><strong class="num">${money(totalRemaining)}</strong></div>
      <div><small>本月已繳</small><strong class="num">${money(totalPaid)}</strong></div>
      <div><small>本月新增</small><strong class="num">${money(totalCharges)}</strong></div>
    </section>
    ${rows.map((r) => cardBlock(r, month, t)).join('')}
    <a class="btn block" href="#/card/new">＋ 新增卡片</a>
    ${backupHint()}
    ${installHint()}`;
}

// ---------------------------------------------------------------- 新增／編輯卡片
function dayOptions(selected) {
  return Array.from(
    { length: 31 },
    (_, i) => `<option value="${i + 1}" ${selected === i + 1 ? 'selected' : ''}>${i + 1} 日</option>`,
  ).join('');
}

function schedulePreview(statementDay, dueDay) {
  const d = ledger.monthDates({ statementDay, dueDay }, thisMonth(), today());
  return `這個月：${shortDate(d.closing)} 結帳、${shortDate(d.due)} 繳款截止`;
}

function viewCardForm(id = null) {
  const card = id ? cardById(id) : null;
  if (id && !card) return viewNotFound('找不到這張卡片');
  const c = card ?? { name: '', statementDay: 5, dueDay: 20 };
  return `
    ${header(card ? '編輯卡片' : '新增卡片', { back: card ? `#/card-${id}` : '#/' })}
    <form class="form" data-form="card" data-draft="${card ? `card:edit:${id}` : 'card:new'}" ${card ? `data-id="${id}"` : ''} novalidate>
      <label>卡片名稱<input name="name" required maxlength="40" value="${esc(c.name)}" placeholder="例如：國泰 CUBE"></label>
      <div class="two">
        <label>每月結帳日<select name="statementDay" data-preview>${dayOptions(c.statementDay)}</select></label>
        <label>每月繳款截止日<select name="dueDay" data-preview>${dayOptions(c.dueDay)}</select></label>
      </div>
      <p class="hint" id="schedule-preview">${schedulePreview(c.statementDay, c.dueDay)}</p>
      ${
        card
          ? ''
          : `<label>目前剩餘欠款${moneyInput('initialDebt')}</label>
             <p class="hint">選填。照銀行或網銀上「目前還欠多少」填，沒有就留白。</p>`
      }
      <button class="btn primary block" type="submit">${card ? '儲存' : '新增卡片'}</button>
    </form>
    ${
      card
        ? `<button class="btn danger-text block" data-action="delete-card" data-id="${id}">刪除這張卡</button>`
        : ''
    }`;
}

// ---------------------------------------------------------------- 設定
function viewSettings() {
  const t = today();
  const prefs = readPrefs();
  const alarmDays = prefs.alarmDays ?? 3;
  const last = data.lastBackupAt ? new Date(data.lastBackupAt).toLocaleString('zh-TW') : '從未備份';
  const legacy = store.legacyRaw();
  const googleLinks = data.cards
    .map(
      (c) =>
        `<li class="row"><div class="row-main"><span class="row-title">${esc(c.name)}</span>
          <span class="row-sub">每月 ${c.dueDay} 日繳款截止</span></div>
          <a class="btn small" href="${esc(googleCalendarUrl(c, t, 'due'))}" target="_blank" rel="noopener">加到 Google 日曆</a></li>`,
    )
    .join('');

  return `${banners()}
    ${header('設定')}
    <section class="panel">
      <h2>備份與還原</h2>
      <p class="small">資料只存在這支手機的瀏覽器裡。換手機、清除瀏覽器資料或刪除 App 前，請先匯出備份檔（可存到雲端硬碟或傳給自己），在新手機上再匯入。</p>
      ${kv([['上次備份', esc(last)]])}
      <div class="actions">
        <button class="btn primary" data-action="export">匯出備份檔</button>
        <button class="btn" data-action="pick-import">匯入備份檔</button>
      </div>
    </section>
    ${
      data.cards.length
        ? `<section class="panel">
            <h2>繳款提醒加到行事曆</h2>
            <p class="small">把每張卡的繳款截止日加到手機行事曆，行事曆會在截止前提醒你。</p>
            <form class="form compact" data-form="ics">
              <label>提前提醒<select name="alarmDays">${[1, 2, 3, 5, 7]
                .map((d) => `<option value="${d}" ${d === alarmDays ? 'selected' : ''}>截止前 ${d} 天早上 9 點</option>`)
                .join('')}</select></label>
              <label class="check"><input type="checkbox" name="includeClosing" ${prefs.includeClosing ? 'checked' : ''}> 也加入每月結帳日</label>
              <button class="btn primary block" type="submit">下載行事曆檔（所有卡片）</button>
            </form>
            <p class="hint">${
              isIOS()
                ? 'iPhone：下載後選「加入行事曆」。如果在主畫面 App 裡沒有反應，請用 Safari 開啟本網站再按一次。'
                : 'Android：下載後用手機的行事曆 App 開啟；用 Google 日曆的話，直接點下方的按鈕。'
            }</p>
            <ul class="rows">${googleLinks}</ul>
          </section>`
        : ''
    }
    <section class="panel">
      <h2>加到主畫面</h2>
      <p class="small"><strong>iPhone：</strong>用 Safari 開啟本網站 → 點網址列的「≡」或「⋯」→「分享」→「加入主畫面」（舊版 iOS 直接點下方「分享」按鈕）。<br>
      <strong>Android：</strong>用 Chrome 開啟 → 右上角選單 ⋮ →「安裝應用程式」或「加到主畫面」。</p>
      <p class="small muted">每個人在自己的手機上安裝、各自記錄，資料不會互相看到。</p>
    </section>
    <section class="panel">
      <h2>剩餘欠款怎麼算</h2>
      <p class="small">剩餘欠款 ＝ 上個月的剩餘欠款 ＋ 這個月新增卡款 − 這個月已繳款項。<br>
      跟銀行對不起來時，按卡片上的「修改剩餘欠款」直接改成銀行的數字，之後的月份會從那個數字接著算。</p>
    </section>
    <section class="panel">
      <h2>資料</h2>
      ${
        legacy
          ? `<p class="small">舊版的完整紀錄（每一筆消費、分期等）還保留在這支手機裡。</p>
             <button class="btn block" data-action="download-legacy">下載舊版完整紀錄</button>`
          : ''
      }
      <button class="btn danger-text block" data-action="clear-all">清除這支手機上的所有資料</button>
      <p class="muted small">版本 ${APP_VERSION}</p>
    </section>`;
}

function viewNotFound(message) {
  return `${header('找不到頁面', { back: '#/' })}
    <section class="panel"><p>${esc(message)}</p><a class="btn block" href="#/">回到本月</a></section>`;
}

function viewCorrupted() {
  return `${header('資料讀取失敗')}
    <section class="panel">
      <p>${esc(loadError)}</p>
      <p class="small">為了避免覆蓋，App 目前不會儲存任何變更。你可以先下載原始資料保留，再從備份檔還原，或清除後重新開始。</p>
      <div class="actions">
        <button class="btn" data-action="download-raw">下載原始資料</button>
        <button class="btn" data-action="pick-import">從備份檔還原</button>
        <button class="btn danger-text" data-action="reset-corrupted">清除並重新開始</button>
      </div>
    </section>`;
}

// ---------------------------------------------------------------- 路由
let lastPath = null;

function render() {
  const hash = location.hash.replace(/^#/, '') || '/';
  const [path] = hash.split('?');
  const segs = path.split('/').filter(Boolean).map(decodeURIComponent);

  let html;
  let tab = 'home';
  if (corruptedRaw) {
    html = viewCorrupted();
  } else if (segs[0] === 'card' && segs[1] === 'new') {
    html = viewCardForm();
  } else if (segs[0] === 'card' && segs[1] === 'edit') {
    html = viewCardForm(Number(segs[2]));
  } else if (segs[0] === 'settings') {
    tab = 'settings';
    html = viewSettings();
  } else if (segs[0] === 'm') {
    html = viewMonth(segs[1]);
  } else if (!segs.length || segs[0].startsWith('card-')) {
    html = viewMonth(thisMonth());
  } else {
    html = viewNotFound('找不到這個頁面');
  }

  const scrollY = window.scrollY;
  appEl.innerHTML = html;
  for (const form of appEl.querySelectorAll('form[data-draft]')) restoreDraft(form);
  for (const form of appEl.querySelectorAll('form')) updateSchedulePreview(form);
  for (const a of navEl.querySelectorAll('a')) {
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }

  if (path !== lastPath) {
    lastPath = path;
    // 有恢復未儲存的內容 → 捲到那個表單；從編輯頁回來 → 捲到那張卡
    const restored = appEl.querySelector('.draft-note')?.closest('form');
    const anchor = segs[0]?.startsWith('card-') ? document.getElementById(segs[0]) : null;
    if (restored) restored.scrollIntoView({ block: 'center' });
    else if (anchor) anchor.scrollIntoView({ block: 'start' });
    else window.scrollTo(0, 0);
  } else {
    window.scrollTo(0, scrollY);
  }
  if (focusAfterRender) {
    appEl.querySelector(`form[data-draft="${CSS.escape(focusAfterRender)}"] input[name="amount"]`)?.focus();
    focusAfterRender = null;
  }
}

// ---------------------------------------------------------------- 表單處理
function requireAmount(text, label) {
  if (!String(text ?? '').trim()) throw new Error(`請輸入${label}`);
  return parseAmount(text);
}

function optionalAmount(text) {
  return String(text ?? '').trim() ? parseAmount(text) : null;
}

const forms = {
  card(fd, form) {
    const id = form.dataset.id ? Number(form.dataset.id) : null;
    const name = String(fd.get('name')).trim();
    if (!name) throw new Error('請輸入卡片名稱');
    if (data.cards.some((c) => c.name === name && c.id !== id)) throw new Error(`已經有名為「${name}」的卡片`);
    const statementDay = Number(fd.get('statementDay'));
    const dueDay = Number(fd.get('dueDay'));
    if (id) {
      commit(
        (d) => Object.assign(d.cards.find((c) => c.id === id), { name, statementDay, dueDay }),
        '已更新卡片',
        `#/card-${id}`,
      );
    } else {
      const initialDebt = optionalAmount(fd.get('initialDebt')) ?? 0;
      const newId = data.nextId;
      commit(
        (d) => ledger.addCard(d, { name, statementDay, dueDay, startMonth: thisMonth(), initialDebt }),
        `已新增「${name}」`,
        `#/card-${newId}`,
      );
    }
  },

  pay(fd, form) {
    const cardId = Number(form.dataset.card);
    const month = form.dataset.month;
    const amount = requireAmount(fd.get('amount'), '繳款金額');
    if (amount <= 0) throw new Error('繳款金額必須大於 0');
    const date = String(fd.get('date'));
    if (!isValidDate(date)) throw new Error('請選擇繳款日期');
    const note = String(fd.get('note') ?? '').trim();
    commit((d) => ledger.addPayment(d, cardId, month, { date, amount, note }), `已記錄繳款 ${money(amount)}`);
  },

  charge(fd, form) {
    const amount = requireAmount(fd.get('amount'), '金額');
    if (amount === 0) throw new Error('金額不可為 0');
    commit(
      (d) => ledger.addCharge(d, Number(form.dataset.card), form.dataset.month, amount),
      `已加上 ${money(amount)}`,
    );
  },

  chargeset(fd, form) {
    const total = requireAmount(fd.get('amount'), '新增卡款總額');
    commit(
      (d) => ledger.setCharges(d, Number(form.dataset.card), form.dataset.month, total),
      `本月新增卡款改為 ${money(total)}`,
    );
  },

  remain(fd, form) {
    const target = requireAmount(fd.get('amount'), '剩餘欠款');
    const card = cardById(Number(form.dataset.card));
    commit((d) => ledger.setRemaining(d, card, form.dataset.month, target), `剩餘欠款改為 ${money(target)}`);
  },

  ics(fd) {
    const alarmDays = Number(fd.get('alarmDays')) || 3;
    const includeClosing = fd.get('includeClosing') === 'on';
    writePrefs({ alarmDays, includeClosing });
    const text = buildIcs(data.cards, { today: today(), includeClosing, alarmDaysBefore: alarmDays });
    if (isIOS()) {
      // iOS 直接開啟 text/calendar 會跳出「加入行事曆」畫面
      const url = URL.createObjectURL(new Blob([text], { type: 'text/calendar' }));
      window.location.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } else {
      downloadFile('credit-card-reminders.ics', 'text/calendar', text);
    }
    toast('已產生行事曆檔');
  },
};

// ---------------------------------------------------------------- 按鈕動作
async function exportBackup() {
  const text = store.serializeBackup(data);
  const name = `credit-card-backup-${today()}.json`;
  const markDone = () =>
    commit((d) => {
      d.lastBackupAt = new Date().toISOString();
    }, '已匯出備份檔');
  const file = typeof File === 'function' ? new File([text], name, { type: 'application/json' }) : null;
  const touch = window.matchMedia?.('(pointer: coarse)').matches;
  if (touch && file && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: '信用卡資料備份' });
      markDone();
    } catch (err) {
      if (err?.name !== 'AbortError') {
        downloadFile(name, 'application/json', text);
        markDone();
      }
    }
    return;
  }
  downloadFile(name, 'application/json', text);
  markDone();
}

function pickImport() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const imported = store.parseBackup(await file.text(), today());
      const replace = data.cards.length ? '這會用備份檔取代目前手機上的所有資料。' : '';
      if (!window.confirm(`匯入備份檔（卡片 ${imported.cards.length} 張）？${replace}`)) return;
      if (corruptedRaw) {
        localStorage.setItem(store.STORAGE_KEY, JSON.stringify(imported));
        window.location.reload();
        return;
      }
      data = imported;
      persist();
      writeDrafts({});
      openForm = null;
      toast('已匯入備份');
      location.hash = '#/';
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  input.click();
}

const actions = {
  'open-form'(el) {
    openForm = el.dataset.key;
    focusAfterRender = openForm;
    render();
  },
  'close-form'(el) {
    clearDraft(el.dataset.key);
    if (openForm === el.dataset.key) openForm = null;
    render();
  },
  'delete-payment'(el) {
    const cardId = Number(el.dataset.card);
    const id = Number(el.dataset.id);
    if (!window.confirm('確定要刪除這筆繳款嗎？')) return;
    commit((d) => ledger.deletePayment(d, cardId, el.dataset.month, id), '已刪除');
  },
  'delete-card'(el) {
    const id = Number(el.dataset.id);
    const card = cardById(id);
    if (!window.confirm(`確定要刪除「${card.name}」以及它的所有紀錄嗎？此動作無法復原。`)) return;
    commit((d) => ledger.deleteCard(d, id), `已刪除「${card.name}」`, '#/');
  },
  export: exportBackup,
  'pick-import': pickImport,
  'clear-all'() {
    if (!window.confirm('確定要清除這支手機上的所有信用卡資料嗎？建議先匯出備份。')) return;
    if (!window.confirm('再確認一次：清除後無法復原。')) return;
    writeDrafts({});
    openForm = null;
    commit((d) => Object.assign(d, store.emptyData()), '已清除所有資料', '#/');
  },
  'hide-install-hint'() {
    writePrefs({ hideInstallHint: true });
    render();
  },
  'hide-migration-notice'() {
    writePrefs({ migrationNoticeSeen: true });
    render();
  },
  'download-legacy'() {
    downloadFile(`credit-card-old-version-${today()}.json`, 'application/json', store.legacyRaw() ?? '');
  },
  'download-raw'() {
    downloadFile(`credit-card-raw-${today()}.txt`, 'text/plain', corruptedRaw);
  },
  'reset-corrupted'() {
    if (!window.confirm('確定要清除無法讀取的資料並重新開始嗎？')) return;
    localStorage.removeItem(corruptedKey ?? store.STORAGE_KEY);
    window.location.reload();
  },
};

document.addEventListener('click', (event) => {
  const el = event.target.closest('[data-action]');
  if (!el || !actions[el.dataset.action]) return;
  event.preventDefault();
  Promise.resolve()
    .then(() => actions[el.dataset.action](el))
    .catch((err) => toast(err.message, 'error'));
});

document.addEventListener('submit', (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form || !forms[form.dataset.form]) return;
  event.preventDefault();
  submittingDraftKey = form.dataset.draft || null;
  try {
    forms[form.dataset.form](new FormData(form), form);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    submittingDraftKey = null;
  }
});

function updateSchedulePreview(form) {
  const preview = form.querySelector('#schedule-preview');
  if (preview && form.statementDay && form.dueDay) {
    preview.textContent = schedulePreview(Number(form.statementDay.value), Number(form.dueDay.value));
  }
}

function onFormEdit(event) {
  const form = event.target.closest?.('form');
  if (form?.dataset.draft) saveDraft(form);
}

document.addEventListener('input', onFormEdit);
document.addEventListener('change', (event) => {
  onFormEdit(event);
  if (event.target.matches('[data-preview]')) updateSchedulePreview(event.target.closest('form'));
});

window.addEventListener('hashchange', render);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    // 切到別的 App 前也存一次（保險）
    for (const form of appEl.querySelectorAll('form[data-draft]')) saveDraft(form);
  } else {
    // App 從背景回來時（可能已經跨日）重新整理畫面
    render();
  }
});

render();

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
