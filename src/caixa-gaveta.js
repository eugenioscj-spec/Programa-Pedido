'use strict';

// Corrente da GAVETA de um caixa num dia (pedido do dono, 17/12/2026).
// O CPlug trata cada abertura como um caixa novo: REGISTRADO = reforço digitado na abertura + vendas em dinheiro − sangrias,
// INFORMADO = o que o operador contou. Na prática a gaveta é a mesma o dia todo:
// - às vezes o operador fecha e REABRE só para uma venda, SEM fazer o reforço (abre com R$ 0), e no fechamento informa só o
//   que vendeu. O dinheiro na gaveta = o do fechamento anterior + o novo.
// - outras vezes reabre fazendo o reforço com o que já estava na gaveta: aí o novo fechamento já é o total.
// Regra para saber qual foi: se o esperado da reabertura é menor que o que ficou na gaveta (menos a tolerância), não houve
// reforço; senão, houve. Sem fechamento anterior com dinheiro = começo normal.

function drawerChain(sessions, { tol = 100 } = {}) {
  const sorted = [...sessions].sort((a, b) => String(a.opened_at || '').localeCompare(String(b.opened_at || '')));
  let g = null; // gaveta depois do último fechamento: { exp, cnt }
  const out = [];
  for (const x of sorted) {
    const reg = x.cash_registered_cents ?? null;
    const inf = x.cash_informed_cents ?? null;
    let mode = 'inicio';
    if (g && g.cnt > tol) mode = reg !== null && reg >= g.cnt - tol ? 'com_reforco' : 'sem_reforco';
    else if (g) mode = 'sem_reforco'; // gaveta vazia antes: não há o que reforçar
    const r = { ...x, mode, carried: mode === 'sem_reforco' && g ? g.cnt : 0, reforco: mode === 'com_reforco' ? g.cnt : mode === 'sem_reforco' ? 0 : null,
      gaveta_exp: null, gaveta_cnt: null };
    if (x.closed_at && reg !== null) {
      const base = mode === 'sem_reforco' && g ? g : { exp: 0, cnt: 0 };
      g = { exp: base.exp + reg, cnt: base.cnt + (inf || 0) };
      r.gaveta_exp = g.exp; r.gaveta_cnt = g.cnt;
    }
    out.push(r);
  }
  // net = dinheiro que ENTROU pelas sessões (registrado − reforço feito com o próprio dinheiro da gaveta):
  //       = saldo inicial do dia + reforços de fora + vendas em dinheiro − sangrias.
  // diff = soma das diferenças de cada fechamento (contado − registrado): o que sobrou/faltou no dia.
  const closed = out.filter((x) => x.closed_at && x.cash_registered_cents != null);
  const net = closed.reduce((a, x) => a + x.cash_registered_cents - (x.mode === 'com_reforco' ? x.reforco : 0), 0);
  const diff = closed.reduce((a, x) => a + ((x.cash_informed_cents || 0) - x.cash_registered_cents), 0);
  return { sessions: out, end: g, net, diff, reopened_without: out.filter((x) => x.mode === 'sem_reforco' && x.carried > 0).length };
}

module.exports = { drawerChain };
