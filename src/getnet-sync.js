'use strict';

// Rotina da Getnet: busca os arquivos do Extrato Eletrônico no diretório (caixa postal SFTP) que a Getnet liberou e importa
// os que ainda não entraram. Só LÊ: nunca apaga nem altera nada no servidor da Getnet.
// Variáveis no Render (o dono cadastra; nunca pelo chat):
//   GETNET_SFTP_HOST, GETNET_SFTP_PORTA (padrão 22), GETNET_SFTP_USUARIO, GETNET_SFTP_SENHA
//   ou GETNET_SFTP_CHAVE (chave privada, texto ou base64) + GETNET_SFTP_FRASE (se a chave tiver senha),
//   GETNET_SFTP_PASTA (pasta dos arquivos; padrão: a pasta inicial do usuário).
// Segurança do servidor: na 1ª conexão guarda a impressão digital do servidor (settings getnet_sftp_hostkey); se ela mudar
// depois, a rotina para e avisa (pode ser outro servidor se passando pela Getnet).

const crypto = require('node:crypto');
const T = require('./time');
const { createGetnet } = require('./getnet');

const clean = (v) => String(v || '').trim();
// prefix 'GETNET_SFTP_' = 1ª conexão; 'GETNET_2_SFTP_' = 2ª (outro login que a Getnet mandou, ex.: o do outro CNPJ).
// Na 2ª, endereço, porta e pasta não informados vêm da 1ª.
function config(env = process.env, prefix = 'GETNET_SFTP_') {
  const v = (k) => env[`${prefix}${k}`];
  const shared = (k) => (clean(v(k)) ? v(k) : env[`GETNET_SFTP_${k}`]);
  let key = clean(v('CHAVE'));
  if (key && !/-----BEGIN/.test(key)) {
    try { key = Buffer.from(key.replace(/\s+/g, ''), 'base64').toString('utf8'); } catch { /* fica como veio */ }
  }
  const n = prefix === 'GETNET_SFTP_' ? 1 : Number(prefix.replace(/\D/g, '')) || 2;
  return {
    n, name: `Conexão ${n}`, prefix, hostKeySetting: n === 1 ? 'getnet_sftp_hostkey' : `getnet_${n}_sftp_hostkey`,
    host: clean(shared('HOST')), port: Number(shared('PORTA') || shared('PORT')) || 22,
    username: clean(v('USUARIO')), password: v('SENHA') || '', privateKey: key || null,
    passphrase: v('FRASE') || undefined, dir: clean(shared('PASTA')) || '.',
  };
}
// Todas as conexões: a 1ª sempre; a 2ª só se alguma variável GETNET_2_SFTP_* existir.
function configs(env = process.env) {
  const list = [config(env, 'GETNET_SFTP_')];
  if (Object.keys(env).some((k) => k.startsWith('GETNET_2_SFTP_') && clean(env[k]))) list.push(config(env, 'GETNET_2_SFTP_'));
  return list;
}
const configured = (c) => !!(c.host && c.username && (c.password || c.privateKey));

// Conexão real (ssh2). Devolve { list(dir) → [{name, size, isDir}], read(path) → Buffer, close() }.
function sshConnect(cfg, { expectedHostKey, onHostKey }) {
  const { Client } = require('ssh2');
  return new Promise((resolve, reject) => {
    const c = new Client();
    let seen = null;
    c.on('ready', () => c.sftp((err, sftp) => {
      if (err) { c.end(); reject(err); return; }
      resolve({
        hostKey: seen,
        list: (dir) => new Promise((ok, ko) => sftp.readdir(dir, (e, list) => (e ? ko(e) : ok(list.map((x) => ({
          name: x.filename, size: x.attrs && x.attrs.size, isDir: !!(x.attrs && typeof x.attrs.isDirectory === 'function' && x.attrs.isDirectory()),
        })))))),
        read: (path) => new Promise((ok, ko) => sftp.readFile(path, (e, buf) => (e ? ko(e) : ok(buf)))),
        close: () => c.end(),
      });
    }));
    c.on('error', reject);
    c.connect({
      host: cfg.host, port: cfg.port, username: cfg.username, password: cfg.password || undefined,
      privateKey: cfg.privateKey || undefined, passphrase: cfg.passphrase, readyTimeout: 30000,
      hostHash: 'sha256',
      hostVerifier: (hash) => { seen = hash; onHostKey && onHostKey(hash); return !expectedHostKey || expectedHostKey === hash; },
    });
  });
}

function createGetnetSync(db, { env = process.env, connect = sshConnect, log = console.log } = {}) {
  const getnet = createGetnet(db);
  let running = null;
  const setting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value;
  const setSetting = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);

  // Uma conexão: entra, lista a pasta e as subpastas, baixa e importa o que é novo.
  async function fetchFrom(cfg, { user, imported, results, problems, summary }) {
    const tag = cfg.n > 1 ? `${cfg.name}: ` : '';
    if (!configured(cfg)) { problems.push(`${tag}faltam as variáveis ${cfg.prefix}HOST, ${cfg.prefix}USUARIO e ${cfg.prefix}SENHA (ou ${cfg.prefix}CHAVE).`); return; }
    const expected = setting(cfg.hostKeySetting) || null;
    let session;
    try {
      session = await connect(cfg, { expectedHostKey: expected });
    } catch (e) {
      const m = String(e.message || e);
      if (/verification failed|host key|handshake failed.*host/i.test(m) && expected) {
        problems.push(`${tag}a identificação do servidor da Getnet MUDOU desde a primeira conexão. Por segurança a busca parou: confirme com a Getnet se o servidor foi trocado.`);
      } else if (/authentication|auth/i.test(m)) {
        problems.push(`${tag}a Getnet recusou o usuário/senha (ou a chave) do diretório. Confira ${cfg.prefix}USUARIO e ${cfg.prefix}SENHA.`);
      } else problems.push(`${tag}não consegui conectar ao diretório da Getnet (${m.slice(0, 160)}).`);
      return;
    }
    try {
      if (!expected && session.hostKey) setSetting(cfg.hostKeySetting, session.hostKey);
      // a pasta e, um nível abaixo, as subpastas (a caixa postal costuma ter pastas como "saida"/"out")
      const base = cfg.dir.replace(/\/+$/, '') || '.';
      const top = (await session.list(base)).filter((f) => f.name !== '.' && f.name !== '..');
      const folders = top.filter((f) => f.isDir).map((f) => f.name).slice(0, 10);
      let list = top.filter((f) => !f.isDir).map((f) => ({ ...f, path: `${base}/${f.name}`, rel: f.name }));
      for (const d of folders) {
        try {
          const inner = (await session.list(`${base}/${d}`)).filter((f) => !f.isDir && f.name !== '.' && f.name !== '..');
          list = list.concat(inner.map((f) => ({ ...f, path: `${base}/${d}/${f.name}`, rel: `${d}/${f.name}` })));
        } catch (e) { problems.push(`${tag}pasta ${d}: sem permissão de leitura`); }
      }
      let fresh = 0; let sales = 0;
      for (const f of list.sort((a, b) => a.rel.localeCompare(b.rel))) {
        const key = cfg.n > 1 ? `c${cfg.n}/${f.rel}` : f.rel; // arquivos de logins diferentes podem ter o mesmo nome
        if (imported.has(key) || (cfg.n === 1 && imported.has(f.name))) continue;
        if (f.size && f.size > 50 * 1024 * 1024) { problems.push(`${tag}${f.rel}: arquivo grande demais (${Math.round(f.size / 1048576)} MB), não importado.`); continue; }
        try {
          const r = getnet.importFile({ name: key, buffer: await session.read(f.path), user });
          results.push(r);
          if (!r.duplicate) { fresh += 1; sales += r.sales || 0; }
        } catch (e) {
          problems.push(`${tag}${f.rel}: ${e.message}`);
        }
      }
      summary.push(`${tag || ''}Conectou. ${list.length} arquivo(s) no diretório${folders.length ? ` (pastas: ${folders.join(', ')})` : ''}, ${fresh} novo(s), ${sales} venda(s)`);
    } finally {
      try { session.close(); } catch { /* já fechada */ }
    }
  }

  async function run({ kind = 'manual', user = 'Rotina Getnet' } = {}) {
    if (running) return { busy: true };
    const runId = Number(db.prepare("INSERT INTO sync_runs (source, kind, dates) VALUES ('getnet', ?, ?)").run(kind, T.localDate()).lastInsertRowid);
    running = { id: runId };
    const results = [];
    const problems = [];
    const summary = [];
    try {
      const cfgs = configs(env);
      if (cfgs.length === 1 && !configured(cfgs[0])) throw new Error('Faltam as variáveis GETNET_SFTP_HOST, GETNET_SFTP_USUARIO e GETNET_SFTP_SENHA (ou GETNET_SFTP_CHAVE) no servidor.');
      const imported = new Set(db.prepare('SELECT file_name FROM getnet_files').all().map((r) => r.file_name));
      for (const cfg of cfgs) await fetchFrom(cfg, { user, imported, results, problems, summary });
      const fresh = results.filter((r) => !r.duplicate);
      const status = problems.length ? (fresh.length || summary.length ? 'parcial' : 'erro') : 'ok';
      db.prepare("UPDATE sync_runs SET finished_at = datetime('now'), status = ?, message = ?, stores = ? WHERE id = ?")
        .run(status, [...summary, ...problems].join(' | ').slice(0, 1000), fresh.length, runId);
      if (status === 'erro') log(`Getnet: busca ${kind} falhou: ${problems.join(' | ')}`);
    } catch (e) {
      problems.push(e.message);
      db.prepare("UPDATE sync_runs SET finished_at = datetime('now'), status = 'erro', message = ? WHERE id = ?").run(String(e.message).slice(0, 1000), runId);
      log(`Getnet: busca ${kind} falhou: ${e.message}`);
    } finally {
      running = null;
    }
    return { run: db.prepare('SELECT * FROM sync_runs WHERE id = ?').get(runId), results, problems, summary };
  }

  // A cada 3 horas, das 6h às 22h (Cuiabá): a Getnet manda o arquivo do dia anterior pela manhã.
  function due(now = new Date()) {
    if (!configs(env).some(configured)) return null;
    if (setting('getnet_auto') === '0') return null;
    const hour = Number(new Date(now.getTime() - 4 * 3600e3).toISOString().slice(11, 13));
    if (hour < 6 || hour > 22) return null;
    const last = db.prepare("SELECT started_at FROM sync_runs WHERE source = 'getnet' AND kind = 'auto' ORDER BY id DESC LIMIT 1").get();
    const mins = last ? (now.getTime() - Date.parse(`${last.started_at.replace(' ', 'T')}Z`)) / 60000 : Infinity;
    return mins >= 180 ? { kind: 'auto' } : null;
  }

  let timer = null;
  function start({ everyMs = 10 * 60 * 1000 } = {}) {
    if (timer) return;
    const tick = () => { const job = due(); if (job && !running) run(job).catch(() => {}); };
    timer = setInterval(tick, everyMs);
    if (timer.unref) timer.unref();
    setTimeout(tick, 4 * 60 * 1000).unref?.();
  }

  const one = (c) => ({ nome: c.name, prefixo: c.prefix,
    configured: { host: !!c.host, usuario: !!c.username, senha: !!c.password, chave: !!c.privateKey, pasta: c.dir, porta: c.port },
    ready: configured(c), host_key: setting(c.hostKeySetting) || null });
  const status = () => {
    const conexoes = configs(env).map(one);
    return { ...conexoes[0], ready: conexoes.some((c) => c.ready), conexoes };
  };

  return { run, due, start, status, configured: () => configs(env).some(configured) };
}

module.exports = { createGetnetSync, config, configs, hostKeyOf: (buf) => crypto.createHash('sha256').update(buf).digest('hex') };
