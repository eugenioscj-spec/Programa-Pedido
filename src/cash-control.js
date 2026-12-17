'use strict';

const { drawerChain } = require('./caixa-gaveta');

// Controle do dinheiro de cada loja (pedido do dono, 16/12/2026): Caixa 1, Caixa 2 e Cofre.
// - Caixa: abre com o saldo que ficou (fundo/reforço) e fecha com saldo inicial + vendas em dinheiro − sangrias.
//   O esperado e o contado no fechamento vêm do CPlug (relatório Movimento de Caixa, por operador: Operador 1 = Caixa 1).
// - Cofre: recebe as sangrias e o recolhido no fechamento; sai o reforço dos caixas, o depósito no banco e pagamentos.
// Só controle físico: NÃO lança nada no financeiro (pagamento do cofre ainda precisa ser lançado lá).

const T = require('./time');
const U = require('./util');
const { BusinessError } = require('./inventory');

// tipo → [lugar onde é registrado, efeito no caixa, efeito no cofre]
const TYPES = {
  saldo_inicial: { label: 'Saldo inicial / contagem', place: 'any' },
  reforco: { label: 'Reforço (cofre → caixa)', place: 'caixa' },
  sangria: { label: 'Sangria (caixa → cofre)', place: 'caixa' },
  recolhimento: { label: 'Recolhido no fechamento (caixa → cofre)', place: 'caixa' },
  deposito: { label: 'Depósito no banco (sai do cofre)', place: 'cofre' },
  pagamento: { label: 'Pagamento em dinheiro (sai do cofre)', place: 'cofre' },
  retirada: { label: 'Outra saída do cofre', place: 'cofre' },
  entrada: { label: 'Outra entrada no cofre', place: 'cofre' },
};

function createCashControl(db) {
  function ensurePlaces(locationId) {
    if (db.prepare('SELECT 1 FROM cash_places WHERE location_id = ?').get(locationId)) return;
    const ins = db.prepare('INSERT INTO cash_places (location_id, kind, name, operator, sort) VALUES (?, ?, ?, ?, ?)');
    ins.run(locationId, 'caixa', 'Caixa 1', 'Operador 1', 1);
    ins.run(locationId, 'caixa', 'Caixa 2', 'Operador 2', 2);
    ins.run(locationId, 'cofre', 'Cofre', null, 9);
  }
  const loja = (id) => {
    const l = db.prepare("SELECT id, name FROM locations WHERE id = ? AND kind = 'loja'").get(Number(id));
    if (!l) throw new BusinessError('Loja inválida.');
    ensurePlaces(l.id);
    return l;
  };
  const places = (locationId) => db.prepare('SELECT * FROM cash_places WHERE location_id = ? AND active = 1 ORDER BY sort, id').all(locationId);

  function addMove({ locationId, type, placeId, date, amount, note, user }) {
    const l = loja(locationId);
    const t = TYPES[type];
    if (!t) throw new BusinessError('Tipo de movimento inválido.');
    const ps = places(l.id);
    const cofre = ps.find((p) => p.kind === 'cofre');
    let place = t.place === 'cofre' ? cofre : ps.find((p) => p.id === Number(placeId));
    if (!place) throw new BusinessError('Escolha o caixa.');
    if (t.place === 'caixa' && place.kind !== 'caixa') throw new BusinessError('Escolha um dos caixas.');
    const d = String(date || T.localDate());
    if (!T.isDate(d) || d > T.localDate()) throw new BusinessError('Data inválida.');
    const cents = U.toCents(amount);
    if (!Number.isInteger(cents) || cents < 0 || (type !== 'saldo_inicial' && cents === 0)) throw new BusinessError('Valor inválido.');
    if (type === 'pagamento' && !String(note || '').trim()) throw new BusinessError('Diga o que foi pago (observação).');
    const info = db.prepare('INSERT INTO cash_moves (location_id, date, type, place_id, amount_cents, note, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(l.id, d, type, place.id, cents, U.cleanText(note, 300), user || null);
    return Number(info.lastInsertRowid);
  }

  function removeMove(id, user) {
    const r = db.prepare("UPDATE cash_moves SET deleted_at = datetime('now'), deleted_by = ? WHERE id = ? AND deleted_at IS NULL").run(user || null, Number(id));
    if (!r.changes) throw new BusinessError('Movimento não encontrado.', 404);
  }

  // CPlug: caixas fechados do dia por operador (Movimento de Caixa) e vendas em dinheiro da loja.
  function cplugDay(locationId, date) {
    const st = db.prepare("SELECT id FROM int_stores WHERE source = 'cplug' AND location_id = ?").get(locationId);
    if (!st) return null;
    const read = db.prepare('SELECT 1 FROM cplug_cash_days WHERE store_id = ? AND date = ?').get(st.id, date);
    const sessions = read ? db.prepare('SELECT * FROM cplug_cash_sessions WHERE store_id = ? AND date = ? ORDER BY opened_at').all(st.id, date) : [];
    const sales = db.prepare("SELECT COALESCE(SUM(value_cents), 0) v, COUNT(*) n FROM cplug_daily_payments WHERE store_id = ? AND date = ? AND (lower(method) LIKE '%dinheiro%' OR lower(method) LIKE '%esp_cie%')").get(st.id, date);
    const hasSales = !!db.prepare('SELECT 1 FROM cplug_daily_totals WHERE store_id = ? AND date = ?').get(st.id, date);
    return { read: !!read, sessions, cash_sales: hasSales ? sales.v : null };
  }

  // Saldo e histórico, dia a dia, desde o primeiro movimento da loja.
  function report({ locationId, from, to }) {
    const l = loja(locationId);
    const ps = places(l.id);
    const today = T.localDate();
    to = T.isDate(String(to || '')) && to <= today ? to : today;
    const moves = db.prepare('SELECT * FROM cash_moves WHERE location_id = ? AND deleted_at IS NULL AND date <= ? ORDER BY date, id').all(l.id, to);
    const start = moves.length ? moves[0].date : null;
    from = T.isDate(String(from || '')) ? from : T.addDays(to, -13);
    const bal = Object.fromEntries(ps.map((p) => [p.id, 0]));
    const seen = new Set();
    const days = [];
    if (start) {
      let i = 0;
      for (let d = start; d <= to; d = T.addDays(d, 1)) {
        const dm = [];
        while (i < moves.length && moves[i].date === d) dm.push(moves[i++]);
        const cp = cplugDay(l.id, d);
        const day = { date: d, caixas: [], cofre: null, alerts: [], moves: dm, cash_sales: cp ? cp.cash_sales : null };
        const cofre = ps.find((p) => p.kind === 'cofre');
        const cf = { place_id: cofre.id, name: cofre.name, inicial: bal[cofre.id], ajuste: 0, sangrias: 0, recolhido: 0, entradas: 0, reforcos: 0, depositos: 0, pagamentos: 0, retiradas: 0 };
        // saldo inicial/contagem do dia vem antes do resto (ajusta o saldo para o contado)
        for (const m of dm.filter((x) => x.type === 'saldo_inicial')) {
          const p = ps.find((x) => x.id === m.place_id);
          if (!p) continue;
          // 1º saldo do lugar = começo do controle; depois disso é uma contagem (sobra/falta em relação ao sistema)
          if (p.kind === 'cofre') { if (seen.has(p.id)) cf.ajuste += m.amount_cents - bal[p.id]; cf.inicial = m.amount_cents; }
          bal[p.id] = m.amount_cents;
          seen.add(p.id);
        }
        for (const m of dm) seen.add(m.place_id);
        const mapped = new Set();
        for (const p of ps.filter((x) => x.kind === 'caixa')) {
          const mine = dm.filter((m) => m.place_id === p.id);
          const sum = (t) => mine.filter((m) => m.type === t).reduce((a, m) => a + m.amount_cents, 0);
          const c = { place_id: p.id, name: p.name, operator: p.operator, inicial: bal[p.id], reforcos: sum('reforco'), sangrias: sum('sangria'), recolhido: sum('recolhimento'),
            esperado: null, contado: null, diferenca: null, vendas: null, sessions: [], final: null };
          const ss = cp ? cp.sessions.filter((x) => p.operator && x.operator === p.operator) : [];
          ss.forEach((x) => mapped.add(x.id));
          c.sessions = ss.map((x) => ({ opened_at: x.opened_at, closed_at: x.closed_at, informed: x.cash_informed_cents, registered: x.cash_registered_cents, diff: x.cash_diff_cents }));
          if (ss.length) {
            // a gaveta é uma só no dia: reabertura sem reforço soma ao que já estava; com reforço, o novo fechamento é o total
            const ch = drawerChain(ss);
            c.contado = ch.end ? ch.end.cnt : 0;
            c.diferenca = ch.diff;
            c.esperado = c.contado - c.diferenca;
            c.vendas = ch.net - c.inicial - c.reforcos + c.sangrias;
            c.reabriu_sem_reforco = ch.reopened_without;
            c.final = c.contado - c.recolhido;
            if (ss.some((x) => !x.closed_at)) day.alerts.push(`${p.name}: caixa aberto e não fechado no CPlug.`);
            if (c.vendas < 0) day.alerts.push(`${p.name}: o CPlug esperava ${fmt(c.esperado)}, menos do que o saldo inicial + reforços − sangrias (${fmt(c.inicial + c.reforcos - c.sangrias)}). Confira o saldo inicial, os reforços e as sangrias lançados.`);
          } else {
            c.final = c.inicial + c.reforcos - c.sangrias - c.recolhido;
          }
          if (c.final < 0) day.alerts.push(`${p.name}: saldo ficou negativo (${fmt(c.final)}). Falta lançar reforço ou o recolhido está maior que o contado.`);
          bal[p.id] = c.final;
          cf.sangrias += c.sangrias; cf.recolhido += c.recolhido; cf.reforcos += c.reforcos;
          day.caixas.push(c);
        }
        if (cp) {
          const others = cp.sessions.filter((x) => !mapped.has(x.id));
          for (const x of others) day.alerts.push(`Caixa de "${x.operator || '?'}" (${String(x.opened_at || '').slice(0, 5)}) não está ligado ao Caixa 1 nem ao Caixa 2: dinheiro contado ${fmt(x.cash_informed_cents)}.`);
          const calc = day.caixas.filter((c) => c.vendas !== null).reduce((a, c) => a + c.vendas, 0);
          if (cp.cash_sales !== null && day.caixas.some((c) => c.vendas !== null) && !others.length && calc !== cp.cash_sales) {
            day.alerts.push(`Vendas em dinheiro pelo controle ${fmt(calc)} × CPlug ${fmt(cp.cash_sales)}: confira o saldo inicial, os reforços e as sangrias lançados (e se as sangrias foram feitas também no CPlug).`);
          }
          day.cash_sales_calc = calc;
        }
        const cs = (t) => dm.filter((m) => m.place_id === cofre.id && m.type === t).reduce((a, m) => a + m.amount_cents, 0);
        cf.entradas = cs('entrada'); cf.depositos = cs('deposito'); cf.pagamentos = cs('pagamento'); cf.retiradas = cs('retirada');
        cf.final = cf.inicial + cf.sangrias + cf.recolhido + cf.entradas - cf.reforcos - cf.depositos - cf.pagamentos - cf.retiradas;
        if (cf.final < 0) day.alerts.push(`Cofre ficou negativo (${fmt(cf.final)}): falta lançar alguma entrada.`);
        if (cf.ajuste) day.alerts.push(`Contagem do cofre ${cf.ajuste > 0 ? 'sobrou' : 'faltou'} ${fmt(Math.abs(cf.ajuste))} em relação ao saldo do sistema.`);
        bal[cofre.id] = cf.final;
        day.cofre = cf;
        days.push(day);
      }
    }
    const names = Object.fromEntries(ps.map((p) => [p.id, p.name]));
    return {
      location: l, places: ps.map((p) => ({ ...p, balance: start ? bal[p.id] : null })), started: start, from, to,
      types: Object.entries(TYPES).map(([k, v]) => ({ key: k, ...v })),
      days: days.filter((d) => d.date >= from).reverse(),
      moves: db.prepare('SELECT * FROM cash_moves WHERE location_id = ? AND date BETWEEN ? AND ? ORDER BY date DESC, id DESC').all(l.id, from, to)
        .map((m) => ({ ...m, place: names[m.place_id], label: (TYPES[m.type] || {}).label || m.type })),
    };
  }

  return { addMove, removeMove, report, places, ensurePlaces, TYPES };
}
const fmt = (c) => `R$ ${((c || 0) / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;

module.exports = { createCashControl, TYPES };
