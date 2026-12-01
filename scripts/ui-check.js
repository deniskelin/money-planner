// Дымовой тест интерфейса: поднимает index.html в happy-dom, выполняет app.js
// и проверяет, что данные отрисовались. Работает в двух режимах:
//   bun scripts/ui-check.js            — против живого сервера (нужен APP_TOKEN)
//   bun scripts/ui-check.js --local    — как на GitHub Pages, данные в localStorage
import { Window } from 'happy-dom';

const LOCAL = process.argv.includes('--local');
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const TOKEN = process.env.APP_TOKEN || '';
const APP = new URL('../public/app.js', import.meta.url).pathname;

const errors = [];
process.on('unhandledRejection', (e) => errors.push('unhandledRejection: ' + (e?.message || e)));

const win = new Window({ url: BASE + '/' });
win.document.write(await Bun.file(new URL('../public/index.html', import.meta.url).pathname).text());

globalThis.window = win;
globalThis.document = win.document;
globalThis.navigator = win.navigator;
globalThis.HTMLElement = win.HTMLElement;
globalThis.Node = win.Node;
globalThis.Event = win.Event;
globalThis.CustomEvent = win.CustomEvent;
globalThis.FormData = win.FormData;
globalThis.localStorage = win.localStorage;
globalThis.confirm = () => true;
globalThis.alert = () => {};

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const url = new URL(String(input), BASE);
  if (LOCAL && url.pathname.startsWith('/api')) {
    return Promise.resolve(new Response('not found', { status: 404 }));
  }
  const headers = { ...(init.headers || {}) };
  if (TOKEN) headers.cookie = 'app_token=' + TOKEN;
  return realFetch(url, { ...init, headers });
};

await import(APP + '?v=' + Date.now());
await new Promise((r) => setTimeout(r, 600));

const q = (sel) => win.document.querySelectorAll(sel);
const text = (sel) => win.document.querySelector(sel)?.textContent?.trim() || '';

const checks = [
  ['календарная сетка', q('.cal-cell[data-date]').length >= 28],
  ['итог денег', /150\s?000/.test(text('#total'))],
  ['долг по картам в шапке', /долг по картам/i.test(text('#cardsInfo'))],
  ['список кредиток', /Кредитка 1/.test(text('#cardsList'))],
  ['прогноз построен', q('#chart path').length > 0],
  ['предупреждение о минусе', /минус/i.test(text('#warnings'))],
  ['подпись о хранилище', LOCAL ? /браузере/i.test(text('#storageNote')) : /сервере/i.test(text('#storageNote'))],
];

let failed = 0;
for (const [name, ok] of checks) {
  if (!ok) failed++;
  console.log(`${ok ? '✓' : '✗'} ${name}`);
}

// --- интерактив: добавление операции через форму ---
try {
  win.document.querySelector('#fab').click();
  await new Promise((r) => setTimeout(r, 50));
  const form = win.document.querySelector('#opForm');
  if (!form) throw new Error('форма не открылась');
  form.querySelector('[name=amount]').value = '7777';
  form.querySelector('[data-kind=income]').click();
  form.querySelector('[name=comment]').value = 'Проверка формы';
  form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 600));
  const ok = /7\s?777/.test(win.document.querySelector('#dayOps')?.textContent || '');
  if (!ok) failed++;
  console.log(`${ok ? '✓' : '✗'} добавление операции через форму`);
} catch (err) {
  failed++;
  console.log('✗ интерактив: ' + err.message);
}

if (errors.length) {
  failed++;
  console.log('✗ ошибки выполнения:\n' + errors.join('\n'));
}
console.log((LOCAL ? '[local] ' : '[server] ') + (failed ? `ПРОВАЛЕНО: ${failed}` : 'всё ок'));
process.exit(failed ? 1 : 0);
