import {
  buildForecast,
  fmtMoney,
  addDays,
  toISO,
  diffDays,
  startOfMonth,
  endOfMonth,
  daysInMonth,
  KIND_LABELS,
} from './logic.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (c) => fmtMoney(c);
const signed = (c) => fmtMoney(c, { sign: true });
const compact = (c) => {
  const v = Math.round(c / 100);
  const a = Math.abs(v);
  if (a < 10000) return new Intl.NumberFormat('ru-RU').format(v);
  const k = v / 1000;
  const s = Math.abs(k) >= 100 ? Math.round(k) : Math.round(k * 10) / 10;
  return `${String(s).replace('.', ',')}k`;
};

const todayISO = toISO(Date.now());
let S = { accounts: [], cards: [], operations: [], recurring: [] };
let F = null;
let viewMonth = todayISO.slice(0, 7);
let selectedDate = todayISO;
let horizon = 90;

let state = null;
async function api(path, opts = {}) {
  const res = await fetch('./api' + path, {
    method: opts.method || 'GET',
    headers: { 'content-type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Ошибка запроса');
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------- хранилище: сервер или браузер ----------
// На GitHub Pages бэкенда нет — данные живут в localStorage этого браузера.
// Локально/на сервере — в SQLite через /api.

const demoState = () => {
  const d = (n) => addDays(todayISO, n);
  const month = todayISO.slice(5, 7);
  return {
    accounts: [{ id: 1, name: 'Основной счёт', balance: 15000000, note: 'Зарплатная карта / наличные' }],
    cards: [
      { id: 1, name: 'Кредитка 1', limitAmount: 30000000, debt: 26000000, graceDays: 120, freeWithdrawLimit: 5000000, withdrawFeePct: 2.9, withdrawFeeMin: 39000, ratePct: 24.9, debtDueDate: null, note: 'Пример' },
      { id: 2, name: 'Кредитка 2', limitAmount: 25000000, debt: 20000000, graceDays: 90, freeWithdrawLimit: 3000000, withdrawFeePct: 2.9, withdrawFeeMin: 39000, ratePct: 24.9, debtDueDate: null, note: 'Пример' },
    ],
    operations: [
      { id: 1, date: d(9), kind: 'income', amount: 16000000, accountId: 1, cardId: null, category: 'Зарплата', comment: 'Зарплата' },
      { id: 2, date: d(9), kind: 'expense', amount: 5000000, accountId: 1, cardId: null, category: 'Еда', comment: 'Еда на месяц' },
      { id: 3, date: d(10), kind: 'card_repay', amount: 26000000, accountId: 1, cardId: 1, category: 'Кредиты', comment: 'Закрыть кредитку 1' },
      { id: 4, date: d(12), kind: 'card_repay', amount: 20000000, accountId: 1, cardId: 2, category: 'Кредиты', comment: 'Закрыть кредитку 2' },
      { id: 5, date: d(12), kind: 'card_withdraw', amount: 10000000, accountId: 1, cardId: 2, category: 'Кредиты', comment: 'Снять с кредитки 2' },
      { id: 6, date: d(17), kind: 'card_withdraw', amount: 20000000, accountId: 1, cardId: 1, category: 'Кредиты', comment: 'Снять с кредитки 1' },
    ],
    recurring: [],
    _month: month,
  };
};

class HttpStore {
  mode = 'server';
  async state() {
    return api('/state');
  }
  async saveOperation(body, id) {
    return id ? api('/operations/' + id, { method: 'PUT', body }) : api('/operations', { method: 'POST', body });
  }
  async deleteOperation(id) {
    return api('/operations/' + id, { method: 'DELETE' });
  }
  async saveRecurring(body, id) {
    return id ? api('/recurring/' + id, { method: 'PUT', body }) : api('/recurring', { method: 'POST', body });
  }
  async deleteRecurring(id) {
    return api('/recurring/' + id, { method: 'DELETE' });
  }
  async saveCard(body, id) {
    return id ? api('/cards/' + id, { method: 'PUT', body }) : api('/cards', { method: 'POST', body });
  }
  async deleteCard(id) {
    return api('/cards/' + id, { method: 'DELETE' });
  }
  async saveAccount(body, id) {
    return id ? api('/accounts/' + id, { method: 'PUT', body }) : api('/accounts', { method: 'POST', body });
  }
  async deleteAccount(id) {
    return api('/accounts/' + id, { method: 'DELETE' });
  }
  async replaceAll(data) {
    return api('/import', { method: 'POST', body: data });
  }
  async reset() {
    return api('/reset', { method: 'POST' });
  }
}

class LocalStore {
  mode = 'browser';
  constructor(key) {
    this.key = key || 'money-planner-v1';
  }
  _read() {
    try {
      return JSON.parse(localStorage.getItem(this.key) || 'null');
    } catch {
      return null;
    }
  }
  _write(s) {
    localStorage.setItem(this.key, JSON.stringify(s));
  }
  _blank() {
    return { accounts: [], cards: [], operations: [], recurring: [] };
  }
  _ensure() {
    let s = this._read();
    if (!s) {
      s = demoState();
      delete s._month;
      this._write(s);
    }
    return s;
  }
  async state() {
    return { ...this._ensure(), today: todayISO };
  }
  _nextId(list) {
    return list.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0) + 1;
  }
  async _mutate(fn) {
    const s = this._ensure();
    const res = fn(s);
    this._write(s);
    return res;
  }
  async saveOperation(body, id) {
    return this._mutate((s) => {
      if (id) {
        const o = s.operations.find((x) => x.id === id);
        if (o) Object.assign(o, body);
        return o;
      }
      const row = { ...body, id: this._nextId(s.operations) };
      s.operations.push(row);
      return row;
    });
  }
  async deleteOperation(id) {
    return this._mutate((s) => {
      s.operations = s.operations.filter((x) => x.id !== id);
      return { ok: true };
    });
  }
  async saveRecurring(body, id) {
    return this._mutate((s) => {
      if (id) {
        const r = s.recurring.find((x) => x.id === id);
        if (r) Object.assign(r, body);
        return r;
      }
      const row = { ...body, id: this._nextId(s.recurring) };
      s.recurring.push(row);
      return row;
    });
  }
  async deleteRecurring(id) {
    return this._mutate((s) => {
      s.recurring = s.recurring.filter((x) => x.id !== id);
      return { ok: true };
    });
  }
  async saveCard(body, id) {
    return this._mutate((s) => {
      if (id) {
        const c = s.cards.find((x) => x.id === id);
        if (c) Object.assign(c, body);
        return c;
      }
      const row = { ...body, id: this._nextId(s.cards) };
      s.cards.push(row);
      return row;
    });
  }
  async deleteCard(id) {
    return this._mutate((s) => {
      s.cards = s.cards.filter((x) => x.id !== id);
      return { ok: true };
    });
  }
  async saveAccount(body, id) {
    return this._mutate((s) => {
      if (id) {
        const a = s.accounts.find((x) => x.id === id);
        if (a) Object.assign(a, body);
        return a;
      }
      const row = { ...body, id: this._nextId(s.accounts) };
      s.accounts.push(row);
      return row;
    });
  }
  async deleteAccount(id) {
    return this._mutate((s) => {
      s.accounts = s.accounts.filter((x) => x.id !== id);
      return { ok: true };
    });
  }
  async replaceAll(data) {
    return this._mutate((s) => {
      s.accounts = data.accounts || [];
      s.cards = data.cards || [];
      s.operations = data.operations || [];
      s.recurring = data.recurring || [];
      return { ok: true };
    });
  }
  async reset() {
    return this._mutate((s) => {
      s.accounts = [];
      s.cards = [];
      s.operations = [];
      s.recurring = [];
      return { ok: true };
    });
  }
}

async function detectStore() {
  try {
    const res = await fetch('./api/state', { headers: { accept: 'application/json' } });
    if (res.status === 401) throw new Error('unauthorized');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.accounts)) return new HttpStore();
    }
  } catch (e) {
    if (e.message === 'unauthorized') {
      document.body.innerHTML =
        '<div style="padding:24px;font-family:sans-serif">Нужен доступ по ссылке с токеном: откройте адрес из сообщения целиком.</div>';
      return null;
    }
  }
  return new LocalStore();
}

let store = null;

function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 2200);
}

function recompute() {
  const monthEnd = endOfMonth(viewMonth + '-01');
  const horizonEnd = addDays(todayISO, Math.max(horizon, 200));
  const to = horizonEnd > monthEnd ? horizonEnd : monthEnd;
  F = buildForecast({
    from: todayISO,
    to,
    accounts: S.accounts,
    cards: S.cards,
    operations: S.operations,
    recurring: S.recurring,
  });
}

async function load() {
  S = await store.state();
  recompute();
  render();
}

// ---------- рендер ----------

function render() {
  renderHeader();
  renderCalendar();
  renderDay();
  renderForecast();
  renderCards();
}

function renderHeader() {
  const cash = S.accounts.reduce((s, a) => s + (a.balance || 0), 0);
  const total = $('#total');
  total.textContent = money(cash);
  total.classList.toggle('neg', cash < 0);

  const debt = S.cards.reduce((s, c) => s + (c.debt || 0), 0);
  $('#cardsInfo').innerHTML = `Долг по картам: <b>${money(debt)}</b>`;

  const days = F.days.slice(0, horizon);
  let min = { v: Infinity, date: todayISO };
  for (const d of days) if (d.total < min.v) min = { v: d.total, date: d.date };
  $('#todayInfo').innerHTML =
    min.v === Infinity
      ? ''
      : `Минимум до ${shortDate(min.date)}: <b style="color:${min.v < 0 ? 'var(--neg)' : 'inherit'}">${money(min.v)}</b>`;
}

function shortDate(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace('.', '');
}

function longDate(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', weekday: 'long' });
}

const eventsByDate = () => {
  const map = new Map();
  for (const d of F.days) map.set(d.date, d.events);
  const raw = new Map();
  for (const op of S.operations) {
    if (!raw.has(op.date)) raw.set(op.date, []);
    raw.get(op.date).push({ ...op, source: 'oneoff' });
  }
  return { forecast: map, raw };
};

function renderCalendar() {
  const [y, m] = viewMonth.split('-').map(Number);
  const title = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
  $('#calTitle').textContent = title;

  const grid = $('#calGrid');
  const dows = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
  const first = new Date(Date.UTC(y, m - 1, 1));
  const shift = (first.getUTCDay() + 6) % 7;
  const dim = daysInMonth(y, m);
  const { forecast, raw } = eventsByDate();
  const dayMap = new Map(F.days.map((d) => [d.date, d]));

  let html = dows.map((d) => `<div class="cal-dow">${d}</div>`).join('');
  for (let i = 0; i < shift; i++) html += '<div class="cal-cell empty"></div>';

  for (let day = 1; day <= dim; day++) {
    const iso = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const row = dayMap.get(iso);
    const evs = row ? row.events : raw.get(iso) || [];
    let delta = 0;
    for (const e of evs) {
      if (e.kind === 'income' || e.kind === 'card_withdraw') delta += e.amount;
      else if (e.kind === 'expense' || e.kind === 'card_repay') delta -= e.amount;
    }
    const credit = evs.some((e) => e.cardId);
    const cls = ['cal-cell'];
    if (iso === todayISO) cls.push('today');
    if (iso === selectedDate) cls.push('selected');
    if (iso < todayISO) cls.push('past');
    html += `<div class="${cls.join(' ')}" data-date="${iso}">
      <div class="cal-day">${day}</div>
      ${row ? `<div class="cal-bal ${row.total < 0 ? 'neg' : ''}">${compact(row.total)}</div>` : ''}
      ${delta ? `<div class="cal-delta ${delta > 0 ? 'in' : 'out'}">${delta > 0 ? '+' : '−'}${compact(Math.abs(delta))}</div>` : ''}
      ${evs.length ? `<div class="cal-dots">${Array.from({ length: Math.min(evs.length, 3) }, () => `<i class="dot${credit ? ' credit' : ''}"></i>`).join('')}</div>` : ''}
    </div>`;
  }
  grid.innerHTML = html;

  $$('.cal-cell[data-date]', grid).forEach((cell) =>
    cell.addEventListener('click', () => {
      selectedDate = cell.dataset.date;
      renderCalendar();
      renderDay();
    }),
  );
}

function opIcon(kind) {
  return { income: '↓', expense: '↑', card_withdraw: '💳', card_repay: '✅', card_spend: '🛒', transfer: '⇄' }[kind] || '•';
}

function opTitle(op) {
  return op.comment || KIND_LABELS[op.kind] || 'Операция';
}

function opCashSign(op) {
  if (op.kind === 'income' || op.kind === 'card_withdraw') return 1;
  if (op.kind === 'expense' || op.kind === 'card_repay') return -1;
  if (op.kind === 'transfer') return -1;
  return 1;
}

function renderOpList(evs, container, { showDate = false } = {}) {
  if (!evs.length) {
    container.innerHTML = '<div class="empty-note">Пока пусто</div>';
    return;
  }
  container.innerHTML = evs
    .map((e) => {
      const sign = opCashSign(e);
      const isCredit = !!e.cardId;
      const iconCls = e.kind === 'income' ? 'pos' : e.kind === 'expense' || e.kind === 'card_repay' ? 'neg' : '';
      return `<div class="op" data-ev='${esc(JSON.stringify({ id: e.id, ruleId: e.ruleId, date: e.date, source: e.source }))}'>
        <div class="op-icon ${iconCls}">${opIcon(e.kind)}</div>
        <div class="op-body">
          <div class="op-title">${esc(opTitle(e))}${e.source === 'recurring' ? '<span class="badge rec">регулярно</span>' : ''}</div>
          <div class="op-meta">${showDate ? esc(shortDate(e.date)) + ' · ' : ''}${esc(KIND_LABELS[e.kind] || '')}${e.category ? ' · ' + esc(e.category) : ''}${e.fee ? ' · комиссия ' + money(e.fee) : ''}</div>
        </div>
        <div class="op-amount ${sign > 0 ? 'pos' : 'neg'}">${signed(sign * e.amount)}</div>
      </div>`;
    })
    .join('');

  $$('.op', container).forEach((el) =>
    el.addEventListener('click', () => {
      const info = JSON.parse(el.dataset.ev);
      openOperation(info);
    }),
  );
}

function renderDay() {
  const { forecast, raw } = eventsByDate();
  const evs = forecast.get(selectedDate) || raw.get(selectedDate) || [];
  const row = F.days.find((d) => d.date === selectedDate);
  $('#dayTitle').textContent = longDate(selectedDate);
  const sub = row ? ` · остаток ${money(row.total)}` : '';
  const subEl = document.createElement('span');
  subEl.className = 'card-sub';
  subEl.textContent = sub;
  $('#dayTitle').appendChild(subEl);
  renderOpList(evs, $('#dayOps'));

  const addBtn = $('#addForDay');
  addBtn.onclick = () => openOperation({ date: selectedDate });
}

function renderForecast() {
  const days = F.days.slice(0, horizon);
  renderChart(days);

  const first = days[0];
  const now = first ? first.total : 0;
  $('#kpiNow').textContent = money(now);
  $('#kpiNow').className = 'v ' + (now < 0 ? 'neg' : '');

  let min = { v: Infinity, date: todayISO };
  for (const d of days) if (d.total < min.v) min = { v: d.total, date: d.date };
  $('#kpiMin').textContent = min.v === Infinity ? '—' : money(min.v);
  $('#kpiMin').className = 'v ' + (min.v < 0 ? 'neg' : '');
  $('#kpiMinDate').textContent = min.v === Infinity ? '' : shortDate(min.date);

  const debtEnd = Object.values(F.cards).reduce((s, c) => s + c.debt, 0);
  $('#kpiDebt').textContent = money(debtEnd);

  const warnBox = $('#warnings');
  let w = '';
  if (min.v < 0) {
    const negDays = days.filter((d) => d.total < 0).length;
    w += `<div class="warn danger">В минус уходим на ${negDays} ${plural(negDays, 'день', 'дня', 'дней')}. Минимум ${money(min.v)} — ${shortDate(min.date)}.</div>`;
  }
  for (const msg of F.warnings.slice(0, 6)) w += `<div class="warn">${esc(msg)}</div>`;
  warnBox.innerHTML = w;

  const upcoming = [];
  for (const d of days) for (const e of d.events) upcoming.push(e);
  upcoming.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const shown = upcoming.slice(0, 30);
  const sum = shown.reduce((s, e) => s + opCashSign(e) * e.amount, 0);
  $('#upcomingSum').textContent = sum ? signed(sum) : '';
  renderOpList(shown, $('#upcoming'), { showDate: true });
}

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

function renderChart(days) {
  const svg = $('#chart');
  const W = 600;
  const H = 190;
  const pl = 6, pr = 6, pt = 12, pb = 20;
  svg.innerHTML = '';
  if (!days.length) return;

  const cash = days.map((d) => d.total);
  const debt = days.map((d) => Object.values(d.cards).reduce((s, c) => s + c.debt, 0));
  let lo = Math.min(0, ...cash);
  let hi = Math.max(...cash, ...debt, 1);
  if (hi === lo) hi = lo + 1;
  const x = (i) => pl + (i / Math.max(1, days.length - 1)) * (W - pl - pr);
  const y = (v) => pt + (1 - (v - lo) / (hi - lo)) * (H - pt - pb);

  const path = (arr) => arr.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${path(cash)} L${x(cash.length - 1)},${y(lo)} L${x(0)},${y(lo)} Z`;

  const zeroY = y(0);
  let html = `
    <defs>
      <linearGradient id="g1" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#2b6cf6" stop-opacity="0.22"/>
        <stop offset="100%" stop-color="#2b6cf6" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <line x1="${pl}" y1="${zeroY}" x2="${W - pr}" y2="${zeroY}" stroke="#c9d2dd" stroke-dasharray="3 4" stroke-width="1"/>`;

  if (debt.some((v) => v > 0)) {
    html += `<path d="${path(debt)}" fill="none" stroke="#8b5cf6" stroke-width="1.6" stroke-dasharray="4 3" opacity="0.8"/>`;
  }
  html += `<path d="${area}" fill="url(#g1)"/>`;
  html += `<path d="${path(cash)}" fill="none" stroke="#2b6cf6" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>`;

  // точка минимума
  let minI = 0;
  cash.forEach((v, i) => { if (v < cash[minI]) minI = i; });
  html += `<circle cx="${x(minI)}" cy="${y(cash[minI])}" r="4" fill="#fff" stroke="${cash[minI] < 0 ? '#d93a3f' : '#2b6cf6'}" stroke-width="2.5"/>`;

  // подписи дат
  const labels = Math.min(5, days.length);
  for (let k = 0; k < labels; k++) {
    const i = Math.round((k / Math.max(1, labels - 1)) * (days.length - 1));
    const anchor = k === 0 ? 'start' : k === labels - 1 ? 'end' : 'middle';
    html += `<text x="${x(i)}" y="${H - 4}" font-size="10" fill="#8a94a2" text-anchor="${anchor}">${shortDate(days[i].date)}</text>`;
  }
  svg.innerHTML = html;
}

function renderCards() {
  const box = $('#cardsList');
  if (!S.cards.length) {
    box.innerHTML = '<div class="card"><div class="empty-note">Кредиток пока нет — добавьте, чтобы учитывать лимит, грейс и комиссии за снятие.</div></div>';
  } else {
    box.innerHTML = S.cards
      .map((c) => {
        const s = F.cards[c.id] || { debt: c.debt, available: 0, overdue: 0, interest: 0, nextDue: null, feeTotal: 0 };
        const usedPct = c.limitAmount ? Math.min(100, (s.debt / c.limitAmount) * 100) : 0;
        const cls = s.debt > c.limitAmount ? 'over' : usedPct > 70 ? 'high' : '';
        const mk = todayISO.slice(0, 7);
        const usedMonth = s.withdrawUsed?.[mk] || 0;
        const due = s.nextDue ? `до ${shortDate(s.nextDue)}` : c.debtDueDate ? `до ${shortDate(c.debtDueDate)}` : 'не задан';
        return `<div class="card" data-card="${c.id}">
          <div class="card-head">
            <div class="card-title">${esc(c.name)}</div>
            <button class="icon-btn" data-edit="${c.id}">✎</button>
          </div>
          <div class="card-row"><span>Долг</span><b>${money(s.debt)}</b></div>
          <div class="meter"><i class="${cls}" style="width:${usedPct}%"></i></div>
          <div class="card-row"><span>Лимит</span><b>${money(c.limitAmount)}</b></div>
          <div class="card-row"><span>Доступно</span><b>${money(s.available)}</b></div>
          <div class="card-row"><span>Вернуть без процентов</span><b>${due}</b></div>
          <div class="card-row"><span>Снятие без комиссии</span><b>${c.freeWithdrawLimit ? money(c.freeWithdrawLimit) + ' / мес' : '—'}</b></div>
          <div class="card-row"><span>Снято в этом месяце</span><b>${money(usedMonth)}</b></div>
          ${s.feeTotal ? `<div class="card-row"><span>Комиссии по плану</span><b style="color:var(--warn)">${money(s.feeTotal)}</b></div>` : ''}
          ${s.overdue ? `<div class="warn danger">Просрочено ${money(s.overdue)}, проценты ≈ ${money(s.interest)}</div>` : ''}
        </div>`;
      })
      .join('');
    $$('[data-edit]', box).forEach((b) =>
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openCard(S.cards.find((c) => c.id === Number(b.dataset.edit)));
      }),
    );
  }

  const accountsCard = $('#accountsCard');
  if (!S.accounts.length) {
    accountsCard.innerHTML = '<div class="empty-note">Нет счетов</div>';
  } else {
    const total = S.accounts.reduce((s, a) => s + a.balance, 0);
    accountsCard.innerHTML =
      S.accounts
        .map(
          (a) => `<div class="op" data-acc="${a.id}">
            <div class="op-icon">₽</div>
            <div class="op-body"><div class="op-title">${esc(a.name)}</div>
            <div class="op-meta">${esc(a.note || 'деньги на счёте')}</div></div>
            <div class="op-amount">${money(a.balance)}</div>
          </div>`,
        )
        .join('') +
      `<div class="card-row" style="border-top:1px solid var(--line);margin-top:6px;padding-top:8px"><span>Всего</span><b>${money(total)}</b></div>`;
    $$('[data-acc]', accountsCard).forEach((el) =>
      el.addEventListener('click', () => openAccount(S.accounts.find((a) => a.id === Number(el.dataset.acc)))),
    );
  }
}

// ---------- формы ----------

const backdrop = $('#backdrop');
const sheet = $('#sheet');
function openSheet(html) {
  sheet.innerHTML = html;
  backdrop.classList.add('open');
}
function closeSheet() {
  backdrop.classList.remove('open');
  sheet.innerHTML = '';
}
backdrop.addEventListener('click', (e) => {
  if (e.target === backdrop) closeSheet();
});

function accountOptions(selected) {
  return S.accounts
    .map((a) => `<option value="${a.id}" ${a.id === selected ? 'selected' : ''}>${esc(a.name)}</option>`)
    .join('');
}
function cardOptions(selected) {
  return S.cards
    .map((c) => `<option value="${c.id}" ${c.id === selected ? 'selected' : ''}>${esc(c.name)} (долг ${money(c.debt)})</option>`)
    .join('');
}

const KIND_GROUPS = [
  ['income', '↓ Приход'],
  ['expense', '↑ Расход'],
  ['card_withdraw', '💳 Снять с кредитки'],
  ['card_repay', '✅ Погасить кредитку'],
  ['card_spend', '🛒 Покупка с кредитки'],
  ['transfer', '⇄ Перевод'],
];

const CATEGORIES = ['Зарплата', 'Кредиты', 'Еда', 'Жильё', 'Транспорт', 'Здоровье', 'Подписки', 'Прочее'];

function openOperation(info = {}) {
  // Регулярный экземпляр — редактируем правило
  if (info.source === 'recurring' || info.ruleId) {
    const rule = S.recurring.find((r) => r.id === Number(info.ruleId));
    if (rule) return openRecurringForm(rule);
  }
  const op = info.id ? S.operations.find((o) => o.id === Number(info.id)) : null;
  const date = (op && op.date) || info.date || todayISO;
  let kind = (op && op.kind) || info.kind || 'expense';
  if (!S.cards.length && kind.startsWith('card')) kind = 'expense';
  const amount = op ? op.amount / 100 : '';

  const html = `
    <div class="sheet-head">
      <div class="sheet-title">${op ? 'Операция' : 'Новая операция'}</div>
      <button class="icon-btn" data-close>✕</button>
    </div>
    <form id="opForm">
      <div class="field">
        <label>Сумма, ₽</label>
        <input class="amount-input" name="amount" inputmode="decimal" type="number" step="1" min="0"
               value="${amount}" placeholder="0" required />
      </div>
      <div class="field">
        <label>Тип</label>
        <div class="kind-grid" id="kindGrid">
          ${KIND_GROUPS.map(([k, l]) => `<button type="button" data-kind="${k}" class="${k === kind ? 'active' : ''}">${l}</button>`).join('')}
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label>Дата</label>
          <input type="date" name="date" value="${date}" required />
        </div>
        <div class="field" id="categoryField">
          <label>Категория</label>
          <input name="category" list="cats" value="${esc(op?.category || '')}" placeholder="необязательно" />
          <datalist id="cats">${CATEGORIES.map((c) => `<option>${c}</option>`).join('')}</datalist>
        </div>
      </div>
      <div class="field" id="accountField">
        <label>Счёт для денег</label>
        <select name="accountId">${accountOptions(op?.accountId || S.accounts[0]?.id)}</select>
      </div>
      <div class="field" id="cardField" style="display:none">
        <label>Кредитка</label>
        <select name="cardId">${cardOptions(op?.cardId || S.cards[0]?.id)}</select>
      </div>
      <div class="field" id="toAccountField" style="display:none">
        <label>Куда перевести</label>
        <select name="toAccountId">${accountOptions(op?.toAccountId)}</select>
      </div>
      <div class="field">
        <label>Комментарий</label>
        <input name="comment" value="${esc(op?.comment || '')}" placeholder="например, «Закрыть кредитку 1»" />
      </div>
      ${op ? '' : `<div id="repeatBox">
        <label class="check"><input type="checkbox" name="repeat" id="repeat" /> Повторять регулярно</label>
        <div id="repeatOpts" style="display:none">
          <div class="field-row">
            <div class="field">
              <label>Как часто</label>
              <select name="freq">
                <option value="monthly">Каждый месяц</option>
                <option value="weekly">Каждую неделю</option>
                <option value="biweekly">Раз в 2 недели</option>
                <option value="daily">Каждый день</option>
              </select>
            </div>
            <div class="field" id="domField">
              <label>День месяца</label>
              <input type="number" name="dayOfMonth" min="1" max="31" value="${(op?.date || date).slice(8, 10)}" />
            </div>
          </div>
          <div class="field">
            <label>До какой даты (необязательно)</label>
            <input type="date" name="endDate" />
          </div>
        </div>
      </div>`}
      <div class="actions">
        <button type="submit" class="btn primary">Сохранить</button>
        ${op ? '<button type="button" class="btn danger" id="delOp">Удалить</button>' : ''}
      </div>
    </form>`;

  openSheet(html);

  const form = $('#opForm');
  const update = () => {
    $('#cardField').style.display = kind.startsWith('card') ? '' : 'none';
    $('#toAccountField').style.display = kind === 'transfer' ? '' : 'none';
    $('#categoryField').style.display = kind === 'transfer' ? 'none' : '';
  };
  update();

  $$('#kindGrid button').forEach((b) =>
    b.addEventListener('click', () => {
      kind = b.dataset.kind;
      $$('#kindGrid button').forEach((x) => x.classList.toggle('active', x === b));
      update();
    }),
  );

  const repeatEl = $('#repeat');
  if (repeatEl) {
    repeatEl.addEventListener('change', (e) => {
      $('#repeatOpts').style.display = e.target.checked ? '' : 'none';
    });
  }
  $('[data-close]', sheet).addEventListener('click', closeSheet);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const body = {
      kind,
      date: fd.get('date'),
      amount: Math.round(Number(fd.get('amount') || 0) * 100),
      accountId: Number(fd.get('accountId')) || null,
      toAccountId: Number(fd.get('toAccountId')) || null,
      cardId: kind.startsWith('card') ? Number(fd.get('cardId')) || null : null,
      category: fd.get('category') || null,
      comment: fd.get('comment') || null,
    };
    if (!body.amount) return toast('Введите сумму');
    try {
      if (fd.get('repeat') && !op) {
        await store.saveRecurring(
          {
            ...body,
            freq: fd.get('freq'),
            dayOfMonth: Number(fd.get('dayOfMonth')) || null,
            startDate: body.date,
            endDate: fd.get('endDate') || null,
            active: true,
          },
          null,
        );
      } else if (op) {
        await store.saveOperation(body, op.id);
      } else {
        await store.saveOperation(body, null);
      }
      closeSheet();
      await load();
      toast('Сохранено');
    } catch (err) {
      toast(err.message);
    }
  });

  if (op) {
    $('#delOp').addEventListener('click', async () => {
      if (!confirm('Удалить операцию?')) return;
      await store.deleteOperation(op.id);
      closeSheet();
      await load();
      toast('Удалено');
    });
  }
}

function openRecurringForm(rule) {
  openSheet(`
    <div class="sheet-head">
      <div class="sheet-title">Регулярный платёж</div>
      <button class="icon-btn" data-close>✕</button>
    </div>
    <form id="recForm">
      <div class="field">
        <label>Название / комментарий</label>
        <input name="comment" value="${esc(rule.comment || '')}" />
      </div>
      <div class="field-row">
        <div class="field"><label>Сумма, ₽</label>
          <input type="number" name="amount" step="1" min="0" value="${rule.amount / 100}" required /></div>
        <div class="field"><label>Тип</label>
          <select name="kind">${KIND_GROUPS.filter(([k]) => k !== 'transfer').map(([k, l]) => `<option value="${k}" ${k === rule.kind ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Периодичность</label>
          <select name="freq">
            <option value="monthly" ${rule.freq === 'monthly' ? 'selected' : ''}>Каждый месяц</option>
            <option value="weekly" ${rule.freq === 'weekly' ? 'selected' : ''}>Каждую неделю</option>
            <option value="biweekly" ${rule.freq === 'biweekly' ? 'selected' : ''}>Раз в 2 недели</option>
            <option value="daily" ${rule.freq === 'daily' ? 'selected' : ''}>Каждый день</option>
          </select></div>
        <div class="field"><label>День месяца</label>
          <input type="number" name="dayOfMonth" min="1" max="31" value="${rule.dayOfMonth || Number(rule.startDate.slice(8, 10))}" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Счёт для денег</label>
          <select name="accountId">${accountOptions(rule.accountId || S.accounts[0]?.id)}</select></div>
        <div class="field"><label>Кредитка (если операция по ней)</label>
          <select name="cardId">
            <option value="">— нет —</option>
            ${S.cards.map((c) => `<option value="${c.id}" ${c.id === rule.cardId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select></div>
      </div>
      <div class="field"><label>Действует по (необязательно)</label>
        <input type="date" name="endDate" value="${rule.endDate || ''}" /></div>
      <label class="check"><input type="checkbox" name="active" ${rule.active ? 'checked' : ''} /> Включено</label>
      <div class="actions">
        <button class="btn primary" type="submit">Сохранить</button>
        <button class="btn danger" type="button" id="delRule">Удалить</button>
      </div>
    </form>`);

  const form = $('#recForm');
  $('[data-close]', sheet).addEventListener('click', closeSheet);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const body = {
      kind: fd.get('kind'),
      amount: Math.round(Number(fd.get('amount') || 0) * 100),
      accountId: Number(fd.get('accountId')) || S.accounts[0]?.id || null,
      cardId: fd.get('cardId') ? Number(fd.get('cardId')) : null,
      comment: fd.get('comment') || null,
      freq: fd.get('freq'),
      dayOfMonth: Number(fd.get('dayOfMonth')) || null,
      startDate: rule.startDate,
      endDate: fd.get('endDate') || null,
      active: fd.get('active') === 'on',
    };
    try {
      await store.saveRecurring(body, rule.id);
      closeSheet();
      await load();
      toast('Сохранено');
    } catch (err) {
      toast(err.message);
    }
  });
  $('#delRule').addEventListener('click', async () => {
    if (!confirm('Удалить регулярный платёж? Все его будущие повторы исчезнут.')) return;
    await store.deleteRecurring(rule.id);
    closeSheet();
    await load();
    toast('Удалено');
  });
}

function openCard(card) {
  const c = card || {};
  openSheet(`
    <div class="sheet-head">
      <div class="sheet-title">${card ? 'Кредитка' : 'Новая кредитка'}</div>
      <button class="icon-btn" data-close>✕</button>
    </div>
    <form id="cardForm">
      <div class="field"><label>Название</label>
        <input name="name" value="${esc(c.name || '')}" placeholder="Кредитка 1" required /></div>
      <div class="field-row">
        <div class="field"><label>Лимит, ₽</label>
          <input type="number" name="limitAmount" step="1" min="0" value="${c.limitAmount ? c.limitAmount / 100 : ''}" /></div>
        <div class="field"><label>Текущий долг, ₽</label>
          <input type="number" name="debt" step="1" min="0" value="${c.debt ? c.debt / 100 : ''}" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Грейс-период, дней</label>
          <input type="number" name="graceDays" step="1" min="0" value="${c.graceDays ?? 120}" /></div>
        <div class="field"><label>Ставка, % годовых</label>
          <input type="number" name="ratePct" step="0.1" min="0" value="${c.ratePct ?? 24.9}" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Снятие без комиссии, ₽/мес</label>
          <input type="number" name="freeWithdrawLimit" step="1" min="0" value="${c.freeWithdrawLimit ? c.freeWithdrawLimit / 100 : ''}" /></div>
        <div class="field"><label>Вернуть текущий долг до</label>
          <input type="date" name="debtDueDate" value="${c.debtDueDate || ''}" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Комиссия за снятие, %</label>
          <input type="number" name="withdrawFeePct" step="0.1" min="0" value="${c.withdrawFeePct ?? 2.9}" /></div>
        <div class="field"><label>Минимум комиссии, ₽</label>
          <input type="number" name="withdrawFeeMin" step="1" min="0" value="${c.withdrawFeeMin ? c.withdrawFeeMin / 100 : 390}" /></div>
      </div>
      <div class="field"><label>Заметка</label>
        <input name="note" value="${esc(c.note || '')}" /></div>
      <div class="actions">
        <button class="btn primary" type="submit">Сохранить</button>
        ${card ? '<button class="btn danger" type="button" id="delCard">Удалить</button>' : ''}
      </div>
    </form>`);

  const form = $('#cardForm');
  $('[data-close]', sheet).addEventListener('click', closeSheet);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const rub = (n) => Math.round(Number(fd.get(n) || 0) * 100);
    const body = {
      name: fd.get('name'),
      limitAmount: rub('limitAmount'),
      debt: rub('debt'),
      graceDays: Number(fd.get('graceDays') || 0),
      ratePct: Number(fd.get('ratePct') || 0),
      freeWithdrawLimit: rub('freeWithdrawLimit'),
      withdrawFeePct: Number(fd.get('withdrawFeePct') || 0),
      withdrawFeeMin: rub('withdrawFeeMin'),
      debtDueDate: fd.get('debtDueDate') || null,
      note: fd.get('note') || null,
    };
    try {
      if (card) await store.saveCard(body, card.id);
      else await store.saveCard(body, null);
      closeSheet();
      await load();
      toast('Сохранено');
    } catch (err) {
      toast(err.message);
    }
  });
  if (card) {
    $('#delCard').addEventListener('click', async () => {
      if (!confirm('Удалить кредитку? Операции по ней останутся, но перестанут учитываться.')) return;
      await store.deleteCard(card.id);
      closeSheet();
      await load();
      toast('Удалено');
    });
  }
}

function openAccount(acc) {
  const a = acc || {};
  openSheet(`
    <div class="sheet-head">
      <div class="sheet-title">${acc ? 'Счёт' : 'Новый счёт'}</div>
      <button class="icon-btn" data-close>✕</button>
    </div>
    <form id="accForm">
      <div class="field"><label>Название</label>
        <input name="name" value="${esc(a.name || '')}" placeholder="Основной счёт" required /></div>
      <div class="field"><label>Сколько на нём сейчас, ₽</label>
        <input type="number" name="balance" step="1" value="${a.balance ? a.balance / 100 : ''}" /></div>
      <div class="field"><label>Заметка</label>
        <input name="note" value="${esc(a.note || '')}" /></div>
      <div class="actions">
        <button class="btn primary" type="submit">Сохранить</button>
        ${acc ? '<button class="btn danger" type="button" id="delAcc">Удалить</button>' : ''}
      </div>
    </form>`);
  const form = $('#accForm');
  $('[data-close]', sheet).addEventListener('click', closeSheet);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const body = {
      name: fd.get('name'),
      balance: Math.round(Number(fd.get('balance') || 0) * 100),
      note: fd.get('note') || null,
    };
    try {
      if (acc) await store.saveAccount(body, acc.id);
      else await store.saveAccount(body, null);
      closeSheet();
      await load();
      toast('Сохранено');
    } catch (err) {
      toast(err.message);
    }
  });
  if (acc) {
    $('#delAcc').addEventListener('click', async () => {
      if (!confirm('Удалить счёт?')) return;
      await store.deleteAccount(acc.id);
      closeSheet();
      await load();
      toast('Удалено');
    });
  }
}

// ---------- вкладки и кнопки ----------

$$('#tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    $$('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    $$('.panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-' + b.dataset.panel));
    window.scrollTo({ top: 0 });
  }),
);

$('#prevMonth').addEventListener('click', () => {
  const [y, m] = viewMonth.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  viewMonth = d.toISOString().slice(0, 7);
  recompute();
  renderCalendar();
  renderDay();
});
$('#nextMonth').addEventListener('click', () => {
  const [y, m] = viewMonth.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  viewMonth = d.toISOString().slice(0, 7);
  recompute();
  renderCalendar();
  renderDay();
});

$$('#horizon button').forEach((b) =>
  b.addEventListener('click', () => {
    horizon = Number(b.dataset.h);
    $$('#horizon button').forEach((x) => x.classList.toggle('active', x === b));
    recompute();
    renderHeader();
    renderForecast();
  }),
);

$('#fab').addEventListener('click', () => openOperation({ date: selectedDate }));
$('#addCard').addEventListener('click', () => openCard(null));
$('#addAccount').addEventListener('click', () => openAccount(null));

$('#exportBtn').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(S, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `money-backup-${todayISO}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});

$('#importBtn').addEventListener('click', () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json';
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    if (!confirm('Заменить все текущие данные содержимым файла?')) return;
    try {
      const data = JSON.parse(await file.text());
      await store.replaceAll(data);
      await load();
      toast('Импортировано');
    } catch (err) {
      toast('Не получилось: ' + err.message);
    }
  };
  input.click();
});

$('#resetBtn').addEventListener('click', async () => {
  if (!confirm('Удалить все счета, карты и операции? Это необратимо.')) return;
  await store.reset();
  await load();
  toast('Очищено');
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSheet();
});

(async () => {
  store = await detectStore();
  if (!store) return;
  await load();
  const note = $('#storageNote');
  if (note) {
    note.textContent =
      store.mode === 'server'
        ? 'Данные хранятся на сервере, в базе SQLite. Резервная копия — файл JSON.'
        : 'Данные хранятся только в этом браузере (localStorage). Между устройствами синхронизации нет — делайте резервные копии в JSON.';
  }
})().catch((err) => {
  document.body.innerHTML = `<div style="padding:24px;font-family:sans-serif">Не удалось загрузить данные: ${esc(err.message)}</div>`;
});
