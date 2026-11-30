'use strict';

// Conector do Santander (Portal do Desenvolvedor, API "Bank Account Information") — extrato da conta corrente PJ.
// Mesmo caminho que funcionou em produção no sistema da consultoria (17/11/2026, conta da GELARE):
//   login:   POST https://trust-open.api.santander.com.br/auth/oauth/v2/token  (client_credentials; mTLS com o e-CNPJ A1)
//   extrato: GET  https://trust-open.api.santander.com.br/bank_account_information/v1/transactions/{agência.conta}
//            ?initialDate=AAAA-MM-DD&finalDate=AAAA-MM-DD&_limit=50&_offset=N
//            resposta: _content[] com transactionDate (dd/mm/aaaa), transactionName, historicComplement,
//            amount (sempre positivo) e creditDebitType (CREDITO | DEBITO)
//   saldo:   GET .../banks/0033/balances/{agência.conta} (em produção deu 422; quando falha, segue só com o extrato)
// v2 ("Saldo e Extrato" comum, sem contratar com o gerente; coleção Postman OPEN API V2 do portal):
//   GET .../bank_account_information/v2/banks/90400888000142/statements?dateInitial&dateFinal&_offset&_limit
//       &account_number=CONTA&branch_code=AGÊNCIA   (SANTANDER_VERSAO / SANTANDER_2_VERSAO = v1 | v2; vazio = automático)
// Variáveis (as mesmas da consultoria, para copiar de um Render para o outro):
//   SANTANDER_CLIENT_ID, SANTANDER_CLIENT_SECRET, SANTANDER_AMBIENTE (sandbox | producao),
//   SANTANDER_CERT_PFX (o arquivo .pfx do e-CNPJ A1 em base64), SANTANDER_CERT_SENHA,
//   SANTANDER_CONTAS (agência.conta separadas por vírgula, ex.: 4316.13005206-3).
// 2ª conexão (outra aplicação no portal, ex.: a filial): as mesmas variáveis com SANTANDER_2_ (CLIENT_ID, CLIENT_SECRET,
//   CERT_PFX, CERT_SENHA, CONTAS; AMBIENTE opcional).
// Só LÊ. Nunca movimenta a conta.

const https = require('node:https');
const tls = require('node:tls');

const URLS = {
  sandbox: { token: 'https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token', api: 'https://trust-sandbox.api.santander.com.br/bank_account_information/v1' },
  producao: { token: 'https://trust-open.api.santander.com.br/auth/oauth/v2/token', api: 'https://trust-open.api.santander.com.br/bank_account_information/v1' },
};
const BANK = '0033';
const BANK_CNPJ = '90400888000142'; // a v2 usa o CNPJ do Santander no lugar do código 0033

class SantanderError extends Error {}

const clean = (v) => String(v || '').trim();

// "4316.13005206-3" ou "4316/130052063" → { id: '4316.000130052063', branch: '4316', number: '13005206', digit: '3', label }
function parseAccount(raw) {
  const m = String(raw || '').trim().match(/^(\d{1,4})[./\s-]+([\d.\s-]+)$/);
  if (!m) return null;
  const all = m[2].replace(/\D/g, '');
  if (all.length < 2) return null;
  const branch = m[1].padStart(4, '0');
  const number = all.slice(0, -1);
  const digit = all.slice(-1);
  return { id: `${branch}.${all.padStart(12, '0')}`, branch, number, digit, label: `${branch} / ${number.replace(/^0+/, '')}-${digit}` };
}

// prefix 'SANTANDER_' = 1ª conexão (aplicação da matriz); 'SANTANDER_2_' = 2ª conexão (outra aplicação no portal, ex.: a
// filial, que tem CNPJ próprio). Ambiente e endereços da 2ª, se não informados, vêm da 1ª.
function config(env = process.env, prefix = 'SANTANDER_') {
  const v = (k) => env[`${prefix}${k}`];
  const shared = (k) => (v(k) !== undefined && v(k) !== '' ? v(k) : env[`SANTANDER_${k}`]);
  const ambiente = /prod/i.test(shared('AMBIENTE') || '') ? 'producao' : 'sandbox';
  return {
    prefix, name: prefix === 'SANTANDER_' ? 'Conexão 1' : `Conexão ${prefix.replace(/\D/g, '') || '2'}`,
    ambiente,
    clientId: clean(v('CLIENT_ID')), clientSecret: clean(v('CLIENT_SECRET')),
    pfxBase64: String(v('CERT_PFX') || '').replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''),
    senha: v('CERT_SENHA') || '',
    tokenUrl: clean(shared('URL_TOKEN')) || URLS[ambiente].token,
    api: (clean(shared('URL_API')) || URLS[ambiente].api).replace(/\/+$/, ''),
    accounts: String(v('CONTAS') || '').split(/[,;]+/).map(parseAccount).filter(Boolean),
    // versão da API: v1 = "Saldo e Extrato v1" (exclusiva, contratada com o gerente); v2 = "Saldo e Extrato" comum
    // (Open API V2). Vazio = automático: tenta a v1 e, se o banco recusar (401/403), passa para a v2.
    version: /^v?2$/i.test(clean(v('VERSAO'))) ? 'v2' : /^v?1$/i.test(clean(v('VERSAO'))) ? 'v1' : 'auto',
  };
}

// Todas as conexões: a 1ª sempre; a 2ª só se alguma variável SANTANDER_2_* existir.
function configs(env = process.env) {
  const list = [config(env, 'SANTANDER_')];
  if (Object.keys(env).some((k) => k.startsWith('SANTANDER_2_') && clean(env[k]))) list.push(config(env, 'SANTANDER_2_'));
  return list;
}

// Abre o .pfx do e-CNPJ A1. Muitos certificados ICP-Brasil vêm com criptografia antiga (RC2/3DES) que o Node recusa
// ("Unsupported PKCS12 PFX data"); nesse caso a node-forge (JavaScript puro) lê o arquivo e devolve chave e certificado
// em PEM, que o Node aceita. Devolve { tls: opções para o https, subject, validTo }.
function openPfx(pfxBase64, senha) {
  const buf = Buffer.from(pfxBase64, 'base64');
  if (!buf.length) throw new SantanderError('falta SANTANDER_CERT_PFX');
  let info = {};
  let pem = null;
  try {
    const forge = require('node-forge');
    let p12;
    try {
      p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(buf.toString('binary')), senha || '');
    } catch (e) {
      if (/mac|password|decrypt|invalid/i.test(String(e.message))) throw new SantanderError('a senha do certificado não confere');
      throw e;
    }
    const keyBags = [forge.pki.oids.pkcs8ShroudedKeyBag, forge.pki.oids.keyBag]
      .flatMap((oid) => p12.getBags({ bagType: oid })[oid] || []).filter((b) => b.key);
    const certBags = (p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || []).filter((b) => b.cert);
    if (keyBags.length && certBags.length) {
      const key = keyBags[0].key;
      const leaf = certBags.find((b) => b.cert.publicKey.n && b.cert.publicKey.n.equals(key.n)) || certBags[0];
      const chain = [leaf, ...certBags.filter((b) => b !== leaf)];
      pem = { key: forge.pki.privateKeyToPem(key), cert: chain.map((b) => forge.pki.certificateToPem(b.cert)).join('') };
      const cn = leaf.cert.subject.getField('CN');
      info = { subject: cn ? cn.value : null, validTo: leaf.cert.validity.notAfter.toISOString().slice(0, 10),
        publicPem: forge.pki.certificateToPem(leaf.cert) };
    }
  } catch (e) {
    if (e instanceof SantanderError) throw e;
    /* a forge não entendeu o arquivo: tenta o Node direto abaixo */
  }
  if (pem) {
    tls.createSecureContext(pem); // confere se o Node aceita
    return { tls: pem, ...info };
  }
  try {
    tls.createSecureContext({ pfx: buf, passphrase: senha });
    return { tls: { pfx: buf, passphrase: senha }, ...info };
  } catch (e) {
    if (/mac verify|password|bad decrypt/i.test(e.message)) throw new SantanderError('a senha do certificado não confere');
    throw new SantanderError('o arquivo do certificado não abriu (confira se o texto em base64 foi colado inteiro)');
  }
}

// Só a parte PÚBLICA do certificado (o ".CER em Base64" que o Portal do Desenvolvedor pede). Não leva a chave privada.
function publicCert(cfg) {
  if (!cfg.pfxBase64) throw new SantanderError(`Falta a variável ${cfg.prefix || 'SANTANDER_'}CERT_PFX no servidor.`);
  const o = openPfx(cfg.pfxBase64, cfg.senha);
  if (!o.publicPem) throw new SantanderError('Não consegui separar a parte pública deste certificado.');
  return { pem: o.publicPem.replace(/\r\n/g, '\n'), subject: o.subject || null, validTo: o.validTo || null };
}

// Confere se o certificado abre com a senha (sem mostrar nada sigiloso).
function certCheck(cfg) {
  if (!cfg.pfxBase64) return { ok: false, error: 'falta SANTANDER_CERT_PFX' };
  try {
    const o = openPfx(cfg.pfxBase64, cfg.senha);
    return { ok: true, subject: o.subject || null, valid_to: o.validTo || null };
  } catch (e) {
    return { ok: false, error: e instanceof SantanderError ? e.message : 'o arquivo do certificado não abriu' };
  }
}

const SECRET = /(token|secret|password|senha|authorization)/i;
function redact(v, depth = 0) {
  if (depth > 12 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => redact(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET.test(k) && typeof x !== 'object' ? '***' : redact(x, depth + 1)]));
}

function httpsCall({ url, method = 'GET', headers = {}, body, tlsOptions = {}, timeoutMs = 45000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({ hostname: u.hostname, port: u.port || 443, path: `${u.pathname}${u.search}`, method, headers, ...tlsOptions }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('tempo esgotado')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function createClient({ env = process.env, prefix = 'SANTANDER_', cfg: given, requestImpl = httpsCall } = {}) {
  const cfg = given || config(env, prefix);
  const P = cfg.prefix || 'SANTANDER_';
  const log = [];
  let tlsOptions = null;
  async function call(opts, what) {
    if (!cfg.clientId || !cfg.clientSecret) throw new SantanderError(`Faltam as variáveis ${P}CLIENT_ID e ${P}CLIENT_SECRET no servidor.`);
    if (!cfg.pfxBase64) throw new SantanderError(`Falta a variável ${P}CERT_PFX (o certificado e-CNPJ A1 em base64) no servidor.`);
    if (!tlsOptions) {
      try { tlsOptions = openPfx(cfg.pfxBase64, cfg.senha).tls; } catch (e) { throw new SantanderError(`Certificado: ${e.message}`); }
    }
    let r;
    try {
      r = await requestImpl({ ...opts, tlsOptions });
    } catch (e) {
      const m = String(e.message || '');
      if (/mac verify|bad decrypt|password/i.test(m)) throw new SantanderError(`A senha do certificado (${P}CERT_SENHA) não confere.`);
      throw new SantanderError(`Não consegui conectar ao Santander (${what}: ${e.code || m}).`);
    }
    let body;
    try { body = JSON.parse(r.text); } catch { body = String(r.text || '').slice(0, 1500); }
    log.push({ url: opts.url, status: r.status, body: redact(body) });
    return { status: r.status, body };
  }

  let token = null; let tokenAt = 0;
  async function getToken() {
    if (token && Date.now() - tokenAt < 4 * 60 * 1000) return token;
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.clientId, client_secret: cfg.clientSecret }).toString();
    const r = await call({ url: cfg.tokenUrl, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form) }, body: form }, 'login');
    const t = r.body && r.body.access_token;
    if (r.status >= 400 || !t) {
      throw new SantanderError(r.status === 401 || r.status === 400 || r.status === 403
        ? `O Santander recusou o login (resposta ${r.status}). Confira Client ID, Client Secret, o certificado e o ambiente (${cfg.ambiente}).`
        : `O Santander não devolveu o token (resposta ${r.status}).`);
    }
    token = t; tokenAt = Date.now();
    return t;
  }
  const headers = async () => ({ Authorization: `Bearer ${await getToken()}`, 'X-Application-Key': cfg.clientId, Accept: 'application/json' });
  const errText = (r) => (r.body && typeof r.body === 'object' ? (r.body.message || r.body.detail || (Array.isArray(r.body._errors) && r.body._errors[0] && (r.body._errors[0]._message || r.body._errors[0].message)) || '') : String(r.body || '').slice(0, 200));

  async function balance(account) {
    const r = version === 'v2'
      ? await call({ url: `${apiV2}/banks/${BANK_CNPJ}/balances/${account.id}`, headers: await headers() }, 'saldo v2')
      : await call({ url: `${cfg.api}/banks/${BANK}/balances/${account.id}`, headers: await headers() }, 'saldo');
    if (r.status >= 400) throw new SantanderError(`saldo: resposta ${r.status}${errText(r) ? ` (${errText(r)})` : ''}`);
    const b = (r.body && (r.body.data || r.body)) || {};
    const n = (v) => (v === null || v === undefined || v === '' ? null : Math.round(Number(String(v).replace(',', '.')) * 100));
    return { available_cents: n(b.availableAmount), auto_invest_cents: n(b.automaticallyInvestedAmount), blocked_cents: n(b.blockedAmount) };
  }

  const apiV2 = cfg.api.replace(/\/v1$/, '/v2');
  let version = cfg.version === 'v2' ? 'v2' : 'v1';
  const v2Params = new Map(); // conta → forma do número que o banco aceitou na v2

  // Lista de lançamentos de uma resposta (v1: _content; v2/Open Finance: _content, content ou data).
  const listOf = (body) => (body && (body._content || body.content || body.data || body.statements || body.transactions)) || [];

  // Extrato na v2 ("Saldo e Extrato" comum): GET /v2/banks/{CNPJ do Santander}/statements?dateInitial&dateFinal
  // &branch_code=AGÊNCIA&account_number=CONTA&_offset&_limit. Conta com dígito em 12 dígitos (ex.: 000130065268; as
  // outras formas dão 400 "Required parameter missing"); as alternativas ficam de reserva. Guarda a que funcionou.
  async function statementV2(account, startDate, endDate, limit) {
    const all = `${account.number}${account.digit}`;
    const forms = v2Params.has(account.id) ? [v2Params.get(account.id)]
      : [...new Set([all.padStart(12, '0'), all.replace(/^0+/, ''), account.number.replace(/^0+/, '')])]; // em produção (30/11) valeu a de 12 dígitos
    let last = null;
    for (const num of forms) {
      const items = [];
      let prevFirst = null;
      let ok = true;
      for (let page = 1; page <= 100; page += 1) {
        const qs = new URLSearchParams({ dateInitial: startDate, dateFinal: endDate, _offset: String(page), _limit: String(limit), account_number: num, branch_code: account.branch });
        const r = await call({ url: `${apiV2}/banks/${BANK_CNPJ}/statements?${qs}`, headers: await headers() }, 'extrato v2');
        if (r.status >= 400) { last = r; ok = false; break; }
        const list = listOf(r.body);
        if (!Array.isArray(list) || !list.length) break;
        const first = JSON.stringify(list[0]);
        if (first === prevFirst) break;
        prevFirst = first;
        items.push(...list);
        const next = r.body && r.body._pageable && r.body._pageable._next;
        if (list.length < limit && !next) break;
      }
      if (ok) { v2Params.set(account.id, num); return items; }
      if (last.status === 401 || last.status === 403) break; // permissão: outra forma do número não resolve
    }
    throw new SantanderError(`O Santander respondeu ${last.status} no extrato (v2) da conta ${account.label}${errText(last) ? `: ${errText(last)}` : ''}.`);
  }

  // Lançamentos de um período, página a página (para quando a página vier repetida ou incompleta).
  async function statement(account, startDate, endDate, { limit = 50 } = {}) {
    if (version === 'v2') return statementV2(account, startDate, endDate, limit);
    const items = [];
    let prevFirst = null;
    for (let page = 1; page <= 100; page += 1) {
      const qs = new URLSearchParams({ initialDate: startDate, finalDate: endDate, _limit: String(limit), _offset: String(page) });
      const r = await call({ url: `${cfg.api}/transactions/${account.id}?${qs}`, headers: await headers() }, 'extrato');
      if (r.status >= 400) {
        if (page === 1 && cfg.version === 'auto' && (r.status === 401 || r.status === 403)) {
          version = 'v2'; // a aplicação não tem a v1 (exclusiva): usa a "Saldo e Extrato" comum
          return statementV2(account, startDate, endDate, limit);
        }
        throw new SantanderError(`O Santander respondeu ${r.status} no extrato da conta ${account.label}${errText(r) ? `: ${errText(r)}` : ''}.`);
      }
      const list = listOf(r.body);
      if (!Array.isArray(list) || !list.length) break;
      const first = JSON.stringify(list[0]);
      if (first === prevFirst) break; // o banco ignorou a paginação: não repete
      prevFirst = first;
      items.push(...list);
      const next = r.body && r.body._pageable && r.body._pageable._next;
      if (list.length < limit && !next) break;
    }
    return items;
  }

  return { config: cfg, getToken, balance, statement, log, version: () => version };
}

// "21/11/2026" ou "2026-11-21" → "2026-11-21"
function isoDate(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

// Lançamento do Santander → linha do extrato do sistema (o mesmo formato do OFX).
function toTransaction(t) {
  const amt = t.amount !== undefined && t.amount !== null && typeof t.amount === 'object' ? t.amount.amount : (t.amount ?? (t.transactionAmount && t.transactionAmount.amount));
  const value = Math.round(Number(String(amt ?? '').replace(',', '.')) * 100);
  const date = isoDate(t.transactionDate || t.transactionDateTime || t.bookingDate || t.accountingDate || t.date);
  if (!date || !Number.isFinite(value) || value === 0) return null;
  const debit = /^D/i.test(String(t.creditDebitType || t.type || ''));
  const description = `${t.transactionName || t.description || ''} ${t.historicComplement || t.partieName || ''}`.replace(/\s+/g, ' ').trim() || 'Lançamento';
  return {
    fitid: t.transactionId || t.documentNumber ? `santander:${t.transactionId || t.documentNumber}` : null,
    date, amount_cents: (debit ? -1 : 1) * Math.abs(value), description, trntype: debit ? 'DEBIT' : 'CREDIT',
  };
}

module.exports = { createClient, config, configs, certCheck, publicCert, openPfx, parseAccount, toTransaction, isoDate, httpsCall, SantanderError, URLS };
