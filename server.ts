import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join, extname } from 'node:path';
import { buildForecast, addDays, toISO } from './public/logic.js';

const ROOT = import.meta.dir;
const DATA_DIR = process.env.DATA_DIR || join(ROOT, 'data');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const APP_TOKEN = process.env.APP_TOKEN || '';

mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(join(DATA_DIR, 'planner.db'));
db.run('PRAGMA journal_mode = WAL');

db.run(`
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  balance INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  limit_amount INTEGER NOT NULL DEFAULT 0,
  debt INTEGER NOT NULL DEFAULT 0,
  grace_days INTEGER NOT NULL DEFAULT 120,
  free_withdraw_limit INTEGER NOT NULL DEFAULT 0,
  withdraw_fee_pct REAL NOT NULL DEFAULT 0,
  withdraw_fee_min INTEGER NOT NULL DEFAULT 0,
  rate_pct REAL NOT NULL DEFAULT 0,
  debt_due_date TEXT,
  note TEXT,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS operations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount INTEGER NOT NULL,
  account_id INTEGER,
  to_account_id INTEGER,
  card_id INTEGER,
  category TEXT,
  comment TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recurring (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  amount INTEGER NOT NULL,
  account_id INTEGER,
  to_account_id INTEGER,
  card_id INTEGER,
  category TEXT,
  comment TEXT,
  freq TEXT NOT NULL DEFAULT 'monthly',
  day_of_month INTEGER,
  start_date TEXT NOT NULL,
  end_date TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`);

const today = () => toISO(Date.now());

// ---------- чтение состояния ----------

function accounts() {
  return db.query('SELECT * FROM accounts ORDER BY sort, id').all().map((r) => ({
    id: r.id,
    name: r.name,
    balance: r.balance,
    note: r.note,
  }));
}

function cards() {
  return db.query('SELECT * FROM cards ORDER BY sort, id').all().map((r) => ({
    id: r.id,
    name: r.name,
    limitAmount: r.limit_amount,
    debt: r.debt,
    graceDays: r.grace_days,
    freeWithdrawLimit: r.free_withdraw_limit,
    withdrawFeePct: r.withdraw_fee_pct,
    withdrawFeeMin: r.withdraw_fee_min,
    ratePct: r.rate_pct,
    debtDueDate: r.debt_due_date,
    note: r.note,
  }));
}

function operations({ from, to } = {}) {
  let sql = 'SELECT * FROM operations';
  const params = [];
  if (from) {
    sql += ' WHERE date >= ?';
    params.push(from);
  }
  if (to) {
    sql += from ? ' AND date <= ?' : ' WHERE date <= ?';
    params.push(to);
  }
  sql += ' ORDER BY date, id';
  return db.query(sql).all(...params).map((r) => ({
    id: r.id,
    date: r.date,
    kind: r.kind,
    amount: r.amount,
    accountId: r.account_id,
    toAccountId: r.to_account_id,
    cardId: r.card_id,
    category: r.category,
    comment: r.comment,
  }));
}

function recurring() {
  return db.query('SELECT * FROM recurring ORDER BY start_date, id').all().map((r) => ({
    id: r.id,
    kind: r.kind,
    amount: r.amount,
    accountId: r.account_id,
    toAccountId: r.to_account_id,
    cardId: r.card_id,
    category: r.category,
    comment: r.comment,
    freq: r.freq,
    dayOfMonth: r.day_of_month,
    startDate: r.start_date,
    endDate: r.end_date,
    active: !!r.active,
  }));
}

function state() {
  return { today: today(), accounts: accounts(), cards: cards(), operations: operations(), recurring: recurring() };
}

function forecast(from, to) {
  const f = from || today();
  const t = to || addDays(f, 120);
  return buildForecast({
    from: f,
    to: t,
    accounts: accounts(),
    cards: cards(),
    operations: operations({ from: f, to: t }),
    recurring: recurring(),
  });
}

// ---------- запись ----------

const num = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : d;
};
const str = (v) => (v == null || v === '' ? null : String(v));
const KINDS = new Set(['income', 'expense', 'card_withdraw', 'card_repay', 'card_spend', 'transfer']);
const FREQS = new Set(['monthly', 'weekly', 'biweekly', 'daily']);

function requireKind(kind) {
  if (!KINDS.has(kind)) throw new HttpError(400, 'Неизвестный тип операции: ' + kind);
  return kind;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function saveOperation(body, id) {
  requireKind(body.kind);
  const row = {
    date: str(body.date),
    kind: body.kind,
    amount: Math.abs(num(body.amount)),
    account_id: body.accountId == null ? null : num(body.accountId),
    to_account_id: body.toAccountId == null ? null : num(body.toAccountId),
    card_id: body.cardId == null ? null : num(body.cardId),
    category: str(body.category),
    comment: str(body.comment),
  };
  if (!row.date || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) throw new HttpError(400, 'Нужна дата в формате ГГГГ-ММ-ДД');
  if (row.amount <= 0) throw new HttpError(400, 'Сумма должна быть больше нуля');
  if (id) {
    db.run(
      `UPDATE operations SET date=?, kind=?, amount=?, account_id=?, to_account_id=?, card_id=?, category=?, comment=? WHERE id=?`,
      [row.date, row.kind, row.amount, row.account_id, row.to_account_id, row.card_id, row.category, row.comment, id],
    );
    return operations().find((o) => o.id === id);
  }
  const info = db.run(
    `INSERT INTO operations (date, kind, amount, account_id, to_account_id, card_id, category, comment, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [row.date, row.kind, row.amount, row.account_id, row.to_account_id, row.card_id, row.category, row.comment, new Date().toISOString()],
  );
  return operations().find((o) => o.id === Number(info.lastInsertRowid));
}

function saveRecurring(body, id) {
  requireKind(body.kind);
  const freq = FREQS.has(body.freq) ? body.freq : 'monthly';
  const row = {
    kind: body.kind,
    amount: Math.abs(num(body.amount)),
    account_id: body.accountId == null ? null : num(body.accountId),
    to_account_id: body.toAccountId == null ? null : num(body.toAccountId),
    card_id: body.cardId == null ? null : num(body.cardId),
    category: str(body.category),
    comment: str(body.comment),
    freq,
    day_of_month: body.dayOfMonth == null ? null : num(body.dayOfMonth),
    start_date: str(body.startDate) || today(),
    end_date: str(body.endDate),
    active: body.active === false ? 0 : 1,
  };
  if (row.amount <= 0) throw new HttpError(400, 'Сумма должна быть больше нуля');
  if (id) {
    db.run(
      `UPDATE recurring SET kind=?,amount=?,account_id=?,to_account_id=?,card_id=?,category=?,comment=?,freq=?,day_of_month=?,start_date=?,end_date=?,active=? WHERE id=?`,
      [row.kind, row.amount, row.account_id, row.to_account_id, row.card_id, row.category, row.comment, row.freq, row.day_of_month, row.start_date, row.end_date, row.active, id],
    );
    return recurring().find((r) => r.id === id);
  }
  const info = db.run(
    `INSERT INTO recurring (kind,amount,account_id,to_account_id,card_id,category,comment,freq,day_of_month,start_date,end_date,active)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [row.kind, row.amount, row.account_id, row.to_account_id, row.card_id, row.category, row.comment, row.freq, row.day_of_month, row.start_date, row.end_date, row.active],
  );
  return recurring().find((r) => r.id === Number(info.lastInsertRowid));
}

function saveAccount(body, id) {
  const name = str(body.name);
  if (!name) throw new HttpError(400, 'Нужно название счёта');
  if (id) {
    db.run('UPDATE accounts SET name=?, balance=?, note=? WHERE id=?', [name, num(body.balance), str(body.note), id]);
    return accounts().find((a) => a.id === id);
  }
  const info = db.run('INSERT INTO accounts (name, balance, note, sort) VALUES (?,?,?,?)', [name, num(body.balance), str(body.note), num(body.sort)]);
  return accounts().find((a) => a.id === Number(info.lastInsertRowid));
}

function saveCard(body, id) {
  const name = str(body.name);
  if (!name) throw new HttpError(400, 'Нужно название карты');
  const row = [
    name,
    Math.abs(num(body.limitAmount)),
    Math.abs(num(body.debt)),
    num(body.graceDays),
    Math.abs(num(body.freeWithdrawLimit)),
    Number(body.withdrawFeePct) || 0,
    Math.abs(num(body.withdrawFeeMin)),
    Number(body.ratePct) || 0,
    str(body.debtDueDate),
    str(body.note),
  ];
  if (id) {
    db.run(
      `UPDATE cards SET name=?,limit_amount=?,debt=?,grace_days=?,free_withdraw_limit=?,withdraw_fee_pct=?,withdraw_fee_min=?,rate_pct=?,debt_due_date=?,note=? WHERE id=?`,
      [...row, id],
    );
    return cards().find((c) => c.id === id);
  }
  const info = db.run(
    `INSERT INTO cards (name,limit_amount,debt,grace_days,free_withdraw_limit,withdraw_fee_pct,withdraw_fee_min,rate_pct,debt_due_date,note,sort)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [...row, num(body.sort)],
  );
  return cards().find((c) => c.id === Number(info.lastInsertRowid));
}

function seedDemo() {
  const accId = Number(
    db.run("INSERT INTO accounts (name, balance, note, sort) VALUES ('Основной счёт', 15000000, 'Зарплатная карта / наличные', 0)").lastInsertRowid,
  );
  const card1 = Number(
    db.run(
      `INSERT INTO cards (name,limit_amount,debt,grace_days,free_withdraw_limit,withdraw_fee_pct,withdraw_fee_min,rate_pct,debt_due_date,note,sort)
       VALUES ('Кредитка 1', 30000000, 26000000, 120, 5000000, 2.9, 39000, 24.9, NULL, 'Пример из задачи', 0)`,
    ).lastInsertRowid,
  );
  const card2 = Number(
    db.run(
      `INSERT INTO cards (name,limit_amount,debt,grace_days,free_withdraw_limit,withdraw_fee_pct,withdraw_fee_min,rate_pct,debt_due_date,note,sort)
       VALUES ('Кредитка 2', 25000000, 20000000, 90, 3000000, 2.9, 39000, 24.9, NULL, 'Пример из задачи', 1)`,
    ).lastInsertRowid,
  );
  const ops = [
    ['2026-12-10', 'income', 16000000, accId, null, 'Зарплата', 'Зарплата'],
    ['2026-12-10', 'expense', 5000000, accId, null, 'Еда', 'Еда на декабрь'],
    ['2026-12-11', 'card_repay', 26000000, accId, card1, 'Кредиты', 'Закрыть кредитку 1'],
    ['2026-12-13', 'card_repay', 20000000, accId, card2, 'Кредиты', 'Закрыть кредитку 2'],
    ['2026-12-13', 'card_withdraw', 10000000, accId, card2, 'Кредиты', 'Снять с кредитки 2'],
    ['2026-12-18', 'card_withdraw', 20000000, accId, card1, 'Кредиты', 'Снять с кредитки 1'],
  ];
  for (const [date, kind, amount, account_id, card_id, category, comment] of ops) {
    db.run(
      `INSERT INTO operations (date,kind,amount,account_id,card_id,category,comment,created_at) VALUES (?,?,?,?,?,?,?,?)`,
      [date, kind, amount, account_id, card_id, category, comment, new Date().toISOString()],
    );
  }
}

// ---------- HTTP ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

function authorized(req, url) {
  if (!APP_TOKEN) return true;
  const cookie = req.headers.get('cookie') || '';
  if (cookie.split(/;\s*/).includes('app_token=' + APP_TOKEN)) return true;
  if (url.searchParams.get('token') === APP_TOKEN) return true;
  return false;
}

async function serveStatic(pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = Bun.file(join(ROOT, 'public', rel));
  if (!(await file.exists())) return new Response('not found', { status: 404 });
  return new Response(file, {
    headers: {
      'content-type': MIME[extname(rel)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    },
  });
}

async function api(req, url, method) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const [, resource, idPart] = parts;
  const id = idPart ? Number(idPart) : null;

  if (method === 'GET' && resource === 'state') return state();

  if (method === 'GET' && resource === 'forecast') {
    return forecast(url.searchParams.get('from') || undefined, url.searchParams.get('to') || undefined);
  }

  if (resource === 'operations') {
    if (method === 'GET') return operations({ from: url.searchParams.get('from') || undefined, to: url.searchParams.get('to') || undefined });
    if (method === 'POST') return saveOperation(await req.json(), null);
    if (method === 'PUT' && id) return saveOperation(await req.json(), id);
    if (method === 'DELETE' && id) {
      db.run('DELETE FROM operations WHERE id=?', [id]);
      return { ok: true };
    }
  }

  if (resource === 'recurring') {
    if (method === 'GET') return recurring();
    if (method === 'POST') return saveRecurring(await req.json(), null);
    if (method === 'PUT' && id) return saveRecurring(await req.json(), id);
    if (method === 'DELETE' && id) {
      db.run('DELETE FROM recurring WHERE id=?', [id]);
      return { ok: true };
    }
  }

  if (resource === 'accounts') {
    if (method === 'GET') return accounts();
    if (method === 'POST') return saveAccount(await req.json(), null);
    if (method === 'PUT' && id) return saveAccount(await req.json(), id);
    if (method === 'DELETE' && id) {
      db.run('DELETE FROM accounts WHERE id=?', [id]);
      return { ok: true };
    }
  }

  if (resource === 'cards') {
    if (method === 'GET') return cards();
    if (method === 'POST') return saveCard(await req.json(), null);
    if (method === 'PUT' && id) return saveCard(await req.json(), id);
    if (method === 'DELETE' && id) {
      db.run('DELETE FROM cards WHERE id=?', [id]);
      return { ok: true };
    }
  }

  if (resource === 'export' && method === 'GET') return state();

  if (resource === 'import' && method === 'POST') {
    const body = await req.json();
    db.run('DELETE FROM operations');
    db.run('DELETE FROM recurring');
    db.run('DELETE FROM cards');
    db.run('DELETE FROM accounts');
    const accMap = new Map();
    for (const a of body.accounts || []) {
      const saved = saveAccount(a, null);
      if (a.id != null) accMap.set(a.id, saved.id);
    }
    const cardMap = new Map();
    for (const c of body.cards || []) {
      const saved = saveCard(c, null);
      if (c.id != null) cardMap.set(c.id, saved.id);
    }
    const mapAcc = (v) => (v == null ? null : accMap.get(v) ?? null);
    const mapCard = (v) => (v == null ? null : cardMap.get(v) ?? null);
    for (const o of body.operations || [])
      saveOperation({ ...o, accountId: mapAcc(o.accountId), toAccountId: mapAcc(o.toAccountId), cardId: mapCard(o.cardId) }, null);
    for (const r of body.recurring || [])
      saveRecurring({ ...r, accountId: mapAcc(r.accountId), toAccountId: mapAcc(r.toAccountId), cardId: mapCard(r.cardId) }, null);
    return { ok: true };
  }

  if (resource === 'reset' && method === 'POST') {
    db.run('DELETE FROM operations');
    db.run('DELETE FROM recurring');
    db.run('DELETE FROM cards');
    db.run('DELETE FROM accounts');
    return { ok: true };
  }

  if (resource === 'seed' && method === 'POST') {
    const count = db.query('SELECT COUNT(*) AS n FROM accounts').get().n;
    if (count === 0) seedDemo();
    return { ok: true, seeded: count === 0 };
  }

  throw new HttpError(404, 'Неизвестный метод API');
}

// первый запуск: заполняем примером из задачи, чтобы было что смотреть
if (!db.query("SELECT value FROM meta WHERE key='seeded'").get()) {
  if (db.query('SELECT COUNT(*) AS n FROM accounts').get().n === 0) seedDemo();
  db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('seeded','1')");
}

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req) {
    const url = new URL(req.url);
    const method = req.method;

    if (!authorized(req, url)) {
      if (url.pathname.startsWith('/api/')) return Response.json({ error: 'unauthorized' }, { status: 401 });
      return new Response('<h1>401</h1><p>Нужен токен: ?token=…</p>', { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }

    if (url.pathname.startsWith('/api/')) {
      try {
        const data = await api(req, url, method);
        const headers = {};
        if (url.searchParams.get('token')) headers['set-cookie'] = `app_token=${APP_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`;
        return Response.json(data, { headers });
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        return Response.json({ error: err.message || 'Ошибка' }, { status });
      }
    }

    if (method !== 'GET' && method !== 'HEAD') return new Response('method not allowed', { status: 405 });
    const staticRes = await serveStatic(url.pathname);
    if (APP_TOKEN && url.searchParams.get('token') === APP_TOKEN) {
      const headers = new Headers(staticRes.headers);
      headers.append('set-cookie', `app_token=${APP_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`);
      return new Response(staticRes.body, { status: staticRes.status, headers });
    }
    return staticRes;
  },
});

console.log(`Денежный планировщик: http://${HOST}:${server.port}`);
