'use strict';

// Rotina do WhatsApp dos sócios: manda o relatório diário (do dia anterior) e, às segundas, o resumo da semana.
// Settings: whatsapp_diario ('1' liga), whatsapp_semanal ('1' liga), whatsapp_hora (padrão 8, horário de Cuiabá).
// Não repete: confere em wa_sends se já foi enviado. Se o CPlug ainda não trouxe o dia, espera até as 11h.
// Erro: tenta de novo a cada 30 min, até 3 vezes no dia.

const T = require('./time');

function createWhatsAppRotina(db, { wa, relatorio }) {
  const setting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? null;
  const localHour = (now) => Number(new Date(now.getTime() - 4 * 3600e3).toISOString().slice(11, 13));
  const localDay = (now) => new Date(now.getTime() - 4 * 3600e3).toISOString().slice(0, 10);

  function log({ kind, ref, target, status, text, error, user }) {
    db.prepare('INSERT INTO wa_sends (kind, ref, target, target_name, status, text, error, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(kind, ref || null, target?.jid || '', target?.name || null, status, text || null, error || null, user || null);
  }

  async function send({ kind, ref, text, image = null, to = 'grupo', number = null, user = null }) {
    try {
      const target = await wa.send(text, { to, number, image });
      log({ kind, ref, target, status: 'enviado', text, user });
      return { ok: true, to: target.name };
    } catch (e) {
      log({ kind, ref, target: { jid: to, name: to === 'contato' ? 'contato' : to }, status: 'erro', text, error: e.message, user });
      return { ok: false, error: e.message };
    }
  }

  const sent = (kind, ref) => !!db.prepare("SELECT 1 FROM wa_sends WHERE kind = ? AND ref = ? AND status = 'enviado'").get(kind, ref);
  function tooSoon(kind, ref, now) {
    const errs = db.prepare("SELECT created_at FROM wa_sends WHERE kind = ? AND ref = ? AND status = 'erro' ORDER BY id DESC").all(kind, ref);
    if (errs.length >= 3) return true;
    if (!errs.length) return false;
    return (now.getTime() - Date.parse(`${errs[0].created_at.replace(' ', 'T')}Z`)) < 30 * 60000;
  }

  // Qual envio está na hora (ou null).
  function due(now = new Date()) {
    if (wa.status().status !== 'conectado' || !wa.target().id) return null;
    const hour = localHour(now); const today = localDay(now);
    const at = Number(setting('whatsapp_hora') ?? 8);
    if (hour < at || hour > 22) return null;
    const yesterday = T.addDays(today, -1);
    if (setting('whatsapp_diario') === '1' && !sent('diario', yesterday) && !tooSoon('diario', yesterday, now)) {
      const r = relatorio.daily(yesterday);
      if (!r.missing.length || hour >= Math.max(at, 11)) return { kind: 'diario', ref: yesterday };
    }
    const isMonday = new Date(`${today}T12:00:00Z`).getUTCDay() === 1;
    const monday = T.addDays(today, -7);
    if (isMonday && setting('whatsapp_semanal') === '1' && !sent('semanal', monday) && !tooSoon('semanal', monday, now)) return { kind: 'semanal', ref: monday };
    return null;
  }

  let running = false;
  async function run(job) {
    if (running) return { ok: false, error: 'Já está enviando.' };
    running = true;
    try {
      const text = job.kind === 'semanal' ? relatorio.weeklyText(job.ref) : relatorio.dailyText(job.ref);
      return await send({ kind: job.kind, ref: job.ref, text, to: job.to || 'grupo', user: job.user || null });
    } finally { running = false; }
  }

  let timer = null;
  function start({ everyMs = 5 * 60 * 1000 } = {}) {
    if (timer) return;
    const tick = () => { let job = null; try { job = due(); } catch { job = null; } if (job && !running) run(job).catch(() => {}); };
    timer = setInterval(tick, everyMs);
    if (timer.unref) timer.unref();
  }

  const history = (limit = 30) => db.prepare('SELECT id, kind, ref, target_name, status, error, created_by, created_at FROM wa_sends ORDER BY id DESC LIMIT ?').all(limit);

  return { due, run, send, start, history };
}

module.exports = { createWhatsAppRotina };
