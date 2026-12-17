'use strict';

// WhatsApp dos sócios (pedido do dono, 17/12/2026): o mesmo número que a consultoria usa entra aqui como mais um
// "aparelho conectado" (o WhatsApp aceita até 4). Conexão própria, separada da consultoria.
// - Liga pelo QR Code na tela (Integrações → WhatsApp); a sessão fica no disco, ao lado do banco (/data/whatsapp-auth).
// - SÓ ENVIA, e só para o grupo escolhido na tela (ou para o próprio número, no teste). Não lê nem guarda conversas.
// - Desconectar na tela (ou pelo celular) apaga a sessão.

const fs = require('fs');
const path = require('path');

const SILENT = {
  level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child() { return SILENT; },
};

function defaultAuthDir(db) {
  const file = db && db.name;
  if (process.env.WHATSAPP_AUTH_DIR) return process.env.WHATSAPP_AUTH_DIR;
  if (!file || file === ':memory:') return null;
  return path.join(path.dirname(path.resolve(file)), 'whatsapp-auth');
}

function createWhatsApp(db, { authDir = defaultAuthDir(db), loadLib = () => import('@whiskeysockets/baileys'), retryMs = 5000 } = {}) {
  const st = { status: 'desligado', qr: null, me: null, error: null, since: null };
  let sock = null;
  let lib = null;
  let wanted = false; // o dono pediu para ficar conectado
  let retries = 0;
  let groupsCache = null;

  const setting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? null;
  const setSetting = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v == null ? null : String(v));
  // sessão = aparelho já pareado (creds.json com "me"); antes de ler o QR o arquivo pode existir sem isso
  function hasSession() {
    if (!authDir) return false;
    try { return !!JSON.parse(fs.readFileSync(path.join(authDir, 'creds.json'), 'utf8')).me; } catch { return false; }
  }
  const set = (patch) => { Object.assign(st, patch, { since: new Date().toISOString() }); };

  function clearSession() {
    if (authDir && fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
  }

  async function connect() {
    if (!authDir) throw new Error('Sem pasta para guardar a sessão do WhatsApp (banco em memória).');
    wanted = true;
    if (sock) return status();
    lib = lib || await loadLib();
    const makeWASocket = lib.makeWASocket || lib.default;
    fs.mkdirSync(authDir, { recursive: true });
    const { state, saveCreds } = await lib.useMultiFileAuthState(authDir);
    if (!st.error || !/reconectando/.test(st.error)) set({ status: 'conectando', qr: null, error: null });
    // versão atual do WhatsApp Web (se não conseguir em 5 s, usa a que vem na biblioteca)
    let version;
    if (lib.fetchLatestWaWebVersion) {
      try {
        const v = await Promise.race([lib.fetchLatestWaWebVersion({}), new Promise((r) => { const t = setTimeout(() => r(null), 5000); if (t.unref) t.unref(); })]);
        if (v && Array.isArray(v.version)) version = v.version;
      } catch { version = undefined; }
    }
    const s = makeWASocket({
      ...(version ? { version } : {}),
      auth: state, logger: SILENT, printQRInTerminal: false, markOnlineOnConnect: false, syncFullHistory: false,
      browser: lib.Browsers ? lib.Browsers.ubuntu('Oggi Sorvetes') : ['Oggi Sorvetes', 'Chrome', '1.0'],
      shouldIgnoreJid: () => true, // não processa mensagens recebidas: o sistema só envia
    });
    sock = s;
    s.ev.on('creds.update', saveCreds);
    s.ev.on('connection.update', (u) => {
      if (sock !== s) return;
      if (u.qr) set({ status: 'qr', qr: u.qr });
      if (u.connection === 'open') {
        retries = 0;
        const id = String(s.user?.id || '');
        set({ status: 'conectado', qr: null, error: null, me: { id, number: id.split(/[:@]/)[0], name: s.user?.name || null } });
        groupsCache = null;
      }
      if (u.connection === 'close') {
        sock = null;
        const code = u.lastDisconnect?.error?.output?.statusCode;
        const loggedOut = lib.DisconnectReason && code === lib.DisconnectReason.loggedOut;
        if (loggedOut) {
          clearSession(); wanted = false;
          set({ status: 'desligado', qr: null, me: null, error: 'O celular desconectou este aparelho. Para voltar, conecte de novo pelo QR Code.' });
          return;
        }
        if (!state.creds.me && st.status === 'qr') {
          // QR expirou sem ninguém ler: para de tentar (o dono clica de novo)
          wanted = false;
          set({ status: 'desligado', qr: null, error: 'O QR Code expirou. Clique em "Conectar" e leia de novo.' });
          return;
        }
        if (wanted && !state.creds.me && retries >= 3) {
          // ainda não pareado e o WhatsApp não responde: para e mostra o erro (o dono tenta de novo)
          wanted = false; retries = 0;
          set({ status: 'erro', qr: null, error: `Não consegui falar com o WhatsApp${code ? ` (código ${code})` : ''}. Tente "Conectar" de novo em alguns minutos.` });
          return;
        }
        if (wanted) {
          retries += 1;
          set({ status: 'conectando', qr: null, error: code ? `Conexão caiu (código ${code}); reconectando…` : 'Conexão caiu; reconectando…' });
          const wait = Math.min(retryMs * 2 ** Math.min(retries - 1, 6), 10 * 60 * 1000);
          const t = setTimeout(() => { connect().catch((e) => set({ status: 'erro', error: e.message })); }, wait);
          if (t.unref) t.unref();
        } else set({ status: 'desligado', qr: null });
      }
    });
    return status();
  }

  async function disconnect() {
    wanted = false;
    const s = sock; sock = null;
    if (s) { try { await s.logout(); } catch { /* já caiu */ } try { s.end?.(); } catch { /* ignora */ } }
    clearSession();
    groupsCache = null;
    set({ status: 'desligado', qr: null, me: null, error: null });
  }

  function requireOpen() {
    if (!sock || st.status !== 'conectado') throw new Error('O WhatsApp não está conectado. Abra Integrações → WhatsApp e conecte pelo QR Code.');
    return sock;
  }

  async function groups({ refresh = false } = {}) {
    const s = requireOpen();
    if (!groupsCache || refresh) {
      const all = await s.groupFetchAllParticipating();
      groupsCache = Object.values(all || {}).map((g) => ({ id: g.id, name: g.subject || g.id, size: (g.participants || []).length }))
        .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    }
    return groupsCache;
  }

  const target = () => ({ id: setting('whatsapp_grupo'), name: setting('whatsapp_grupo_nome') });
  function setTarget(id, name) {
    if (id && !/@g\.us$/.test(id)) throw new Error('Escolha um grupo da lista.');
    setSetting('whatsapp_grupo', id || null);
    setSetting('whatsapp_grupo_nome', id ? (name || id) : null);
  }

  // Contatos autorizados (números que o dono cadastrou na tela; ficam só no banco).
  const normNumber = (n) => { let d = String(n || '').replace(/\D/g, ''); if (d.length === 10 || d.length === 11) d = `55${d}`; return d; };
  function contacts() {
    try { return JSON.parse(setting('whatsapp_contatos') || '[]'); } catch { return []; }
  }
  function setContacts(list) {
    const out = [];
    for (const c of Array.isArray(list) ? list : []) {
      const number = normNumber(c.number ?? c.numero);
      if (!number) continue;
      if (number.length < 12 || number.length > 13) throw new Error(`Número inválido: ${c.number ?? c.numero}. Use DDD + número.`);
      if (!out.some((x) => x.number === number)) out.push({ name: String(c.name ?? c.nome ?? '').trim().slice(0, 60) || number, number });
    }
    setSetting('whatsapp_contatos', JSON.stringify(out.slice(0, 20)));
    return out;
  }

  // Envia texto. to = 'grupo' (o grupo escolhido), 'eu' (o próprio número, para teste) ou 'contato' (number = um dos
  // contatos cadastrados). Nunca para outro destino.
  async function send(text, { to = 'grupo', number = null, image = null } = {}) {
    const s = requireOpen();
    let jid; let name;
    if (to === 'eu') {
      jid = `${st.me.number}@s.whatsapp.net`; name = 'o próprio número';
    } else if (to === 'contato') {
      const c = contacts().find((x) => x.number === normNumber(number));
      if (!c) throw new Error('Esse número não está nos contatos autorizados.');
      jid = `${c.number}@s.whatsapp.net`; name = c.name;
      if (s.onWhatsApp) {
        // o WhatsApp diz o endereço certo (alguns números do Brasil ficam sem o 9 extra)
        const [hit] = (await s.onWhatsApp(jid)) || [];
        if (hit && hit.exists === false) throw new Error(`O número de ${c.name} não tem WhatsApp.`);
        if (hit && hit.jid) jid = hit.jid;
      }
    } else {
      const t = target();
      if (!t.id) throw new Error('Escolha o grupo dos sócios em Integrações → WhatsApp.');
      jid = t.id; name = t.name;
    }
    // com imagem: a imagem vai com o texto como legenda
    await s.sendMessage(jid, image ? { image: Buffer.from(image), caption: String(text || '') } : { text: String(text) });
    return { jid, name };
  }

  function status() {
    return { status: st.status, qr: st.qr, me: st.me, error: st.error, since: st.since, session_saved: hasSession(), target: target(), contacts: contacts(), persistent: !!authDir };
  }

  // Na partida do servidor: se já existe sessão salva, reconecta sozinho.
  function start() {
    if (hasSession()) connect().catch((e) => set({ status: 'erro', error: e.message }));
  }

  return { connect, disconnect, groups, send, status, start, setTarget, target, contacts, setContacts, normNumber };
}

module.exports = { createWhatsApp, defaultAuthDir };
