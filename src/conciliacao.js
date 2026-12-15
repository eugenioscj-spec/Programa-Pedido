'use strict';

// Conferência diária por loja: CPlug (o que o caixa registrou) × maquininhas (Rede e Getnet) × Itaú (o que caiu).
// Getnet (12/2026): vendas pelo Extrato Eletrônico (src/getnet.js); o cartão do CPlug é comparado com Rede + Getnet.
// Regra combinada com o dono (18/11/2026): valor EXATO (diferença zero). Só compara: não lança nada.
//   Cartão:   crédito CPlug = crédito Rede (bruto aprovado); débito CPlug = débito Rede.
//   Pix:      Pix CPlug = "PIX QR CODE RECEBIDO" no Itaú da loja, no mesmo dia.
//   Depósito: no dia útil seguinte cai no Itaú o líquido do débito e do crédito ANTECIPADO
//             (linhas "RECEBIMENTO REDE <BANDEIRA> DB|AT<PV>"); crédito sem antecipação (CD) cai em ~30 dias.
// Dia útil = segunda a sexta (feriados ainda não contam).
// Caixa (15/12/2026): relatório "Movimento de Caixa" do CPlug (cplug_cash_*): diferença do dinheiro por abertura de caixa
// (tolerância R$ 1,00, setting caixa_tolerancia_cents), caixa não fechado e diferença em cartão/Pix. Só compara.

const T = require('./time');
const { nextBusinessDay } = require('./receivables');
const { parseAccount } = require('./itau');
const { createGetnet } = require('./getnet');

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
function bucket(method) {
  const m = fold(method);
  if (/credito/.test(m)) return 'credito';
  if (/debito/.test(m)) return 'debito';
  if (/pix/.test(m)) return 'pix';
  if (/dinheiro|especie/.test(m)) return 'dinheiro';
  return 'outros';
}
const digits = (x) => String(x || '').replace(/\D/g, '').replace(/^0+/, '');
const REDE_LINE = /RECEBIMENTO REDE\s+(\S+)\s+(DB|AT|CD)0*(\d{6,})/i;
const PIX_LINE = /PIX QR CODE RECEBIDO/i;

function createConciliacao(db) {
  const getnet = createGetnet(db);
  function stores() {
    const locs = db.prepare("SELECT * FROM locations WHERE kind = 'loja' AND active = 1 ORDER BY name").all();
    let contas = {};
    try { contas = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'conc_itau_contas'").get()?.value || '{}'); } catch { contas = {}; }
    const banks = db.prepare("SELECT id, name, account_number FROM bank_accounts WHERE bank_code = '341' AND kind = 'corrente'").all();
    return locs.map((l) => {
      const cplug = db.prepare("SELECT id FROM int_stores WHERE source = 'cplug' AND location_id = ?").get(l.id);
      const pvs = db.prepare("SELECT external_id FROM int_stores WHERE source = 'rede' AND location_id = ?").all(l.id).map((r) => r.external_id);
      const ecs = db.prepare("SELECT external_id FROM int_stores WHERE source = 'getnet' AND location_id = ?").all(l.id).map((r) => r.external_id);
      // conta do Itaú: a da ficha da loja (Lojas → cadastro); se não tiver, a configuração antiga
      const acc = l.itau_account ? parseAccount(l.itau_account) : null;
      const want = acc ? digits(`${acc.number}${acc.digit}`) : digits(contas[l.name]);
      const bankAcc = want ? banks.find((b) => digits(b.account_number).endsWith(want)) : null;
      return { location_id: l.id, name: l.name, cplug_store_id: cplug ? cplug.id : null, pvs, ecs, bank_account: bankAcc || null, bank_account_hint: acc ? acc.label : (contas[l.name] || null) };
    });
  }

  // Diferença de caixa aceita sem alerta (decisão do dono, 15/12/2026: R$ 1,00).
  const tolerance = () => {
    const v = Number(db.prepare("SELECT value FROM settings WHERE key = 'caixa_tolerancia_cents'").get()?.value);
    return Number.isFinite(v) && v >= 0 ? v : 100;
  };

  // Itaú: o extrato cobre o dia? (algum OFX/busca com período que inclui a data)
  const covered = (accId, date) => !!db.prepare('SELECT 1 FROM bank_imports WHERE bank_account_id = ? AND period_start <= ? AND period_end >= ?').get(accId, date, date);

  function day(store, date) {
    const out = { date };
    // CPlug
    if (store.cplug_store_id && db.prepare('SELECT 1 FROM cplug_daily_totals WHERE store_id = ? AND date = ?').get(store.cplug_store_id, date)) {
      const c = { credito: 0, debito: 0, pix: 0, dinheiro: 0, outros: 0 };
      for (const p of db.prepare('SELECT method, value_cents FROM cplug_daily_payments WHERE store_id = ? AND date = ?').all(store.cplug_store_id, date)) c[bucket(p.method)] += p.value_cents;
      out.cplug = c;
    }
    // Rede
    if (store.pvs.length) {
      const ph = store.pvs.map(() => '?').join(',');
      const fetched = db.prepare(`SELECT COUNT(*) n FROM rede_days WHERE date = ? AND pv IN (${ph})`).get(date, ...store.pvs).n;
      if (fetched) {
        const rows = db.prepare(`SELECT * FROM rede_sales WHERE date = ? AND pv IN (${ph})`).all(date, ...store.pvs);
        const r = { credito: 0, debito: 0, outros: 0, fee: 0, other: 0, net: 0, count: 0, cancelled_count: 0, cancelled: 0, deposit_d1: 0, credit_later: 0 };
        for (const s of rows) {
          if (s.cancelled) { r.cancelled_count += 1; r.cancelled += s.gross_cents; continue; }
          r.count += 1;
          if (s.modality === 'CREDIT') r.credito += s.gross_cents; else if (s.modality === 'DEBIT') r.debito += s.gross_cents; else r.outros += s.gross_cents;
          r.fee += s.fee_cents; r.other += s.other_cents; r.net += s.net_cents;
          // cai no dia útil seguinte: débito e crédito antecipado (com desconto além da taxa)
          if (s.modality === 'DEBIT' || (s.modality === 'CREDIT' && s.other_cents > 0)) r.deposit_d1 += s.net_cents; else if (s.modality === 'CREDIT') r.credit_later += s.net_cents;
        }
        out.rede = r;
      }
    }
    // Getnet (Extrato Eletrônico)
    if (store.ecs && store.ecs.length && getnet.covers(store.ecs, date)) out.getnet = getnet.daySales(store.ecs, date);
    // Maquininhas somadas (Rede + Getnet): o que o CPlug registrou em cartão tem de bater com a soma
    if (out.rede || out.getnet) {
      out.cards = { credito: (out.rede ? out.rede.credito : 0) + (out.getnet ? out.getnet.credito : 0),
        debito: (out.rede ? out.rede.debito : 0) + (out.getnet ? out.getnet.debito : 0),
        fees: (out.rede ? out.rede.fee + out.rede.other : 0) + (out.getnet ? out.getnet.mdr : 0),
        cancelled_count: (out.rede ? out.rede.cancelled_count : 0) + (out.getnet ? out.getnet.cancelled_count : 0) };
    }
    // Itaú (Pix do dia)
    if (store.bank_account && covered(store.bank_account.id, date)) {
      const txs = db.prepare('SELECT description, amount_cents FROM bank_transactions WHERE bank_account_id = ? AND posted_date = ?').all(store.bank_account.id, date);
      out.itau = { pix: txs.filter((t) => PIX_LINE.test(t.description) && t.amount_cents > 0).reduce((a, t) => a + t.amount_cents, 0) };
    }
    // Caixas do CPlug (Movimento de Caixa): diferença do dinheiro acima da tolerância, caixa não fechado,
    // diferença em cartão/Pix/voucher e problema na leitura do PDF. Dois caixas ao mesmo tempo é normal (cada loja tem 2).
    const cashDay = store.cplug_store_id ? db.prepare('SELECT * FROM cplug_cash_days WHERE store_id = ? AND date = ?').get(store.cplug_store_id, date) : null;
    if (cashDay) {
      const tol = tolerance();
      const sessions = db.prepare('SELECT * FROM cplug_cash_sessions WHERE store_id = ? AND date = ? ORDER BY opened_at, seq').all(store.cplug_store_id, date)
        .map((x) => ({ seq: x.seq, operator: x.operator, opened_at: x.opened_at, closed_at: x.closed_at, informed: x.cash_informed_cents,
          registered: x.cash_registered_cents, diff: x.cash_diff_cents, rows: JSON.parse(x.rows_json) }));
      const alerts = [];
      for (const x of sessions) {
        const who = `${x.operator || 'Caixa'} (${(x.opened_at || '').slice(0, 5)})`;
        if (!x.closed_at) alerts.push({ type: 'aberto', operator: x.operator, text: `${who}: caixa aberto e não fechado.` });
        if (x.diff !== null && Math.abs(x.diff) > tol) alerts.push({ type: 'dinheiro', operator: x.operator, diff: x.diff, text: `${who}: ${x.diff > 0 ? 'sobra' : 'falta'} de dinheiro de ${(Math.abs(x.diff) / 100).toFixed(2).replace('.', ',')}.` });
        const d = x.rows.diferenca || {};
        for (const c of ['debito', 'credito', 'voucher', 'outros']) if (d[c]) alerts.push({ type: 'outras', operator: x.operator, diff: d[c], text: `${who}: diferença em ${c === 'outros' ? 'Pix/outros' : c} de ${(d[c] / 100).toFixed(2).replace('.', ',')}.` });
      }
      if (cashDay.problems) alerts.push({ type: 'leitura', text: `Leitura do relatório de caixa: ${cashDay.problems}` });
      out.caixa = { sessions, alerts, tolerance: tol, cash_diff: sessions.reduce((a, x) => a + (x.diff || 0), 0) };
    }
    // Comparações (valor exato)
    const cmp = (a, b) => (a === undefined || b === undefined ? null : { a, b, diff: a - b, ok: a === b });
    out.check = {
      credito: out.cplug && out.cards ? cmp(out.cplug.credito, out.cards.credito) : null,
      debito: out.cplug && out.cards ? cmp(out.cplug.debito, out.cards.debito) : null,
      pix: out.cplug && out.itau ? cmp(out.cplug.pix, out.itau.pix) : null,
      caixa: out.caixa ? { diff: out.caixa.cash_diff, ok: out.caixa.alerts.length === 0, alerts: out.caixa.alerts.length } : null,
    };
    out.deposit_date = out.rede ? nextBusinessDay(date) : null;
    return out;
  }

  // Depósitos da Rede no Itaú, por dia de depósito: previsto (vendas que caem naquele dia) × recebido.
  function deposits(store, from, to, days) {
    if (!store.bank_account || !store.pvs.length) return [];
    const byDate = new Map();
    for (const d of days) {
      if (!d.rede || !d.deposit_date) continue;
      const x = byDate.get(d.deposit_date) || { date: d.deposit_date, expected: 0, sale_days: [] };
      x.expected += d.rede.deposit_d1;
      x.sale_days.push(d.date);
      byDate.set(d.deposit_date, x);
    }
    const pvSet = new Set(store.pvs.map(digits));
    const out = [];
    for (const x of [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))) {
      if (!covered(store.bank_account.id, x.date)) { out.push({ ...x, received: null, lines: [], ok: null }); continue; }
      const lines = db.prepare('SELECT description, amount_cents FROM bank_transactions WHERE bank_account_id = ? AND posted_date = ?').all(store.bank_account.id, x.date)
        .map((t) => ({ ...t, m: String(t.description).match(REDE_LINE) }))
        .filter((t) => t.m && pvSet.has(digits(t.m[3])))
        .map((t) => ({ brand: t.m[1].toUpperCase(), type: t.m[2].toUpperCase(), amount_cents: t.amount_cents }));
      const received = lines.filter((l) => l.type !== 'CD').reduce((a, l) => a + l.amount_cents, 0);
      // o primeiro dia do período pode receber vendas de antes do período: não dá para afirmar diferença
      const partial = nextBusinessDay(T.addDays(from, -1)) === x.date; // junta vendas de dias antes do período
      out.push({ ...x, received, lines, credit_cd: lines.filter((l) => l.type === 'CD').reduce((a, l) => a + l.amount_cents, 0), ok: partial ? null : received === x.expected, partial });
    }
    return out;
  }

  function report({ from, to, locationId } = {}) {
    if (!T.isDate(String(from || '')) || !T.isDate(String(to || ''))) throw new Error('Período inválido.');
    const list = [];
    for (let d = from; d <= to; d = T.addDays(d, 1)) list.push(d);
    return stores().filter((s) => !locationId || s.location_id === Number(locationId)).map((s) => {
      const days = list.map((d) => day(s, d));
      const deps = deposits(s, from, to, days);
      const depByDate = Object.fromEntries(deps.map((x) => [x.date, x]));
      for (const d of days) if (d.deposit_date && depByDate[d.deposit_date]) d.deposit = { date: d.deposit_date, ok: depByDate[d.deposit_date].ok };
      const all = days.flatMap((d) => Object.values(d.check).filter(Boolean)).concat(deps.filter((x) => x.ok !== null).map((x) => ({ ok: x.ok })));
      // Caixa por operador no período: quantos caixas, soma das diferenças do dinheiro, quantas acima da tolerância.
      const ops = new Map();
      for (const d of days) {
        if (!d.caixa) continue;
        for (const x of d.caixa.sessions) {
          const k = x.operator || '—';
          const o = ops.get(k) || { operator: k, sessions: 0, diff: 0, abs: 0, over: 0, open: 0, days: new Set() };
          o.sessions += 1; o.diff += x.diff || 0; o.abs += Math.abs(x.diff || 0); o.days.add(d.date);
          if (x.diff !== null && Math.abs(x.diff) > d.caixa.tolerance) o.over += 1;
          if (!x.closed_at) o.open += 1;
          ops.set(k, o);
        }
      }
      const caixa_ops = [...ops.values()].map((o) => ({ ...o, days: o.days.size })).sort((a, b) => b.abs - a.abs);
      return {
        caixa_ops,
        location_id: s.location_id, name: s.name, pvs: s.pvs, ecs: s.ecs, bank_account: s.bank_account ? s.bank_account.name : null, bank_account_hint: s.bank_account_hint,
        has_cplug: !!s.cplug_store_id, days, deposits: deps,
        summary: { checks: all.length, ok: all.filter((c) => c.ok).length, diff: all.filter((c) => !c.ok).length },
      };
    });
  }

  return { report, stores, bucket };
}

module.exports = { createConciliacao, bucket, REDE_LINE };
