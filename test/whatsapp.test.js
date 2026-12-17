'use strict';

// WhatsApp dos sócios: conexão (com um WhatsApp de mentira), relatório diário/semanal e rotina de envio.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { openDatabase } = require('../src/db');
const { createWhatsApp } = require('../src/whatsapp');
const { createRelatorioSocios } = require('../src/relatorio-socios');
const { createWhatsAppRotina } = require('../src/whatsapp-rotina');

function fakeLib() {
  const sent = []; const sockets = [];
  const lib = {
    sent, sockets,
    DisconnectReason: { loggedOut: 401 },
    Browsers: { ubuntu: (n) => [n, 'Chrome', '1'] },
    async useMultiFileAuthState(dir) {
      const f = path.join(dir, 'creds.json');
      const creds = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { noiseKey: 'x' };
      return { state: { creds, keys: {} }, saveCreds: async () => fs.writeFileSync(f, JSON.stringify(creds)) };
    },
    makeWASocket(opts) {
      const s = {
        ev: new EventEmitter(), user: null, opts,
        async sendMessage(jid, m) { sent.push(m.image ? { jid, caption: m.caption, image: m.image } : { jid, text: m.text }); },
        async groupFetchAllParticipating() { return { 'g1@g.us': { id: 'g1@g.us', subject: 'Sócios Oggi', participants: [1, 2, 3] }, 'g2@g.us': { id: 'g2@g.us', subject: 'Família', participants: [1] } }; },
        async logout() { s.loggedOut = true; }, end() {},
      };
      sockets.push(s);
      return s;
    },
  };
  lib.last = () => sockets[sockets.length - 1];
  lib.qr = () => lib.last().ev.emit('connection.update', { qr: '2@codigo-de-teste' });
  lib.pair = async () => {
    const s = lib.last();
    s.opts.auth.creds.me = { id: '5566999990000:3@s.whatsapp.net' };
    await s.opts.auth && s.ev.listeners('creds.update')[0]();
    s.user = { id: '5566999990000:3@s.whatsapp.net', name: 'ESCJ' };
    s.ev.emit('connection.update', { connection: 'open' });
  };
  return lib;
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-teste-'));
const tick = () => new Promise((r) => setImmediate(r));

test('WhatsApp: QR Code → conectado → grupos → envia só ao grupo escolhido (ou ao próprio número)', async () => {
  const db = openDatabase(':memory:');
  const lib = fakeLib(); const dir = path.join(tmp(), 'auth');
  const wa = createWhatsApp(db, { loadLib: async () => lib, authDir: dir });
  assert.equal(wa.status().status, 'desligado');
  await wa.connect();
  assert.equal(wa.status().status, 'conectando');
  lib.qr();
  assert.equal(wa.status().status, 'qr');
  assert.ok(wa.status().qr);
  await assert.rejects(() => wa.send('oi'), /não está conectado/);
  await lib.pair();
  const st = wa.status();
  assert.equal(st.status, 'conectado');
  assert.equal(st.me.number, '5566999990000');
  assert.equal(st.session_saved, true);
  const groups = await wa.groups();
  assert.deepEqual(groups.map((g) => g.name), ['Família', 'Sócios Oggi']);
  await assert.rejects(() => wa.send('oi'), /Escolha o grupo/);
  assert.throws(() => wa.setTarget('5566999990000@s.whatsapp.net', 'alguém'), /grupo/);
  wa.setTarget('g1@g.us', 'Sócios Oggi');
  await wa.send('relatório');
  await wa.send('teste', { to: 'eu' });
  assert.deepEqual(lib.sent, [{ jid: 'g1@g.us', text: 'relatório' }, { jid: '5566999990000@s.whatsapp.net', text: 'teste' }]);
  assert.equal(lib.last().opts.shouldIgnoreJid('qualquer@s.whatsapp.net'), true, 'não processa mensagens recebidas');

  // servidor reiniciou: a sessão salva reconecta sozinha (sem QR)
  const wa2 = createWhatsApp(db, { loadLib: async () => lib, authDir: dir });
  wa2.start(); await tick(); await tick();
  assert.equal(lib.sockets.length, 2);
  lib.last().user = { id: '5566999990000:3@s.whatsapp.net' };
  lib.last().ev.emit('connection.update', { connection: 'open' });
  assert.equal(wa2.status().status, 'conectado');
  // o celular desconectou o aparelho: apaga a sessão e não tenta de novo
  lib.last().ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  assert.equal(wa2.status().status, 'desligado');
  assert.equal(wa2.status().session_saved, false);
  assert.match(wa2.status().error, /celular desconectou/);
});

test('WhatsApp: QR Code expirado para de tentar; queda depois de pareado reconecta', async () => {
  const db = openDatabase(':memory:');
  const lib = fakeLib(); const dir = path.join(tmp(), 'auth');
  const wa = createWhatsApp(db, { loadLib: async () => lib, authDir: dir, retryMs: 5 });
  await wa.connect(); lib.qr();
  lib.last().ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } });
  assert.equal(wa.status().status, 'desligado');
  assert.match(wa.status().error, /expirou/);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(lib.sockets.length, 1, 'não reconecta sozinho');
  await wa.connect(); lib.qr(); await lib.pair();
  // depois de ler o QR o WhatsApp pede para reiniciar (515): reconecta
  lib.last().ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(lib.sockets.length, 3);
  await wa.disconnect();
  assert.equal(lib.sockets[2].loggedOut, true);
  assert.equal(fs.existsSync(dir), false, 'desconectar apaga a sessão');
});

function salesDb() {
  const db = openDatabase(':memory:');
  const loja = (n) => db.prepare('SELECT id FROM locations WHERE name LIKE ?').get(`${n}%`).id;
  const st1 = Number(db.prepare("INSERT INTO int_stores (source, external_id, name, location_id) VALUES ('cplug', '1', 'CENTRO', ?)").run(loja('Loja 1')).lastInsertRowid);
  const st2 = Number(db.prepare("INSERT INTO int_stores (source, external_id, name, location_id) VALUES ('cplug', '2', 'BURITIS', ?)").run(loja('Loja 2')).lastInsertRowid);
  const day = (st, date, cents, pays = {}) => {
    db.prepare('INSERT INTO cplug_daily_totals (store_id, date, products_cents, other_cents, payments_cents, item_count) VALUES (?, ?, ?, 0, ?, 1)').run(st, date, cents, cents);
    for (const [m, v] of Object.entries(pays)) db.prepare('INSERT INTO cplug_daily_payments (store_id, date, method, value_cents, returns_cents) VALUES (?, ?, ?, ?, 0)').run(st, date, m, v);
  };
  return { db, st1, st2, day };
}

test('relatório diário: total, comparação com a semana passada, formas de pagamento, mês e caixa', () => {
  const { db, st1, st2, day } = salesDb();
  day(st1, '2026-12-15', 150000, { 'Cartão de Crédito': 80000, 'Cartão de Débito': 30000, PIX: 30000, Dinheiro: 10000 });
  day(st2, '2026-12-15', 50000, { PIX: 50000 });
  day(st1, '2026-12-08', 100000);
  day(st2, '2026-12-08', 60000);
  day(st1, '2026-11-10', 90000);
  db.prepare("INSERT INTO cplug_cash_days (store_id, date, openings) VALUES (?, '2026-12-15', 1)").run(st1);
  db.prepare(`INSERT INTO cplug_cash_sessions (store_id, date, seq, operator, opened_at, closed_at, cash_informed_cents, cash_registered_cents, cash_diff_cents, total_diff_cents, rows_json)
    VALUES (?, '2026-12-15', 1, 'Operador 2', '09:00:00', '18:00:00', 1000, 1871, -871, 0, '{}')`).run(st1);
  const rel = createRelatorioSocios(db);
  const r = rel.daily('2026-12-15');
  assert.equal(r.total, 200000);
  assert.equal(r.total_week_ago, 160000);
  assert.deepEqual(r.missing, []);
  const t = rel.dailyText('2026-12-15');
  assert.match(t, /vendas de terça, 15\/12/);
  assert.match(t, /Total das lojas: R\$ 2\.000,00/);
  assert.match(t, /\+25% sobre terça passada \(R\$ 1\.600,00\)/);
  assert.match(t, /Loja 1[^\n]*R\$ 1\.500,00 \(\+50%/);
  assert.match(t, /Crédito R\$ 800,00 · Débito R\$ 300,00 · Pix R\$ 300,00 · Dinheiro R\$ 100,00/);
  assert.match(t, /Mês até agora \(01\/12 a 15\/12\):\* R\$ 3\.600,00/);
  assert.match(t, /Mesmo período de novembro: R\$ 900,00/);
  assert.match(t, /Caixa:\* Loja 1[^\n]*⚠️ falta R\$ 8,71 \(Operador 2\)/);

  // o CPlug ainda não trouxe um dia
  const r2 = rel.daily('2026-12-16');
  assert.equal(r2.missing.length, 2);
  assert.match(rel.dailyText('2026-12-16'), /ainda não trouxe/);

  const w = rel.weeklyText('2026-12-14');
  assert.match(w, /semana 14\/12 a 20\/12/);
  assert.match(w, /Melhor dia: terça 15\/12, R\$ 1\.500,00/);
});

test('rotina: manda o diário no horário, uma vez só; espera o CPlug até as 11h; resumo às segundas', async () => {
  const { db, st1, day } = salesDb();
  const sent = [];
  const wa = { status: () => ({ status: 'conectado' }), target: () => ({ id: 'g1@g.us' }), send: async (text) => { sent.push(text); return { jid: 'g1@g.us', name: 'Sócios' }; } };
  const set = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
  const rot = createWhatsAppRotina(db, { wa, relatorio: createRelatorioSocios(db) });
  const at = (date, h) => new Date(`${date}T${String(h + 4).padStart(2, '0')}:00:00Z`); // horário de Cuiabá
  assert.equal(rot.due(at('2026-12-16', 9)), null, 'desligado por padrão');
  set('whatsapp_diario', '1'); set('whatsapp_hora', '8');
  assert.equal(rot.due(at('2026-12-16', 7)), null, 'antes do horário');
  // a Loja 2 não tem dados de 15/12: espera até as 11h
  day(st1, '2026-12-15', 10000);
  assert.equal(rot.due(at('2026-12-16', 9)), null);
  const job = rot.due(at('2026-12-16', 11));
  assert.deepEqual(job, { kind: 'diario', ref: '2026-12-15' });
  const r = await rot.run(job);
  assert.equal(r.ok, true);
  assert.match(sent[0], /vendas de terça, 15\/12/);
  assert.equal(rot.due(at('2026-12-16', 12)), null, 'não repete');
  // segunda-feira: semanal da semana anterior
  set('whatsapp_semanal', '1'); set('whatsapp_diario', '0');
  assert.deepEqual(rot.due(at('2026-12-21', 9)), { kind: 'semanal', ref: '2026-12-14' });
  // erro no envio: tenta de novo depois de 30 min, até 3 vezes
  wa.send = async () => { throw new Error('sem internet'); };
  const e = await rot.run({ kind: 'semanal', ref: '2026-12-14' });
  assert.equal(e.ok, false);
  assert.equal(rot.history()[0].status, 'erro');
  const last = Date.parse(`${rot.history()[0].created_at.replace(' ', 'T')}Z`);
  assert.equal(rot.due(new Date(last + 10 * 60000)), null);
});

test('API: tela do WhatsApp mostra o QR Code como imagem e só o dono acessa', async () => {
  const { createApp } = require('../src/app');
  const { hashPassword } = require('../src/auth');
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO admins (email, name, password_hash, role) VALUES ('m@x.com', 'Dono', ?, 'master')").run(hashPassword('senha-123456'));
  const lib = fakeLib(); lib.authDir = path.join(tmp(), 'auth');
  const app = createApp(db, { whatsappLib: lib });
  const s = await new Promise((resolve) => { const srv = app.listen(0, () => resolve(srv)); });
  try {
    const base = `http://127.0.0.1:${s.address().port}`;
    assert.equal((await fetch(`${base}/api/admin/integracoes/whatsapp`)).status, 401);
    const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'm@x.com', senha: 'senha-123456' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const j = (p, o = {}) => fetch(`${base}/api/admin${p}`, { ...o, headers: { cookie, 'Content-Type': 'application/json' } }).then((r) => r.json());
    setTimeout(() => lib.qr(), 50);
    const c = await j('/integracoes/whatsapp/conectar', { method: 'POST', body: '{}' });
    assert.equal(c.status, 'qr');
    const st = await j('/integracoes/whatsapp');
    assert.match(st.qr_image, /^data:image\/png;base64,/);
    assert.equal(st.qr, undefined, 'o texto do QR não sai');
    await lib.pair();
    const g = await j('/integracoes/whatsapp/grupos');
    assert.equal(g.groups.length, 2);
    await j('/integracoes/whatsapp/config', { method: 'PUT', body: JSON.stringify({ grupo_id: 'g1@g.us', grupo_nome: 'Sócios Oggi', diario: true, hora: 8 }) });
    const p = await j('/integracoes/whatsapp/previa?tipo=diario&data=2026-12-15');
    assert.match(p.text, /Total das lojas/);
    const e = await j('/integracoes/whatsapp/enviar', { method: 'POST', body: JSON.stringify({ tipo: 'diario', data: '2026-12-15', para: 'eu' }) });
    assert.equal(e.ok, true);
    assert.equal(lib.sent[0].jid, '5566999990000@s.whatsapp.net');
    const st2 = await j('/integracoes/whatsapp');
    assert.equal(st2.config.diario, true);
    assert.equal(st2.target.name, 'Sócios Oggi');
    assert.equal(st2.history[0].kind, 'teste');
  } finally { s.close(); }
});

test('relatório de caixa curto por loja e dia; envio só a contatos autorizados', async () => {
  const { db, st2 } = salesDb();
  const loja2 = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 2%'").get().id;
  db.prepare("INSERT INTO cplug_daily_totals (store_id, date, products_cents, other_cents, payments_cents, item_count) VALUES (?, '2026-12-16', 98000, 0, 98000, 1)").run(st2);
  db.prepare("INSERT INTO cplug_daily_payments (store_id, date, method, value_cents, returns_cents) VALUES (?, '2026-12-16', 'Dinheiro', 5472, 0)").run(st2);
  db.prepare("INSERT INTO cplug_cash_days (store_id, date, openings) VALUES (?, '2026-12-16', 3)").run(st2);
  const ses = db.prepare(`INSERT INTO cplug_cash_sessions (store_id, date, seq, operator, opened_at, closed_at, cash_informed_cents, cash_registered_cents, cash_diff_cents, total_diff_cents, rows_json)
    VALUES (?, '2026-12-16', ?, ?, ?, ?, ?, ?, ?, ?, '{}')`);
  ses.run(st2, 1, 'Operador 1', '11:13:00', '20:15:00', 30203, 30000, 203, 203);
  ses.run(st2, 2, 'Operador 2', '13:12:00', null, null, null, null, null);
  ses.run(st2, 3, 'Operador 1', '20:22:00', '20:35:00', 0, 0, 0, 0);
  const rel = createRelatorioSocios(db);
  const t = rel.cashText('2026-12-16', loja2);
  assert.match(t, /^\*Caixa · Loja 2 · quarta 16\/12\*/);
  assert.match(t, /Vendas do dia: R\$ 980,00 · em dinheiro: R\$ 54,72/);
  assert.match(t, /\*Operador 1\* · 11:13 às 20:15\nDinheiro: esperado R\$ 300,00 · contado R\$ 302,03\n⚠️ sobra R\$ 2,03/);
  assert.match(t, /\*Operador 2\* · abriu 13:12 · ⚠️ sem fechamento/);
  assert.match(t, /\*Operador 1\* · 20:22 às 20:35 · sem dinheiro ✅/);
  assert.match(t, /\*Resultado:\* ⚠️ sobra R\$ 2,03 · atenção: Operador 1: sobra R\$ 2,03; Operador 2 não fechou o caixa/);
  assert.match(rel.cashText('2026-12-17', loja2), /ainda não foi lido/);

  const lib = fakeLib();
  const wa = createWhatsApp(db, { loadLib: async () => lib, authDir: path.join(tmp(), 'auth') });
  await wa.connect(); lib.qr(); await lib.pair();
  assert.throws(() => wa.setContacts([{ nome: 'X', numero: '123' }]), /inválido/);
  wa.setContacts([{ nome: 'Eugenio', numero: '(27) 99999-0000' }]);
  assert.deepEqual(wa.contacts(), [{ name: 'Eugenio', number: '5527999990000' }]);
  await assert.rejects(() => wa.send('x', { to: 'contato', number: '27911112222' }), /não está nos contatos/);
  lib.last().onWhatsApp = async (jid) => [{ exists: true, jid: jid.replace('5527', '5527') }];
  await wa.send(t, { to: 'contato', number: '27999990000' });
  assert.equal(lib.sent[0].jid, '5527999990000@s.whatsapp.net');
});

test('caixa de hoje (prévia ao vivo, não guarda): caixa aberto mostra o dinheiro registrado até agora', () => {
  const { db, st2 } = salesDb();
  const loja2 = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 2%'").get().id;
  db.prepare("INSERT INTO cplug_daily_totals (store_id, date, products_cents, other_cents, payments_cents, item_count) VALUES (?, '2026-12-17', 45000, 0, 45000, 1)").run(st2);
  const rows = (reg, inf) => ({ registrado: { dinheiro: reg, total: reg }, informado: { dinheiro: inf, total: inf }, diferenca: { dinheiro: inf - reg, total: inf - reg } });
  const live = { stores: [{ id: '2', name: 'BURITIS', errors: [], cash: { problems: [], sessions: [
    { operator: 'Operador 1', opened_at: '11:05:00', closed_at: null, rows: { registrado: { dinheiro: 25000, total: 70000 } } },
  ] } }] };
  const rel = createRelatorioSocios(db);
  const t = rel.cashText('2026-12-17', loja2, { live, now: '15:40' });
  assert.match(t, /Caixa · Loja 2 · hoje 17\/12 \(parcial, 15:40\)/);
  assert.match(t, /Vendas até agora: R\$ 450,00/);
  assert.match(t, /\*Operador 1\* · aberto desde 11:05 · dinheiro no caixa \(CPlug\): R\$ 250,00/);
  assert.match(t, /ainda aberto/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cplug_cash_days').get().n, 0, 'não guarda');
  live.stores[0].cash.sessions.push({ operator: 'Operador 2', opened_at: '09:00:00', closed_at: '14:00:00', rows: rows(10000, 9900) });
  assert.match(rel.cashText('2026-12-17', loja2, { live }), /\*Operador 2\* · 09:00 às 14:00\nDinheiro: esperado R\$ 100,00 · contado R\$ 99,00\n✅ falta R\$ 1,00 \(dentro da tolerância\)/);
});

test('relatório de caixa em imagem (tabela PNG) e envio da imagem com legenda', async () => {
  const { db, st2 } = salesDb();
  const loja2 = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 2%'").get().id;
  db.prepare("INSERT INTO cplug_cash_days (store_id, date, openings) VALUES (?, '2026-12-16', 2)").run(st2);
  const ses = db.prepare(`INSERT INTO cplug_cash_sessions (store_id, date, seq, operator, opened_at, closed_at, cash_informed_cents, cash_registered_cents, cash_diff_cents, total_diff_cents, rows_json)
    VALUES (?, '2026-12-16', ?, ?, ?, ?, ?, ?, ?, ?, '{}')`);
  ses.run(st2, 1, 'Operador 1', '11:13:00', '20:15:00', 30203, 30000, 203, 203);
  ses.run(st2, 2, 'Operador 2', '09:00:00', '15:00:00', 10050, 10000, 50, 50);
  const rel = createRelatorioSocios(db);
  const spec = rel.cashSpec('2026-12-16', loja2);
  const [timeline, dinheiro, checks] = spec.blocks;
  assert.equal(timeline.title, 'Linha do tempo');
  assert.deepEqual(timeline.rows.map((r) => r.cells), [['Operador 2', '09:00', '15:00', '6h00', 'fechado'], ['Operador 1', '11:13', '20:15', '9h02', 'fechado']], 'na ordem de abertura');
  assert.match(timeline.note, /Dois caixas abertos ao mesmo tempo: Operador 1 e Operador 2/);
  assert.equal(dinheiro.title, 'Dinheiro na gaveta');
  assert.deepEqual(dinheiro.rows[1].cells, ['Op. 1 · 11:13–20:15', '—', '—', 'R$ 300,00', 'R$ 302,03', '+ R$ 2,03', 'R$ 302,03']);
  assert.equal(dinheiro.rows[1].tones[5], 'warn');
  assert.equal(dinheiro.rows[0].tones[5], 'ok', 'dentro da tolerância');
  assert.deepEqual(dinheiro.total.cells, ['Na gaveta no fim do dia', '', '—', 'R$ 400,00', 'R$ 402,53', '+ R$ 2,53', 'R$ 402,53']);
  assert.equal(checks.title, 'Está tudo batendo?');
  assert.equal(checks.items[0].tone, 'warn', 'problemas primeiro');
  assert.match(checks.items[0].text, /Operador 1 \(11:13\): sobra de R\$ 2,03/);
  assert.ok(checks.items.some((c) => /não lançados em Lojas → Caixa e cofre/.test(c.text)));
  assert.deepEqual(spec.info.map((i) => i[0]), ['Dinheiro contado', 'Diferença'], 'sem vendas do CPlug no dia, só o caixa');
  const img = rel.cashImage('2026-12-16', loja2);
  assert.equal(img.png.subarray(0, 4).toString('latin1'), '\x89PNG');
  assert.ok(img.png.length > 10000);
  assert.match(img.caption, /Caixa · Loja 2 · Quarta, 16\/12\/2026 · ⚠️ \d ponto\(s\) de atenção/);

  const lib = fakeLib();
  const wa = createWhatsApp(db, { loadLib: async () => lib, authDir: path.join(tmp(), 'auth') });
  await wa.connect(); lib.qr(); await lib.pair();
  await wa.send(img.caption, { to: 'eu', image: img.png });
  assert.equal(lib.sent[0].caption, img.caption);
  assert.ok(Buffer.isBuffer(lib.sent[0].image));
});

test('análise do caixa: reabertura, caixa que ficou aberto, venda avulsa e o controle de caixa e cofre', () => {
  const { db, st2 } = salesDb();
  const { createCashControl } = require('../src/cash-control');
  const loja2 = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 2%'").get().id;
  const D = '2026-12-16';
  db.prepare("INSERT INTO cplug_daily_totals (store_id, date, products_cents, other_cents, payments_cents, item_count) VALUES (?, ?, 50000, 0, 50000, 1)").run(st2, D);
  for (const [m, v] of [['Dinheiro', 15000], ['Cartão de Débito', 25000], ['PIX', 10000]]) db.prepare('INSERT INTO cplug_daily_payments (store_id, date, method, value_cents, returns_cents) VALUES (?, ?, ?, ?, 0)').run(st2, D, m, v);
  db.prepare('INSERT INTO cplug_cash_days (store_id, date, openings) VALUES (?, ?, 3)').run(st2, D);
  const rows = (cash, inf, deb, pix) => JSON.stringify({ registrado: { dinheiro: cash, debito: deb, credito: 0, voucher: 0, outros: pix }, informado: { dinheiro: inf, debito: deb, credito: 0, voucher: 0, outros: pix }, cancelado: { total: 0 } });
  const ses = db.prepare(`INSERT INTO cplug_cash_sessions (store_id, date, seq, operator, opened_at, closed_at, cash_informed_cents, cash_registered_cents, cash_diff_cents, total_diff_cents, rows_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  ses.run(st2, D, 1, 'Operador 1', '10:00:00', '15:06:28', 30000, 30000, 0, 0, rows(30000, 30000, 25000, 6000));
  ses.run(st2, D, 2, 'Operador 1', '15:06:40', null, null, null, null, null, rows(0, 0, 0, 0));
  ses.run(st2, D, 3, 'Operador 2', '20:22:00', '20:35:00', 0, 0, 0, 0, rows(0, 0, 0, 4000));
  const cc = createCashControl(db);
  const p = Object.fromEntries(cc.places(loja2).map((x) => [x.name, x.id]));
  const add = (type, place, amount) => cc.addMove({ locationId: loja2, type, placeId: p[place], date: D, amount, note: 'env', user: 't' });
  add('saldo_inicial', 'Caixa 1', '200,00'); add('saldo_inicial', 'Cofre', '100,00');
  add('sangria', 'Caixa 1', '50,00'); add('recolhimento', 'Caixa 1', '100,00');
  const spec = createRelatorioSocios(db).cashSpec(D, loja2);
  const [timeline, dinheiro, saldo, checks] = spec.blocks;
  assert.deepEqual(timeline.rows.map((r) => r.cells[4]), ['fechado', 'reabriu 12 s após fechar e ficou aberto', 'venda avulsa (sem dinheiro)']);
  assert.equal(timeline.rows[1].tones[4], 'bad');
  assert.equal(dinheiro.title, 'Dinheiro na gaveta');
  // Caixa 1: reforço 200 + vendas 150 − sangria 50 = soma 300; informado 300; na gaveta 300
  assert.deepEqual(dinheiro.rows[0].cells, ['Op. 1 · 10:00–15:06', 'R$ 200,00', 'R$ 150,00', 'R$ 300,00', 'R$ 300,00', 'bateu', 'R$ 300,00']);
  assert.equal(dinheiro.rows.length, 2, 'só o operador que mexeu com dinheiro');
  assert.equal(saldo.title, 'Saldo final');
  // saldo final = 300 na gaveta − 100 recolhido = 200 (reforço de amanhã); cofre 100 + 150 = 250
  assert.deepEqual(saldo.rows[0].cells, ['Caixa 1 (Op. 1)', 'R$ 300,00', '− R$ 100,00', 'R$ 200,00']);
  assert.deepEqual(saldo.rows.at(-1).cells, ['Cofre', 'R$ 100,00 + R$ 150,00', 'R$ 0,00', 'R$ 250,00']);
  const t = checks.items.map((c) => `${c.tone}: ${c.text}`);
  assert.match(t[0], /^bad: Operador 1 abriu às 15:06 e não fechou/);
  assert.ok(t.some((x) => /^warn: Operador 1 fechou e reabriu o caixa 12 s depois/.test(x)));
  assert.ok(t.some((x) => /^ok: Vendas em dinheiro pelos caixas \(R\$ 150,00\) = vendas em dinheiro do CPlug/.test(x)));
  assert.ok(t.some((x) => /^ok: Débito, crédito e Pix dos caixas = vendas do dia \(R\$ 350,00\)/.test(x)));
  assert.ok(t.some((x) => /^info: Sangrias e recolhimentos ao cofre no dia: R\$ 150,00/.test(x)));
  assert.equal(spec.result.tone, 'warn');
  const png = createRelatorioSocios(db).cashImage(D, loja2).png;
  assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG');
});

test('gaveta: reabriu sem reforço soma ao fechamento anterior; com reforço o novo fechamento é o total', () => {
  const { drawerChain } = require('../src/caixa-gaveta');
  const a = { operator: 'Operador 1', opened_at: '10:00:00', closed_at: '15:00:00', cash_registered_cents: 30000, cash_informed_cents: 30000 };
  const sem = drawerChain([a, { operator: 'Operador 1', opened_at: '15:01:00', closed_at: '20:00:00', cash_registered_cents: 2000, cash_informed_cents: 2000 }]);
  assert.equal(sem.sessions[1].mode, 'sem_reforco');
  assert.equal(sem.sessions[1].carried, 30000);
  assert.equal(sem.end.cnt, 32000, 'na gaveta = 300 + 20');
  assert.equal(sem.net, 32000);
  assert.equal(sem.reopened_without, 1);
  const com = drawerChain([a, { operator: 'Operador 1', opened_at: '15:01:00', closed_at: '20:00:00', cash_registered_cents: 32000, cash_informed_cents: 31950 }]);
  assert.equal(com.sessions[1].mode, 'com_reforco');
  assert.equal(com.end.cnt, 31950, 'o novo fechamento já é o total');
  assert.equal(com.net, 32000 - 30000 + 30000 - 0 - 30000 + 30000, 'reforço feito com o dinheiro da gaveta não conta como entrada');
  assert.equal(com.diff, -50);
});

test('relatório de caixa: reabertura sem reforço, reforço calculado e comparação com ontem', () => {
  const { db, st2 } = salesDb();
  const loja2 = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 2%'").get().id;
  const D = '2026-12-16'; const Y = '2026-12-15';
  db.prepare("INSERT INTO cplug_daily_totals (store_id, date, products_cents, other_cents, payments_cents, item_count) VALUES (?, ?, 12000, 0, 12000, 1)").run(st2, D);
  db.prepare("INSERT INTO cplug_daily_payments (store_id, date, method, value_cents, returns_cents) VALUES (?, ?, 'Dinheiro', 12000, 0)").run(st2, D);
  const ses = db.prepare(`INSERT INTO cplug_cash_sessions (store_id, date, seq, operator, opened_at, closed_at, cash_informed_cents, cash_registered_cents, cash_diff_cents, total_diff_cents, rows_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')`);
  db.prepare('INSERT INTO cplug_cash_days (store_id, date, openings) VALUES (?, ?, 1)').run(st2, Y);
  ses.run(st2, Y, 1, 'Operador 1', '10:00:00', '20:00:00', 20000, 20000, 0, 0);
  db.prepare('INSERT INTO cplug_cash_days (store_id, date, openings) VALUES (?, ?, 2)').run(st2, D);
  ses.run(st2, D, 1, 'Operador 1', '10:00:00', '15:00:00', 30000, 30000, 0, 0); // reforço 200 + vendas 100
  ses.run(st2, D, 2, 'Operador 1', '16:00:00', '16:05:00', 2000, 2000, 0, 0); // reabriu sem reforço, vendeu 20
  const spec = createRelatorioSocios(db).cashSpec(D, loja2);
  const [timeline, dinheiro, checks] = spec.blocks;
  assert.equal(timeline.rows[1].cells[4], 'reabriu · sem reforço');
  assert.deepEqual(dinheiro.rows[0].cells, ['Op. 1 · 10:00–15:00', 'R$ 200,00 (ontem)', 'R$ 100,00', 'R$ 300,00', 'R$ 300,00', 'bateu', 'R$ 300,00']);
  assert.deepEqual(dinheiro.rows[1].cells, ['Op. 1 · 16:00–16:05', 'não fez (R$ 0,00)', 'R$ 20,00', 'R$ 20,00', 'R$ 20,00', 'bateu', 'R$ 320,00']);
  assert.deepEqual(dinheiro.total.cells, ['Na gaveta no fim do dia', 'R$ 200,00', 'R$ 120,00', 'R$ 320,00', 'R$ 320,00', 'bateu', 'R$ 320,00']);
  const t = checks.items.map((c) => `${c.tone}: ${c.text}`);
  assert.ok(t.some((x) => /^info: Operador 1 reabriu às 16:00 sem fazer o reforço e informou R\$ 20,00: na gaveta ficou R\$ 300,00 \+ R\$ 20,00 = R\$ 320,00/.test(x)), t.join('\n'));
  assert.ok(t.some((x) => /^ok: Reforço do dia \(R\$ 200,00\) = o que ficou na gaveta ontem/.test(x)), t.join('\n'));

  // com o controle de caixa e cofre: vendas = gaveta (300 + 20) − saldo inicial 200 = 120 = CPlug
  const { createCashControl } = require('../src/cash-control');
  const cc = createCashControl(db);
  const p = Object.fromEntries(cc.places(loja2).map((x) => [x.name, x.id]));
  cc.addMove({ locationId: loja2, type: 'saldo_inicial', placeId: p['Caixa 1'], date: D, amount: '200,00', note: '', user: 't' });
  const day = cc.report({ locationId: loja2, from: D, to: D }).days.find((d) => d.date === D);
  const c1 = day.caixas.find((c) => c.name === 'Caixa 1');
  assert.equal(c1.contado, 32000);
  assert.equal(c1.vendas, 12000);
  assert.equal(c1.final, 32000);
  assert.equal(day.cash_sales_calc, 12000);
  assert.ok(!day.alerts.some((a) => /Vendas em dinheiro pelo controle/.test(a)), day.alerts.join('; '));
});

test('relatório de caixa: dois operadores, reforço de um pela gaveta de ontem e do outro pela diferença', () => {
  const { db, st1 } = salesDb();
  const loja1 = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 1%'").get().id;
  const D = '2026-12-16'; const Y = '2026-12-15';
  db.prepare("INSERT INTO cplug_daily_totals (store_id, date, products_cents, other_cents, payments_cents, item_count) VALUES (?, ?, 30000, 0, 30000, 1)").run(st1, D);
  db.prepare("INSERT INTO cplug_daily_payments (store_id, date, method, value_cents, returns_cents) VALUES (?, ?, 'Dinheiro', 30000, 0)").run(st1, D);
  const ses = db.prepare(`INSERT INTO cplug_cash_sessions (store_id, date, seq, operator, opened_at, closed_at, cash_informed_cents, cash_registered_cents, cash_diff_cents, total_diff_cents, rows_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')`);
  db.prepare('INSERT INTO cplug_cash_days (store_id, date, openings) VALUES (?, ?, 1)').run(st1, Y);
  ses.run(st1, Y, 1, 'Operador 1', '10:00:00', '20:00:00', 25000, 25000, 0, 0);
  db.prepare('INSERT INTO cplug_cash_days (store_id, date, openings) VALUES (?, ?, 2)').run(st1, D);
  ses.run(st1, D, 1, 'Operador 1', '09:00:00', '18:00:00', 45000, 45000, 0, 0); // 250 de ontem + 200 de vendas
  ses.run(st1, D, 2, 'Operador 2', '12:00:00', '20:00:00', 28000, 28000, 0, 0); // reforço 180 + 100 de vendas
  const [, dinheiro, checks] = createRelatorioSocios(db).cashSpec(D, loja1).blocks;
  assert.deepEqual(dinheiro.rows.map((r) => r.cells.slice(0, 3)), [['Op. 1 · 09:00–18:00', 'R$ 250,00 (ontem)', 'R$ 200,00'], ['Op. 2 · 12:00–20:00', 'R$ 180,00 *', 'R$ 100,00']]);
  assert.deepEqual(dinheiro.total.cells.slice(1, 3), ['R$ 430,00', 'R$ 300,00']);
  assert.ok(checks.items.every((c) => !/Reforço do dia/.test(c.text) || c.tone !== 'warn'));
});
