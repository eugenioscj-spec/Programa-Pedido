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

  // Análise do caixa de uma loja num dia, em blocos (para a imagem do WhatsApp):
  // linha do tempo (abriu, fechou, tempo, reabertura, ficou aberto), dinheiro de cada caixa (com o Caixa e cofre: saldo
  // inicial, vendas em dinheiro, sangrias, esperado, contado, diferença, saldo final) e "está tudo batendo?".
  function cashSpec(date, locationId, { live = null, now = null } = {}) {
    const r = cashDay(date, locationId, { live });
    const partial = !!live;
    const hm = (t) => (t ? String(t).slice(0, 5) : '');
    const secs = (t) => { const [h, m, s] = String(t || '0:0:0').split(':').map(Number); return h * 3600 + m * 60 + (s || 0); };
    const dur = (s) => { s = Math.max(0, Math.round(s / 60)); const h = Math.floor(s / 60); const m = s % 60; return h ? `${h}h${String(m).padStart(2, '0')}` : `${m} min`; };
    const signed = (d) => (d === 0 ? 'R$ 0,00' : `${d > 0 ? '+' : '−'} ${money(Math.abs(d))}`);
    const title = `Caixa · ${r.loja.name}`;
    const wd = weekday(date);
    const subtitle = partial ? `Hoje, ${wd} ${dm(date)} · parcial${now ? ` às ${now}` : ''}` : `${wd.charAt(0).toUpperCase()}${wd.slice(1)}, ${dm(date)}/${date.slice(0, 4)}`;
    if (!r.found) {
      const msg = partial ? `Não consegui ler o caixa no CPlug${r.problems ? ` (${r.problems})` : ''}.` : 'O fechamento de caixa deste dia ainda não foi lido do CPlug.';
      return { title, subtitle, blocks: [], result: { tone: 'warn', text: msg }, caption: `${title} · ${subtitle}` };
    }
    const nowSecs = now ? secs(`${now}:00`) : null;
    const ses = [...r.sessions].sort((a, b) => secs(a.opened_at) - secs(b.opened_at)).map((x) => ({ ...x }));
    const tol = r.tolerance;
    const checks = [];
    const add = (tone, text) => checks.push({ tone, text });

    // ---- linha do tempo ----
    const last = {};
    for (const x of ses) {
      const o = x.operator || 'Sem operador';
      const noCash = !x.cash_registered_cents && !x.cash_informed_cents;
      if (x.closed_at) {
        let d = secs(x.closed_at) - secs(x.opened_at); if (d < 0) d += 86400;
        x.time = dur(d);
        x.status = noCash && d < 3600 ? ['venda avulsa (sem dinheiro)', 'muted'] : ['fechado', 'ok'];
      } else if (partial) {
        x.time = nowSecs !== null ? dur(nowSecs - secs(x.opened_at)) : '—';
        x.status = ['aberto agora', 'info'];
      } else { x.time = '—'; x.status = ['ficou aberto', 'bad']; }
      const prev = last[o];
      if (prev && prev.closed_at) {
        const gap = secs(x.opened_at) - secs(prev.closed_at);
        if (gap >= 0 && gap <= 300) {
          const re = `reabriu ${gap < 60 ? `${gap} s` : `${Math.round(gap / 60)} min`} após fechar`;
          x.status = x.status[0] === 'ficou aberto' ? [`${re} e ficou aberto`, 'bad'] : x.status[0] === 'aberto agora' ? [`${re}, aberto agora`, 'warn'] : [re, 'warn'];
          x.reopen = gap;
        }
      }
      last[o] = x;
    }
    const timeline = { type: 'table', title: 'Linha do tempo', columns: [{ label: 'Operador' }, { label: 'Abriu', align: 'center' }, { label: 'Fechou', align: 'center' }, { label: 'Tempo', align: 'center' }, { label: 'Situação' }],
      rows: ses.map((x) => ({ cells: [x.operator || 'Sem operador', hm(x.opened_at), x.closed_at ? hm(x.closed_at) : '—', x.time, x.status[0]], tones: [null, null, null, null, x.status[1]] })) };
    if (!ses.length) timeline.rows.push({ cells: ['Nenhum caixa aberto', '', '', '', ''], tones: [] });
    // dois caixas ao mesmo tempo: só informação
    const overlaps = [];
    for (let i = 0; i < ses.length; i += 1) for (let j = i + 1; j < ses.length; j += 1) {
      const a = ses[i]; const b = ses[j];
      if ((a.operator || '') === (b.operator || '')) continue;
      const aEnd = a.closed_at ? secs(a.closed_at) : 86400;
      if (secs(b.opened_at) < aEnd) overlaps.push([a.operator, b.operator].sort().join(' e '));
    }
    if (overlaps.length) timeline.note = `Dois caixas abertos ao mesmo tempo: ${[...new Set(overlaps)].join('; ')} (normal em dia movimentado).`;

    // ---- dinheiro de cada caixa ----
    const closed = ses.filter((x) => x.closed_at);
    let ctl = null;
    if (!partial) {
      try {
        const rep = require('./cash-control').createCashControl(db).report({ locationId: r.loja.location_id, from: date, to: date });
        ctl = rep.started && rep.started <= date ? rep.days.find((d) => d.date === date) || null : null;
      } catch { ctl = null; }
    }
    let money_ = null; let saldo_ = null;
    const totalDiff = closed.reduce((a, x) => a + (x.cash_diff_cents || 0), 0);
    const opName = (o) => o || 'Sem operador';
    // gaveta de cada operador no dia (reabertura sem reforço = soma ao que já estava na gaveta)
    const { drawerChain } = require('./caixa-gaveta');
    const byOp = {};
    for (const x of ses) (byOp[opName(x.operator)] = byOp[opName(x.operator)] || []).push(x);
    const chains = Object.fromEntries(Object.entries(byOp).map(([o, list]) => [o, drawerChain(list, { tol })]));
    // ontem: o que ficou na gaveta de cada operador no fim do dia (só para comparar com o reforço de hoje)
    let yEnd = {};
    if (r.loja.store_id) {
      const y = T.addDays(date, -1);
      const ys = db.prepare('SELECT operator, opened_at, closed_at, cash_registered_cents, cash_informed_cents FROM cplug_cash_sessions WHERE store_id = ? AND date = ?').all(r.loja.store_id, y);
      const g = {}; for (const x of ys) (g[opName(x.operator)] = g[opName(x.operator)] || []).push(x);
      yEnd = Object.fromEntries(Object.entries(g).map(([o, l]) => [o, drawerChain(l, { tol }).end]).filter(([, e]) => e));
    }
    const ctlCx = (o) => (ctl ? ctl.caixas.find((c) => c.operator && c.operator === o) || null : null);
    // reforço (dinheiro que já estava na gaveta ao abrir) da 1ª sessão de cada operador:
    // controle lançado → saldo inicial + reforço; senão, se só um operador mexeu com dinheiro, sai das vendas em dinheiro do CPlug.
    const cashOps = Object.entries(chains).filter(([, ch]) => ch.sessions.some((x) => x.cash_registered_cents || x.cash_informed_cents));
    const start = {};
    for (const [o, ch] of cashOps) {
      const c = ctlCx(o);
      if (c && (ctl.caixas.some((k) => k.inicial || k.reforcos))) start[o] = { value: c.inicial + c.reforcos, sang: c.sangrias, src: 'controle' };
    }
    // Sem o controle lançado: o CPlug NÃO guarda o reforço digitado na abertura (o PDF só traz o total esperado).
    // Reforço total do dia = dinheiro que entrou pelas sessões (registrado, inclusive caixa aberto) − vendas em dinheiro do CPlug.
    // Por operador: o que ficou na gaveta dele ontem; o operador que sobrar sem valor recebe a diferença.
    const netAll = (ch) => ch.sessions.filter((x) => x.cash_registered_cents != null).reduce((a, x) => a + x.cash_registered_cents - (x.mode === 'com_reforco' ? x.reforco : 0), 0);
    let startTotal = null; let startMismatch = null;
    if (!Object.keys(start).length && cashOps.length && r.sales !== null) {
      startTotal = cashOps.reduce((a, [, ch]) => a + netAll(ch), 0) - r.pay.dinheiro;
      const unknown = [];
      for (const [o] of cashOps) { if (yEnd[o]) start[o] = { value: yEnd[o].cnt, sang: 0, src: 'ontem' }; else unknown.push(o); }
      const knownSum = cashOps.filter(([o]) => start[o]).reduce((a, [o]) => a + start[o].value, 0);
      if (unknown.length === 1) start[unknown[0]] = { value: startTotal - knownSum, sang: 0, src: 'calc' };
      else if (!unknown.length && Math.abs(knownSum - startTotal) > tol) startMismatch = { ontem: knownSum, calc: startTotal };
    }
    const anyCash = cashOps.length > 0;
    if (anyCash) {
      const rows = []; const gavetas = [];
      for (const [o, ch] of cashOps) {
        const st = start[o];
        let first = true; let vendasOp = 0; let vendasOk = true;
        for (const x of ch.sessions) {
          const reg = x.cash_registered_cents; const inf = x.cash_informed_cents;
          const isOpen = !x.closed_at;
          let ref = null; let refTxt = '—'; let refTone = null; let v = null;
          if (x.mode === 'inicio' && first) {
            if (st) { ref = st.value; refTxt = `${money(ref)}${st.src === 'calc' ? ' *' : st.src === 'ontem' ? ' (ontem)' : ''}`; if (ref < 0) refTone = 'bad'; if (st.src === 'ontem' && startMismatch) refTone = 'warn'; }
          } else if (x.mode === 'sem_reforco') { ref = 0; refTxt = x.carried > 0 ? 'não fez (R$ 0,00)' : 'R$ 0,00'; refTone = x.carried > 0 ? 'warn' : null; }
          else if (x.mode === 'com_reforco') { ref = x.reforco; refTxt = `${money(ref)} (gaveta)`; }
          const sang = x.mode === 'inicio' && first && st ? st.sang : 0;
          if (reg != null && ref !== null) v = reg - ref + sang;
          if (v === null) vendasOk = false; else vendasOp += v;
          const d = isOpen ? null : (inf || 0) - (reg || 0);
          const gav = isOpen ? null : x.gaveta_cnt;
          rows.push({ cells: [`${o.replace(/^Operador\s*/i, 'Op. ')} · ${hm(x.opened_at)}${isOpen ? '' : `–${hm(x.closed_at)}`}`, refTxt, v === null ? '—' : v < 0 ? 'não confere' : money(v),
            money(reg), isOpen ? (partial ? 'em aberto' : 'sem fechamento') : money(inf), d === null ? '—' : d === 0 ? 'bateu' : signed(d), gav === null ? '—' : money(gav)],
          tones: [null, refTone, v !== null && v < 0 ? 'bad' : null, null, isOpen ? (partial ? 'muted' : 'bad') : null, d === null ? null : Math.abs(d) <= tol ? 'ok' : 'warn', null] });
          first = false;
        }
        if (ch.end) gavetas.push({ o, end: ch.end, diff: ch.diff, vendas: vendasOk ? vendasOp : null, n: ch.sessions.length });
      }
      const sangCol = Object.values(start).some((x) => x.sang);
      const tot = gavetas.length ? {
        cells: ['Na gaveta no fim do dia', cashOps.every(([o]) => start[o]) ? money(cashOps.reduce((a, [o]) => a + start[o].value, 0)) : startTotal !== null ? `${money(startTotal)} *` : '',
          gavetas.every((g) => g.vendas !== null) ? money(gavetas.reduce((a, g) => a + g.vendas, 0)) : startTotal !== null ? money(r.pay.dinheiro) : '—', money(gavetas.reduce((a, g) => a + g.end.cnt - g.diff, 0)),
          money(gavetas.reduce((a, g) => a + g.end.cnt, 0)), (() => { const d = gavetas.reduce((a, g) => a + g.diff, 0); return d === 0 ? 'bateu' : signed(d); })(), money(gavetas.reduce((a, g) => a + g.end.cnt, 0))],
        tones: [null, null, null, null, null, Math.abs(gavetas.reduce((a, g) => a + g.diff, 0)) <= tol ? 'ok' : 'warn', null] } : null;
      const notes = ['Reforço = dinheiro que já estava na gaveta ao abrir. Soma = reforço + vendas em dinheiro' + (sangCol ? ' − sangrias' : '') + ' (o esperado do CPlug). Informado = o que o operador contou.',
        'Reabriu sem reforço: o operador informa só o novo; na gaveta fica o fechamento anterior + o novo.'];
      if (Object.values(start).some((x) => x.src === 'ontem')) notes.push('(ontem) = o que ficou na gaveta do operador ontem.');
      if (startTotal !== null) notes.push('* Calculado: o CPlug não guarda o reforço digitado; reforço do dia = soma do CPlug − vendas em dinheiro do dia (sem sangria lançada). Lance o saldo inicial em Lojas → Caixa e cofre para ficar exato.');
      money_ = { type: 'table', title: 'Dinheiro na gaveta', columns: [{ label: 'Caixa · horário' }, { label: 'Reforço', align: 'right' }, { label: '+ Vendas dinheiro', align: 'right' }, { label: '= Soma', align: 'right' },
        { label: 'Informado', align: 'right' }, { label: 'Diferença', align: 'right' }, { label: 'Na gaveta', align: 'right' }], rows, total: tot, note: notes.join(' ') };
      // saldo final de cada caixa (= reforço de amanhã) e cofre
      if (ctl) {
        const srows = ctl.caixas.filter((c) => c.contado !== null || c.inicial || c.final).map((c) => ({
          cells: [`${c.name}${c.operator ? ` (${c.operator.replace(/^Operador\s*/i, 'Op. ')})` : ''}`, c.contado === null ? '—' : money(c.contado), c.recolhido ? `− ${money(c.recolhido)}` : 'R$ 0,00', money(c.final)],
          tones: [null, null, null, c.final < 0 ? 'bad' : null] }));
        const cf = ctl.cofre;
        if (cf) {
          const out = cf.reforcos + cf.depositos + cf.pagamentos + cf.retiradas;
          srows.push({ cells: ['Cofre', `${money(cf.inicial)} + ${money(cf.sangrias + cf.recolhido + cf.entradas)}`, out ? `− ${money(out)}` : 'R$ 0,00', money(cf.final)], tones: [null, null, null, cf.final < 0 ? 'bad' : null] });
        }
        if (srows.length) saldo_ = { type: 'table', title: 'Saldo final', columns: [{ label: 'Onde' }, { label: 'Na gaveta / entrou', align: 'right' }, { label: 'Saiu (cofre, depósito)', align: 'right' }, { label: '= Saldo final', align: 'right' }], rows: srows,
          note: 'O saldo final de cada caixa é o reforço de amanhã. No cofre: saldo anterior + sangrias e recolhimentos − reforços, depósitos e pagamentos.' };
      }
      // checagens da gaveta
      for (const [o, ch] of cashOps) for (const x of ch.sessions.filter((k) => k.mode === 'sem_reforco' && k.carried > 0 && k.closed_at)) {
        const orig = ses.find((k) => k.opened_at === x.opened_at && opName(k.operator) === o); if (orig) orig.semReforco = true;
        add('info', `${o} reabriu às ${hm(x.opened_at)} sem fazer o reforço e informou ${money(x.cash_informed_cents)}: na gaveta ficou ${money(x.carried)} + ${money(x.cash_informed_cents || 0)} = ${money(x.gaveta_cnt)}.`);
      }
      for (const [o] of cashOps) {
        const st = start[o]; const y = yEnd[o];
        if (!st || !y || ctl || st.src !== 'calc') continue;
        const d = st.value - y.cnt;
        if (Math.abs(d) <= tol) add('ok', `${o}: reforço de hoje (${money(st.value)}) = o que ficou na gaveta ontem.`);
        else if (d < 0) add('info', `${o}: reforço de hoje ${money(st.value)}, ontem ficaram ${money(y.cnt)} na gaveta: saíram ${money(-d)} (cofre/depósito?).`);
        else add('warn', `${o}: reforço de hoje ${money(st.value)} é maior que o que ficou na gaveta ontem (${money(y.cnt)}): entraram ${money(d)} sem registro.`);
      }
      if (startMismatch) {
        const d = startMismatch.calc - startMismatch.ontem;
        add(d < 0 ? 'info' : 'warn', `Reforço do dia pelo CPlug ${money(startMismatch.calc)} × gaveta de ontem ${money(startMismatch.ontem)}: ${d < 0 ? `saíram ${money(-d)} das gavetas entre ontem e hoje (cofre/depósito?)` : `entraram ${money(d)} sem registro`}.`);
      } else if (startTotal !== null && cashOps.every(([o]) => start[o] && start[o].src === 'ontem')) add('ok', `Reforço do dia (${money(startTotal)}) = o que ficou na gaveta ontem.`);
      else if (startTotal !== null && cashOps.some(([o]) => !start[o])) add('info', `Reforço do dia (todos os caixas): ${money(startTotal)}, calculado pelo CPlug. Para ver por caixa, lance o saldo inicial em Lojas → Caixa e cofre.`);
      for (const [o] of cashOps) if (start[o] && start[o].value < 0) add('warn', `${o}: o reforço calculado deu negativo: falta lançar sangria ou há venda em dinheiro fora deste caixa.`);
    }

    // ---- está tudo batendo? ----
    if (closed.length) {
      const over = closed.filter((x) => Math.abs(x.cash_diff_cents || 0) > tol);
      if (!over.length) add('ok', `Dinheiro contado × esperado: ${totalDiff === 0 ? 'bateu' : `${totalDiff > 0 ? 'sobra' : 'falta'} de ${money(Math.abs(totalDiff))}, dentro da tolerância de ${money(tol)}`}.`);
      for (const x of over) add('warn', `${x.operator} (${hm(x.opened_at)}): ${x.cash_diff_cents > 0 ? 'sobra' : 'falta'} de ${money(Math.abs(x.cash_diff_cents))} no dinheiro.`);
      // cartão e Pix: o que o operador informou × o que o CPlug registrou
      const M = [['debito', 'débito'], ['credito', 'crédito'], ['outros', 'Pix'], ['voucher', 'voucher']];
      const bad = [];
      for (const x of closed) for (const [k, n] of M) {
        const d = ((x.rows.informado || {})[k] || 0) - ((x.rows.registrado || {})[k] || 0);
        if (d) bad.push(`${x.operator}: ${n} ${signed(d)}`);
      }
      if (bad.length) add('warn', `Cartão/Pix informado diferente do registrado: ${bad.join('; ')}.`);
      else add('ok', 'Cartão e Pix: o que os operadores informaram bate com o que o CPlug registrou.');
      // cartão e Pix dos caixas × vendas do dia por forma
      if (!partial && r.sales !== null) {
        const reg = (k) => ses.reduce((a, x) => a + ((x.rows.registrado || {})[k] || 0), 0);
        const pairs = [['débito', reg('debito'), r.pay.debito], ['crédito', reg('credito'), r.pay.credito], ['Pix', reg('outros'), r.pay.pix]];
        const off = pairs.filter(([, a, b]) => a !== b);
        if (off.length) add('warn', `Caixas × vendas do dia não batem em ${off.map(([n, a, b]) => `${n} (caixas ${money(a)}, vendas ${money(b)})`).join('; ')}: pode ter venda fora de um caixa aberto.`);
        else add('ok', `Débito, crédito e Pix dos caixas = vendas do dia (${money(r.pay.debito + r.pay.credito + r.pay.pix)}).`);
      }
    }
    if (ctl && ctl.cash_sales_calc !== undefined && ctl.caixas.some((c) => c.vendas !== null)) {
      if (ctl.cash_sales !== null && ctl.cash_sales_calc === ctl.cash_sales) add('ok', `Vendas em dinheiro pelos caixas (${money(ctl.cash_sales_calc)}) = vendas em dinheiro do CPlug.`);
      else if (ctl.cash_sales !== null) add('warn', `Vendas em dinheiro pelos caixas ${money(ctl.cash_sales_calc)} × CPlug ${money(ctl.cash_sales)}: confira o saldo inicial, os reforços e as sangrias lançados.`);
      const sang = ctl.caixas.reduce((a, c) => a + c.sangrias + c.recolhido, 0);
      add('info', sang ? `Sangrias e recolhimentos ao cofre no dia: ${money(sang)}.` : 'Nenhuma sangria lançada no dia.');
      for (const a of ctl.alerts.filter((t) => /não está ligado|negativo|cofre/i.test(t))) add('warn', a);
    } else if (!partial && closed.length) add('info', startTotal !== null ? 'Sangrias não lançadas em Lojas → Caixa e cofre: o reforço calculado supõe que não houve sangria no dia.' : 'Saldo inicial e sangrias não lançados em Lojas → Caixa e cofre: não dá para separar troco, vendas em dinheiro e sangrias.');
    for (const x of ses.filter((s) => !s.closed_at && !partial)) add('bad', `${x.operator} abriu às ${hm(x.opened_at)} e não fechou o caixa.`);
    for (const x of ses.filter((s) => s.reopen !== undefined)) add('warn', `${x.operator} fechou e reabriu o caixa ${x.reopen < 60 ? `${x.reopen} s` : `${Math.round(x.reopen / 60)} min`} depois (${hm(x.opened_at)}): recontagem ou erro no fechamento?`);
    const canc = ses.reduce((a, x) => a + ((x.rows.cancelado || {}).total || 0), 0);
    if (canc) add('info', `Cancelamentos no dia: ${money(canc)}.`);
    if (r.problems) add('warn', `Problema na leitura do relatório do CPlug: ${r.problems}`);

    // ---- topo e resultado ----
    const counted = closed.reduce((a, x) => a + (x.cash_informed_cents || 0), 0);
    const info = [];
    if (r.sales !== null) { info.push([partial ? 'Vendas até agora' : 'Vendas do dia', money(r.sales)]); info.push(['Vendas em dinheiro', money(r.pay.dinheiro)]); }
    if (closed.length) { info.push(['Dinheiro contado', money(counted)]); info.push(['Diferença', totalDiff === 0 ? 'bateu' : signed(totalDiff), Math.abs(totalDiff) <= tol ? 'ok' : 'warn']); }
    const warns = checks.filter((c) => c.tone === 'warn' || c.tone === 'bad').length;
    let result;
    if (partial && !closed.length) result = { tone: null, text: ses.length ? 'Caixa ainda aberto: a conferência completa sai depois do fechamento.' : 'Nenhum caixa aberto ainda.' };
    else result = warns ? { tone: 'warn', text: `${warns} ponto(s) de atenção, veja acima.` } : { tone: 'ok', text: 'Tudo batendo.' };
    const order = { bad: 0, warn: 1, ok: 2, info: 3 };
    checks.sort((a, b) => order[a.tone] - order[b.tone]); // problemas primeiro (sort estável mantém a ordem dentro de cada tom)
    for (const x of ses) if (x.semReforco && x.status && !/sem reforço/.test(x.status[0])) x.status = [`${x.status[0] === 'fechado' ? 'reabriu' : x.status[0]} · sem reforço`, 'warn'];
    timeline.rows = ses.map((x) => ({ cells: [x.operator || 'Sem operador', hm(x.opened_at), x.closed_at ? hm(x.closed_at) : '—', x.time, x.status[0]], tones: [null, null, null, null, x.status[1]] }));
    if (!ses.length) timeline.rows.push({ cells: ['Nenhum caixa aberto', '', '', '', ''], tones: [] });
    const blocks = [timeline]; if (money_) blocks.push(money_); if (saldo_) blocks.push(saldo_); if (checks.length) blocks.push({ type: 'checks', title: 'Está tudo batendo?', items: checks });
    const caption = `${title} · ${subtitle}${result.tone === 'warn' ? ` · ⚠️ ${warns} ponto(s) de atenção` : result.tone === 'ok' ? ' · ✅ tudo batendo' : ''}`;
    return { title, subtitle, info, blocks, result, notes: [`Tolerância de diferença no dinheiro: ${money(tol)}.`], caption };
  }
  function cashImage(date, locationId, opts = {}) {
    const spec = cashSpec(date, locationId, opts);
    return { png: require('./relatorio-imagem').renderReport(spec), caption: spec.caption || spec.title, spec };
  }

  return { daily, dailyText, weekly, weeklyText, cashDay, cashText, cashSpec, cashImage };
}

module.exports = { createRelatorioSocios, money };
