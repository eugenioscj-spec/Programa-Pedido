'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDatabase } = require('../src/db');
const { createBank } = require('../src/bank');
const { createSantanderSync } = require('../src/santander-sync');
const santander = require('../src/santander');

// certificado de teste no formato ANTIGO (RC2/3DES, como os e-CNPJ A1 da ICP-Brasil), que o Node sozinho recusa
function legacyPfx(pass) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfx-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '400', '-subj', '/CN=GELARE LOJA MT01 LTDA:63532954000165'], { stdio: 'ignore' });
  execFileSync('openssl', ['pkcs12', '-export', '-legacy', '-inkey', path.join(dir, 'k.pem'), '-in', path.join(dir, 'c.pem'), '-out', path.join(dir, 'a.pfx'), '-passout', `pass:${pass}`], { stdio: 'ignore' });
  return fs.readFileSync(path.join(dir, 'a.pfx')).toString('base64');
}
let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { hasOpenssl = false; }
const ENV = { SANTANDER_CLIENT_ID: ' cid ', SANTANDER_CLIENT_SECRET: 'sec', SANTANDER_AMBIENTE: 'producao',
  SANTANDER_CERT_PFX: hasOpenssl ? legacyPfx('x') : '', SANTANDER_CERT_SENHA: 'x', SANTANDER_CONTAS: '4316.13005206-3, 4316/130042277' };

// formato real da produção (17/11/2026): datas dd/mm/aaaa, valor positivo + CREDITO/DEBITO
const tx = (d, v, type, name, comp = '') => ({ transactionDate: d, amount: v, creditDebitType: type, transactionName: name, historicComplement: comp });
function fakeSantander(pages, seen = []) {
  return async (o) => {
    seen.push(o);
    assert.ok(o.tlsOptions && (o.tlsOptions.key || o.tlsOptions.pfx), 'toda chamada com o e-CNPJ (mTLS)');
    if (o.url === santander.URLS.producao.token) {
      const p = new URLSearchParams(o.body);
      assert.equal(p.get('client_id'), 'cid', 'espaços colados são ignorados');
      return { status: 200, text: '{"access_token":"tok","expires_in":900}' };
    }
    assert.equal(o.headers.Authorization, 'Bearer tok');
    assert.equal(o.headers['X-Application-Key'], 'cid');
    if (o.url.includes('/balances/')) return { status: 422, text: '{"_errors":[{"_message":"Erro na Consulta"}]}' };
    const u = new URL(o.url);
    const id = u.pathname.split('/').pop();
    const page = Number(u.searchParams.get('_offset'));
    assert.equal(u.searchParams.get('initialDate'), '2026-11-20');
    return { status: 200, text: JSON.stringify({ _content: (pages[id] || [])[page - 1] || [] }) };
  };
}

test('Santander: extrato das duas contas (paginado), sinal pelo tipo, saldo 422 não atrapalha, sem duplicar', { skip: !hasOpenssl && 'sem openssl' }, async () => {
  const db = openDatabase(':memory:');
  const bank = createBank(db);
  const full = Array.from({ length: 50 }, (_, i) => tx('21/11/2026', 1 + i, 'CREDITO', 'PIX RECEBIDO', `CLIENTE ${i}`));
  const pages = {
    '4316.000130052063': [full, [tx('22/11/2026', 250.5, 'DEBITO', 'PIX ENVIADO', 'FORNECEDOR')]],
    '4316.000130042277': [[tx('23/11/2026', 99.9, 'CREDITO', 'TED RECEBIDA')]],
  };
  const sync = createSantanderSync(db, bank, { env: ENV, requestImpl: fakeSantander(pages), log: () => {} });
  assert.ok(sync.configured());
  const r = await sync.run({ startDate: '2026-11-20', endDate: '2026-11-27' });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.results.map((x) => [x.conta, x.new]), [['4316 / 13005206-3', 51], ['4316 / 13004227-7', 1]]);
  assert.equal(r.results[0].saldo_cents, null, 'saldo 422 = sem saldo, mas o extrato entra');
  const deb = db.prepare("SELECT amount_cents, description FROM bank_transactions WHERE description LIKE 'PIX ENVIADO%'").get();
  assert.deepEqual(deb, { amount_cents: -25050, description: 'PIX ENVIADO FORNECEDOR' });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM bank_accounts WHERE bank_code = '033'").get().n, 2);
  const again = await sync.run({ startDate: '2026-11-20', endDate: '2026-11-27' });
  assert.equal(again.results[0].new + again.results[1].new, 0);
});

test('Santander: conta em vários formatos, ambiente e erro claro sem variáveis', async () => {
  assert.equal(santander.parseAccount('4316.13005206-3').id, '4316.000130052063');
  assert.equal(santander.parseAccount('4316/130042277').label, '4316 / 13004227-7');
  assert.equal(santander.parseAccount('abc'), null);
  assert.equal(santander.config({ SANTANDER_AMBIENTE: 'Produção' }).ambiente, 'producao');
  assert.equal(santander.toTransaction(tx('01/12/2026', '10,50', 'DEBITO', 'TARIFA')).amount_cents, -1050);
  const db = openDatabase(':memory:');
  const r = await createSantanderSync(db, createBank(db), { env: { SANTANDER_CONTAS: '4316.13005206-3' }, log: () => {} }).run({ days: 3 });
  assert.match(r.problems.join(' '), /SANTANDER_CLIENT_ID/);
});

test('Santander: abre o .pfx no formato antigo da ICP-Brasil, mostra titular e validade; senha errada avisa', { skip: !hasOpenssl && 'sem openssl' }, () => {
  const b64 = legacyPfx('certa');
  const ok = santander.certCheck(santander.config({ SANTANDER_CERT_PFX: b64, SANTANDER_CERT_SENHA: 'certa' }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.match(ok.subject, /GELARE/);
  assert.ok(ok.valid_to > '2027-01-01');
  const bad = santander.certCheck(santander.config({ SANTANDER_CERT_PFX: b64, SANTANDER_CERT_SENHA: 'errada' }));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /senha/);
  const cut = santander.certCheck(santander.config({ SANTANDER_CERT_PFX: b64.slice(0, 200), SANTANDER_CERT_SENHA: 'certa' }));
  assert.equal(cut.ok, false);
});

test('Santander: 2ª conexão (SANTANDER_2_*, ex.: a filial) com outra aplicação; erro numa não impede a outra', { skip: !hasOpenssl && 'sem openssl' }, async () => {
  const db = openDatabase(':memory:');
  const pfx2 = legacyPfx('y');
  const env = { SANTANDER_CLIENT_ID: 'cid', SANTANDER_CLIENT_SECRET: 'sec', SANTANDER_AMBIENTE: 'producao',
    SANTANDER_CERT_PFX: ENV.SANTANDER_CERT_PFX, SANTANDER_CERT_SENHA: 'x', SANTANDER_CONTAS: '4316.13005206-3',
    SANTANDER_2_CLIENT_ID: 'cid2', SANTANDER_2_CLIENT_SECRET: 'sec2', SANTANDER_2_CERT_PFX: pfx2, SANTANDER_2_CERT_SENHA: 'y',
    SANTANDER_2_CONTAS: '4316.13004227-7, 9999.1-1', SANTANDER_2_VERSAO: 'v1' };
  assert.deepEqual(santander.configs(env).map((c) => [c.name, c.clientId, c.ambiente, c.accounts.length]),
    [['Conexão 1', 'cid', 'producao', 1], ['Conexão 2', 'cid2', 'producao', 2]]);
  assert.equal(santander.configs({ SANTANDER_CLIENT_ID: 'a' }).length, 1, 'sem SANTANDER_2_*, só uma conexão');
  const seen = [];
  const fake = async (o) => {
    seen.push(o);
    if (o.url === santander.URLS.producao.token) {
      const p = new URLSearchParams(o.body);
      return { status: 200, text: JSON.stringify({ access_token: `tok-${p.get('client_id')}` }) };
    }
    if (o.url.includes('/balances/')) return { status: 422, text: '{}' };
    const id = new URL(o.url).pathname.split('/').pop();
    const app = o.headers['X-Application-Key'];
    assert.equal(o.headers.Authorization, `Bearer tok-${app}`, 'cada conexão usa o próprio token');
    if (id === '9999.000000000011') return { status: 403, text: '{"message":"Forbidden"}' };
    const map = { '4316.000130052063': 'cid', '4316.000130042277': 'cid2' };
    assert.equal(app, map[id], 'a conta é lida pela aplicação dela');
    return { status: 200, text: JSON.stringify({ _content: new URL(o.url).searchParams.get('_offset') === '1' ? [tx('21/11/2026', 10, 'CREDITO', `PIX ${app}`)] : [] }) };
  };
  const r = await createSantanderSync(db, createBank(db), { env, requestImpl: fake, log: () => {} }).run({ startDate: '2026-11-20', endDate: '2026-11-27' });
  assert.deepEqual(r.results.map((x) => [x.conta, x.new]), [['4316 / 13005206-3', 1], ['4316 / 13004227-7', 1]]);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /^Conexão 2: 9999 \/ 1-1: .*403/);
  assert.equal(r.run.status, 'parcial');
  const certs = new Set(seen.map((o) => o.tlsOptions.key));
  assert.equal(certs.size, 2, 'cada conexão com o próprio certificado');
});

test('Santander: baixa só a parte pública do certificado (.cer em Base64) para o portal, sem a chave privada', { skip: !hasOpenssl && 'sem openssl' }, async () => {
  const b64 = legacyPfx('certa');
  const pub = santander.publicCert(santander.config({ SANTANDER_CERT_PFX: b64, SANTANDER_CERT_SENHA: 'certa' }));
  assert.match(pub.pem, /^-----BEGIN CERTIFICATE-----\n[\s\S]+\n-----END CERTIFICATE-----\n?$/);
  assert.doesNotMatch(pub.pem, /PRIVATE KEY/);
  const x = new (require('node:crypto').X509Certificate)(pub.pem);
  assert.match(x.subject, /GELARE/);
  assert.throws(() => santander.publicCert(santander.config({ SANTANDER_CERT_PFX: b64, SANTANDER_CERT_SENHA: 'errada' })), /senha/);
  // pela tela (rota do painel), para a 2ª conexão
  const { hashPassword } = require('../src/auth');
  const { createApp } = require('../src/app');
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO admins (email, name, password_hash, role) VALUES ('m@x.com', 'Dono', ?, 'master')").run(hashPassword('senha-123456'));
  const keep = { ...process.env };
  Object.assign(process.env, { SANTANDER_CERT_PFX: legacyPfx('a'), SANTANDER_CERT_SENHA: 'a', SANTANDER_2_CERT_PFX: b64, SANTANDER_2_CERT_SENHA: 'certa' });
  const s = await new Promise((resolve) => { const srv = createApp(db).listen(0, () => resolve(srv)); });
  try {
    const base = `http://127.0.0.1:${s.address().port}`;
    const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'm@x.com', senha: 'senha-123456' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const st = await (await fetch(`${base}/api/admin/integracoes/santander`, { headers: { cookie } })).json();
    assert.equal(st.conexoes.length, 2);
    const r = await fetch(`${base}/api/admin/integracoes/santander/certificado-publico?c=2`, { headers: { cookie } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /gelare-loja-mt01-ltda\.cer/);
    const body = await r.text();
    assert.equal(body, pub.pem);
  } finally {
    s.close();
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
  }
});

test('Santander: aplicação sem a v1 (exclusiva) → 401 → passa sozinha para a "Saldo e Extrato" v2', { skip: !hasOpenssl && 'sem openssl' }, async () => {
  const db = openDatabase(':memory:');
  const env = { ...ENV, SANTANDER_CONTAS: '4168.13006526-8' };
  const v2seen = [];
  const fake = async (o) => {
    if (o.url === santander.URLS.producao.token) return { status: 200, text: '{"access_token":"tok"}' };
    const u = new URL(o.url);
    if (u.pathname.includes('/v1/transactions/')) return { status: 401, text: '{"httpStatus":"Unauthorized","errorCode":401}' };
    if (u.pathname.includes('/balances/')) return { status: 422, text: '{}' };
    assert.equal(u.pathname, '/bank_account_information/v2/banks/90400888000142/statements');
    assert.equal(u.searchParams.get('branch_code'), '4168');
    assert.equal(u.searchParams.get('dateInitial'), '2026-11-01');
    v2seen.push(u.searchParams.get('account_number'));
    if (u.searchParams.get('account_number') !== '13006526') return { status: 422, text: '{"_errors":[{"_message":"Conta inválida"}]}' };
    const page = Number(u.searchParams.get('_offset'));
    return { status: 200, text: JSON.stringify({ _content: page === 1 ? [
      tx('03/11/2026', 120, 'CREDITO', 'PIX RECEBIDO', 'CLIENTE'),
      { transactionId: 'abc1', transactionDateTime: '2026-11-04T10:00:00Z', creditDebitType: 'DEBITO', transactionName: 'TARIFA', transactionAmount: { amount: '12.50', currency: 'BRL' } },
    ] : [] }) };
  };
  const r = await createSantanderSync(db, createBank(db), { env, requestImpl: fake, log: () => {} }).run({ startDate: '2026-11-01', endDate: '2026-11-07' });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.results.map((x) => [x.conta, x.new]), [['4168 / 13006526-8', 2]]);
  assert.deepEqual(v2seen.slice(0, 3), ['000130065268', '130065268', '13006526'], 'tenta 12 dígitos, conta+dígito e sem dígito');
  const tar = db.prepare("SELECT amount_cents, posted_date AS date FROM bank_transactions WHERE description LIKE 'TARIFA%'").get();
  assert.deepEqual(tar, { amount_cents: -1250, date: '2026-11-04' });
  // versão fixa em v1: não troca
  const r1 = await createSantanderSync(db, createBank(db), { env: { ...env, SANTANDER_VERSAO: 'v1' }, requestImpl: fake, log: () => {} }).run({ startDate: '2026-11-01', endDate: '2026-11-07' });
  assert.match(r1.problems.join(' '), /401/);
});
