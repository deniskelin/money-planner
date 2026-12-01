// Движок прогноза. Чистые функции без DOM и БД — используются и сервером, и браузером.
// Все суммы — в копейках (целые числа), даты — строки YYYY-MM-DD.

export const DAY_MS = 86400000;

export function parseISO(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

export function toISO(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

export function addDays(iso, n) {
  return toISO(parseISO(iso) + n * DAY_MS);
}

export function diffDays(a, b) {
  return Math.round((parseISO(b) - parseISO(a)) / DAY_MS);
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function monthKey(iso) {
  return iso.slice(0, 7);
}

export function startOfMonth(iso) {
  return iso.slice(0, 8) + '01';
}

/** Последний день месяца, в котором лежит дата. */
export function endOfMonth(iso) {
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  return `${y}-${String(m).padStart(2, '0')}-${String(daysInMonth(y, m)).padStart(2, '0')}`;
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/**
 * Даты регулярного платежа в диапазоне [from, to].
 * rule: { freq: 'daily'|'weekly'|'biweekly'|'monthly', dayOfMonth?, startDate, endDate? }
 */
export function occurrencesBetween(rule, from, to) {
  const out = [];
  if (rule.active === false) return out;
  const start = rule.startDate || from;
  const f = from > start ? from : start;
  const t = rule.endDate && rule.endDate < to ? rule.endDate : to;
  if (f > t) return out;

  const freq = rule.freq || 'monthly';
  if (freq === 'monthly') {
    const day = clamp(Number(rule.dayOfMonth) || Number(start.slice(8, 10)), 1, 31);
    let y = Number(f.slice(0, 4));
    let m = Number(f.slice(5, 7));
    // начинаем с месяца, в котором лежит from, и идём вперёд
    for (let guard = 0; guard < 1200; guard++) {
      const d = Math.min(day, daysInMonth(y, m));
      const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (iso > t) break;
      if (iso >= f) out.push(iso);
      m += 1;
      if (m > 12) { m = 1; y += 1; }
    }
    return out;
  }

  const step = freq === 'daily' ? 1 : freq === 'weekly' ? 7 : 14;
  let ts = parseISO(start);
  const fts = parseISO(f);
  if (ts < fts) ts += Math.ceil((fts - ts) / (step * DAY_MS)) * step * DAY_MS;
  const tts = parseISO(t);
  for (; ts <= tts; ts += step * DAY_MS) out.push(toISO(ts));
  return out;
}

export const KIND_LABELS = {
  income: 'Приход',
  expense: 'Расход',
  card_withdraw: 'Снятие с кредитки',
  card_repay: 'Погашение кредитки',
  card_spend: 'Покупка с кредитки',
  transfer: 'Перевод',
};

/** Знак влияния операции на деньги на счетах. */
export function cashDelta(op) {
  switch (op.kind) {
    case 'income':
    case 'card_withdraw':
      return op.amount;
    case 'expense':
    case 'card_repay':
      return -op.amount;
    case 'transfer':
      return -op.amount; // отдельно прибавляется получателю
    default:
      return 0; // card_spend
  }
}

export function appliesToCard(kind) {
  return kind === 'card_withdraw' || kind === 'card_repay' || kind === 'card_spend';
}

/**
 * Прогноз.
 * accounts: [{ id, name, balance }]
 * cards: [{ id, name, limitAmount, debt, graceDays, freeWithdrawLimit, withdrawFeePct,
 *          withdrawFeeMin, ratePct, debtDueDate }]
 * operations: [{ id, date, kind, amount, accountId, cardId, category, comment }]
 * recurring: [{ id, date?, kind, amount, accountId, cardId, category, comment, freq, dayOfMonth, startDate, endDate, active }]
 */
export function buildForecast({ accounts = [], cards = [], operations = [], recurring = [], from, to }) {
  const balances = {};
  for (const a of accounts) balances[a.id] = a.balance || 0;

  const cardsState = {};
  for (const c of cards) {
    const lots = [];
    if ((c.debt || 0) > 0) {
      lots.push({
        amount: c.debt,
        remaining: c.debt,
        date: c.debtDate || from,
        due: c.debtDueDate || null,
        kind: 'existing',
      });
    }
    cardsState[c.id] = {
      id: c.id,
      name: c.name,
      limitAmount: c.limitAmount || 0,
      debt: c.debt || 0,
      lots,
      withdrawUsed: Object.create(null),
      feeTotal: 0,
      interestTotal: 0,
      peakDebt: c.debt || 0,
    };
  }

  // Собираем события периода
  const events = [];
  for (const op of operations) {
    if (op.date < from || op.date > to) continue;
    events.push({ ...op, source: 'oneoff' });
  }
  for (const rule of recurring) {
    if (rule.active === false) continue;
    for (const date of occurrencesBetween(rule, from, to)) {
      events.push({
        ...rule,
        id: `r${rule.id}:${date}`,
        ruleId: rule.id,
        date,
        source: 'recurring',
      });
    }
  }
  events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const byDate = new Map();
  for (const ev of events) {
    if (!byDate.has(ev.date)) byDate.set(ev.date, []);
    byDate.get(ev.date).push(ev);
  }

  const warnings = [];
  const days = [];
  const seenWarn = new Set();
  const warn = (key, text) => {
    if (seenWarn.has(key)) return;
    seenWarn.add(key);
    warnings.push(text);
  };

  const payFee = (card, ev, fee) => {
    const state = cardsState[card.id];
    // комиссия банка уходит в долг по карте (свободный лимит уменьшается)
    state.debt += fee;
    state.feeTotal += fee;
    state.lots.push({
      amount: fee,
      remaining: fee,
      date: ev.date,
      due: addDays(ev.date, card.graceDays || 0),
      kind: 'fee',
    });
    ev.fee = (ev.fee || 0) + fee;
  };

  let date = from;
  while (date <= to) {
    const todays = byDate.get(date) || [];
    for (const ev of todays) {
      const amt = Number(ev.amount) || 0;
      switch (ev.kind) {
        case 'income':
        case 'expense': {
          const acc = ev.accountId ?? accounts[0]?.id;
          if (acc == null) break;
          balances[acc] = (balances[acc] || 0) + cashDelta(ev);
          if (balances[acc] < 0)
            warn(`neg:${acc}:${ev.date}`, `${ev.date}: на счёте «${accName(accounts, acc)}» уходит в минус`);
          break;
        }
        case 'transfer': {
          const fromAcc = ev.accountId ?? accounts[0]?.id;
          const toAcc = ev.toAccountId;
          if (fromAcc != null) balances[fromAcc] = (balances[fromAcc] || 0) - amt;
          if (toAcc != null) balances[toAcc] = (balances[toAcc] || 0) + amt;
          if (fromAcc != null && balances[fromAcc] < 0)
            warn(`neg:${fromAcc}:${ev.date}`, `${ev.date}: на счёте «${accName(accounts, fromAcc)}» уходит в минус`);
          break;
        }
        case 'card_withdraw': {
          const card = cards.find((c) => c.id === ev.cardId);
          if (!card) break;
          const st = cardsState[card.id];
          const acc = ev.accountId ?? accounts[0]?.id;
          if (acc != null) balances[acc] = (balances[acc] || 0) + amt;
          st.debt += amt;
          st.lots.push({ amount: amt, remaining: amt, date, due: addDays(date, card.graceDays || 0), kind: 'withdraw' });

          const mk = `${card.id}:${monthKey(date)}`;
          const usedBefore = st.withdrawUsed[mk] || 0;
          const used = usedBefore + amt;
          st.withdrawUsed[mk] = used;
          const freeLimit = card.freeWithdrawLimit || 0;
          if (freeLimit > 0 && used > freeLimit) {
            const excess = Math.min(amt, used - Math.max(usedBefore, freeLimit));
            if (excess > 0) {
              const pct = (card.withdrawFeePct || 0) / 100;
              const fee = Math.max(Math.round(excess * pct), card.withdrawFeeMin || 0);
              if (fee > 0) {
                payFee(card, ev, fee);
                warn(
                  `fee:${card.id}:${ev.date}`,
                  `${ev.date}: снятие с «${card.name}» сверх бесплатного лимита — комиссия ≈ ${rub(fee)}`,
                );
              }
            }
          }
          if (st.limitAmount && st.debt > st.limitAmount)
            warn(`limit:${card.id}:${ev.date}`, `${ev.date}: «${card.name}» превышает лимит на ${rub(st.debt - st.limitAmount)}`);
          break;
        }
        case 'card_spend': {
          const card = cards.find((c) => c.id === ev.cardId);
          if (!card) break;
          const st = cardsState[card.id];
          st.debt += amt;
          st.lots.push({ amount: amt, remaining: amt, date, due: addDays(date, card.graceDays || 0), kind: 'spend' });
          if (st.limitAmount && st.debt > st.limitAmount)
            warn(`limit:${card.id}:${ev.date}`, `${ev.date}: «${card.name}» превышает лимит на ${rub(st.debt - st.limitAmount)}`);
          break;
        }
        case 'card_repay': {
          const card = cards.find((c) => c.id === ev.cardId);
          if (!card) break;
          const st = cardsState[card.id];
          const acc = ev.accountId ?? accounts[0]?.id;
          if (acc != null) balances[acc] = (balances[acc] || 0) - amt;
          if (acc != null && balances[acc] < 0)
            warn(`neg:${acc}:${ev.date}`, `${ev.date}: на счёте «${accName(accounts, acc)}» уходит в минус`);
          let left = amt;
          st.debt = Math.max(0, st.debt - amt);
          for (const lot of st.lots) {
            if (left <= 0) break;
            if (lot.remaining <= 0) continue;
            const take = Math.min(lot.remaining, left);
            lot.remaining -= take;
            left -= take;
          }
          break;
        }
        default:
          break;
      }
      if (ev.cardId && cardsState[ev.cardId]) {
        const st = cardsState[ev.cardId];
        st.peakDebt = Math.max(st.peakDebt, st.debt);
      }
    }

    const cardView = {};
    for (const c of cards) {
      const st = cardsState[c.id];
      let overdue = 0;
      let due30 = 0;
      for (const lot of st.lots) {
        if (lot.remaining <= 0 || !lot.due) continue;
        if (lot.due < date) overdue += lot.remaining;
        else if (diffDays(date, lot.due) <= 30) due30 += lot.remaining;
      }
      cardView[c.id] = {
        debt: st.debt,
        available: Math.max(0, (c.limitAmount || 0) - st.debt),
        overdue,
        due30,
      };
    }

    const total = Object.values(balances).reduce((s, v) => s + v, 0);
    days.push({
      date,
      balances: { ...balances },
      total,
      cards: cardView,
      cashOut: todays.filter((e) => cashDelta(e) < 0 || e.kind === 'card_repay').reduce((s, e) => s + Math.abs(cashDelta(e)), 0),
      cashIn: todays.filter((e) => cashDelta(e) > 0).reduce((s, e) => s + cashDelta(e), 0),
      events: todays,
    });
    date = addDays(date, 1);
  }

  // Итоговые данные по картам + оценка процентов по просрочке
  const cardSummary = {};
  for (const c of cards) {
    const st = cardsState[c.id];
    let overdue = 0;
    let interest = 0;
    let nextDue = null;
    for (const lot of st.lots) {
      if (lot.remaining <= 0) continue;
      if (lot.due) {
        if (lot.due < to) {
          overdue += lot.remaining;
          const d = Math.max(0, diffDays(lot.due, to));
          interest += Math.round((lot.remaining * ((c.ratePct || 0) / 100) * d) / 365);
        } else {
          interest += 0; // ещё в грейсе
        }
        if (!nextDue || lot.due < nextDue) nextDue = lot.due;
      }
    }
    st.interestTotal = interest;
    cardSummary[c.id] = {
      id: c.id,
      debt: st.debt,
      available: Math.max(0, (c.limitAmount || 0) - st.debt),
      limitAmount: c.limitAmount || 0,
      overdue,
      interest,
      nextDue,
      feeTotal: st.feeTotal,
      peakDebt: st.peakDebt,
      withdrawUsed: { ...st.withdrawUsed },
    };
  }

  const delinquent = Object.values(cardSummary).filter((c) => c.overdue > 0);
  for (const c of delinquent) {
    const card = cards.find((x) => x.id === c.id);
    warn(
      `overdue:${c.id}`,
      `«${card?.name || c.id}»: ${rub(c.overdue)} просрочено к ${to}, проценты ≈ ${rub(c.interest)}`,
    );
  }

  return {
    from,
    to,
    days,
    cards: cardSummary,
    warnings,
    startingCash: accounts.reduce((s, a) => s + (a.balance || 0), 0),
    endingCash: days.length ? days[days.length - 1].total : accounts.reduce((s, a) => s + (a.balance || 0), 0),
  };
}

function accName(accounts, id) {
  return accounts.find((a) => a.id === id)?.name || id;
}

export function rub(cents) {
  const v = Math.round(cents / 100);
  return new Intl.NumberFormat('ru-RU').format(v) + ' ₽';
}

export function fmtMoney(cents, { sign = false } = {}) {
  const neg = cents < 0;
  const v = Math.abs(cents / 100);
  const s = new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: Number.isInteger(v) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(v);
  const prefix = neg ? '−' : sign ? '+' : '';
  return `${prefix}${s} ₽`;
}
