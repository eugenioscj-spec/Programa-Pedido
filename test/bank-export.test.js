'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { openDatabase } = require('../src/db');
const { createBank } = require('../src/bank');
const { parseOfx } = require('../src/ofx');
const { exportStatement, statementData } = require('../src/bank-export');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/auth');

function seed() {
  const db = openDatabase(':memory:');
  const bank = createBank(db);
  const tx = (date, cents, description) => ({ fitid: null, date, amount_cents: cents, description, trntype: cents < 0 ? 'DEBIT' : 'CREDIT' });
  // saldo informado pelo banco em 30/11 = R$ 500,00 → saldo antes de tudo = 500 − (100 + 250 − 30,50 + 80) = 100,50
  bank.importApi({
    account: { bank_code: '033', bank_name: 'Santander', branch: '4316', number: '13005206', digit: '3', label: '4316 / 13005206-3' },
    transactions: [tx('2026-10-28', 10000, 'PIX RECEBIDO OUTUBRO'), tx('2026-11-03', 25000, 'PIX RECEBIDO CLIENTE'),
      tx('2026-11-10', -3050, 'TARIFA SERVIÇO AÇÃO <ESPECIAL> & CIA'), tx('2026-11-29', 8000, 'TED RECEBIDA')],
    periodStart: '2026-10-28', periodEnd: '2026-11-30', balanceCents: 50000, balanceDate: '2026-11-30', source: 'teste', user: 't',
  });
  bank.importApi({
    account: { bank_code: '341', bank_name: 'Itaú', branch: '1364', number: '97535', digit: '7', label: '1364 / 97535-7' },
    transactions: [tx('2026-11-05', -1500, 'BOLETO PAGO')], periodStart: '2026-11-01', periodEnd: '2026-11-30', source: 'teste', user: 't',
  });
  return { db, bank };
}

test('exportar extrato: saldos do período, Excel com fórmulas, CSV, PDF e OFX que volta a ser lido', async () => {
  const { db, bank } = seed();
  const sant = db.prepare("SELECT id FROM bank_accounts WHERE bank_code = '033'").get().id;
  const [d] = statementData(db, bank, { accountId: sant, from: '2026-11-01', to: '2026-11-30' });
  assert.equal(d.lines.length, 3, 'só o período pedido');
  assert.equal(d.opening_cents, 10050 + 10000, 'saldo inicial inclui o que entrou antes de 01/11');
  assert.equal(d.closing_cents, 50000);
  assert.deepEqual([d.credits, d.debits], [33000, -3050]);
  const both = statementData(db, bank, { from: '2026-11-01', to: '2026-11-30' });
  assert.equal(both.length, 2);
  assert.equal(both.find((x) => x.account.bank_code === '341').opening_cents, null, 'sem saldo do banco = não informado');

  const x = await exportStatement(db, bank, { from: '2026-11-01', to: '2026-11-30', format: 'xlsx', storeName: 'Oggi' });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(x.body);
  assert.equal(wb.worksheets.length, 2);
  const ws = wb.worksheets.find((w) => /Santander/.test(w.name));
  assert.equal(ws.getCell('C4').value, 200.5);
  assert.equal(ws.getCell('B9').value, 'TARIFA SERVIÇO AÇÃO <ESPECIAL> & CIA');
  assert.equal(ws.getCell('D9').value, 30.5);
  assert.deepEqual(ws.getCell('E10').value, { formula: 'E9+N(C10)-N(D10)', result: 500 });
  assert.equal(ws.getCell('E13').value.result, 500, 'saldo final');

  const c = (await exportStatement(db, bank, { from: '2026-11-01', to: '2026-11-30', format: 'csv' })).body.toString('utf8');
  assert.ok(c.startsWith('﻿Conta;'));
  assert.match(c, /;10\/11\/2026;"?TARIFA SERVIÇO AÇÃO <ESPECIAL> & CIA"?;-30,50;Débito;/);
  assert.equal(c.trim().split('\r\n').length, 1 + 4);

  const p = await exportStatement(db, bank, { from: '2026-11-01', to: '2026-11-30', format: 'pdf', storeName: 'Oggi' });
  assert.equal(p.body.subarray(0, 4).toString(), '%PDF');

  const o = await exportStatement(db, bank, { accountId: sant, from: '2026-11-01', to: '2026-11-30', format: 'ofx' });
  assert.match(o.name, /\.ofx$/);
  const [st] = parseOfx(o.body);
  assert.equal(st.bank_code, '033');
  assert.equal(st.branch, '4316');
  assert.deepEqual(st.transactions.map((t) => [t.date, t.amount_cents]), [['2026-11-03', 25000], ['2026-11-10', -3050], ['2026-11-29', 8000]]);
  assert.equal(st.transactions[1].description, 'TARIFA SERVIÇO AÇÃO ESPECIAL CIA', 'acentos em 1252; sem os caracteres de marcação');
  assert.equal(st.ledger_balance_cents, 50000);
  await assert.rejects(exportStatement(db, bank, { from: '2026-11-01', to: '2026-11-30', format: 'ofx' }), /uma conta/);
});

test('exportar extrato pela tela: baixa o arquivo; OFX sem conta avisa', async () => {
  const { db } = seed();
  db.prepare("INSERT INTO admins (email, name, password_hash, role) VALUES ('m@x.com', 'Dono', ?, 'master')").run(hashPassword('senha-123456'));
  const s = await new Promise((resolve) => { const srv = createApp(db).listen(0, () => resolve(srv)); });
  try {
    const base = `http://127.0.0.1:${s.address().port}`;
    const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'm@x.com', senha: 'senha-123456' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const get = (q) => fetch(`${base}/api/admin/banco/exportar?${new URLSearchParams(q)}`, { headers: { cookie } });
    const r = await get({ from: '2026-11-01', to: '2026-11-30', formato: 'xlsx' });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /extrato-contas-2026-11-01-a-2026-11-30\.xlsx/);
    assert.equal((await get({ from: '2026-11-01', to: '2026-11-30', formato: 'ofx' })).status, 400);
    assert.equal((await get({ from: '2026-12-01', to: '2026-11-30', formato: 'pdf' })).status, 400);
    const id = db.prepare("SELECT id FROM bank_accounts WHERE bank_code = '033'").get().id;
    const o = await get({ conta: id, from: '2026-11-01', to: '2026-11-30', formato: 'ofx' });
    assert.equal(o.status, 200);
    assert.match(await o.text(), /<BANKID>033<BRANCHID>4316<ACCTID>130052063/);
  } finally { s.close(); }
});
