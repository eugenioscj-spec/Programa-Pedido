'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db');
const { parse, createGetnet } = require('../src/getnet');
const { createConciliacao } = require('../src/conciliacao');

// Monta uma linha de 400 posições a partir de [início, fim, valor] (posições do manual, contando de 1).
function line(type, fields) {
  const a = Array(400).fill(' ');
  a[0] = type;
  for (const [ini, fim, v] of fields) {
    const size = fim - ini + 1;
    const s = typeof v === 'number' ? String(v).padStart(size, '0') : String(v).padEnd(size, ' ');
    for (let i = 0; i < size; i += 1) a[ini - 1 + i] = s[i];
  }
  return a.join('');
}
const ddmm = (iso) => `${iso.slice(8, 10)}${iso.slice(5, 7)}${iso.slice(0, 4)}`;
const header = (mov) => line('0', [[2, 9, ddmm(mov)], [10, 15, '060000'], [16, 23, ddmm(mov)], [24, 31, 'CEADM100'], [32, 46, '16977841'], [81, 89, 1], [92, 116, 'Sant. v.10 400 bytes']]);
const rv = (ecode, rvn, product, d, pay, gross, net, mdr) => line('1', [[2, 16, ecode.padStart(15, '0')], [17, 18, product], [19, 21, 'POS'], [22, 30, rvn], [31, 38, ddmm(d)], [39, 46, ddmm(pay)],
  [47, 49, '033'], [85, 96, gross], [97, 108, net], [121, 132, mdr], [145, 156, net], [169, 170, 'PF'], [171, 172, 1], [173, 174, 1], [286, 286, '+']]);
const cv = (ecode, rvn, nsu, d, value, mdr, { status = 'C', installments = 1, installment = 1 } = {}) => line('2', [[2, 16, ecode.padStart(15, '0')], [17, 25, rvn], [26, 37, nsu], [38, 45, ddmm(d)],
  [46, 51, '153000'], [52, 70, '545454******5454'], [71, 82, value], [107, 108, installments], [109, 110, installment], [111, 122, value], [123, 130, ddmm('2026-12-16')],
  [131, 140, 'A1B2C3'], [141, 143, 'POS'], [144, 144, status], [160, 167, 'TERM0001'], [168, 170, 986], [171, 171, 'N'], [172, 172, '+'], [176, 187, mdr]]);
const pg = (ecode, credit, net) => line('5', [[2, 16, ecode.padStart(15, '0')], [17, 24, ddmm(credit)], [25, 32, ddmm(credit)], [33, 52, 'OP123'], [53, 54, 'PG'], [55, 66, net], [91, 102, net],
  [116, 118, '033'], [119, 124, 4168], [148, 148, 'L']]);
const trailer = (n) => line('9', [[2, 10, n]]);

function sampleFile() {
  const lines = [
    header('2026-12-15'),
    rv('16977841', '000000101', 'SV', '2026-12-14', '2026-12-15', 15000, 14700, 300), // crédito Visa: R$ 100 + R$ 50
    cv('16977841', '000000101', '000000000011', '2026-12-14', 10000, 200),
    cv('16977841', '000000101', '000000000012', '2026-12-14', 5000, 100),
    rv('16977841', '000000102', 'SR', '2026-12-14', '2026-12-15', 2000, 1980, 20), // débito Mastercard
    cv('16977841', '000000102', '000000000013', '2026-12-14', 2000, 20),
    cv('16977841', '000000102', '000000000014', '2026-12-14', 999, 9, { status: 'X' }), // cancelada
    rv('17260954', '000000201', 'ED', '2026-12-14', '2026-12-15', 3050, 3020, 30), // Loja 2, débito Elo
    cv('17260954', '000000201', '000000000021', '2026-12-14', 3050, 30),
    pg('16977841', '2026-12-15', 1980),
  ];
  lines.push(trailer(lines.length + 1));
  return lines.join('\r\n');
}

test('Getnet: lê o Extrato Eletrônico V10 (cabeçalho, RV, CV, pagamento, rodapé) nas posições do manual', () => {
  const p = parse(sampleFile());
  assert.deepEqual(p.warnings, []);
  assert.equal(p.header.movement_date, '2026-12-15');
  assert.equal(p.header.file, 'CEADM100');
  assert.equal(p.rvs.length, 3);
  assert.deepEqual([p.rvs[0].ec, p.rvs[0].product, p.rvs[0].gross_cents, p.rvs[0].net_cents, p.rvs[0].pay_date], ['16977841', 'SV', 15000, 14700, '2026-12-15']);
  assert.equal(p.cvs.length, 5);
  assert.deepEqual([p.cvs[0].nsu, p.cvs[0].txn_date, p.cvs[0].amount_cents, p.cvs[0].mdr_cents, p.cvs[0].product], ['000000000011', '2026-12-14', 10000, 200, 'SV']);
  assert.equal(p.cvs[3].status, 'X');
  assert.deepEqual([p.ops[0].op_type, p.ops[0].net_cents, p.ops[0].credit_date], ['PG', 1980, '2026-12-15']);
  const bad = parse(sampleFile().replace(/9000000011\s*$/, '9000000099'));
  assert.match(bad.warnings.join(' '), /rodapé/);
});

test('Getnet: importa sem duplicar, separa crédito e débito por loja e entra na Conferência (CPlug × maquininhas)', () => {
  const db = openDatabase(':memory:');
  const g = createGetnet(db);
  const r = g.importFile({ name: 'GETNET_20261215.txt', buffer: Buffer.from(sampleFile(), 'latin1'), user: 't' });
  assert.equal(r.sales, 5);
  assert.equal(g.importFile({ name: 'de novo.txt', buffer: Buffer.from(sampleFile(), 'latin1'), user: 't' }).duplicate, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM getnet_cv').get().n, 5);
  const loja1 = g.daySales(['16977841'], '2026-12-14');
  assert.deepEqual([loja1.credito, loja1.debito, loja1.mdr, loja1.count, loja1.cancelled_count], [15000, 2000, 320, 3, 1]);
  const st = g.status();
  assert.deepEqual(st.stores.map((s) => [s.ec, s.location_name]), [['16977841', 'Loja 1 - Centro'], ['17260954', 'Loja 2']]);
  assert.equal(st.payments[0].net, 1980);

  // CPlug da Loja 1 registrou o mesmo crédito e débito → bate; Loja 2 com R$ 0,50 a mais no débito → diferença
  const loc = (n) => db.prepare('SELECT id FROM locations WHERE name = ?').get(n).id;
  const store = db.prepare("INSERT INTO int_stores (source, external_id, name, location_id) VALUES ('cplug', ?, ?, ?)");
  const s1 = Number(store.run('c1', 'Centro', loc('Loja 1 - Centro')).lastInsertRowid);
  const s2 = Number(store.run('c2', 'Buritis', loc('Loja 2')).lastInsertRowid);
  const tot = db.prepare('INSERT INTO cplug_daily_totals (store_id, date, products_cents, payments_cents) VALUES (?, ?, ?, ?)');
  const pay = db.prepare('INSERT INTO cplug_daily_payments (store_id, date, method, value_cents) VALUES (?, ?, ?, ?)');
  tot.run(s1, '2026-12-14', 17000, 17000); pay.run(s1, '2026-12-14', 'Cartão de Crédito', 15000); pay.run(s1, '2026-12-14', 'Cartão de Débito', 2000);
  tot.run(s2, '2026-12-14', 3100, 3100); pay.run(s2, '2026-12-14', 'Cartão de Débito', 3100);
  const rep = createConciliacao(db).report({ from: '2026-12-14', to: '2026-12-14' });
  const day = (n) => rep.find((s) => s.name === n).days[0];
  assert.deepEqual([day('Loja 1 - Centro').check.credito.ok, day('Loja 1 - Centro').check.debito.ok], [true, true]);
  assert.equal(day('Loja 1 - Centro').cards.fees, 320);
  assert.deepEqual([day('Loja 2').check.debito.ok, day('Loja 2').check.debito.diff], [false, 50]);
  assert.equal(day('Loja 2').check.credito.ok, true, 'sem crédito nos dois lados');
});

test('Getnet V10.3: voucher (VA/VR) separado de crédito e débito; pré-pago débito conta como débito', () => {
  const { modality } = require('../src/getnet');
  assert.deepEqual(['VV', 'VE', 'VM', 'PT', 'PN', 'SM', 'PC', 'ED'].map(modality), ['voucher', 'voucher', 'voucher', 'debito', 'debito', 'credito', 'credito', 'debito']);
  const db = openDatabase(':memory:');
  const lines = [header('2026-12-16'), rv('17260954', '000000301', 'VE', '2026-12-15', '2026-12-16', 4000, 3800, 200),
    cv('17260954', '000000301', '000000000031', '2026-12-15', 4000, 200)];
  lines.push(trailer(lines.length + 1));
  createGetnet(db).importFile({ name: 'v.txt', buffer: Buffer.from(lines.join('\n'), 'latin1') });
  const d = createGetnet(db).daySales(['17260954'], '2026-12-15');
  assert.deepEqual([d.voucher, d.credito, d.debito], [4000, 0, 0]);
});

test('Getnet: busca os arquivos no diretório SFTP, importa só os novos, guarda a identificação do servidor e para se ela mudar', async () => {
  const { createGetnetSync } = require('../src/getnet-sync');
  const db = openDatabase(':memory:');
  const env = { GETNET_SFTP_HOST: 'sftp.exemplo', GETNET_SFTP_USUARIO: 'u', GETNET_SFTP_SENHA: 'p', GETNET_SFTP_PASTA: '/saida' };
  const files = { 'GETNET_20261215.TXT': Buffer.from(sampleFile(), 'latin1') };
  let hostKey = 'abc123';
  const reads = [];
  const connect = async (cfg, { expectedHostKey }) => {
    assert.deepEqual([cfg.host, cfg.username, cfg.password, cfg.port], ['sftp.exemplo', 'u', 'p', 22]);
    if (expectedHostKey && expectedHostKey !== hostKey) throw new Error('Handshake failed: host key verification failed');
    return { hostKey, close() {},
      list: async (dir) => {
        if (dir === '/saida/antigos') return [];
        assert.equal(dir, '/saida');
        return [{ name: 'antigos', isDir: true }, ...Object.keys(files).map((name) => ({ name, size: files[name].length, isDir: false }))];
      },
      read: async (p) => { reads.push(p); return files[p.split('/').pop()]; } };
  };
  const sync = createGetnetSync(db, { env, connect, log: () => {} });
  assert.equal(sync.configured(), true);
  const r1 = await sync.run();
  assert.deepEqual(r1.problems, []);
  assert.equal(r1.results[0].sales, 5);
  assert.deepEqual(reads, ['/saida/GETNET_20261215.TXT']);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'getnet_sftp_hostkey'").get().value, 'abc123');
  files['GETNET_20261216.TXT'] = Buffer.from([header('2026-12-16'), trailer(2)].join('\n'), 'latin1');
  const r2 = await sync.run();
  assert.deepEqual(r2.results.map((x) => x.file), ['GETNET_20261216.TXT'], 'só o arquivo novo');
  hostKey = 'outro';
  const r3 = await sync.run();
  assert.match(r3.problems.join(' '), /MUDOU/);
  assert.equal(r3.run.status, 'erro');
  const none = await createGetnetSync(db, { env: {}, connect, log: () => {} }).run();
  assert.match(none.problems.join(' '), /GETNET_SFTP_HOST/);
});

test('Getnet: 2ª conexão (GETNET_2_SFTP_*, outro login) usa o mesmo endereço se não informado e importa os arquivos dela também', async () => {
  const { createGetnetSync, configs } = require('../src/getnet-sync');
  const db = openDatabase(':memory:');
  const env = { GETNET_SFTP_HOST: 'h', GETNET_SFTP_PORTA: '5022', GETNET_SFTP_USUARIO: 'u1', GETNET_SFTP_SENHA: 'p1', GETNET_2_SFTP_USUARIO: 'u2', GETNET_2_SFTP_SENHA: 'p2' };
  assert.deepEqual(configs(env).map((c) => [c.name, c.host, c.port, c.username]), [['Conexão 1', 'h', 5022, 'u1'], ['Conexão 2', 'h', 5022, 'u2']]);
  assert.equal(configs({ GETNET_SFTP_HOST: 'h' }).length, 1);
  const byUser = {
    u1: { 'EXTRATO.TXT': Buffer.from(sampleFile(), 'latin1') },
    u2: { 'EXTRATO.TXT': Buffer.from([header('2026-12-16'), rv('17260954', '000000401', 'SE', '2026-12-15', '2026-12-16', 700, 690, 10),
      cv('17260954', '000000401', '000000000041', '2026-12-15', 700, 10), trailer(4)].join('\n'), 'latin1') },
  };
  const connect = async (cfg) => ({ hostKey: 'k', close() {}, list: async () => Object.keys(byUser[cfg.username]).map((name) => ({ name, isDir: false })),
    read: async (p) => byUser[cfg.username][p.split('/').pop()] });
  const r = await createGetnetSync(db, { env, connect, log: () => {} }).run();
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.results.map((x) => [x.file, x.sales]), [['EXTRATO.TXT', 5], ['c2/EXTRATO.TXT', 1]], 'mesmo nome de arquivo nos dois logins: os dois entram');
  assert.equal(r.summary.length, 2);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'getnet_2_sftp_hostkey'").get().value, 'k');
  const again = await createGetnetSync(db, { env, connect, log: () => {} }).run();
  assert.equal(again.results.length, 0, 'na 2ª busca nada é baixado de novo');
});
