'use strict';

// Relatório dos sócios no WhatsApp (pedido do dono, 17/12/2026).
// Diário (do dia anterior): vendas de cada loja (CPlug) e total, comparação com o mesmo dia da semana anterior,
// formas de pagamento, mês até o dia × mesmo período do mês anterior, distribuição B2B, caixa e conferência.
// Semanal (segunda-feira, semana anterior de segunda a domingo): total por loja × semana anterior e melhor dia.
// Só LÊ o que já está no sistema; não lança nada.

const T = require('./time');
const { bucket } = require('./conciliacao');

const WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const METHODS = [['credito', 'Crédito'], ['debito', 'Débito'], ['pix', 'Pix'], ['dinheiro', 'Dinheiro'], ['outros', 'Outros']];

const money = (c) => (Number(c || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\s/g, ' ');
const dm = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
const weekday = (d) => WEEKDAYS[new Date(`${d}T12:00:00Z`).getUTCDay()];
function pct(cur, prev) {
  if (!prev) return null;
  const p = Math.round(((cur - prev) / prev) * 100);
  return `${p > 0 ? '+' : ''}${p}%`;
}
function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

function createRelatorioSocios(db, { analytics = null, conciliacao = null } = {}) {
  const stores = () => db.prepare(`SELECT l.id AS location_id, l.name, s.id AS store_id, s.external_id
    FROM locations l LEFT JOIN int_stores s ON s.location_id = l.id AND s.source = 'cplug'
    WHERE l.kind = 'loja' AND l.active = 1 ORDER BY l.name`).all();
  const dayTotal = (storeId, d) => {
    const r = storeId ? db.prepare('SELECT COALESCE(products_cents, payments_cents, 0) v FROM cplug_daily_totals WHERE store_id = ? AND date = ?').get(storeId, d) : null;
    return r ? r.v : null; // null = o CPlug ainda não trouxe o dia
  };
  const sum = (storeId, from, to) => (storeId ? db.prepare(`SELECT COALESCE(SUM(COALESCE(products_cents, payments_cents, 0)), 0) v, COUNT(*) n
    FROM cplug_daily_totals WHERE store_id = ? AND date BETWEEN ? AND ?`).get(storeId, from, to) : { v: 0, n: 0 });
  const tolerance = () => Number(db.prepare("SELECT value FROM settings WHERE key = 'caixa_tolerancia_cents'").get()?.value ?? 100);

  function payments(storeId, d) {
    const out = Object.fromEntries(METHODS.map(([k]) => [k, 0]));
    if (!storeId) return out;
    for (const p of db.prepare('SELECT method, value_cents FROM cplug_daily_payments WHERE store_id = ? AND date = ?').all(storeId, d)) out[bucket(p.method)] += p.value_cents;
    return out;
  }

  function cash(storeId, d) {
    if (!storeId) return null;
    const day = db.prepare('SELECT openings, problems FROM cplug_cash_days WHERE store_id = ? AND date = ?').get(storeId, d);
    if (!day) return null;
    const ses = db.prepare('SELECT operator, closed_at, cash_diff_cents FROM cplug_cash_sessions WHERE store_id = ? AND date = ? ORDER BY seq').all(storeId, d);
    const tol = tolerance();
    return {
      diff: ses.reduce((a, s) => a + (s.cash_diff_cents || 0), 0),
      open: ses.filter((s) => !s.closed_at).map((s) => s.operator),
      over: ses.filter((s) => s.cash_diff_cents !== null && Math.abs(s.cash_diff_cents) > tol).map((s) => ({ operator: s.operator, diff: s.cash_diff_cents })),
      problems: day.problems ? 1 : 0,
    };
  }

  function daily(date) {
    if (!T.isDate(String(date || ''))) throw new Error('Data inválida.');
    const weekAgo = T.addDays(date, -7);
    const ym = date.slice(0, 7);
    const monthStart = `${ym}-01`;
    const prevYm = addMonths(ym, -1);
    const [prevStart, prevMonthEnd] = T.monthBounds(prevYm);
    const prevEnd = `${prevYm}-${String(Math.min(Number(date.slice(8, 10)), Number(prevMonthEnd.slice(8)))).padStart(2, '0')}`;

    let conf = {};
    if (conciliacao) {
      try { for (const s of conciliacao.report({ from: date, to: date })) conf[s.location_id] = s.summary; } catch { conf = {}; }
    }
    const lojas = stores().map((s) => ({
      ...s, total: dayTotal(s.store_id, date), week_ago: dayTotal(s.store_id, weekAgo), pay: payments(s.store_id, date),
      mtd: sum(s.store_id, monthStart, date).v, prev_mtd: sum(s.store_id, prevStart, prevEnd).v, caixa: cash(s.store_id, date),
      conf: conf[s.location_id] || null,
    }));
    const tot = (k) => lojas.reduce((a, l) => a + (l[k] || 0), 0);
    let b2b = null;
    if (analytics) { try { const m = analytics.metrics(date, date); b2b = { revenue: m.revenue, orders: m.orders }; } catch { b2b = null; } }
    return {
      date, week_ago: weekAgo, lojas, b2b,
      total: tot('total'), total_week_ago: tot('week_ago'), mtd: tot('mtd'), prev_mtd: tot('prev_mtd'),
      period: { from: monthStart, to: date, prev_from: prevStart, prev_to: prevEnd },
      missing: lojas.filter((l) => l.store_id && l.total === null).map((l) => l.name),
    };
  }

  function dailyText(date) {
    const r = daily(date);
    const L = [];
    L.push(`*Oggi Sorvetes – vendas de ${weekday(date)}, ${dm(date)}*`);
    L.push('');
    const vs = pct(r.total, r.total_week_ago);
    L.push(`*Total das lojas: ${money(r.total)}*`);
    if (r.total_week_ago) L.push(`${vs.startsWith('-') ? '📉' : '📈'} ${vs} sobre ${weekday(r.week_ago)} passada (${money(r.total_week_ago)})`);
    for (const l of r.lojas) {
      L.push('');
      if (!l.store_id) { L.push(`*${l.name}:* sem ligação com o CPlug`); continue; }
      if (l.total === null) { L.push(`*${l.name}:* o CPlug ainda não trouxe as vendas do dia`); continue; }
      const v = pct(l.total, l.week_ago);
      L.push(`*${l.name}:* ${money(l.total)}${v ? ` (${v} sobre ${weekday(r.week_ago)} passada)` : ''}`);
      const parts = METHODS.filter(([k]) => l.pay[k]).map(([k, n]) => `${n} ${money(l.pay[k])}`);
      if (parts.length) L.push(parts.join(' · '));
    }
    L.push('');
    const mv = pct(r.mtd, r.prev_mtd);
    L.push(`*Mês até agora (${dm(r.period.from)} a ${dm(r.period.to)}):* ${money(r.mtd)}`);
    if (r.prev_mtd) L.push(`Mesmo período de ${MONTHS[Number(r.period.prev_from.slice(5, 7)) - 1]}: ${money(r.prev_mtd)} (${mv})`);
    if (r.b2b && r.b2b.revenue) L.push(`*Distribuição (câmara):* ${money(r.b2b.revenue)} em ${r.b2b.orders} pedido(s) entregue(s)`);

    // caixa e conferência: uma linha por loja, só o essencial
    const cx = r.lojas.filter((l) => l.caixa).map((l) => {
      const c = l.caixa; const issues = [];
      for (const o of c.over) issues.push(`${o.diff > 0 ? 'sobra' : 'falta'} ${money(Math.abs(o.diff))} (${o.operator})`);
      if (c.open.length) issues.push(`caixa sem fechamento (${c.open.join(', ')})`);
      if (c.problems) issues.push('problema na leitura');
      return `${l.name} ${issues.length ? `⚠️ ${issues.join('; ')}` : '✅ bateu'}`;
    });
    if (cx.length) { L.push(''); L.push(`*Caixa:* ${cx.join(' · ')}`); }
    const cf = r.lojas.filter((l) => l.conf && l.conf.checks);
    if (cf.length) {
      const bad = cf.filter((l) => l.conf.diff);
      L.push(`*Conferência (cartão, Pix e depósitos):* ${bad.length ? `⚠️ ${bad.map((l) => `${l.name}: ${l.conf.diff} diferença(s)`).join(' · ')}` : '✅ tudo confere'}`);
    }
    return L.join('\n');
  }

  // Semana de segunda a domingo; monday = a segunda-feira que começa a semana.
  function weekly(monday) {
    if (!T.isDate(String(monday || ''))) throw new Error('Data inválida.');
    const sunday = T.addDays(monday, 6);
    const prevMon = T.addDays(monday, -7); const prevSun = T.addDays(monday, -1);
    const lojas = stores().map((s) => {
      const days = Array.from({ length: 7 }, (_, i) => T.addDays(monday, i)).map((d) => ({ date: d, total: dayTotal(s.store_id, d) }));
      const best = days.filter((d) => d.total).sort((a, b) => b.total - a.total)[0] || null;
      return { ...s, total: sum(s.store_id, monday, sunday).v, prev: sum(s.store_id, prevMon, prevSun).v, best, days_with_data: days.filter((d) => d.total !== null).length };
    });
    return { from: monday, to: sunday, prev_from: prevMon, prev_to: prevSun, lojas, total: lojas.reduce((a, l) => a + l.total, 0), prev: lojas.reduce((a, l) => a + l.prev, 0) };
  }

  function weeklyText(monday) {
    const r = weekly(monday);
    const L = [`*Oggi Sorvetes – resumo da semana ${dm(r.from)} a ${dm(r.to)}*`, ''];
    const v = pct(r.total, r.prev);
    L.push(`*Total das lojas: ${money(r.total)}*`);
    if (r.prev) L.push(`${v.startsWith('-') ? '📉' : '📈'} ${v} sobre a semana anterior (${money(r.prev)})`);
    for (const l of r.lojas) {
      if (!l.store_id) continue;
      const lv = pct(l.total, l.prev);
      L.push('');
      L.push(`*${l.name}:* ${money(l.total)}${lv ? ` (${lv})` : ''}`);
      if (l.best) L.push(`Melhor dia: ${weekday(l.best.date)} ${dm(l.best.date)}, ${money(l.best.total)}`);
      if (l.days_with_data < 7) L.push(`(${7 - l.days_with_data} dia(s) sem dados do CPlug)`);
    }
    return L.join('\n');
  }

  // Relatório curto do CAIXA de uma loja num dia (fechamento do CPlug, por operador).
  // live = resultado de sync.peekCash (prévia de hoje, não guardado); sem live, lê o que está no banco.
  function cashDay(date, locationId, { live = null } = {}) {
    if (!T.isDate(String(date || ''))) throw new Error('Data inválida.');
    const loja = stores().find((l) => l.location_id === Number(locationId));
    if (!loja) throw new Error('Loja não encontrada.');
    if (!loja.store_id) throw new Error(`${loja.name}: sem ligação com o CPlug.`);
    if (live) {
      const e = (live.stores || []).find((x) => String(x.id ?? x.name) === String(loja.external_id));
      const ses = e && e.cash ? e.cash.sessions.map((x) => {
        const r = x.rows || {};
        const g = (k, c) => (r[k] && r[k][c] != null ? r[k][c] : null);
        const cashDiff = g('diferenca', 'dinheiro');
        return { operator: x.operator, opened_at: x.opened_at, closed_at: x.closed_at, cash_informed_cents: g('informado', 'dinheiro'),
          cash_registered_cents: g('registrado', 'dinheiro'), cash_diff_cents: cashDiff, other_diff: Math.round((g('diferenca', 'total') || 0) - (cashDiff || 0)), rows: r };
      }) : [];
      const problems = e ? [...(e.errors || []), ...((e.cash && e.cash.problems) || [])].join(' | ') || null : 'loja não encontrada no CPlug';
      return { loja, date, found: !!(e && e.cash), live: true, problems, sessions: ses, sales: dayTotal(loja.store_id, date), pay: payments(loja.store_id, date), tolerance: tolerance() };
    }
    const day = db.prepare('SELECT openings, problems FROM cplug_cash_days WHERE store_id = ? AND date = ?').get(loja.store_id, date) || null;
    const sessions = day ? db.prepare('SELECT * FROM cplug_cash_sessions WHERE store_id = ? AND date = ? ORDER BY opened_at, seq').all(loja.store_id, date).map((x) => {
      let rows = {}; try { rows = JSON.parse(x.rows_json || '{}'); } catch { rows = {}; }
      const other = Math.round((x.total_diff_cents || 0) - (x.cash_diff_cents || 0));
      return { ...x, other_diff: other, rows };
    }) : [];
    return { loja, date, found: !!day, problems: day ? day.problems : null, sessions, sales: dayTotal(loja.store_id, date), pay: payments(loja.store_id, date), tolerance: tolerance() };
  }

  function cashText(date, locationId, { live = null, now = null } = {}) {
    const r = cashDay(date, locationId, { live });
    const hm = (t) => (t ? String(t).slice(0, 5) : '');
    const partial = !!live;
    const L = [partial ? `*Caixa · ${r.loja.name} · hoje ${dm(date)} (parcial${now ? `, ${now}` : ''})*` : `*Caixa · ${r.loja.name} · ${weekday(date)} ${dm(date)}*`, ''];
    if (!r.found) { L.push(partial ? `Não consegui ler o caixa no CPlug${r.problems ? ` (${r.problems})` : ''}.` : 'O fechamento de caixa deste dia ainda não foi lido do CPlug.'); return L.join('\n'); }
    if (r.sales !== null) L.push(`Vendas ${partial ? 'até agora' : 'do dia'}: ${money(r.sales)} · em dinheiro: ${money(r.pay.dinheiro)}`);
    if (partial && !r.sessions.length) L.push('Nenhum caixa aberto ainda.');
    let total = 0; const alerts = [];
    for (const x of r.sessions) {
      L.push('');
      const op = x.operator || 'Sem operador';
      if (!x.closed_at && partial) {
        L.push(`*${op}* · aberto desde ${hm(x.opened_at)} · dinheiro no caixa (CPlug): ${money(x.cash_registered_cents)}`);
        continue;
      }
      if (!x.closed_at) {
        L.push(`*${op}* · abriu ${hm(x.opened_at)} · ⚠️ sem fechamento`);
        alerts.push(`${op} não fechou o caixa`);
        continue;
      }
      const diff = x.cash_diff_cents || 0; total += diff;
      if (!x.cash_registered_cents && !x.cash_informed_cents && !x.other_diff) {
        L.push(`*${op}* · ${hm(x.opened_at)} às ${hm(x.closed_at)} · sem dinheiro ✅`); // caixa aberto só para uma venda avulsa
        continue;
      }
      L.push(`*${op}* · ${hm(x.opened_at)} às ${hm(x.closed_at)}`);
      const ok = Math.abs(diff) <= r.tolerance;
      L.push(`Dinheiro: esperado ${money(x.cash_registered_cents)} · contado ${money(x.cash_informed_cents)}`);
      L.push(diff === 0 ? '✅ bateu' : `${ok ? '✅' : '⚠️'} ${diff > 0 ? 'sobra' : 'falta'} ${money(Math.abs(diff))}${ok ? ' (dentro da tolerância)' : ''}`);
      if (!ok) alerts.push(`${op}: ${diff > 0 ? 'sobra' : 'falta'} ${money(Math.abs(diff))}`);
      if (x.other_diff) { L.push(`⚠️ Cartão/Pix com diferença de ${money(Math.abs(x.other_diff))}`); alerts.push(`${op}: diferença em cartão/Pix`); }
    }
    if (r.problems) alerts.push('problema na leitura do relatório');
    L.push('');
    if (partial && !r.sessions.some((x) => x.closed_at)) { L.push('*Resultado:* caixa(s) ainda aberto(s); a conferência sai depois do fechamento.'); return L.join('\n'); }
    const res = total === 0 ? 'bateu' : `${total > 0 ? 'sobra' : 'falta'} ${money(Math.abs(total))}`;
    L.push(`*Resultado:* ${alerts.length ? '⚠️' : '✅'} ${res}${alerts.length ? ` · atenção: ${alerts.join('; ')}` : ''}`);
    return L.join('\n');
  }

  // Mesmo relatório do caixa em forma de TABELA (para a imagem do WhatsApp).
  function cashSpec(date, locationId, { live = null, now = null } = {}) {
    const r = cashDay(date, locationId, { live });
    const hm = (t) => (t ? String(t).slice(0, 5) : '');
    const partial = !!live;
    const title = `Caixa · ${r.loja.name}`;
    const wd = weekday(date);
    const subtitle = partial ? `Hoje, ${wd} ${dm(date)} · parcial${now ? ` às ${now}` : ''}` : `${wd.charAt(0).toUpperCase()}${wd.slice(1)}, ${dm(date)}/${date.slice(0, 4)}`;
    const columns = [{ label: 'Operador' }, { label: 'Horário', align: 'center' }, { label: 'Esperado', align: 'right' }, { label: 'Contado', align: 'right' }, { label: 'Diferença', align: 'right' }];
    if (!r.found) {
      return { title, subtitle, columns, rows: [], result: { tone: 'warn', text: partial ? `Não consegui ler o caixa no CPlug${r.problems ? ` (${r.problems})` : ''}.` : 'O fechamento de caixa deste dia ainda não foi lido do CPlug.' } };
    }
    const info = [];
    if (r.sales !== null) { info.push([partial ? 'Vendas até agora' : 'Vendas do dia', money(r.sales)]); info.push(['Em dinheiro', money(r.pay.dinheiro)]); }
    const rows = []; const alerts = []; let exp = 0; let cnt = 0; let total = 0; let closed = 0;
    const signed = (d) => (d === 0 ? 'R$ 0,00' : `${d > 0 ? '+' : '−'} ${money(Math.abs(d))}`);
    for (const x of r.sessions) {
      const op = x.operator || 'Sem operador';
      if (!x.closed_at) {
        if (partial) rows.push({ cells: [op, `${hm(x.opened_at)} – aberto`, money(x.cash_registered_cents), '—', 'em aberto'], tones: [null, null, null, 'muted', 'muted'] });
        else { rows.push({ cells: [op, `${hm(x.opened_at)} – ?`, '—', '—', 'sem fechamento'], tones: [null, null, null, null, 'bad'] }); alerts.push(`${op} não fechou o caixa`); }
        continue;
      }
      closed += 1;
      const diff = x.cash_diff_cents || 0;
      exp += x.cash_registered_cents || 0; cnt += x.cash_informed_cents || 0; total += diff;
      const ok = Math.abs(diff) <= r.tolerance;
      rows.push({ cells: [op, `${hm(x.opened_at)} – ${hm(x.closed_at)}`, money(x.cash_registered_cents), money(x.cash_informed_cents), diff === 0 ? 'bateu' : signed(diff)],
        tones: [null, null, null, null, diff === 0 ? 'ok' : ok ? 'ok' : 'warn'] });
      if (!ok) alerts.push(`${op}: ${diff > 0 ? 'sobra' : 'falta'} de ${money(Math.abs(diff))}`);
      if (x.other_diff) alerts.push(`${op}: diferença de ${money(Math.abs(x.other_diff))} em cartão/Pix`);
    }
    if (r.problems) alerts.push('problema na leitura do relatório do CPlug');
    const totalRow = closed > 1 ? { cells: ['Total', '', money(exp), money(cnt), total === 0 ? 'bateu' : signed(total)], tones: [null, null, null, null, Math.abs(total) <= r.tolerance ? 'ok' : 'warn'] } : null;
    let result;
    if (partial && !closed) result = { tone: null, text: r.sessions.length ? 'Caixa ainda aberto: a conferência sai depois do fechamento.' : 'Nenhum caixa aberto ainda.' };
    else {
      const res = total === 0 ? 'o dinheiro bateu' : `${total > 0 ? 'sobra' : 'falta'} de ${money(Math.abs(total))}`;
      result = alerts.length ? { tone: 'warn', text: `Atenção: ${alerts.join(' · ')}` } : { tone: 'ok', text: `Tudo certo: ${res}${total && Math.abs(total) <= r.tolerance ? ' (dentro da tolerância)' : ''}.` };
    }
    const notes = [`Esperado = dinheiro que o CPlug calcula no caixa (troco inicial + vendas em dinheiro − sangrias). Tolerância: ${money(r.tolerance)}.`];
    const caption = `${title} · ${subtitle}${result.tone === 'warn' ? ' · ⚠️ atenção' : result.tone === 'ok' ? ' · ✅ ok' : ''}`;
    return { title, subtitle, info, columns, rows, total: totalRow, result, notes, caption };
  }
  function cashImage(date, locationId, opts = {}) {
    const spec = cashSpec(date, locationId, opts);
    return { png: require('./relatorio-imagem').renderTable(spec), caption: spec.caption || spec.title, spec };
  }

  return { daily, dailyText, weekly, weeklyText, cashDay, cashText, cashSpec, cashImage };
}

module.exports = { createRelatorioSocios, money };
