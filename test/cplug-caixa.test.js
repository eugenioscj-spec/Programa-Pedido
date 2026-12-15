'use strict';

// Caixa do CPlug: relatório "Movimento de Caixa" (PDF). Dados FICTÍCIOS, no mesmo arranjo do PDF real.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const PDFDocument = require('pdfkit');
const { openDatabase } = require('../src/db');
const { parseCashPdf, pdfLines, fetchCash } = require('../src/cplug');
const { createSync } = require('../src/sync');
const { createConciliacao } = require('../src/conciliacao');

const COLS = 'DINHEIRO DÉBITO CRÉDITO VOUCHER OUTROS TOTAL';
// Monta um PDF com cada linha como pedaços em colunas (igual ao TCPDF do CPlug).
function makePdf(lines) {
  return new Promise((resolve) => {
    const doc = new PDFDocument({ size: 'A4', margin: 30 });
    const parts = [];
    doc.on('data', (c) => parts.push(c));
    doc.on('end', () => resolve(Buffer.concat(parts)));
    let y = 40;
    for (const cells of lines) {
      if (y > 780) { doc.addPage(); y = 40; }
      cells.forEach((c, i) => doc.fontSize(8).text(c, 30 + i * 85, y, { lineBreak: false }));
      y += 14;
    }
    doc.end();
  });
}
const rows = (inf, reg, can = [0, 0, 0, 0, 0, 0]) => {
  const f = (v) => (v / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 });
  return [['INFORMADO', ...inf.map(f)], ['REGISTRADO', ...reg.map(f)], ['DIFERENÇA', ...inf.map((v, i) => f(v - reg[i]))], ['CANCELADO', ...can.map(f)]];
};
const LOJA = [
  ['Movimento de Caixa'], ['MT TESTE CENTRO'],
  ['CAIXA', 'Operador 1 (MT TESTE CENTRO)'],
  ['DATA', '14/12/2026', 'HORÁRIO', "09:00:00'", 'às', "'18:00:00"], COLS.split(' '),
  ...rows([30000, 5000, 2000, 0, 1500, 38500], [29000, 5000, 2000, 0, 1500, 37500]),
  ['DATA', '14/12/2026', 'HORÁRIO', "19:00:00'", 'às'], COLS.split(' '),
  ...rows([0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]),
  COLS.split(' '), ['TOTAL DIFERENÇA', '10,00', '0,00', '0,00', '0,00', '0,00', '10,00'],
  ['CAIXA', 'Operador 2 (MT TESTE CENTRO)'],
  ['DATA', '14/12/2026', 'HORÁRIO', "12:00:00'", 'às', "'20:00:00"], COLS.split(' '),
  ...rows([10050, 1000, 0, 0, 990, 12040], [10000, 1000, 0, 0, 1000, 12000]),
  COLS.split(' '), ['TOTAL DIFERENÇA', '0,50', '0,00', '0,00', '0,00', '-0,10', '0,40'],
  ['TOTAL', 'PERÍODO', '- 3 ABERTURA(S) DE CAIXA'], COLS.split(' '),
  ...rows([40050, 6000, 2000, 0, 2490, 50540], [39000, 6000, 2000, 0, 2500, 49500]),
];

test('caixa: lê o PDF do Movimento de Caixa (operador, horário, informado/registrado/diferença) e confere com o total do período', async () => {
  const r = parseCashPdf(await pdfLines(await makePdf(LOJA)));
  assert.deepEqual(r.problems, []);
  assert.equal(r.openings, 3);
  assert.deepEqual(r.sessions.map((s) => [s.operator, s.opened_at, s.closed_at, s.rows.diferenca.dinheiro]),
    [['Operador 1', '09:00:00', '18:00:00', 1000], ['Operador 1', '19:00:00', null, 0], ['Operador 2', '12:00:00', '20:00:00', 50]]);
  assert.equal(r.sessions[2].rows.diferenca.outros, -10, 'diferença negativa no Pix');
  assert.equal(r.period.registrado.total, 49500);
  // leitura que não fecha com o total do período é avisada
  const bad = parseCashPdf(await pdfLines(await makePdf(LOJA.filter((l) => l[3] !== "12:00:00'"))));
  assert.ok(bad.problems.length >= 1);
});

function fakeCplug(pdf, seen) {
  const sessions = new Map();
  let base = '';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      const sid = (req.headers.cookie || '').match(/laravel_session=(\w+)/)?.[1];
      const sess = sid && sessions.get(sid);
      const form = Object.fromEntries(new URLSearchParams(body));
      const send = (status, html, headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
      if (req.url === '/login' && req.method === 'GET') {
        const id = Math.random().toString(36).slice(2);
        sessions.set(id, { token: `tok${id}`, logged: false, waited: false });
        return send(200, `<form method="POST"><input type="hidden" name="_token" value="tok${id}"><input type="password" name="password"></form>`, { 'Set-Cookie': `laravel_session=${id}; path=/` });
      }
      if (req.url === '/login') { sess.logged = form.password === 'certa'; return send(302, '', { Location: '/sistema' }); }
      if (!sess?.logged) return send(302, '', { Location: '/login' });
      if (req.url === '/sistema') return send(200, '<a href="/sistema/empresa/escolhida/1/back">MT TESTE CENTRO</a>');
      if (/escolhida\/1\/back/.test(req.url)) return send(302, '', { Location: '/sistema' });
      if (req.url === '/sistema/relatorios/movimento-caixa' && req.method === 'GET') {
        return send(200, `<p>MT TESTE CENTRO - 11.222.333/0001-81</p><form><input name="name"><input type="email" name="email"><input name="phone"></form>
          <form method="POST" action="${base}/sistema/relatorios/movimento-caixa"><input type="hidden" name="_token" value="${sess.token}">
          <input name="dt_start"><input name="dt_end"><select name="id_user"><option value="">MT TESTE</option><option value="8">Operador 1</option></select></form>`);
      }
      if (req.url === '/sistema/relatorios/movimento-caixa' && req.method === 'POST') {
        assert.equal(form._token, sess.token);
        assert.deepEqual([form.dt_start, form.dt_end, form.id_user], ['14/12/2026', '14/12/2026', '']);
        assert.ok(!('email' in form), 'não usou o formulário de contato');
        if (!sess.waited) { sess.waited = true; return send(200, 'Aguarde 2 segundos para gerar esse relatório'); }
        return send(200, '<embed src="/sistema/relatorios/movimento-caixa/pdf/2026-12-14/2026-12-14/0" type="application/pdf">');
      }
      if (req.url === '/sistema/relatorios/movimento-caixa/pdf/2026-12-14/2026-12-14/0') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end(pdf); }
      return send(404, 'não achei');
    });
  });
  server.on('listening', () => { base = `http://127.0.0.1:${server.address().port}`; });
  return server;
}

test('caixa: a busca diária gera o relatório do dia, baixa o PDF, grava os caixas e a Conferência alerta (só leitura)', async (t) => {
  const seen = [];
  const server = fakeCplug(await makePdf(LOJA), seen);
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const cash = await fetchCash({ date: '2026-12-14', empresa: '1', usuario: 'robo', senha: 'certa', base, wait: async () => {} });
  assert.deepEqual(cash.stores[0].errors, []);
  assert.equal(cash.stores[0].cash.sessions.length, 3);
  assert.ok(seen.every((x) => /^GET|^POST \/login|^POST \/sistema\/relatorios\/movimento-caixa$/.test(x)), 'só consulta');

  const db = openDatabase(':memory:');
  const loja1 = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 1%'").get().id;
  db.prepare("INSERT INTO int_stores (source, external_id, name, location_id) VALUES ('cplug', '1', 'MT TESTE CENTRO', ?)").run(loja1);
  const sync = createSync(db, { fetchDay: async ({ date }) => ({ date, stores: [] }), fetchCash: async (o) => fetchCash({ ...o, base, wait: async () => {} }),
    env: { CPLUG_EMPRESA: '1', CPLUG_USUARIO: 'robo', CPLUG_SENHA: 'certa' }, log: () => {} });
  const run = await sync.run(['2026-12-14'], 'fechamento');
  assert.equal(run.status, 'ok', run.message);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cplug_cash_sessions').get().n, 3);

  const [l1] = createConciliacao(db).report({ from: '2026-12-14', to: '2026-12-14' });
  const d = l1.days[0];
  assert.deepEqual(d.caixa.alerts.map((a) => a.type).sort(), ['aberto', 'dinheiro', 'outras'], 'sobra de R$ 10, caixa não fechado e Pix −0,10; R$ 0,50 fica na tolerância');
  assert.equal(d.check.caixa.ok, false);
  const op1 = l1.caixa_ops.find((o) => o.operator === 'Operador 1');
  assert.deepEqual([op1.sessions, op1.diff, op1.over, op1.open], [2, 1000, 1, 1]);
  // tolerância configurável
  db.prepare("INSERT INTO settings (key, value) VALUES ('caixa_tolerancia_cents', '2000')").run();
  const [again] = createConciliacao(db).report({ from: '2026-12-14', to: '2026-12-14' });
  assert.ok(!again.days[0].caixa.alerts.some((a) => a.type === 'dinheiro'));
});

test('caixa: dia de hoje não busca o caixa (ainda aberto) e falha no caixa não derruba as vendas', async () => {
  const db = openDatabase(':memory:');
  const calls = [];
  const T = require('../src/time');
  const sync = createSync(db, { fetchDay: async ({ date }) => ({ date, stores: [] }), fetchCash: async ({ date }) => { calls.push(date); throw new Error('fora do ar'); },
    env: { CPLUG_EMPRESA: '1', CPLUG_USUARIO: 'robo', CPLUG_SENHA: 'certa' }, log: () => {} });
  const today = T.localDate();
  const run = await sync.run([T.addDays(today, -1), today], 'manual');
  assert.deepEqual(calls, [T.addDays(today, -1)]);
  assert.equal(run.status, 'parcial');
  assert.match(run.message, /Caixa .*fora do ar/);
});

test('caixa: histórico desde 13/12 — acha os dias que faltam, busca só o caixa e a agenda completa sozinha', async () => {
  const db = openDatabase(':memory:');
  const T = require('../src/time');
  const today = T.localDate();
  const since = T.addDays(today, -4);
  db.prepare("INSERT INTO settings (key, value) VALUES ('caixa_desde', ?)").run(since);
  const loja1 = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 1%'").get().id;
  db.prepare("INSERT INTO int_stores (source, external_id, name, location_id) VALUES ('cplug', '1', 'MT TESTE CENTRO', ?)").run(loja1);
  const pdf = await makePdf(LOJA);
  const asked = [];
  const sync = createSync(db, { fetchDay: async ({ date }) => ({ date, stores: [] }),
    fetchCash: async ({ date }) => { asked.push(date); return { date, stores: [{ id: '1', name: 'MT TESTE CENTRO', cash: parseCashPdf(await pdfLines(pdf)), errors: [] }] }; },
    env: { CPLUG_EMPRESA: '1', CPLUG_USUARIO: 'robo', CPLUG_SENHA: 'certa' }, log: () => {} });
  assert.deepEqual(sync.missingCashDays(), [0, 1, 2, 3].map((i) => T.addDays(since, i)));
  const r = await sync.runCash([T.addDays(since, 0), today], 'manual');
  assert.equal(r.status, 'ok', r.message);
  assert.deepEqual(asked, [since], 'hoje não (caixa ainda aberto)');
  assert.deepEqual(sync.missingCashDays(), [1, 2, 3].map((i) => T.addDays(since, i)));
  // agenda: de madrugada (5h em Cuiabá), busca os dias que faltam (ontem só depois do fechamento das vendas)
  const at5 = new Date(`${today}T09:00:00Z`);
  const job = sync.due(at5);
  assert.equal(job.kind, 'fechamento', 'primeiro o fechamento das vendas');
  db.prepare("INSERT INTO sync_runs (source, kind, dates, status, finished_at) VALUES ('cplug', 'fechamento', ?, 'ok', datetime('now'))").run(`${T.addDays(today, -2)},${T.addDays(today, -1)}`);
  assert.equal(sync.due(at5), null, 'espera 30 min desde a última leitura do caixa');
  db.prepare("UPDATE sync_runs SET started_at = datetime('now', '-1 hour') WHERE source = 'cplug_caixa'").run();
  const job2 = sync.due(at5);
  assert.deepEqual(job2, { kind: 'caixa', dates: [1, 2, 3].map((i) => T.addDays(since, i)) });
  // a Conferência/histórico enxerga o dia lido
  const [l1] = createConciliacao(db).report({ from: since, to: since });
  assert.equal(l1.days[0].caixa.sessions.length, 3);
});

test('caixa: tela Caixas (histórico) responde com os dias lidos e o que falta', async () => {
  const { createApp } = require('../src/app');
  const { hashPassword } = require('../src/auth');
  const T = require('../src/time');
  const db = openDatabase(':memory:');
  const day = T.addDays(T.localDate(), -2);
  db.prepare("INSERT INTO settings (key, value) VALUES ('caixa_desde', ?)").run(day);
  const loja1 = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 1%'").get().id;
  db.prepare("INSERT INTO int_stores (source, external_id, name, location_id) VALUES ('cplug', '1', 'MT TESTE CENTRO', ?)").run(loja1);
  db.prepare("INSERT INTO admins (email, name, password_hash, role) VALUES ('m@x.com', 'Dono', ?, 'master')").run(hashPassword('senha-123456'));
  const app = createApp(db);
  app.locals.sync.saveCash({ date: day, stores: [{ id: '1', name: 'MT TESTE CENTRO', cash: parseCashPdf(await pdfLines(await makePdf(LOJA))), errors: [] }] });
  const s = await new Promise((resolve) => { const srv = app.listen(0, () => resolve(srv)); });
  try {
    const base = `http://127.0.0.1:${s.address().port}`;
    const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'm@x.com', senha: 'senha-123456' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const d = await (await fetch(`${base}/api/admin/lojas/caixas`, { headers: { cookie } })).json();
    assert.equal(d.from, day);
    assert.deepEqual(d.missing, [T.addDays(day, 1)]);
    const l1 = d.stores.find((x) => x.location_id === loja1);
    assert.equal(l1.days.length, 1);
    assert.equal(l1.days[0].caixa.sessions.length, 3);
    assert.equal(l1.caixa_ops.length, 2);
  } finally { s.close(); }
});
