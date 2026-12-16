'use strict';

// Controle de caixa e cofre por loja (dados fictícios).
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db');
const { createCashControl } = require('../src/cash-control');
const T = require('../src/time');

function setup() {
  const db = openDatabase(':memory:');
  const loja = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 1%'").get().id;
  const st = Number(db.prepare("INSERT INTO int_stores (source, external_id, name, location_id) VALUES ('cplug', '1', 'CENTRO', ?)").run(loja).lastInsertRowid);
  const cc = createCashControl(db);
  // CPlug de um dia: sessões por operador [operador, registrado, contado] e vendas em dinheiro da loja
  const cplug = (date, sessions, cashSales) => {
    db.prepare('INSERT INTO cplug_cash_days (store_id, date, openings) VALUES (?, ?, ?)').run(st, date, sessions.length);
    sessions.forEach(([op, reg, inf, closed = '20:00:00'], i) => db.prepare(`INSERT INTO cplug_cash_sessions (store_id, date, seq, operator, opened_at, closed_at,
      cash_informed_cents, cash_registered_cents, cash_diff_cents, total_diff_cents, rows_json) VALUES (?, ?, ?, ?, '09:00:00', ?, ?, ?, ?, 0, '{}')`)
      .run(st, date, i + 1, op, closed, inf, reg, inf - reg));
    db.prepare('INSERT INTO cplug_daily_totals (store_id, date, products_cents, other_cents, payments_cents, item_count) VALUES (?, ?, 1, 0, 1, 1)').run(st, date);
    db.prepare("INSERT INTO cplug_daily_payments (store_id, date, method, value_cents, returns_cents) VALUES (?, ?, 'Dinheiro', ?, 0)").run(st, date, cashSales);
  };
  return { db, cc, loja, cplug };
}

test('caixa e cofre: saldo inicial, vendas em dinheiro pelo CPlug, sangria, recolhimento, reforço e depósito', () => {
  const { cc, loja, cplug } = setup();
  const d1 = T.addDays(T.localDate(), -2);
  const d2 = T.addDays(T.localDate(), -1);
  const p = Object.fromEntries(cc.places(loja).length ? cc.places(loja).map((x) => [x.name, x.id]) : []);
  const add = (type, place, date, amount, note) => cc.addMove({ locationId: loja, type, placeId: p[place], date, amount, note, user: 'teste' });
  add('saldo_inicial', 'Caixa 1', d1, '200,00');
  add('saldo_inicial', 'Caixa 2', d1, '150,00');
  add('saldo_inicial', 'Cofre', d1, '1.000,00');
  add('sangria', 'Caixa 1', d1, '300,00', 'envelope 1');
  // dia 1: Caixa 1 vendeu 500 em dinheiro (esperado 200 + 500 − 300 = 400), contou 401; Caixa 2 vendeu 50, contou certo
  cplug(d1, [['Operador 1', 40000, 40100], ['Operador 2', 20000, 20000]], 55000);
  add('recolhimento', 'Caixa 1', d1, '201,00');
  add('recolhimento', 'Caixa 2', d1, '50,00');
  // dia 2: cofre manda reforço de 100 ao Caixa 2, deposita 1.200 no banco e paga 30 de gelo
  add('reforco', 'Caixa 2', d2, '100,00');
  add('deposito', 'Cofre', d2, '1.200,00', 'Santander');
  add('pagamento', 'Cofre', d2, '30,00', 'gelo');

  const r = cc.report({ locationId: loja, from: d1, to: d2 });
  const [day2, day1] = r.days;
  const [c1, c2] = day1.caixas;
  assert.deepEqual([c1.inicial, c1.sangrias, c1.esperado, c1.contado, c1.diferenca, c1.vendas, c1.recolhido, c1.final], [20000, 30000, 40000, 40100, 100, 50000, 20100, 20000]);
  assert.deepEqual([c2.vendas, c2.final], [5000, 15000]);
  assert.deepEqual(day1.alerts, [], 'vendas em dinheiro do controle (550) = CPlug (550)');
  assert.deepEqual([day1.cofre.inicial, day1.cofre.sangrias, day1.cofre.recolhido, day1.cofre.final], [100000, 30000, 25100, 155100]);
  assert.equal(day2.caixas[1].final, 25000, 'Caixa 2 sem CPlug no dia 2: 150 + reforço 100');
  assert.equal(day2.cofre.final, 155100 - 10000 - 120000 - 3000);
  assert.deepEqual(r.places.map((x) => [x.name, x.balance]), [['Caixa 1', 20000], ['Caixa 2', 25000], ['Cofre', 22100]]);
});

test('caixa e cofre: alertas — operador sem caixa, cofre negativo, contagem do cofre; pagamento exige descrição', () => {
  const { cc, loja, cplug } = setup();
  const d1 = T.addDays(T.localDate(), -1);
  const p = Object.fromEntries(cc.places(loja).map((x) => [x.name, x.id]));
  const add = (type, place, amount, note) => cc.addMove({ locationId: loja, type, placeId: p[place], date: d1, amount, note, user: 't' });
  add('saldo_inicial', 'Caixa 1', '100');
  add('saldo_inicial', 'Cofre', '50');
  add('sangria', 'Caixa 1', '40'); // sangria lançada aqui mas não feita no CPlug
  cplug(d1, [['Operador 1', 30000, 30000], ['Giovanni', 1000, 1000, null]], 20000);
  add('deposito', 'Cofre', '200');
  const r = cc.report({ locationId: loja, from: d1, to: d1 });
  const al = r.days[0].alerts.join(' | ');
  assert.match(al, /"Giovanni".*não está ligado/);
  assert.match(al, /Cofre ficou negativo/);
  assert.throws(() => add('pagamento', 'Cofre', '10', ''), /Diga o que foi pago/);
  assert.throws(() => add('sangria', 'Cofre', '10'), /Escolha um dos caixas/);
  // contagem do cofre: sobrou/faltou em relação ao sistema
  const d2 = T.localDate();
  cc.addMove({ locationId: loja, type: 'saldo_inicial', placeId: p.Cofre, date: d2, amount: '0', user: 't' });
  const r2 = cc.report({ locationId: loja, from: d2, to: d2 });
  assert.match(r2.days[0].alerts.join(' '), /Contagem do cofre sobrou R\$ 110,00/);
});

test('caixa e cofre: sangria lançada aqui mas não feita no CPlug → vendas em dinheiro não batem e o sistema avisa', () => {
  const { cc, loja, cplug } = setup();
  const d1 = T.addDays(T.localDate(), -1);
  const p = Object.fromEntries(cc.places(loja).map((x) => [x.name, x.id]));
  cc.addMove({ locationId: loja, type: 'saldo_inicial', placeId: p['Caixa 1'], date: d1, amount: '100', user: 't' });
  cc.addMove({ locationId: loja, type: 'sangria', placeId: p['Caixa 1'], date: d1, amount: '40', user: 't' });
  cplug(d1, [['Operador 1', 30000, 30000]], 20000); // CPlug: 100 + 200 vendidos, sem a sangria
  const r = cc.report({ locationId: loja, from: d1, to: d1 });
  assert.equal(r.days[0].caixas[0].vendas, 24000);
  assert.match(r.days[0].alerts.join(' '), /Vendas em dinheiro pelo controle R\$ 240,00 × CPlug R\$ 200,00/);
});
