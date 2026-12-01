import { describe, expect, test } from 'bun:test';
import {
  buildForecast,
  occurrencesBetween,
  addDays,
  diffDays,
  daysInMonth,
  endOfMonth,
} from '../public/logic.js';

describe('даты', () => {
  test('addDays переходит через месяц и год', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2026-12-01', -1)).toBe('2026-11-30');
  });

  test('diffDays считает дни', () => {
    expect(diffDays('2026-12-01', '2026-12-11')).toBe(10);
  });

  test('daysInMonth и конец месяца', () => {
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2028, 2)).toBe(29);
    expect(endOfMonth('2026-12-05')).toBe('2026-12-31');
  });
});

describe('регулярные платежи', () => {
  test('каждый месяц 10-го', () => {
    const dates = occurrencesBetween(
      { freq: 'monthly', dayOfMonth: 10, startDate: '2026-12-10' },
      '2026-12-01',
      '2027-02-28',
    );
    expect(dates).toEqual(['2026-12-10', '2027-01-10', '2027-02-10']);
  });

  test('31-е число в коротком месяце → последний день', () => {
    const dates = occurrencesBetween(
      { freq: 'monthly', dayOfMonth: 31, startDate: '2027-01-31' },
      '2027-01-01',
      '2027-04-30',
    );
    expect(dates).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  });

  test('еженедельно с шагом от даты старта', () => {
    const dates = occurrencesBetween(
      { freq: 'weekly', startDate: '2026-12-03' },
      '2026-12-01',
      '2026-12-17',
    );
    expect(dates).toEqual(['2026-12-03', '2026-12-10', '2026-12-17']);
  });

  test('выключенное правило не даёт дат', () => {
    expect(
      occurrencesBetween({ freq: 'daily', startDate: '2026-12-01', active: false }, '2026-12-01', '2026-12-05'),
    ).toEqual([]);
  });
});

const base = {
  accounts: [{ id: 1, name: 'Основной', balance: 10000000 }],
  cards: [],
  recurring: [],
};

describe('прогноз остатка', () => {
  test('приход и расход меняют остаток по дням', () => {
    const res = buildForecast({
      ...base,
      from: '2026-12-01',
      to: '2026-12-05',
      operations: [
        { id: 1, date: '2026-12-02', kind: 'income', amount: 16000000, accountId: 1 },
        { id: 2, date: '2026-12-03', kind: 'expense', amount: 5000000, accountId: 1 },
      ],
    });
    expect(res.days.map((d) => d.total)).toEqual([
      10000000, 26000000, 21000000, 21000000, 21000000,
    ]);
  });

  test('день без операций сохраняет остаток', () => {
    const res = buildForecast({ ...base, from: '2026-12-01', to: '2026-12-03', operations: [] });
    expect(res.days.every((d) => d.total === 10000000)).toBe(true);
  });

  test('регулярный платёж попадает в прогноз', () => {
    const res = buildForecast({
      ...base,
      from: '2026-12-01',
      to: '2026-12-31',
      operations: [],
      recurring: [
        { id: 9, kind: 'expense', amount: 3000000, accountId: 1, freq: 'monthly', dayOfMonth: 10, startDate: '2026-12-10', active: true },
      ],
    });
    expect(res.days.find((d) => d.date === '2026-12-09').total).toBe(10000000);
    expect(res.days.find((d) => d.date === '2026-12-10').total).toBe(7000000);
    expect(res.days.find((d) => d.date === '2026-12-31').total).toBe(7000000);
  });
});

const cardBase = {
  accounts: [{ id: 1, name: 'Основной', balance: 5000000 }],
  cards: [
    {
      id: 1,
      name: 'Кредитка',
      limitAmount: 30000000,
      debt: 0,
      graceDays: 30,
      freeWithdrawLimit: 5000000,
      withdrawFeePct: 2.9,
      withdrawFeeMin: 39000,
      ratePct: 36,
    },
  ],
  recurring: [],
};

describe('кредитки', () => {
  test('снятие даёт деньги на счёт и долг по карте', () => {
    const res = buildForecast({
      ...cardBase,
      from: '2026-12-01',
      to: '2026-12-02',
      operations: [{ id: 1, date: '2026-12-01', kind: 'card_withdraw', amount: 4000000, accountId: 1, cardId: 1 }],
    });
    expect(res.days[0].total).toBe(9000000);
    expect(res.cards[1].debt).toBe(4000000);
    expect(res.cards[1].available).toBe(26000000);
  });

  test('снятие сверх бесплатного лимита даёт комиссию', () => {
    const res = buildForecast({
      ...cardBase,
      from: '2026-12-01',
      to: '2026-12-02',
      operations: [{ id: 1, date: '2026-12-01', kind: 'card_withdraw', amount: 10000000, accountId: 1, cardId: 1 }],
    });
    // бесплатно 5 000 000, сверх — 5 000 000 × 2,9 % = 145 000
    expect(res.cards[1].feeTotal).toBe(145000);
    expect(res.cards[1].debt).toBe(10145000);
    // деньги: 5 000 000 + 10 000 000, комиссия уходит в долг по карте
    expect(res.days[0].total).toBe(15000000);
  });

  test('погашение уменьшает долг и деньги', () => {
    const res = buildForecast({
      ...cardBase,
      from: '2026-12-01',
      to: '2026-12-03',
      operations: [
        { id: 1, date: '2026-12-01', kind: 'card_withdraw', amount: 4000000, accountId: 1, cardId: 1 },
        { id: 2, date: '2026-12-03', kind: 'card_repay', amount: 4000000, accountId: 1, cardId: 1 },
      ],
    });
    expect(res.days[2].total).toBe(5000000);
    expect(res.cards[1].debt).toBe(0);
  });

  test('покупка с кредитки не меняет деньги, но растит долг', () => {
    const res = buildForecast({
      ...cardBase,
      from: '2026-12-01',
      to: '2026-12-02',
      operations: [{ id: 1, date: '2026-12-01', kind: 'card_spend', amount: 700000, accountId: 1, cardId: 1 }],
    });
    expect(res.days[0].total).toBe(5000000);
    expect(res.cards[1].debt).toBe(700000);
  });

  test('грейс истёк — считается просрочка и проценты', () => {
    const res = buildForecast({
      ...cardBase,
      from: '2026-12-01',
      to: '2027-02-01',
      operations: [{ id: 1, date: '2026-12-01', kind: 'card_withdraw', amount: 4000000, accountId: 1, cardId: 1 }],
    });
    // грейс 30 дней → долг должен быть закрыт до 2026-12-31, к 1 февраля просрочка
    expect(res.cards[1].overdue).toBe(4000000);
    expect(res.cards[1].interest).toBeGreaterThan(0);
  });

  test('превышение лимита попадает в предупреждения', () => {
    const res = buildForecast({
      ...cardBase,
      from: '2026-12-01',
      to: '2026-12-02',
      operations: [{ id: 1, date: '2026-12-01', kind: 'card_spend', amount: 31000000, accountId: 1, cardId: 1 }],
    });
    expect(res.warnings.some((w) => w.includes('лимит'))).toBe(true);
  });
});

describe('переводы', () => {
  test('перевод между счетами не меняет общий остаток', () => {
    const res = buildForecast({
      accounts: [
        { id: 1, name: 'A', balance: 1000000 },
        { id: 2, name: 'B', balance: 0 },
      ],
      cards: [],
      recurring: [],
      from: '2026-12-01',
      to: '2026-12-02',
      operations: [{ id: 1, date: '2026-12-01', kind: 'transfer', amount: 300000, accountId: 1, toAccountId: 2 }],
    });
    expect(res.days[0].total).toBe(1000000);
    expect(res.days[0].balances[1]).toBe(700000);
    expect(res.days[0].balances[2]).toBe(300000);
  });
});
