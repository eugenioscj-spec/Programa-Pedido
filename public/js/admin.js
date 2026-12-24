/* Painel da loja: pedidos, estoque (leitor de código de barras, custo médio), relatórios, produtos e clientes. */
'use strict';

const app = $('#app');
const A = {
  admin: null,
  products: [],
  options: null,
  view: 'painel',
};

const MOV_LABEL = {
  entrada: 'Entrada',
  saida_pedido: 'Venda B2B',
  transferencia: 'Transferência p/ loja',
  perda: 'Perda',
  saida_sem_venda: 'Saída sem venda',
  sobra_inventario: 'Sobra de inventário',
  divergencia_inventario: 'Divergência de inventário',
  abertura_custo: 'Custo inicial',
  estorno: 'Estorno',
};

async function loadProducts() {
  A.products = sortByHierarchy((await api('/api/admin/produtos')).products);
  return A.products;
}
const productById = (id) => A.products.find((p) => p.id === Number(id));
async function loadOptions() {
  A.options = await api('/api/admin/estoque/opcoes');
  return A.options;
}

// Custo médio por unidade (centavos, com frações) ou null quando o produto não tem custo.
const avgCost = (p) => (p.has_cost && p.stock_units > 0 ? p.stock_value_cents / p.stock_units : null);

// "12,50" / "1.234,56" / "12.5" → centavos (NaN se inválido, null se vazio)
function parseMoney(value) {
  let s = String(value ?? '').trim().replace(/[R$\s]/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : NaN;
}

function stockTag(p) {
  if (p.available_units <= 0) return '<span class="tag tag-out">Sem estoque</span>';
  if (p.available_units <= p.min_stock) return '<span class="tag tag-low">Baixo</span>';
  return '<span class="tag tag-ok">OK</span>';
}

const thumb = (p) => (p.image_url
  ? `<img class="thumb" src="${esc(p.image_url)}" alt="" loading="lazy">`
  : '<span class="thumb thumb-empty" aria-hidden="true"></span>');

async function guard(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e.status === 401) return renderLogin();
    toast(e.message, 'error');
    return undefined;
  }
}

const STORE_VIEWS = ['loja-estoque', 'loja-repor', 'loja-cofre', 'caixa-cofre'];
const isMaster = () => A.admin && A.admin.role === 'master';

// Menu por áreas: cada área tem suas telas (submenu na segunda linha do topo).
const GROUPS = {
  geral: { label: 'Visão geral', items: [['visao-geral', 'Painel executivo'], ['painel', 'Operação do dia']] },
  lojas: { label: 'Lojas', items: [['vendas-lojas', 'Vendas'], ['conferencia', 'Conferência'], ['caixas', 'Caixas (CPlug)'], ['caixa-cofre', 'Caixa e cofre'], ['lojas', 'Cadastro das lojas']] },
  distribuicao: { label: 'Distribuição', items: [['pedidos', 'Pedidos', 'badge-novos'], ['clientes', 'Clientes', 'badge-clientes'], ['crm', 'CRM'],
    ['estoque', 'Estoque da câmara'], ['movimentar', 'Entrada / Saída'], ['movimentos', 'Histórico'], ['produtos', 'Produtos']] },
  financeiro: { label: 'Financeiro', items: [['financeiro', 'Financeiro']] },
  relatorios: { label: 'Relatórios', items: [['relatorios', 'Relatórios'], ['analises', 'Análises B2B']] },
  config: { label: 'Configurações', items: [['integracoes', 'Integrações'], ['registro', 'Registro de alterações'], ['config', 'Configurações gerais']] },
};
const VIEW_GROUP = Object.fromEntries(Object.entries(GROUPS).flatMap(([g, x]) => x.items.map(([v]) => [v, g])));
const BADGES = { 'badge-novos': 0, 'badge-clientes': 0 };

function renderSubnav(view) {
  const sub = $('#subnav');
  const g = isMaster() ? VIEW_GROUP[view] : null;
  $$('#nav [data-group]').forEach((b) => b.classList.toggle('active', b.dataset.group === g));
  if (!g || GROUPS[g].items.length < 2) { sub.classList.add('hidden'); sub.innerHTML = ''; return; }
  sub.classList.remove('hidden');
  sub.innerHTML = `<div class="subnav-inner">${GROUPS[g].items.map(([v, label, badge]) => `<button data-subview="${v}" class="${v === view ? 'active' : ''}">${esc(label)}${badge ? `<span class="badge-count ${BADGES[badge] ? '' : 'hidden'}" id="${badge}">${BADGES[badge] || ''}</span>` : ''}</button>`).join('')}</div>`;
  $$('#subnav [data-subview]').forEach((b) => b.addEventListener('click', () => setView(b.dataset.subview)));
}

function setView(view) {
  if (!isMaster() && !STORE_VIEWS.includes(view)) view = 'loja-estoque';
  if (isMaster() && !VIEW_GROUP[view]) view = 'visao-geral';
  A.view = view;
  $$('#nav [data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  renderSubnav(view);
  closeModal();
  const views = {
    'visao-geral': renderExecutive,
    painel: renderDashboard,
    pedidos: renderOrders,
    movimentar: () => renderScanner(),
    estoque: renderStock,
    movimentos: renderMovements,
    relatorios: renderReports,
    financeiro: renderFinance,
    'loja-estoque': renderStoreStock,
    'loja-repor': renderRestock,
    'loja-cofre': renderVault,
    produtos: renderProducts,
    clientes: renderCustomers,
    crm: renderCrm,
    analises: renderAnalytics,
    integracoes: renderIntegrations,
    'vendas-lojas': renderStoreSales,
    conferencia: renderConciliation,
    caixas: renderCashHistory,
    'caixa-cofre': renderCashVault,
    lojas: renderStoresRegistry,
    registro: renderAudit,
    config: renderConfig,
  };
  try { history.replaceState(null, '', `#${view}`); } catch { /* ignore */ }
  window.scrollTo(0, 0);
  guard(views[view] || renderExecutive);
}

async function refreshBadges() {
  try {
    const d = await api('/api/admin/dashboard');
    BADGES['badge-novos'] = d.counts.novo || 0;
    BADGES['badge-clientes'] = d.pendingCustomers || 0;
    for (const [id, n] of Object.entries(BADGES)) {
      const b = $(`#${id}`);
      if (b) { b.textContent = n; b.classList.toggle('hidden', !n); }
    }
    const g = $('#badge-dist');
    const total = BADGES['badge-novos'] + BADGES['badge-clientes'];
    if (g) { g.textContent = total; g.classList.toggle('hidden', !total); }
    return d;
  } catch { return null; }
}

// ======================= LOGIN / SETUP =======================
async function renderLogin() {
  $('#nav').classList.add('hidden');
  const { needs_setup: setup } = await api('/api/admin/setup');
  app.innerHTML = `
    <div class="auth-wrap">
      <form class="card" id="form-login">
        <h1>${setup ? 'Primeiro acesso' : 'Entrar no painel'}</h1>
        ${setup ? '<p class="muted">Crie o usuário administrador da loja.</p><div class="field"><label>Seu nome</label><input name="name" required></div>' : ''}
        <div class="field"><label>E-mail</label><input name="email" type="email" required autocomplete="username"></div>
        <div class="field"><label>Senha${setup ? ' (mín. 8 caracteres)' : ''}</label><input name="senha" type="password" required ${setup ? 'minlength="8" autocomplete="new-password"' : 'autocomplete="current-password"'}></div>
        <button type="submit" class="btn-block">${setup ? 'Criar e entrar' : 'Entrar'}</button>
      </form>
    </div>`;
  const form = $('#form-login');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitWith(form, async (data) => {
      await api(setup ? '/api/admin/setup' : '/api/admin/login', { method: 'POST', body: data });
      boot();
    });
  });
}

// ======================= PAINEL =======================
async function renderDashboard() {
  const d = await refreshBadges();
  if (!d) throw Object.assign(new Error('Faça login'), { status: 401 });
  const c = d.counts;
  const m = d.month;
  app.innerHTML = `
    ${d.storage_ok ? '' : `<div class="alert alert-error"><strong>Atenção: os dados NÃO estão sendo salvos de forma permanente.</strong>
      A hospedagem está sem disco permanente (no Render, o plano gratuito não tem). Toda vez que o sistema reinicia ou é atualizado,
      tudo volta ao início: senhas, clientes, estoque e lançamentos. Contrate o plano pago com disco (veja “Colocar no ar” no README).</div>`}
    ${d.test_mode ? `<div class="alert alert-info"><strong>Ambiente de TESTE</strong> (variável MODO_TESTE ligada).
      Quando for usar de verdade, apague a variável MODO_TESTE na hospedagem.</div>` : ''}
    ${d.uncosted ? `<div class="alert alert-warn row"><span class="grow"><strong>${d.uncosted} produto(s) com estoque e sem custo cadastrado.</strong>
      Os valores em R$ deixam esses produtos à parte até você informar o custo.</span>
      <button class="btn-sm" id="btn-go-cost">Informar custo inicial</button></div>` : ''}
    <div class="section-head"><h1>Olá, ${esc(A.admin.name.split(' ')[0])}!</h1><span class="spacer"></span>
      <button data-go="movimentar">+ Entrada de mercadoria</button></div>
    <div class="grid grid-4">
      <div class="card stat clickable" data-go="pedidos"><div class="label">Pedidos novos</div><div class="value" style="color:var(--info)">${c.novo || 0}</div></div>
      <div class="card stat clickable" data-go="pedidos"><div class="label">A separar (confirmados)</div><div class="value" style="color:var(--accent)">${c.confirmado || 0}</div></div>
      <div class="card stat clickable" data-go="pedidos"><div class="label">Separados p/ entrega</div><div class="value" style="color:var(--warn)">${c.separado || 0}</div></div>
      <div class="card stat"><div class="label">Movimento hoje</div><div class="value"><span class="qty-pos">+${d.today.entradas}</span> / <span class="qty-neg">${d.today.saidas ? `-${d.today.saidas}` : 0}</span></div><div class="small muted">unidades entrada / saída</div></div>
      <div class="card stat clickable" data-report="vendas"><div class="label">Vendas B2B no mês</div><div class="value">${money(m.revenue)}</div>
        <div class="small muted">Margem: ${m.margin === null ? '—' : `${money(m.margin)} (${pct(m.margin_pct)})`}</div></div>
      <div class="card stat clickable" data-report="posicao"><div class="label">Estoque a custo</div><div class="value">${money(d.stock.cost)}</div>
        <div class="small muted">${d.stock.units.toLocaleString('pt-BR')} un · a preço B2B: ${money(d.stock.b2b)}</div></div>
      <div class="card stat clickable" data-report="perdas"><div class="label">Perdas no mês</div><div class="value" style="color:var(--danger)">${m.losses_value === null ? '—' : money(m.losses_value)}</div>
        <div class="small muted">${m.losses_units} un (perdas + divergências)</div></div>
      ${d.pendingCustomers ? `<div class="card stat clickable" data-go="clientes"><div class="label">Cadastros p/ aprovar</div><div class="value" style="color:var(--warn)">${d.pendingCustomers}</div></div>` : ''}
    </div>
    <div class="card" style="margin-top:16px">
      <div class="section-head"><h2>Estoque baixo / zerado</h2><span class="spacer"></span><button class="btn-secondary btn-sm" data-go="estoque">Ver estoque completo</button></div>
      ${d.lowStock.length ? `
        <div class="table-wrap"><table>
          <thead><tr><th>Produto</th><th class="num">Disponível</th><th class="num hide-sm">Mínimo</th><th></th></tr></thead>
          <tbody>${d.lowStock.map((p) => `
            <tr><td>${esc(p.name)}<div class="small muted">${esc(productPath(p))}</div></td>
              <td class="num nowrap">${boxesLabel(p.available_units, p.units_per_box)}</td>
              <td class="num nowrap hide-sm">${boxesLabel(p.min_stock, p.units_per_box)}</td>
              <td>${stockTag(p)}</td></tr>`).join('')}
          </tbody></table></div>` : '<p class="muted">Tudo certo — nenhum produto abaixo do mínimo.</p>'}
    </div>`;
  $$('[data-go]').forEach((el) => el.addEventListener('click', () => setView(el.dataset.go)));
  $$('[data-report]').forEach((el) => el.addEventListener('click', () => { R.tipo = el.dataset.report; setView('relatorios'); }));
  const goCost = $('#btn-go-cost');
  if (goCost) goCost.addEventListener('click', () => guard(openOpeningCost));
}

// ======================= PEDIDOS =======================
let orderFilter = '';
async function renderOrders() {
  const { orders } = await api(`/api/admin/pedidos${orderFilter ? `?status=${orderFilter}` : ''}`);
  refreshBadges();
  const filters = [['', 'Todos'], ['novo', 'Novos'], ['confirmado', 'Confirmados'], ['separado', 'Separados'], ['entregue', 'Entregues'], ['cancelado', 'Cancelados']];
  app.innerHTML = `
    <div class="section-head"><h1>Pedidos</h1><span class="spacer"></span><button class="btn-secondary btn-sm" id="btn-reload">Atualizar</button></div>
    <div class="chips">${filters.map(([v, l]) => `<button class="chip ${v === orderFilter ? 'active' : ''}" data-f="${v}">${l}</button>`).join('')}</div>
    <div class="card" style="padding:0">
      ${orders.length ? `<div class="table-wrap"><table>
        <thead><tr><th>#</th><th>Cliente</th><th class="hide-sm">Data</th><th class="hide-sm">Entrega</th><th class="num">Itens</th><th class="num">Total</th><th>Situação</th></tr></thead>
        <tbody>${orders.map((o) => `
          <tr class="clickable" data-id="${o.id}">
            <td><strong>${o.id}</strong></td>
            <td>${esc(o.nome_fantasia || o.razao_social)}<div class="small muted">${esc(fmtCnpj(o.cnpj))}</div></td>
            <td class="hide-sm nowrap">${fmtDate(o.created_at)}</td>
            <td class="hide-sm nowrap">${o.delivery_date ? fmtDate(o.delivery_date, false) : '—'}</td>
            <td class="num">${o.item_count}</td>
            <td class="num nowrap">${money(o.total_cents)}</td>
            <td>${statusTag(o.status)}</td>
          </tr>`).join('')}</tbody></table></div>` : '<div class="empty">Nenhum pedido aqui.</div>'}
    </div>`;
  $$('[data-f]').forEach((b) => b.addEventListener('click', () => { orderFilter = b.dataset.f; guard(renderOrders); }));
  $('#btn-reload').addEventListener('click', () => guard(renderOrders));
  $$('tr[data-id]').forEach((tr) => tr.addEventListener('click', () => guard(() => openOrder(Number(tr.dataset.id)))));
}

function itemQtyLabel(i) {
  return i.unit_type === 'caixa' ? `${i.quantity} cx (${i.units_total} un)` : `${i.quantity} un`;
}

async function openOrder(id) {
  const { order: o } = await api(`/api/admin/pedidos/${id}`);
  const editable = ['novo', 'confirmado'].includes(o.status);
  const phone = String(o.telefone || '').replace(/\D/g, '');
  const waPhone = phone ? (phone.length <= 11 ? `55${phone}` : phone) : '';
  const waMsg = `Olá! Aqui é da ${$('[data-store-name]').textContent}. Sobre seu pedido #${o.id}: `;
  const m = openModal(`
    <div class="modal-head"><h2>Pedido #${o.id}</h2>${statusTag(o.status)}<button class="modal-close" data-close>×</button></div>
    <div class="grid grid-2" style="gap:6px 16px">
      <div><strong>${esc(o.razao_social)}</strong>${o.nome_fantasia ? `<div>${esc(o.nome_fantasia)}</div>` : ''}<div class="small muted">${docLabel(o.cnpj)} ${esc(fmtCnpj(o.cnpj))}</div></div>
      <div class="small">
        ${o.contato ? `${esc(o.contato)} · ` : ''}${esc(o.telefone || '')}
        ${o.endereco ? `<div>${esc(o.endereco)}${o.cidade ? ` — ${esc(o.cidade)}` : ''}</div>` : ''}
        <div class="muted">Feito em ${fmtDate(o.created_at)}${o.delivery_date ? ` · Entrega desejada: <strong>${fmtDate(o.delivery_date, false)}</strong>` : ''}</div>
      </div>
    </div>
    ${o.notes ? `<div class="alert alert-info small" style="margin-top:12px"><strong>Obs. do cliente:</strong> ${esc(o.notes)}</div>` : ''}
    <div class="table-wrap" style="margin-top:12px"><table>
      <thead><tr><th>Produto</th><th class="num">Qtd</th><th class="num hide-sm">Estoque físico</th><th class="num">Preço</th><th class="num">Subtotal</th></tr></thead>
      <tbody>${o.items.map((i) => `
        <tr>
          <td>${esc(i.product_name)}<div class="small muted mono">${esc(i.unit_type === 'caixa' ? (i.box_barcode || i.barcode || '') : (i.barcode || ''))}</div></td>
          <td class="num nowrap">${editable
            ? `<input type="number" min="0" value="${i.quantity}" data-item="${i.id}" style="width:72px;text-align:right"> ${i.unit_type === 'caixa' ? 'cx' : 'un'}`
            : itemQtyLabel(i)}</td>
          <td class="num nowrap hide-sm">${i.stock_units} un</td>
          <td class="num nowrap">${money(i.price_cents)}</td>
          <td class="num nowrap">${money(i.subtotal_cents)}</td>
        </tr>`).join('')}</tbody>
      <tfoot><tr><th colspan="3" class="hide-sm"></th><th>Total</th><th class="num nowrap">${money(o.total_cents)}</th></tr></tfoot>
    </table></div>
    ${editable ? '<div class="row" style="margin-top:8px"><button class="btn-secondary btn-sm" id="btn-save-items">Salvar quantidades</button><span class="small muted">Use para atender parcialmente (0 remove o item).</span></div>' : ''}
    <div class="field" style="margin-top:12px"><label>Observação interna</label><textarea id="admin-notes" placeholder="Visível só para a loja">${esc(o.admin_notes || '')}</textarea></div>
    <div class="row no-print" style="margin-top:6px">
      ${o.status === 'novo' ? '<button data-status="confirmado">✔ Confirmar pedido</button>' : ''}
      ${editable ? '<button class="btn-ok" id="btn-pick">📦 Separar (conferir e dar baixa)</button>' : ''}
      ${o.status === 'separado' ? '<button class="btn-ok" data-status="entregue">🚚 Marcar como entregue</button>' : ''}
      <button class="btn-secondary" id="btn-print">🖨 Imprimir</button>
      <a class="btn btn-secondary" href="/api/admin/pedidos/${o.id}/pdf" target="_blank" rel="noopener">📄 PDF</a>
      ${waPhone ? `<a class="btn btn-secondary" target="_blank" rel="noopener" href="https://wa.me/${waPhone}?text=${encodeURIComponent(waMsg)}">WhatsApp do cliente</a>` : ''}
      <span style="flex:1"></span>
      ${['novo', 'confirmado', 'separado'].includes(o.status) ? '<button class="btn-danger" data-status="cancelado">Cancelar pedido</button>' : ''}
      ${A.admin.can_delete_orders ? '<button class="btn-danger" id="btn-delete-order">🗑 Excluir pedido</button>' : ''}
    </div>
    ${o.status === 'separado' ? '<p class="small muted">A baixa no estoque já foi feita. Se cancelar, os produtos voltam para o estoque (estorno).</p>' : ''}
  `, { wide: true });

  const notes = () => $('#admin-notes', m).value;
  $$('[data-status]', m).forEach((b) => b.addEventListener('click', () => guard(async () => {
    const s = b.dataset.status;
    if (s === 'cancelado' && !confirm(`Cancelar o pedido #${o.id}?${o.stock_deducted ? ' Os itens voltarão ao estoque.' : ''}`)) return;
    await api(`/api/admin/pedidos/${o.id}/status`, { method: 'POST', body: { status: s, admin_notes: notes() } });
    toast(`Pedido #${o.id}: ${STATUS_LABEL[s]}.`, 'ok');
    closeModal();
    renderOrders();
  })));
  const save = $('#btn-save-items', m);
  if (save) save.addEventListener('click', () => guard(async () => {
    const changes = $$('[data-item]', m).map((inp) => ({ item_id: Number(inp.dataset.item), quantity: Number(inp.value) }));
    await api(`/api/admin/pedidos/${o.id}/itens`, { method: 'PUT', body: { changes } });
    toast('Quantidades atualizadas.', 'ok');
    openOrder(o.id);
  }));
  const pick = $('#btn-pick', m);
  if (pick) pick.addEventListener('click', () => openPicking(o, notes()));
  $('#btn-print', m).addEventListener('click', () => printOrder(o));
  const delBtn = $('#btn-delete-order', m);
  if (delBtn) delBtn.addEventListener('click', () => openDeleteOrder(o));
}

function printOrder(o) {
  const w = window.open('', '_blank');
  if (!w) return toast('Permita pop-ups para imprimir.', 'error');
  const rows = o.items.map((i) => `<tr><td>☐</td><td>${esc(i.product_name)}</td><td>${esc(i.unit_type === 'caixa' ? (i.box_barcode || i.barcode || '') : (i.barcode || ''))}</td><td style="text-align:right">${itemQtyLabel(i)}</td><td style="text-align:right">${money(i.subtotal_cents)}</td></tr>`).join('');
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Pedido ${o.id}</title>
    <style>body{font-family:system-ui,Arial,sans-serif;padding:20px;color:#000}table{width:100%;border-collapse:collapse;margin-top:12px}td,th{border-bottom:1px solid #999;padding:6px;text-align:left;font-size:14px}h1{margin:0 0 4px}</style></head>
    <body><h1>Pedido #${o.id} — ${esc(STATUS_LABEL[o.status])}</h1>
    <div><strong>${esc(o.razao_social)}</strong>${o.nome_fantasia ? ` (${esc(o.nome_fantasia)})` : ''} · ${docLabel(o.cnpj)} ${esc(fmtCnpj(o.cnpj))}</div>
    <div>${esc(o.contato || '')} ${esc(o.telefone || '')} · ${esc(o.endereco || '')} ${esc(o.cidade || '')}</div>
    <div>Pedido em ${fmtDate(o.created_at)}${o.delivery_date ? ` · Entrega: ${fmtDate(o.delivery_date, false)}` : ''}</div>
    ${o.notes ? `<p><strong>Obs.:</strong> ${esc(o.notes)}</p>` : ''}
    <table><thead><tr><th></th><th>Produto</th><th>Código</th><th style="text-align:right">Qtd</th><th style="text-align:right">Subtotal</th></tr></thead><tbody>${rows}</tbody>
    <tfoot><tr><th colspan="4" style="text-align:right">Total</th><th style="text-align:right">${money(o.total_cents)}</th></tr></tfoot></table>
    <p style="margin-top:40px">Separado por: ____________________ &nbsp; Recebido por: ____________________</p>
    <script>window.onload=()=>window.print()<\/script></body></html>`);
  w.document.close();
}

// Conferência da separação com leitor de código de barras.
function openPicking(o, adminNotes) {
  const lines = new Map(); // product_id -> { name, need, got, upb, barcode, box_barcode }
  for (const i of o.items) {
    const l = lines.get(i.product_id) || { name: i.product_name, need: 0, got: 0, upb: i.units_per_box, barcode: i.barcode, box_barcode: i.box_barcode };
    l.need += i.units_total;
    lines.set(i.product_id, l);
  }
  const m = openModal(`
    <div class="modal-head"><h2>Separação · Pedido #${o.id}</h2><button class="modal-close" data-close>×</button></div>
    <p class="small muted">Bipe os produtos com o leitor (código da caixa conta a caixa inteira). Ou marque manualmente.</p>
    <input class="scan-input" id="pick-scan" placeholder="Bipe o código de barras aqui…" autocomplete="off">
    <div class="progress" style="margin:12px 0"><div id="pick-progress" style="width:0"></div></div>
    <div class="table-wrap"><table>
      <thead><tr><th>Produto</th><th class="num">Pedido</th><th class="num">Conferido</th><th></th></tr></thead>
      <tbody id="pick-body"></tbody>
    </table></div>
    <div class="row" style="margin-top:14px">
      <button class="btn-ok" id="btn-pick-done">Concluir separação e dar baixa no estoque</button>
      <button class="btn-secondary" data-close>Voltar</button>
    </div>`, { wide: true });

  const draw = () => {
    let need = 0;
    let got = 0;
    $('#pick-body', m).innerHTML = [...lines.entries()].map(([pid, l]) => {
      need += l.need;
      got += Math.min(l.got, l.need);
      const cls = l.got === l.need ? 'pick-ok' : l.got > l.need ? 'pick-over' : '';
      return `<tr class="${cls}"><td>${esc(l.name)}<div class="small muted mono">${esc(l.barcode || '')}</div></td>
        <td class="num nowrap">${boxesLabel(l.need, l.upb)}</td>
        <td class="num nowrap"><strong>${boxesLabel(l.got, l.upb)}</strong></td>
        <td class="nowrap"><button class="btn-secondary btn-sm" data-all="${pid}">Tudo</button> <button class="btn-secondary btn-sm" data-zero="${pid}">Zerar</button></td></tr>`;
    }).join('');
    $('#pick-progress', m).style.width = `${need ? Math.round((got / need) * 100) : 0}%`;
    $$('[data-all]', m).forEach((b) => b.addEventListener('click', () => { const l = lines.get(Number(b.dataset.all)); l.got = l.need; draw(); }));
    $$('[data-zero]', m).forEach((b) => b.addEventListener('click', () => { lines.get(Number(b.dataset.zero)).got = 0; draw(); }));
  };
  draw();

  const scan = $('#pick-scan', m);
  scan.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const code = scan.value.trim();
    scan.value = '';
    if (!code) return;
    for (const l of lines.values()) {
      if (code === l.box_barcode || code === l.barcode) {
        l.got += code === l.box_barcode ? l.upb : 1;
        beep(l.got <= l.need);
        if (l.got > l.need) toast(`Atenção: ${l.name} passou da quantidade do pedido.`, 'error');
        draw();
        return;
      }
    }
    beep(false);
    toast(`Código ${code} não faz parte deste pedido.`, 'error');
  });

  $('#btn-pick-done', m).addEventListener('click', () => guard(async () => {
    const diff = [...lines.values()].filter((l) => l.got !== l.need);
    if (diff.length) {
      const msg = diff.map((l) => `• ${l.name}: pedido ${l.need} un, conferido ${l.got} un`).join('\n');
      if (!confirm(`A conferência não bate com o pedido:\n${msg}\n\nA baixa será feita pelas quantidades DO PEDIDO. Para atender parcialmente, ajuste as quantidades antes. Continuar mesmo assim?`)) return;
    }
    await api(`/api/admin/pedidos/${o.id}/status`, { method: 'POST', body: { status: 'separado', admin_notes: adminNotes } });
    toast(`Pedido #${o.id} separado. Baixa no estoque realizada.`, 'ok');
    closeModal();
    renderOrders();
  }));
}

// ======================= ENTRADA / SAÍDA (LEITOR) =======================
const SCAN_TYPES = {
  entrada: { label: 'Entrada (nota)', help: 'Mercadoria chegando na câmara. Informe o custo de cada item (por caixa ou por unidade).', button: 'Confirmar entrada' },
  transferencia: { label: 'Transferência p/ loja', help: 'Produtos que saem da câmara para uma loja.', button: 'Confirmar transferência' },
  perda: { label: 'Perda', help: 'Produto perdido: escolha o motivo.', button: 'Registrar perda' },
  saida_sem_venda: { label: 'Brinde / parceria / outras', help: 'Saída sem venda: brinde, parceria, bonificação a cliente, amostra, doação, consumo interno…', button: 'Registrar saída' },
  inventario: { label: 'Inventário (contagem)', help: 'Conte o estoque físico: o sistema lança a sobra ou a divergência dos produtos contados.', button: 'Aplicar contagem' },
};

let scanType = 'entrada';
let scanLines = []; // { product_id, units, cost, cost_per, opening_cost, opening_cost_per }

function scanHeaderFields() {
  const o = A.options;
  const note = '<div class="field"><label for="scan-note">Observação</label><input id="scan-note"></div>';
  if (scanType === 'entrada') {
    return `
      <div class="field"><label for="scan-doc">Nº da nota fiscal</label><input id="scan-doc"></div>
      <div class="field"><label for="scan-supplier">Fornecedor</label><input id="scan-supplier" value="${esc(o.default_supplier)}"></div>
      ${note}`;
  }
  if (scanType === 'transferencia') {
    return `
      <div class="field"><label for="scan-location">Loja de destino *</label><select id="scan-location"><option value="">Escolha…</option>
        ${o.locations.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('')}</select></div>
      <div class="field"><label for="scan-doc">Referência</label><input id="scan-doc"></div>
      ${note}`;
  }
  if (scanType === 'perda') {
    return `
      <div class="field"><label for="scan-reason">Motivo *</label><select id="scan-reason"><option value="">Escolha…</option>
        ${o.reasons.map((r) => `<option value="${r.id}" data-note="${r.requires_note}">${esc(r.name)}${r.requires_note ? ' (exige observação)' : ''}</option>`).join('')}</select></div>
      ${note}`;
  }
  if (scanType === 'saida_sem_venda') {
    return `
      <div class="field"><label for="scan-subtype">Tipo *</label><select id="scan-subtype"><option value="">Escolha…</option>
        ${o.subtypes.map((s) => `<option value="${s.value}">${esc(s.label)}${s.requires_note ? ' (exige observação)' : ''}</option>`).join('')}</select></div>
      <div class="field"><label for="scan-customer">Cliente (opcional)</label><select id="scan-customer"><option value="">—</option>
        ${o.customers.map((c) => `<option value="${c.id}">${esc(c.nome_fantasia || c.razao_social)}</option>`).join('')}</select></div>
      ${note}`;
  }
  return note;
}

async function renderScanner(type = scanType) {
  scanType = type;
  await Promise.all([loadProducts(), loadOptions()]);
  const t = SCAN_TYPES[scanType];
  app.innerHTML = `
    <div class="section-head"><h1>Entrada / Saída de estoque</h1></div>
    <div class="chips">${Object.entries(SCAN_TYPES).map(([k, v]) => `<button class="chip ${k === scanType ? 'active' : ''}" data-t="${k}">${v.label}</button>`).join('')}</div>
    <div class="card">
      <p class="muted" style="margin-top:0">${esc(t.help)}</p>
      <input class="scan-input" id="scan" placeholder="Bipe o código de barras ou comece a digitar o nome do produto" autocomplete="off">
      <div id="scan-picker"></div>
      <div class="table-wrap" style="margin-top:14px"><table>
        <thead id="scan-head"></thead>
        <tbody id="scan-body"></tbody>
        <tfoot id="scan-foot"></tfoot>
      </table></div>
      <div class="form-grid" style="margin-top:14px">${scanHeaderFields()}</div>
      <div id="scan-hint" class="small muted" style="margin-bottom:10px"></div>
      <div class="row">
        <button class="btn-ok" id="btn-scan-confirm">${t.button}</button>
        <button class="btn-secondary" id="btn-scan-clear">Limpar lista</button>
      </div>
    </div>`;
  $$('[data-t]').forEach((b) => b.addEventListener('click', () => guard(() => renderScanner(b.dataset.t))));
  drawScanLines();
  const scan = $('#scan');
  productSuggest(scan, {
    products: () => A.products.filter((p) => p.active || p.stock_units),
    detail: (p) => `na câmara: ${boxesLabel(p.stock_units, p.units_per_box)}`,
    clearOnPick: true,
    onPick: (p) => { $('#scan-picker').innerHTML = ''; addScanUnits(p, 0); scan.focus(); },
  });
  scan.focus();
  scan.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const term = scan.value.trim();
    scan.value = '';
    if (term) guard(() => handleScan(term));
  });
  $('#btn-scan-clear').addEventListener('click', () => { scanLines = []; drawScanLines(); });
  $('#btn-scan-confirm').addEventListener('click', () => guard(confirmScan));
}

function addScanUnits(p, units) {
  let line = scanLines.find((l) => l.product_id === p.id);
  if (!line) {
    line = { product_id: p.id, units: 0, cost: '', cost_per: p.units_per_box > 1 ? 'caixa' : 'unidade', opening_cost: '', opening_cost_per: 'unidade' };
    scanLines.unshift(line);
  }
  line.units += units;
  drawScanLines(p.id);
}

async function handleScan(term) {
  $('#scan-picker').innerHTML = '';
  // 1) código exato (unidade, caixa ou SKU)
  const exact = A.products.find((p) => p.barcode === term || p.box_barcode === term || p.sku === term);
  if (exact) {
    beep(true);
    addScanUnits(exact, exact.box_barcode === term ? exact.units_per_box : 1);
    return;
  }
  // 2) busca por nome
  const lower = term.toLowerCase();
  const matches = A.products.filter((p) => p.name.toLowerCase().includes(lower));
  if (matches.length === 1) {
    addScanUnits(matches[0], 0);
    return;
  }
  if (matches.length > 1) {
    $('#scan-picker').innerHTML = `<div class="chips" style="margin-top:10px">${matches.slice(0, 30).map((p) => `<button class="chip" data-pick="${p.id}">${esc(p.name)}</button>`).join('')}</div>`;
    $$('[data-pick]').forEach((b) => b.addEventListener('click', () => {
      addScanUnits(productById(b.dataset.pick), 0);
      $('#scan-picker').innerHTML = '';
      $('#scan').focus();
    }));
    return;
  }
  // 3) não cadastrado
  beep(false);
  if (/^\d{8,14}$/.test(term) && confirm(`Código ${term} não cadastrado. Deseja cadastrar o produto agora?`)) {
    openProductForm(null, { barcode: term }, async (created) => {
      await loadProducts();
      const p = productById(created.id);
      if (p) addScanUnits(p, scanType === 'inventario' ? 0 : 1);
    });
  } else {
    toast(`Nada encontrado para "${term}".`, 'error');
  }
}

// Valor (centavos) da linha: na entrada, pelo custo digitado; nas saídas, estimado pelo custo médio atual.
function scanLineValue(l) {
  const p = productById(l.product_id);
  if (scanType === 'entrada') {
    const cost = parseMoney(l.cost);
    if (cost === null || Number.isNaN(cost)) return null;
    return l.cost_per === 'caixa' ? Math.round((l.units * cost) / p.units_per_box) : l.units * cost;
  }
  const avg = avgCost(p);
  return avg === null ? null : Math.round(l.units * avg);
}

function drawScanLines(highlightId) {
  const body = $('#scan-body');
  if (!body) return;
  const isIn = scanType === 'entrada';
  const isOut = ['transferencia', 'perda', 'saida_sem_venda'].includes(scanType);
  const isInv = scanType === 'inventario';
  $('#scan-head').innerHTML = `<tr><th>Produto</th>${isInv ? '<th class="num">No sistema</th>' : ''}<th class="num">Caixas</th><th class="num">Unid.</th><th class="num">Total un</th>
    ${isIn ? '<th>Custo</th><th class="num">Valor</th>' : ''}${isOut ? '<th class="num">Valor a custo (estim.)</th>' : ''}<th></th></tr>`;
  const cols = 5 + (isInv ? 1 : 0) + (isIn ? 2 : 0) + (isOut ? 1 : 0);
  if (!scanLines.length) {
    body.innerHTML = `<tr><td colspan="${cols}" class="empty">Nenhum item. Bipe o primeiro produto.</td></tr>`;
    $('#scan-foot').innerHTML = '';
    $('#scan-hint').innerHTML = '';
    return;
  }
  body.innerHTML = scanLines.map((l, idx) => {
    const p = productById(l.product_id);
    const upb = p.units_per_box;
    const cx = Math.floor(l.units / upb);
    const un = l.units - cx * upb;
    const value = scanLineValue(l);
    const needsOpening = isIn && !p.has_cost && p.stock_units > 0;
    const over = isOut ? outExcess(l) : null;
    return `<tr class="${over ? `row-${over.level}` : ''}" ${l.product_id === highlightId && !over ? 'style="background:var(--ok-soft)"' : ''}>
      <td>${esc(p.name)}<div class="small muted">${upb > 1 ? `Caixa c/ ${upb} un` : 'Unidade'}${p.barcode ? ` · <span class="mono">${esc(p.barcode)}</span>` : ''}
        ${!isIn ? ` · estoque ${boxesLabel(p.stock_units, upb)}` : ''}</div>
        ${over ? `<div class="small over-msg">⚠ ${esc(over.message)}</div>` : ''}</td>
      ${isInv ? `<td class="num nowrap">${boxesLabel(p.stock_units, upb)}</td>` : ''}
      <td class="num"><input type="number" min="0" value="${cx}" data-cx="${idx}" class="qty-input" ${upb <= 1 ? 'disabled' : ''}></td>
      <td class="num"><input type="number" min="0" value="${un}" data-un="${idx}" class="qty-input"></td>
      <td class="num"><strong>${l.units}</strong></td>
      ${isIn ? `<td class="nowrap"><input inputmode="decimal" placeholder="R$" value="${esc(l.cost)}" data-cost="${idx}" class="money-input">
        <select data-per="${idx}" class="per-select"><option value="caixa" ${l.cost_per === 'caixa' ? 'selected' : ''}>por caixa</option><option value="unidade" ${l.cost_per === 'unidade' ? 'selected' : ''}>por un</option></select></td>
        <td class="num nowrap">${value === null ? '<span class="muted">—</span>' : money(value)}</td>` : ''}
      ${isOut ? `<td class="num nowrap">${value === null ? '<span class="tag tag-low">sem custo</span>' : money(value)}</td>` : ''}
      <td><button class="btn-danger btn-sm" data-del="${idx}" aria-label="Remover">✕</button></td>
    </tr>
    ${needsOpening ? `<tr class="sub-row"><td colspan="${cols}">
      <span class="tag tag-low">sem custo</span> Este produto já tem <strong>${boxesLabel(p.stock_units, upb)}</strong> na câmara sem custo.
      Ele será valorizado <strong>pelo custo desta nota</strong>, ou informe o custo atual:
      <input inputmode="decimal" placeholder="R$ (opcional)" value="${esc(l.opening_cost)}" data-ocost="${idx}" class="money-input">
      <select data-oper="${idx}" class="per-select"><option value="unidade" ${l.opening_cost_per === 'unidade' ? 'selected' : ''}>por un</option><option value="caixa" ${l.opening_cost_per === 'caixa' ? 'selected' : ''}>por caixa</option></select>
    </td></tr>` : ''}`;
  }).join('');

  const totalUnits = scanLines.reduce((s, l) => s + l.units, 0);
  const values = scanLines.map(scanLineValue);
  const totalValue = values.reduce((s, v) => s + (v || 0), 0);
  $('#scan-foot').innerHTML = isInv ? '' : `<tr class="total-row"><td>${scanLines.length} produto(s)</td><td></td><td></td><td class="num">${totalUnits}</td>
    ${isIn ? `<td></td><td class="num nowrap">${money(totalValue)}</td>` : ''}${isOut ? `<td class="num nowrap">${money(totalValue)}</td>` : ''}<td></td></tr>`;
  const limit = A.options.note_threshold_cents;
  const excess = isOut ? scanLines.map(outExcess).filter(Boolean) : [];
  let hint = '';
  if (isOut && limit && totalValue > limit) hint = `Saída acima de ${money(limit)}: a observação é obrigatória.`;
  if (isIn && values.some((v) => v === 0)) hint = 'Há item com custo zero (bonificação): a observação é obrigatória.';
  $('#scan-hint').innerHTML = (excess.length ? `<div class="alert ${excess.some((x) => x.level === 'danger') ? 'alert-error' : 'alert-warn'}">
      <strong>Atenção: ${excess.length} produto(s) acima do disponível na câmara.</strong> Confira as linhas marcadas.</div>` : '')
    + (hint ? `<span class="tag tag-low">${esc(hint)}</span>` : '');

  const recompute = (idx) => {
    const p = productById(scanLines[idx].product_id);
    const cx = Math.max(0, Number($(`[data-cx="${idx}"]`).value) || 0);
    const un = Math.max(0, Number($(`[data-un="${idx}"]`).value) || 0);
    scanLines[idx].units = cx * p.units_per_box + un;
    drawScanLines();
  };
  $$('[data-cx]', body).forEach((i) => i.addEventListener('change', () => recompute(Number(i.dataset.cx))));
  $$('[data-un]', body).forEach((i) => i.addEventListener('change', () => recompute(Number(i.dataset.un))));
  $$('[data-cost]', body).forEach((i) => i.addEventListener('change', () => { scanLines[Number(i.dataset.cost)].cost = i.value; drawScanLines(); }));
  $$('[data-per]', body).forEach((i) => i.addEventListener('change', () => { scanLines[Number(i.dataset.per)].cost_per = i.value; drawScanLines(); }));
  $$('[data-ocost]', body).forEach((i) => i.addEventListener('change', () => { scanLines[Number(i.dataset.ocost)].opening_cost = i.value; }));
  $$('[data-oper]', body).forEach((i) => i.addEventListener('change', () => { scanLines[Number(i.dataset.oper)].opening_cost_per = i.value; }));
  $$('[data-del]', body).forEach((b) => b.addEventListener('click', () => { scanLines.splice(Number(b.dataset.del), 1); drawScanLines(); }));
}

// Saída maior que o disponível: acima do físico a saída é recusada; entre o disponível e o físico
// ela usa unidades já reservadas para pedidos de clientes.
function outExcess(l) {
  const p = productById(l.product_id);
  const free = Math.max(0, p.available_units ?? p.stock_units);
  if (l.units <= free) return null;
  const upb = p.units_per_box;
  if (l.units > p.stock_units) {
    return { level: 'danger', name: p.name, message: `Ultrapassa o estoque: há só ${boxesLabel(p.stock_units, upb)} na câmara. A saída não será aceita.` };
  }
  return {
    level: 'warn', name: p.name,
    message: `Ultrapassa o disponível: ${boxesLabel(free, upb)} livre; ${boxesLabel(p.reserved_units, upb)} reservado para pedidos de clientes.`,
  };
}

async function confirmScan() {
  const t = SCAN_TYPES[scanType];
  const note = $('#scan-note').value.trim();
  const val = (id) => ($(`#${id}`) ? $(`#${id}`).value : '');
  if (scanType === 'inventario') {
    if (!scanLines.length) return toast('Nenhum produto contado.', 'error');
    const resumo = scanLines.map((l) => { const p = productById(l.product_id); return `• ${p.name}: sistema ${p.stock_units} → contado ${l.units}`; }).join('\n');
    if (!confirm(`Aplicar contagem?\n${resumo}`)) return;
    await api('/api/admin/estoque/inventario', { method: 'POST', body: { counts: scanLines.map((l) => ({ product_id: l.product_id, counted_units: l.units })), note } });
  } else {
    const lines = scanLines.filter((l) => l.units > 0);
    if (!lines.length) return toast('Informe as quantidades.', 'error');
    const total = lines.reduce((s, l) => s + l.units, 0);
    if (scanType === 'entrada') {
      const missing = lines.find((l) => { const c = parseMoney(l.cost); return c === null || Number.isNaN(c); });
      if (missing) return toast(`Informe o custo de "${productById(missing.product_id).name}".`, 'error');
      const value = lines.reduce((s, l) => s + scanLineValue(l), 0);
      if (!confirm(`${t.button}: ${lines.length} produto(s), ${total} unidades, ${money(value)} a custo?`)) return;
      await api('/api/admin/estoque/entrada', {
        method: 'POST',
        body: {
          lines: lines.map((l) => ({ product_id: l.product_id, units: l.units, cost: l.cost, cost_per: l.cost_per, opening_cost: l.opening_cost, opening_cost_per: l.opening_cost_per })),
          document: val('scan-doc'), supplier: val('scan-supplier'), note,
        },
      });
    } else {
      if (scanType === 'transferencia' && !val('scan-location')) return toast('Escolha a loja de destino.', 'error');
      if (scanType === 'perda' && !val('scan-reason')) return toast('Escolha o motivo da perda.', 'error');
      if (scanType === 'saida_sem_venda' && !val('scan-subtype')) return toast('Escolha o tipo da saída.', 'error');
      const excess = lines.map(outExcess).filter(Boolean);
      const blocked = excess.filter((x) => x.level === 'danger');
      if (blocked.length) return toast(`Quantidade maior que o estoque da câmara: ${blocked.map((x) => x.name).join(', ')}.`, 'error');
      const warn = excess.length ? `\n\nATENÇÃO: acima do disponível (vai usar o que está reservado para pedidos):\n${excess.map((x) => `• ${x.name}`).join('\n')}` : '';
      if (!confirm(`${t.button}: ${lines.length} produto(s), ${total} unidades?${warn}`)) return;
      await api('/api/admin/estoque/saida', {
        method: 'POST',
        body: {
          type: scanType, lines: lines.map((l) => ({ product_id: l.product_id, units: l.units })),
          location_id: val('scan-location'), reason_id: val('scan-reason'), subtype: val('scan-subtype'), customer_id: val('scan-customer'),
          document: val('scan-doc'), note,
        },
      });
    }
  }
  toast('Estoque atualizado!', 'ok');
  scanLines = [];
  renderScanner(scanType);
}

// ======================= ESTOQUE =======================
let stockSearch = '';
async function renderStock() {
  await loadProducts();
  const uncosted = A.products.filter((p) => p.stock_units > 0 && !p.has_cost).length;
  const totalCost = A.products.reduce((s, p) => s + (p.has_cost ? p.stock_value_cents : 0), 0);
  const totalB2b = A.products.reduce((s, p) => s + p.stock_units * p.unit_price_cents, 0);
  const totalRetail = A.products.reduce((s, p) => s + p.stock_units * (p.retail_price_cents ?? p.unit_price_cents), 0);
  const totalUnits = A.products.reduce((s, p) => s + p.stock_units, 0);
  app.innerHTML = `
    <div class="section-head"><h1>Estoque da câmara</h1><span class="spacer"></span>
      <input type="search" id="stock-search" placeholder="Buscar…" style="max-width:240px" value="${esc(stockSearch)}">
      <button class="btn-secondary" id="btn-stock-csv">Exportar planilha</button>
      ${uncosted ? `<button class="btn-secondary" id="btn-opening">Informar custo inicial (${uncosted})</button>` : ''}
      <button id="btn-count">Fazer inventário</button></div>
    <div class="grid grid-4" style="margin-bottom:14px">
      <div class="card stat"><div class="label">Estoque a custo</div><div class="value">${money(totalCost)}</div><div class="small muted">${totalUnits.toLocaleString('pt-BR')} un na câmara</div></div>
      <div class="card stat"><div class="label">Faturamento potencial (B2B)</div><div class="value">${money(totalB2b)}</div><div class="small muted">${money(totalB2b - totalCost)} acima do custo</div></div>
      <div class="card stat"><div class="label">Faturamento potencial (varejo)</div><div class="value">${money(totalRetail)}</div><div class="small muted">se tudo fosse vendido no balcão</div></div>
    </div>
    <p class="small muted">Físico = o que está na câmara. Reservado = pedidos novos/confirmados ainda não separados. Disponível = o que o cliente consegue pedir.</p>
    <div class="card" style="padding:0"><div class="table-wrap"><table>
      <thead><tr><th>Produto</th><th class="num">Físico</th><th class="num hide-sm">Reservado</th><th class="num">Disponível</th>
        <th class="num">Custo médio</th><th class="num">Valor a custo</th><th></th><th></th></tr></thead>
      <tbody id="stock-body"></tbody></table></div></div>`;
  const draw = () => {
    const term = stockSearch.toLowerCase();
    const list = A.products.filter((p) => (p.active || p.stock_units) && (!term || p.name.toLowerCase().includes(term)
      || (p.barcode || '').includes(term) || (p.box_barcode || '').includes(term) || p.category.toLowerCase().includes(term)));
    $('#stock-body').innerHTML = list.map((p) => {
      const avg = avgCost(p);
      return `
      <tr>
        <td>${esc(p.name)}<div class="small muted">${esc(productPath(p))}${p.barcode ? ` · <span class="mono">${esc(p.barcode)}</span>` : ''}</div></td>
        <td class="num nowrap">${boxesLabel(p.stock_units, p.units_per_box)}<div class="small muted">${p.stock_units} un</div></td>
        <td class="num nowrap hide-sm">${p.reserved_units ? boxesLabel(p.reserved_units, p.units_per_box) : '—'}</td>
        <td class="num nowrap"><strong>${boxesLabel(p.available_units, p.units_per_box)}</strong></td>
        <td class="num nowrap">${avg === null ? '—' : `${moneyPrecise(avg)}<div class="small muted">${money(avg * p.units_per_box)}/cx</div>`}</td>
        <td class="num nowrap">${p.stock_units > 0 && !p.has_cost ? '<span class="tag tag-low">sem custo</span>' : money(p.stock_value_cents)}</td>
        <td>${stockTag(p)}</td>
        <td><button class="btn-secondary btn-sm" data-hist="${p.id}">Histórico</button></td>
      </tr>`;
    }).join('') || '<tr><td colspan="8" class="empty">Nenhum produto.</td></tr>';
    $$('[data-hist]').forEach((b) => b.addEventListener('click', () => { movFilter = { product_id: b.dataset.hist }; setView('movimentos'); }));
  };
  draw();
  $('#stock-search').addEventListener('input', (e) => { stockSearch = e.target.value; draw(); });
  productSuggest($('#stock-search'), {
    products: () => A.products.filter((p) => p.active || p.stock_units),
    detail: (p) => `disp.: ${boxesLabel(p.available_units, p.units_per_box)}`,
    onPick: (p) => { stockSearch = p.name; draw(); },
  });
  $('#btn-stock-csv').addEventListener('click', () => downloadUrl('/api/admin/produtos.csv'));
  $('#btn-count').addEventListener('click', () => { scanType = 'inventario'; setView('movimentar'); });
  const op = $('#btn-opening');
  if (op) op.addEventListener('click', () => guard(openOpeningCost));
}

// Custo inicial dos produtos que têm saldo e não têm custo (dados antigos ou sobra antes da 1ª entrada).
async function openOpeningCost() {
  const { products } = await api('/api/admin/estoque/sem-custo');
  if (!products.length) return toast('Nenhum produto sem custo.', 'ok');
  const m = openModal(`
    <div class="modal-head"><h2>Custo inicial</h2><button class="modal-close" data-close>×</button></div>
    <p class="small">Estes produtos têm estoque mas o sistema não sabe quanto custaram. Informe o custo de cada um:
      o sistema lança um <strong>custo inicial</strong> que valoriza o saldo <strong>sem mudar as unidades</strong>.
      Se preferir, deixe para a próxima entrada: o custo da nota será usado.</p>
    <div class="table-wrap"><table>
      <thead><tr><th>Produto</th><th class="num">Saldo</th><th>Custo</th><th></th></tr></thead>
      <tbody>${products.map((p) => `
        <tr data-row="${p.id}">
          <td>${esc(p.name)}<div class="small muted">${esc(productPath(p))}${p.last_entry_unit_cost ? ` · última entrada: ${moneyPrecise(p.last_entry_unit_cost)}/un` : ''}</div></td>
          <td class="num nowrap">${boxesLabel(p.stock_units, p.units_per_box)}</td>
          <td class="nowrap"><input inputmode="decimal" placeholder="R$" class="money-input" data-oc="${p.id}">
            <select class="per-select" data-ocp="${p.id}"><option value="caixa">por caixa</option><option value="unidade">por un</option></select></td>
          <td><button class="btn-sm" data-save="${p.id}">Salvar</button></td>
        </tr>`).join('')}</tbody>
    </table></div>
    <div class="row" style="margin-top:12px"><button class="btn-secondary" data-close>Fechar</button></div>`, { wide: true });
  $$('[data-save]', m).forEach((b) => b.addEventListener('click', () => guard(async () => {
    const id = b.dataset.save;
    const cost = $(`[data-oc="${id}"]`, m).value;
    if (parseMoney(cost) === null) return toast('Informe o custo.', 'error');
    await api('/api/admin/estoque/custo-inicial', { method: 'POST', body: { product_id: Number(id), cost, cost_per: $(`[data-ocp="${id}"]`, m).value } });
    $(`[data-row="${id}"]`, m).remove();
    toast('Custo inicial lançado.', 'ok');
    if (!$('[data-row]', m)) { closeModal(); }
    if (A.view === 'estoque') renderStock();
    if (A.view === 'painel') renderDashboard();
  })));
}

// ======================= HISTÓRICO =======================
let movFilter = {};
function movDetail(m) {
  const parts = [];
  if (m.location_name) parts.push(`→ ${m.location_name}`);
  if (m.reason_name) parts.push(m.reason_name);
  if (m.subtype_label) parts.push(m.subtype_label);
  if (m.customer_name) parts.push(m.customer_name);
  if (m.supplier) parts.push(m.supplier);
  return parts.join(' · ');
}

async function renderMovements() {
  await loadProducts();
  const qs = new URLSearchParams(Object.entries(movFilter).filter(([, v]) => v)).toString();
  const { movements } = await api(`/api/admin/estoque/movimentos${qs ? `?${qs}` : ''}`);
  app.innerHTML = `
    <div class="section-head"><h1>Histórico de movimentações</h1><span class="spacer"></span>
      <button class="btn-secondary" id="btn-mov-csv">Exportar planilha</button></div>
    <p class="small muted">Lançamentos nunca são editados nem apagados. Para corrigir, use <strong>Estornar</strong>: o sistema lança o contrário, pelo mesmo valor.</p>
    <form class="card" id="mov-filter">
      <div class="form-grid">
        <div class="field"><label>Produto</label><input type="search" id="mov-product" placeholder="Todos — digite para buscar" value="${esc(productById(movFilter.product_id)?.name || '')}">
          <input type="hidden" name="product_id" value="${esc(movFilter.product_id || '')}"></div>
        <div class="field"><label>Tipo</label><select name="type"><option value="">Todos</option>${Object.entries(MOV_LABEL).map(([k, v]) => `<option value="${k}" ${k === movFilter.type ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
        <div class="field"><label>De</label><input type="date" name="from" value="${esc(movFilter.from || '')}"></div>
        <div class="field"><label>Até</label><input type="date" name="to" value="${esc(movFilter.to || '')}"></div>
      </div>
      <div class="row"><button type="submit">Filtrar</button><button type="button" class="btn-secondary" id="btn-mov-clear">Limpar</button></div>
    </form>
    <div class="card" style="padding:0"><div class="table-wrap"><table>
      <thead><tr><th>#</th><th>Data</th><th>Tipo</th><th>Produto</th><th class="num">Qtd</th><th class="num">Valor</th><th class="num hide-sm">Saldo</th>
        <th class="hide-sm">Documento / obs.</th><th class="hide-sm">Usuário</th><th></th></tr></thead>
      <tbody>${movements.map((m) => `
        <tr>
          <td class="small muted">${m.id}</td>
          <td class="nowrap">${fmtDate(m.created_at)}</td>
          <td>${esc(MOV_LABEL[m.type] || m.type)}${m.type === 'estorno' ? `<div class="small muted">de #${m.reverses_movement_id ?? '?'}${m.reverses_type ? ` (${esc(MOV_LABEL[m.reverses_type] || m.reverses_type)})` : ''}</div>` : ''}
            ${movDetail(m) ? `<div class="small muted">${esc(movDetail(m))}</div>` : ''}</td>
          <td>${esc(m.product_name)}</td>
          <td class="num nowrap ${m.quantity > 0 ? 'qty-pos' : m.quantity < 0 ? 'qty-neg' : ''}">${m.quantity > 0 ? '+' : ''}${m.quantity ? boxesLabel(m.quantity, m.units_per_box) : '—'}</td>
          <td class="num nowrap">${m.value_cents === null ? '<span class="muted small">sem custo</span>' : money(m.value_cents)}
            ${m.revenue_cents !== null ? `<div class="small muted">receita ${money(m.revenue_cents)}</div>` : ''}</td>
          <td class="num nowrap hide-sm">${m.balance_after} un${m.value_after_cents !== null ? `<div class="small muted">${money(m.value_after_cents)}</div>` : ''}</td>
          <td class="hide-sm small">${m.order_id ? `<button class="btn-link" data-order="${m.order_id}">Pedido #${m.order_id}</button>` : esc(m.document || '')}${m.note ? `<div class="muted">${esc(m.note)}</div>` : ''}</td>
          <td class="hide-sm small">${esc(m.created_by || '')}</td>
          <td>${m.reversed_by ? `<span class="tag tag-cancelado">estornado #${m.reversed_by}</span>`
            : (m.type !== 'estorno' && m.type !== 'saida_pedido' ? `<button class="btn-danger btn-sm" data-rev="${m.id}">Estornar</button>` : '')}</td>
        </tr>`).join('') || '<tr><td colspan="10" class="empty">Nenhuma movimentação encontrada.</td></tr>'}
      </tbody></table></div></div>`;
  const form = $('#mov-filter');
  const movProduct = $('#mov-product');
  const movProductId = $('input[name=product_id]', form);
  movProduct.addEventListener('input', () => { movProductId.value = ''; });
  productSuggest(movProduct, {
    products: () => A.products,
    onPick: (p) => { movProductId.value = p.id; form.requestSubmit(); },
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (movProduct.value.trim() && !movProductId.value) {
      const [first, second] = matchProducts(A.products, movProduct.value, 2);
      if (!first || second) return toast('Escolha o produto na lista que aparece ao digitar.', 'error');
      movProductId.value = first.id;
    }
    movFilter = formData(form);
    guard(renderMovements);
  });
  $('#btn-mov-clear').addEventListener('click', () => { movFilter = {}; guard(renderMovements); });
  $('#btn-mov-csv').addEventListener('click', () => downloadUrl(`/api/admin/estoque/movimentos.csv${qs ? `?${qs}` : ''}`));
  $$('[data-order]').forEach((b) => b.addEventListener('click', () => guard(() => openOrder(Number(b.dataset.order)))));
  $$('[data-rev]').forEach((b) => b.addEventListener('click', () => openReverse(movements.find((x) => x.id === Number(b.dataset.rev)))));
}

function openReverse(mv) {
  const m = openModal(`
    <div class="modal-head"><h2>Estornar lançamento #${mv.id}</h2><button class="modal-close" data-close>×</button></div>
    <p><strong>${esc(MOV_LABEL[mv.type] || mv.type)}</strong> · ${esc(mv.product_name)} · ${mv.quantity ? boxesLabel(mv.quantity, mv.units_per_box) : ''}
      ${mv.value_cents !== null ? ` · ${money(mv.value_cents)}` : ''}<br><span class="small muted">${fmtDate(mv.created_at)} ${esc(movDetail(mv))}</span></p>
    <p class="small">O estorno lança o contrário deste lançamento (unidades e <strong>o mesmo valor</strong>). O original continua no histórico.</p>
    <form id="form-rev">
      <div class="field"><label for="rev-reason">Motivo do estorno *</label><input id="rev-reason" name="reason" required placeholder="Ex.: lançado no produto errado"></div>
      <div class="row"><button type="submit" class="btn-danger">Estornar</button><button type="button" class="btn-secondary" data-close>Cancelar</button></div>
    </form>`);
  const form = $('#form-rev', m);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitWith(form, async (data) => {
      await api(`/api/admin/estoque/movimentos/${mv.id}/estornar`, { method: 'POST', body: data });
      toast('Estorno lançado.', 'ok');
      closeModal();
      renderMovements();
    });
  });
}

// ======================= PRODUTOS =======================
let productSearch = '';
async function renderProducts() {
  await loadProducts();
  app.innerHTML = `
    <div class="section-head"><h1>Produtos</h1><span class="spacer"></span>
      <input type="search" id="prod-search" placeholder="Buscar nome ou código…" style="max-width:240px" value="${esc(productSearch)}">
      <button class="btn-secondary" id="btn-catalog">Catálogo Oggi 2026</button>
      <button class="btn-secondary" id="btn-upb">Unidades por caixa</button>
      <button class="btn-secondary" id="btn-import">Importar planilha</button>
      <button id="btn-new-product">+ Novo produto</button></div>
    <div class="card" style="padding:0"><div class="table-wrap"><table>
      <thead><tr><th></th><th>Produto</th><th class="hide-sm">Código un. / caixa</th><th class="num">Un/cx</th><th class="num">Preço un</th><th class="num">Preço cx</th>
        <th class="num hide-sm">Varejo</th><th class="hide-sm">Venda</th><th></th></tr></thead>
      <tbody id="prod-body"></tbody></table></div></div>`;
  const draw = () => {
    const term = productSearch.toLowerCase();
    const list = A.products.filter((p) => !term || p.name.toLowerCase().includes(term) || p.category.toLowerCase().includes(term)
      || (p.barcode || '').includes(term) || (p.box_barcode || '').includes(term) || (p.sku || '').toLowerCase().includes(term));
    $('#prod-body').innerHTML = list.map((p) => `
      <tr class="clickable" data-id="${p.id}" ${p.active ? '' : 'style="opacity:.5"'}>
        <td style="width:52px">${thumb(p)}</td>
        <td>${esc(p.name)}<div class="small muted">${esc(productPath(p))}${p.sku ? ` · ${esc(p.sku)}` : ''}${p.active ? '' : ' · INATIVO'}</div></td>
        <td class="hide-sm mono small">${esc(p.barcode || '—')}<br>${esc(p.box_barcode || '—')}</td>
        <td class="num">${p.units_per_box}</td>
        <td class="num nowrap">${money(p.unit_price_cents)}</td>
        <td class="num nowrap">${money(p.box_price_cents)}</td>
        <td class="num nowrap hide-sm">${p.retail_price_cents === null ? '—' : money(p.retail_price_cents)}</td>
        <td class="small hide-sm">${[p.sell_box ? 'Caixa' : '', p.sell_unit ? 'Unidade' : ''].filter(Boolean).join(' + ')}</td>
        <td><button class="btn-secondary btn-sm">Editar</button></td>
      </tr>`).join('') || '<tr><td colspan="9" class="empty">Nenhum produto. Carregue o Catálogo Oggi 2026, cadastre um produto ou importe uma planilha.</td></tr>';
    $$('#prod-body tr[data-id]').forEach((tr) => tr.addEventListener('click', () => openProductForm(productById(tr.dataset.id))));
  };
  draw();
  $('#prod-search').addEventListener('input', (e) => { productSearch = e.target.value; draw(); });
  productSuggest($('#prod-search'), {
    products: () => A.products,
    detail: (p) => `${money(p.unit_price_cents)}/un${p.active ? '' : ' · inativo'}`,
    onPick: (p) => { productSearch = p.name; draw(); },
  });
  $('#btn-new-product').addEventListener('click', () => openProductForm(null));
  $('#btn-import').addEventListener('click', openImport);
  $('#btn-catalog').addEventListener('click', openCatalogLoader);
  $('#btn-upb').addEventListener('click', openUnitsPerBox);
}

function openProductForm(p, preset = {}, onSaved) {
  const v = p || { units_per_box: 1, sell_box: 1, sell_unit: 1, active: 1, min_stock: 0, category: '', retail_price_cents: null, ...preset };
  const categories = [...new Set(A.products.map((x) => x.category))];
  const types = [...new Set([...PRODUCT_TYPES, ...A.products.map((x) => x.product_type).filter(Boolean)])];
  // preço da caixa calculado (unidade × quantidade) fica vazio: assim acompanha mudanças de preço e de unidades/caixa
  const boxDerived = !p || v.box_price_cents === v.unit_price_cents * v.units_per_box;
  let pendingImage = null;
  const m = openModal(`
    <div class="modal-head"><h2>${p ? 'Editar produto' : 'Novo produto'}</h2><button class="modal-close" data-close>×</button></div>
    <form id="form-product">
      <div class="product-photo">
        <div id="photo-preview">${v.image_url ? `<img src="${esc(v.image_url)}" alt="Foto do produto">` : '<span class="muted small">Sem foto</span>'}</div>
        <div>
          <label class="btn btn-secondary btn-sm" for="photo-file">${v.image_url ? 'Trocar foto' : 'Adicionar foto'}</label>
          <input type="file" id="photo-file" accept="image/*" class="hidden">
          ${v.image_url ? '<button type="button" class="btn-link small" id="photo-remove">Remover foto</button>' : ''}
          <p class="small muted" style="margin:6px 0 0">A foto aparece no catálogo do cliente. Pode ser tirada pelo celular.</p>
        </div>
      </div>
      <div class="field"><label>Nome *</label><input name="name" required value="${esc(v.name || '')}"></div>
      <div class="form-grid">
        <div class="field"><label>Tipo</label><input name="product_type" list="type-list" value="${esc(v.product_type || '')}" placeholder="Picolés, Potes… (vazio = pelo nome)"><datalist id="type-list">${types.map((c) => `<option value="${esc(c)}">`).join('')}</datalist></div>
        <div class="field"><label>Linha</label><input name="category" list="cat-list" value="${esc(v.category || '')}" placeholder="Sensa, Clássicos, Disney…"><datalist id="cat-list">${categories.map((c) => `<option value="${esc(c)}">`).join('')}</datalist></div>
        <div class="field"><label>SKU / código interno</label><input name="sku" value="${esc(v.sku || '')}"></div>
        <div class="field"><label>Código de barras da UNIDADE (EAN)</label><input name="barcode" class="mono" value="${esc(v.barcode || '')}" placeholder="Bipe aqui"></div>
        <div class="field"><label>Código de barras da CAIXA (DUN)</label><input name="box_barcode" class="mono" value="${esc(v.box_barcode || '')}" placeholder="Bipe aqui (opcional)"></div>
        <div class="field"><label>Unidades por caixa *</label><input name="units_per_box" type="number" min="1" required value="${v.units_per_box}"></div>
        <div class="field"><label>Estoque mínimo (unidades)</label><input name="min_stock" type="number" min="0" value="${v.min_stock}"></div>
        <div class="field"><label>Preço B2B da unidade (R$)</label><input name="unit_price" inputmode="decimal" value="${centsToInput(v.unit_price_cents)}"></div>
        <div class="field"><label>Preço B2B da caixa (R$)</label><input name="box_price" inputmode="decimal" value="${boxDerived ? '' : centsToInput(v.box_price_cents)}" placeholder="Vazio = unidade × quantidade"></div>
        <div class="field"><label>Preço de varejo no balcão (R$)</label><input name="retail_price" inputmode="decimal" value="${v.retail_price_cents === null || v.retail_price_cents === undefined ? '' : centsToInput(v.retail_price_cents)}" placeholder="Opcional"></div>
      </div>
      <div class="field"><label>Descrição (aparece para o cliente)</label><input name="description" value="${esc(v.description || '')}"></div>
      <div class="row" style="margin-bottom:14px">
        <label class="check"><input type="checkbox" name="sell_box" ${v.sell_box ? 'checked' : ''}> Vende caixa fechada</label>
        <label class="check"><input type="checkbox" name="sell_unit" ${v.sell_unit ? 'checked' : ''}> Vende unidade avulsa</label>
        <label class="check"><input type="checkbox" name="active" ${v.active ? 'checked' : ''}> Ativo (aparece no catálogo)</label>
      </div>
      ${p ? `<p class="small muted">Estoque atual: ${boxesLabel(p.stock_units, p.units_per_box)} (${p.stock_units} un)${avgCost(p) !== null ? ` · custo médio ${moneyPrecise(avgCost(p))}/un` : ''}. Para alterar o estoque use “Entrada / Saída”.</p>` : ''}
      <div class="row"><button type="submit">Salvar</button><button type="button" class="btn-secondary" data-close>Cancelar</button>
        ${p ? '<span style="flex:1"></span><button type="button" class="btn-danger" id="btn-delete-product">Excluir produto</button>' : ''}</div>
    </form>`);
  // leitores de código de barras enviam Enter: não submeter o form ao bipar
  $$('input[name=barcode], input[name=box_barcode]', m).forEach((i) => i.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); }));
  const del = $('#btn-delete-product', m);
  if (del) del.addEventListener('click', () => guard(async () => {
    if (!confirm(`Excluir "${p.name}"? Só é possível se o produto nunca teve estoque nem pedidos.`)) return;
    await api(`/api/admin/produtos/${p.id}`, { method: 'DELETE' });
    toast('Produto excluído.', 'ok');
    closeModal();
    renderProducts();
  }));

  const uploadImage = async (productId, img) => {
    const r = await api(`/api/admin/produtos/${productId}/imagem`, { method: 'PUT', body: { mime: img.mime, data: img.data } });
    return r.product;
  };
  $('#photo-file', m).addEventListener('change', (e) => guard(async () => {
    const file = e.target.files[0];
    if (!file) return;
    const img = await resizeImage(file);
    $('#photo-preview', m).innerHTML = `<img src="${img.preview}" alt="Foto do produto">`;
    if (p) {
      await uploadImage(p.id, img);
      toast('Foto salva.', 'ok');
      await loadProducts();
    } else {
      pendingImage = img; // envia depois de criar o produto
    }
  }));
  const rm = $('#photo-remove', m);
  if (rm) rm.addEventListener('click', () => guard(async () => {
    await api(`/api/admin/produtos/${p.id}/imagem`, { method: 'DELETE' });
    $('#photo-preview', m).innerHTML = '<span class="muted small">Sem foto</span>';
    rm.remove();
    toast('Foto removida.', 'ok');
  }));

  const form = $('#form-product', m);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitWith(form, async (data) => {
      let r = p
        ? await api(`/api/admin/produtos/${p.id}`, { method: 'PUT', body: data })
        : await api('/api/admin/produtos', { method: 'POST', body: data });
      if (pendingImage) r = { product: await uploadImage(r.product.id, pendingImage) };
      toast('Produto salvo.', 'ok');
      closeModal();
      if (onSaved) await onSaved(r.product);
      else renderProducts();
    });
  });
}

function openCatalogLoader() {
  const m = openModal(`
    <div class="modal-head"><h2>Catálogo Oggi 2026</h2><button class="modal-close" data-close>×</button></div>
    <p>Cadastra os <strong>90 produtos</strong> do catálogo 2026 (Netflix, Disney, Festa no Palito, Hello Kitty, Frutos, Fazenda, Delícia,
      Sabores Regionais, Clássicos, Sensa, potes, Açaí, Top Sundae, Giratto e Sensa Bombom), <strong>com foto</strong>,
      preço do catálogo (B2B e varejo) e unidades por caixa.</p>
    <ul class="small">
      <li>Produtos que já existem (mesmo nome ou SKU <span class="mono">OG26-…</span>) <strong>não são alterados</strong>. Se estiverem sem foto, recebem a foto do catálogo.</li>
      <li>Os produtos entram <strong>sem código de barras e sem estoque</strong>. Bipe os códigos na tela de cada produto ou pela planilha
        (baixe o modelo em “Importar planilha”: ele vem com todos os produtos e o SKU de cada um).</li>
      <li>Unidades por caixa: picolés 39 (Sensa 20, Clássicos 33, Disney e Demogorgon 24), potes 4, Top Sundae 16, Giratto 18, bombons 12. Confira em “Unidades por caixa”.</li>
    </ul>
    <div id="catalog-result"></div>
    <div class="row" style="margin-top:12px"><button id="btn-load-catalog">Carregar catálogo</button><button class="btn-secondary" data-close>Fechar</button></div>`);
  $('#btn-load-catalog', m).addEventListener('click', () => guard(async () => {
    const btn = $('#btn-load-catalog', m);
    btn.disabled = true;
    try {
      const r = await api('/api/admin/produtos/catalogo-oggi', { method: 'POST', body: {} });
      $('#catalog-result', m).innerHTML = `<div class="alert alert-ok">${r.created} produtos criados · ${r.existing} já existiam · ${r.images} fotos adicionadas.</div>`;
      if (A.view === 'produtos') await renderProducts();
    } finally {
      btn.disabled = false;
    }
  }));
}

function openUnitsPerBox() {
  const cats = new Map();
  for (const p of A.products) {
    const c = cats.get(p.category) || { name: p.category, values: new Set(), count: 0 };
    c.values.add(p.units_per_box);
    c.count++;
    cats.set(p.category, c);
  }
  const list = [...cats.values()].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  const m = openModal(`
    <div class="modal-head"><h2>Unidades por caixa</h2><button class="modal-close" data-close>×</button></div>
    <p class="small">Defina quantas unidades vêm em cada caixa fechada, por linha. Para um produto diferente dentro da linha, ajuste na tela do produto.
      O estoque não muda (ele é guardado em unidades); o preço da caixa calculado acompanha.</p>
    <div class="table-wrap"><table>
      <thead><tr><th>Linha / categoria</th><th class="num">Produtos</th><th class="num">Atual</th><th>Nova quantidade</th></tr></thead>
      <tbody>${list.map((c, i) => `
        <tr><td>${esc(c.name)}</td><td class="num">${c.count}</td>
          <td class="num">${c.values.size === 1 ? [...c.values][0] : `vários (${[...c.values].sort((a, b) => a - b).join(', ')})`}</td>
          <td class="nowrap"><input type="number" min="1" class="qty-input" data-upb="${i}" value="${c.values.size === 1 ? [...c.values][0] : ''}">
            <button class="btn-sm" data-apply="${i}">Aplicar</button></td></tr>`).join('')}</tbody>
    </table></div>
    <div class="row" style="margin-top:12px"><button class="btn-secondary" data-close>Fechar</button></div>`, { wide: true });
  $$('[data-apply]', m).forEach((b) => b.addEventListener('click', () => guard(async () => {
    const i = Number(b.dataset.apply);
    const upb = Number($(`[data-upb="${i}"]`, m).value);
    if (!Number.isInteger(upb) || upb < 1) return toast('Informe um número inteiro.', 'error');
    const r = await api('/api/admin/produtos/unidades-por-caixa', { method: 'POST', body: { category: list[i].name, units_per_box: upb } });
    toast(`${list[i].name}: ${r.updated} produto(s) com ${upb} un/caixa.`, 'ok');
    if (A.view === 'produtos') await renderProducts();
    else await loadProducts();
  })));
}

function openImport() {
  const m = openModal(`
    <div class="modal-head"><h2>Importar produtos</h2><button class="modal-close" data-close>×</button></div>
    <ol class="small" style="padding-left:18px">
      <li><button class="btn-link" id="btn-template">Baixe a planilha modelo (Excel)</button>. Se você já tem produtos cadastrados, ela vem com eles preenchidos.</li>
      <li>Preencha uma linha por produto. A aba “Como preencher” explica cada coluna.</li>
      <li>Salve e escolha o arquivo abaixo.</li>
    </ol>
    <p class="small muted">Produtos com o mesmo código de barras são <strong>atualizados</strong>; os outros são criados. O estoque <strong>não</strong> é alterado: para lançar o estoque use “Entrada / Saída”.</p>
    <input type="file" id="import-file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv">
    <div id="import-result" style="margin-top:12px"></div>
    <div class="row" style="margin-top:12px"><button id="btn-do-import">Importar</button><button class="btn-secondary" data-close>Fechar</button></div>`);
  $('#btn-template', m).addEventListener('click', () => downloadUrl('/api/admin/produtos/modelo.xlsx'));
  $('#btn-do-import', m).addEventListener('click', () => guard(async () => {
    const file = $('#import-file', m).files[0];
    if (!file) return toast('Escolha um arquivo.', 'error');
    const buf = await file.arrayBuffer();
    let body;
    if (/\.xlsx$/i.test(file.name)) {
      let bin = '';
      const bytes = new Uint8Array(buf);
      for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(k, k + 0x8000));
      body = { xlsx: btoa(bin) };
    } else if (/\.xls$/i.test(file.name)) {
      return toast('Arquivo .xls antigo: no Excel use "Salvar como" → "Pasta de Trabalho do Excel (.xlsx)".', 'error');
    } else {
      let text = new TextDecoder('utf-8').decode(buf);
      if (text.includes('\uFFFD')) text = new TextDecoder('windows-1252').decode(buf); // Excel em PT-BR
      body = { csv: text };
    }
    const r = await api('/api/admin/produtos/importar', { method: 'POST', body });
    $('#import-result', m).innerHTML = `
      <div class="alert ${r.errors.length ? 'alert-warn' : 'alert-ok'}">${r.created} criados · ${r.updated} atualizados${r.errors.length ? ` · ${r.errors.length} com erro` : ''}</div>
      ${r.errors.length ? `<ul class="small">${r.errors.slice(0, 50).map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}`;
    // o modal fica no <body>, então dá para atualizar a lista ao fundo
    if (A.view === 'produtos') await renderProducts();
    else await loadProducts();
  }));
}

// ======================= CLIENTES =======================
async function renderCustomers() {
  const { customers } = await api('/api/admin/clientes');
  refreshBadges();
  app.innerHTML = `
    <div class="section-head"><h1>Clientes</h1><span class="spacer"></span>
      <input type="search" id="cust-search" placeholder="Buscar…" style="max-width:240px">
      <button id="btn-new-customer">+ Cadastrar cliente</button></div>
    <p class="small muted">Envie o link <strong class="mono">${esc(location.origin)}/</strong> para seus clientes se cadastrarem e fazerem pedidos.</p>
    <div class="card" style="padding:0"><div class="table-wrap"><table>
      <thead><tr><th>Cliente</th><th class="hide-sm">Contato</th><th class="num">Pedidos</th><th>Situação</th><th></th></tr></thead>
      <tbody id="cust-body"></tbody></table></div></div>`;
  const draw = (term = '') => {
    const t = term.toLowerCase();
    const list = customers.filter((c) => !t || `${c.razao_social} ${c.nome_fantasia || ''} ${c.cnpj} ${c.cidade || ''}`.toLowerCase().includes(t));
    $('#cust-body').innerHTML = list.map((c) => `
      <tr>
        <td><strong>${esc(c.nome_fantasia || c.razao_social)}</strong><div class="small muted">${esc(c.razao_social)} · ${docLabel(c.cnpj)} ${esc(fmtCnpj(c.cnpj))}</div>
          ${c.allowed_lines ? `<div class="small"><span class="tag tag-low">vê só: ${esc(c.allowed_lines.map((x) => x.replace('|', ' › ')).join(', '))}</span></div>` : ''}</td>
        <td class="hide-sm small">${esc(c.contato || '')} ${esc(c.telefone || '')}<div class="muted">${esc(c.cidade || '')}</div></td>
        <td class="num">${c.order_count}</td>
        <td>${statusTag(c.status)}</td>
        <td class="nowrap">
          ${c.status === 'pendente' ? `<button class="btn-ok btn-sm" data-approve="${c.id}">Aprovar</button>` : ''}
          <button class="btn-secondary btn-sm" data-crm="${c.id}">CRM</button>
          <button class="btn-secondary btn-sm" data-edit="${c.id}">Editar</button>
        </td>
      </tr>`).join('') || '<tr><td colspan="5" class="empty">Nenhum cliente ainda.</td></tr>';
    $$('[data-approve]').forEach((b) => b.addEventListener('click', () => guard(async () => {
      await api(`/api/admin/clientes/${b.dataset.approve}`, { method: 'PUT', body: { status: 'ativo' } });
      toast('Cliente aprovado! Avise pelo WhatsApp que já pode pedir.', 'ok');
      renderCustomers();
    })));
    $$('[data-crm]').forEach((b) => b.addEventListener('click', () => { CRM.customer = Number(b.dataset.crm); setView('crm'); }));
    $$('[data-edit]').forEach((b) => b.addEventListener('click', () => guard(() => openCustomerForm(customers.find((c) => c.id === Number(b.dataset.edit))))));
  };
  draw();
  $('#cust-search').addEventListener('input', (e) => draw(e.target.value));
  $('#btn-new-customer').addEventListener('click', () => guard(() => openCustomerForm(null)));
}

// Linhas liberadas: árvore Tipo › Linha. Tipo marcado inteiro = "Tipo" (inclui linhas novas);
// só algumas linhas = "Tipo|Linha". Tudo marcado = sem restrição (null).
function allowedLinesHtml(tree, allowed) {
  const has = (key) => !allowed || allowed.includes(key);
  return tree.map(({ type, lines }) => {
    const whole = has(type);
    return `<div class="lines-type">
      <label class="check"><input type="checkbox" data-ltype="${esc(type)}" ${whole || lines.every((l) => has(`${type}|${l}`)) ? 'checked' : ''}> <strong>${esc(type)}</strong></label>
      ${lines.length > 1 || lines[0] !== type ? `<div class="lines-sub">${lines.map((l) => `<label class="check"><input type="checkbox" data-lline="${esc(`${type}|${l}`)}" ${whole || has(`${type}|${l}`) ? 'checked' : ''}> ${esc(l)}</label>`).join('')}</div>` : ''}
    </div>`;
  }).join('');
}
function readAllowedLinesForm(root, tree) {
  const out = [];
  let all = true;
  for (const { type, lines } of tree) {
    const subs = $$(`[data-lline^="${CSS.escape(type)}|"]`, root).filter((x) => x.dataset.lline.split('|')[0] === type);
    const typeBox = $(`[data-ltype="${CSS.escape(type)}"]`, root);
    if (!subs.length) { if (typeBox.checked) out.push(type); else all = false; continue; }
    const on = subs.filter((x) => x.checked).map((x) => x.dataset.lline);
    if (on.length === lines.length) out.push(type);
    else { all = false; out.push(...on); }
  }
  return all ? null : out;
}

async function openCustomerForm(c) {
  await loadProducts();
  const tree = productTree(A.products.filter((p) => p.active));
  const v = c || {};
  const m = openModal(`
    <div class="modal-head"><h2>${c ? 'Editar cliente' : 'Cadastrar cliente'}</h2><button class="modal-close" data-close>×</button></div>
    <form id="form-customer">
      <div class="form-grid">
        <div class="field"><label>CNPJ ou CPF *</label><input name="cnpj" inputmode="numeric" value="${esc(fmtCnpj(v.cnpj || ''))}" ${c ? 'disabled' : 'required'}></div>
        ${c ? `<div class="field"><label>Situação</label><select name="status">${['pendente', 'ativo', 'bloqueado'].map((s) => `<option value="${s}" ${s === v.status ? 'selected' : ''}>${STATUS_LABEL[s]}</option>`).join('')}</select></div>` : ''}
        <div class="field"><label>Razão social (ou nome, se CPF) *</label><input name="razao_social" required value="${esc(v.razao_social || '')}"></div>
        <div class="field"><label>Nome fantasia</label><input name="nome_fantasia" value="${esc(v.nome_fantasia || '')}"></div>
        <div class="field"><label>Responsável</label><input name="contato" value="${esc(v.contato || '')}"></div>
        <div class="field"><label>Telefone / WhatsApp</label><input name="telefone" value="${esc(v.telefone || '')}"></div>
        <div class="field"><label>E-mail</label><input name="email" type="email" value="${esc(v.email || '')}"></div>
        <div class="field"><label>Cidade</label><input name="cidade" value="${esc(v.cidade || '')}"></div>
      </div>
      <div class="field"><label>Endereço</label><input name="endereco" value="${esc(v.endereco || '')}"></div>
      <div class="field"><label>Observações internas</label><input name="notes" value="${esc(v.notes || '')}"></div>
      <div class="field"><label>Prazo de pagamento (conta a receber quando o pedido é entregue)</label><select name="payment_days">
        <option value="" ${v.payment_days === null || v.payment_days === undefined ? 'selected' : ''}>Padrão da configuração</option>
        ${[0, 7, 14, 21, 28, 30, 45, 60].map((d) => `<option value="${d}" ${v.payment_days === d ? 'selected' : ''}>${d ? `${d} dias + 1 dia útil` : 'À vista'}</option>`).join('')}
        <option value="-1" ${v.payment_days === -1 ? 'selected' : ''}>Não gerar conta a receber (loja própria)</option></select></div>
      <div class="field"><label>Linhas que o cliente pode ver e pedir</label>
        <div class="small muted" style="margin-bottom:6px">Desmarque o que ele não compra. Tipo inteiro marcado inclui as linhas novas que forem cadastradas.</div>
        <div class="row" style="margin-bottom:6px"><button type="button" class="btn-secondary btn-sm" id="lines-all">Marcar tudo</button><button type="button" class="btn-secondary btn-sm" id="lines-none">Desmarcar tudo</button></div>
        <div class="lines-box" id="lines-box">${allowedLinesHtml(tree, v.allowed_lines || null)}</div></div>
      <div class="field"><label>${c ? 'Nova senha (deixe vazio para manter)' : 'Senha inicial * (mín. 6)'}</label><input name="senha" type="text" ${c ? '' : 'required minlength="6"'} autocomplete="off"></div>
      <div class="row"><button type="submit">Salvar</button><button type="button" class="btn-secondary" data-close>Cancelar</button></div>
    </form>`);
  const form = $('#form-customer', m);
  if (!c) maskCnpj(form.cnpj);
  const box = $('#lines-box', m);
  // tipo liga/desliga todas as linhas dele; linhas atualizam o tipo
  $$('[data-ltype]', box).forEach((t) => t.addEventListener('change', () => {
    $$('[data-lline]', t.closest('.lines-type')).forEach((x) => { x.checked = t.checked; });
  }));
  $$('[data-lline]', box).forEach((x) => x.addEventListener('change', () => {
    const group = x.closest('.lines-type');
    $('[data-ltype]', group).checked = $$('[data-lline]', group).every((y) => y.checked);
  }));
  $('#lines-all', m).addEventListener('click', () => $$('input[type=checkbox]', box).forEach((x) => { x.checked = true; }));
  $('#lines-none', m).addEventListener('click', () => $$('input[type=checkbox]', box).forEach((x) => { x.checked = false; }));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitWith(form, async (data) => {
      data.allowed_lines = readAllowedLinesForm(box, tree);
      if (Array.isArray(data.allowed_lines) && !data.allowed_lines.length) throw new Error('Libere ao menos uma linha para o cliente.');
      if (c) {
        if (!data.senha) delete data.senha;
        delete data.cnpj;
        await api(`/api/admin/clientes/${c.id}`, { method: 'PUT', body: data });
      } else {
        await api('/api/admin/clientes', { method: 'POST', body: data });
      }
      toast('Cliente salvo.', 'ok');
      closeModal();
      renderCustomers();
    });
  });
}

// ======================= CONFIGURAÇÕES =======================
async function renderConfig() {
  const [{ settings: s }, { admins }, { locations }, { reasons }, { types }] = await Promise.all([
    api('/api/admin/config'), api('/api/admin/usuarios'), api('/api/admin/locais'), api('/api/admin/motivos'), api('/api/admin/tipos-saida'),
  ]);
  const stores = locations.filter((l) => l.kind === 'loja' && l.active);
  const storeOptions = (sel) => stores.map((l) => `<option value="${l.id}" ${l.id === sel ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
  app.innerHTML = `
    <div class="section-head"><h1>Configurações</h1></div>
    <div class="grid grid-2" style="align-items:start">
      <div>
        <form class="card" id="form-settings">
          <h2>Loja e portal</h2>
          <div class="field"><label>Nome da loja</label><input name="store_name" value="${esc(s.store_name)}"></div>
          <div class="field"><label>Subtítulo</label><input name="store_subtitle" value="${esc(s.store_subtitle)}"></div>
          <div class="field"><label>WhatsApp da loja (com DDD, ex.: 5566999990000)</label><input name="whatsapp" inputmode="tel" value="${esc(s.whatsapp)}"></div>
          <div class="field"><label>Pedido mínimo (R$, 0 = sem mínimo)</label><input name="min_order" inputmode="decimal" value="${centsToInput(s.min_order_cents)}"></div>
          <div class="field"><label>Aviso no catálogo</label><textarea name="order_notice">${esc(s.order_notice)}</textarea></div>
          <label class="check" style="margin-bottom:6px"><input type="checkbox" name="auto_approve_customers" ${s.auto_approve_customers === '1' ? 'checked' : ''}> Liberar novos clientes automaticamente (sem aprovação)</label>
          <p class="small muted" style="margin:0 0 14px">O cliente nunca vê a quantidade em estoque: só “Disponível” ou “Esgotado”. Se pedir mais do que temos, o pedido é recusado.</p>
          <h2 style="margin-top:8px">Estoque</h2>
          <div class="field"><label>Observação obrigatória em saída manual acima de (R$, 0 = nunca)</label><input name="out_note_threshold" inputmode="decimal" value="${centsToInput(s.out_note_threshold_cents)}"></div>
          <div class="field"><label>Fornecedor padrão na entrada</label><input name="default_supplier" value="${esc(s.default_supplier || '')}"></div>
          <div class="field"><label>Prazo padrão de recebimento B2B (dias; + 1 dia útil para cair)</label><input name="b2b_payment_days" type="number" min="0" max="365" value="${esc(s.b2b_payment_days ?? '30')}"></div>
          <button type="submit">Salvar</button>
        </form>
        <div class="card">
          <h2>Lojas (destinos de transferência)</h2>
          <div class="table-wrap"><table><tbody>${locations.filter((l) => l.kind === 'loja').map((l) => `
            <tr ${l.active ? '' : 'style="opacity:.5"'}><td><input value="${esc(l.name)}" data-loc-name="${l.id}"><div class="small muted">${esc(l.description || '')}</div></td>
              <td class="nowrap"><button class="btn-secondary btn-sm" data-loc-save="${l.id}">Salvar</button>
                <button class="btn-secondary btn-sm" data-loc-toggle="${l.id}" data-active="${l.active}">${l.active ? 'Desativar' : 'Ativar'}</button></td></tr>`).join('')}
          </tbody></table></div>
          <form id="form-loc" class="row" style="margin-top:10px"><input name="name" class="grow" placeholder="Nova loja" required><button type="submit" class="btn-secondary">+ Adicionar</button></form>
        </div>
        <div class="card">
          <h2>Motivos de perda</h2>
          <div class="table-wrap"><table><tbody>${reasons.map((r) => `
            <tr ${r.active ? '' : 'style="opacity:.5"'}><td><input value="${esc(r.name)}" data-rs-name="${r.id}"></td>
              <td><label class="check small"><input type="checkbox" data-rs-note="${r.id}" ${r.requires_note ? 'checked' : ''}> exige obs.</label></td>
              <td class="nowrap"><button class="btn-secondary btn-sm" data-rs-save="${r.id}">Salvar</button>
                <button class="btn-secondary btn-sm" data-rs-toggle="${r.id}" data-active="${r.active}">${r.active ? 'Desativar' : 'Ativar'}</button></td></tr>`).join('')}
          </tbody></table></div>
          <form id="form-reason" class="row" style="margin-top:10px"><input name="name" class="grow" placeholder="Novo motivo" required>
            <label class="check small"><input type="checkbox" name="requires_note"> exige obs.</label><button type="submit" class="btn-secondary">+ Adicionar</button></form>
        </div>
        <div class="card">
          <h2>Saídas sem venda (brinde, parceria…)</h2>
          <div class="table-wrap"><table><tbody>${types.map((t) => `
            <tr ${t.active ? '' : 'style="opacity:.5"'}><td><input value="${esc(t.label)}" data-st-name="${esc(t.key)}"></td>
              <td><label class="check small"><input type="checkbox" data-st-note="${esc(t.key)}" ${t.requires_note ? 'checked' : ''}> exige obs.</label></td>
              <td class="nowrap"><button class="btn-secondary btn-sm" data-st-save="${esc(t.key)}">Salvar</button>
                <button class="btn-secondary btn-sm" data-st-toggle="${esc(t.key)}" data-active="${t.active}">${t.active ? 'Desativar' : 'Ativar'}</button></td></tr>`).join('')}
          </tbody></table></div>
          <form id="form-stype" class="row" style="margin-top:10px"><input name="label" class="grow" placeholder="Novo tipo (ex.: Evento)" required>
            <label class="check small"><input type="checkbox" name="requires_note"> exige obs.</label><button type="submit" class="btn-secondary">+ Adicionar</button></form>
        </div>
      </div>
      <div>
        <form class="card" id="form-pass">
          <h2>Minha senha</h2>
          <div class="field"><label>Senha atual</label><input name="atual" type="password" required autocomplete="current-password"></div>
          <div class="field"><label>Nova senha (mín. 8)</label><input name="nova" type="password" minlength="8" required autocomplete="new-password"></div>
          <button type="submit">Alterar senha</button>
        </form>
        <div class="card">
          <h2>Usuários do painel</h2>
          <p class="small muted"><strong>Master</strong>: acesso a tudo (custos, financeiro, configurações).
            <strong>Loja</strong>: vê o estoque da câmara (sem valores) e registra a reposição da própria loja.</p>
          <div class="table-wrap"><table><tbody>${admins.map((a) => `
            <tr ${a.active ? '' : 'style="opacity:.5"'}>
              <td>${esc(a.name)}<div class="small muted">${esc(a.email)}</div></td>
              <td><span class="tag ${a.role === 'master' ? 'tag-confirmado' : 'tag-novo'}">${a.role === 'master' ? 'Master' : `Loja · ${esc(a.location_name || '?')}`}</span>
                ${a.active ? '' : '<span class="tag tag-cancelado">desativado</span>'}</td>
              <td class="nowrap"><button class="btn-secondary btn-sm" data-user="${a.id}">Editar</button></td>
            </tr>`).join('')}</tbody></table></div>
          <form id="form-user" style="margin-top:12px">
            <div class="form-grid">
              <div class="field"><label>Nome</label><input name="name" required></div>
              <div class="field"><label>E-mail</label><input name="email" type="email" required></div>
              <div class="field"><label>Senha (mín. 8)</label><input name="senha" type="text" minlength="8" required autocomplete="off"></div>
              <div class="field"><label>Perfil</label><select name="role" id="new-role"><option value="loja">Loja</option><option value="master">Master</option></select></div>
              <div class="field" id="new-loc-field"><label>Loja</label><select name="location_id">${storeOptions(stores[0]?.id)}</select></div>
            </div>
            <button type="submit" class="btn-secondary">+ Adicionar usuário</button>
          </form>
        </div>
        <div class="card">
          <h2>Backup</h2>
          <p class="small muted">Baixa uma cópia completa do sistema (produtos, fotos, estoque, pedidos e clientes). Recomendado fazer toda semana.</p>
          <button class="btn-secondary" id="btn-backup">Baixar backup</button>
        </div>
      </div>
    </div>`;
  $('#btn-backup').addEventListener('click', () => downloadUrl('/api/admin/backup'));
  const onSubmit = (id, fn) => {
    const f = $(id);
    f.addEventListener('submit', (e) => { e.preventDefault(); submitWith(f, fn); });
  };
  onSubmit('#form-settings', async (data) => {
    await api('/api/admin/config', { method: 'PUT', body: data });
    toast('Configurações salvas.', 'ok');
    applyBranding();
  });
  onSubmit('#form-pass', async (data) => {
    await api('/api/admin/senha', { method: 'POST', body: data });
    toast('Senha alterada.', 'ok');
    $('#form-pass').reset();
  });
  onSubmit('#form-user', async (data) => {
    await api('/api/admin/usuarios', { method: 'POST', body: data });
    toast('Usuário criado.', 'ok');
    renderConfig();
  });
  onSubmit('#form-loc', async (data) => {
    await api('/api/admin/locais', { method: 'POST', body: data });
    toast('Loja adicionada.', 'ok');
    renderConfig();
  });
  onSubmit('#form-reason', async (data) => {
    await api('/api/admin/motivos', { method: 'POST', body: data });
    toast('Motivo adicionado.', 'ok');
    renderConfig();
  });
  const act = (sel, fn) => $$(sel).forEach((b) => b.addEventListener('click', () => guard(async () => { await fn(b); toast('Salvo.', 'ok'); renderConfig(); })));
  act('[data-loc-save]', (b) => api(`/api/admin/locais/${b.dataset.locSave}`, { method: 'PUT', body: { name: $(`[data-loc-name="${b.dataset.locSave}"]`).value } }));
  act('[data-loc-toggle]', (b) => api(`/api/admin/locais/${b.dataset.locToggle}`, { method: 'PUT', body: { active: b.dataset.active !== '1' } }));
  act('[data-rs-save]', (b) => api(`/api/admin/motivos/${b.dataset.rsSave}`, {
    method: 'PUT', body: { name: $(`[data-rs-name="${b.dataset.rsSave}"]`).value, requires_note: $(`[data-rs-note="${b.dataset.rsSave}"]`).checked },
  }));
  act('[data-rs-toggle]', (b) => api(`/api/admin/motivos/${b.dataset.rsToggle}`, { method: 'PUT', body: { active: b.dataset.active !== '1' } }));
  act('[data-st-save]', (b) => api(`/api/admin/tipos-saida/${encodeURIComponent(b.dataset.stSave)}`, {
    method: 'PUT', body: { label: $(`[data-st-name="${b.dataset.stSave}"]`).value, requires_note: $(`[data-st-note="${b.dataset.stSave}"]`).checked },
  }));
  act('[data-st-toggle]', (b) => api(`/api/admin/tipos-saida/${encodeURIComponent(b.dataset.stToggle)}`, { method: 'PUT', body: { active: b.dataset.active !== '1' } }));
  onSubmit('#form-stype', async (data) => {
    await api('/api/admin/tipos-saida', { method: 'POST', body: data });
    toast('Tipo adicionado.', 'ok');
    renderConfig();
  });
  const roleSel = $('#new-role');
  const syncRole = () => $('#new-loc-field').classList.toggle('hidden', roleSel.value !== 'loja');
  roleSel.addEventListener('change', syncRole);
  syncRole();
  $$('[data-user]').forEach((b) => b.addEventListener('click', () => openUserForm(admins.find((a) => a.id === Number(b.dataset.user)), storeOptions)));
}

// Exclusão de pedido em qualquer situação, desfazendo estoque, conta a receber e conciliação.
function openDeleteOrder(o) {
  const effects = [
    o.stock_deducted ? 'o estoque volta para a câmara (estorno das saídas, com a data de hoje)' : 'nenhum estoque tinha saído ainda',
    o.status === 'entregue' ? 'a conta a receber deste pedido é apagada do Financeiro (mesmo se já recebida) e, se estava conciliada com o banco, o movimento do extrato volta para “a conciliar”' : null,
    'o pedido some das listas da loja e do cliente (fica guardado só para auditoria)',
  ].filter(Boolean);
  const m = openModal(`
    <div class="modal-head"><h2>Excluir pedido #${o.id}</h2><button class="modal-close" data-close>×</button></div>
    <div class="alert alert-error"><strong>Isto desfaz todo o ciclo do pedido:</strong><ul style="margin:6px 0 0;padding-left:18px">${effects.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>
    <form id="form-del-order">
      <div class="field"><label>Motivo *</label><input name="reason" required placeholder="Ex.: pedido lançado em duplicidade"></div>
      <div class="field"><label>Para confirmar, digite o número do pedido</label><input name="confirm" required inputmode="numeric" autocomplete="off"></div>
      <div class="row"><button type="submit" class="btn-danger">Excluir definitivamente</button><button type="button" class="btn-secondary" data-close>Cancelar</button></div>
    </form>`);
  const form = $('#form-del-order', m);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitWith(form, async (data) => {
      if (String(data.confirm).trim() !== String(o.id)) throw new Error('O número digitado não confere.');
      const r = await api(`/api/admin/pedidos/${o.id}`, { method: 'DELETE', body: { reason: data.reason } });
      toast(`Pedido #${o.id} excluído${r.receivables_removed ? ' · conta a receber apagada' : ''}${r.bank_unlinked ? ' · conciliação desfeita' : ''}.`, 'ok');
      closeModal();
      if (A.view === 'pedidos') renderOrders(); else refreshBadges();
    });
  });
}

function openUserForm(u, storeOptions) {
  const m = openModal(`
    <div class="modal-head"><h2>Usuário: ${esc(u.name)}</h2><button class="modal-close" data-close>×</button></div>
    <form id="form-edit-user">
      <div class="form-grid">
        <div class="field"><label>Nome</label><input name="name" value="${esc(u.name)}" required></div>
        <div class="field"><label>Perfil</label><select name="role" id="edit-role">
          <option value="master" ${u.role === 'master' ? 'selected' : ''}>Master</option><option value="loja" ${u.role === 'loja' ? 'selected' : ''}>Loja</option></select></div>
        <div class="field" id="edit-loc-field"><label>Loja</label><select name="location_id">${storeOptions(u.location_id)}</select></div>
        <div class="field"><label>Nova senha (vazio = manter)</label><input name="senha" type="text" minlength="8" autocomplete="off"></div>
      </div>
      <label class="check" style="margin-bottom:12px"><input type="checkbox" name="active" ${u.active ? 'checked' : ''}> Ativo (pode entrar no painel)</label>
      ${A.admin.can_delete_orders ? `<label class="check" style="margin-bottom:12px"><input type="checkbox" name="can_delete_orders" ${u.can_delete_orders ? 'checked' : ''}> Pode excluir pedidos (inclusive entregues; só master)</label>` : ''}
      <div class="row"><button type="submit">Salvar</button><button type="button" class="btn-secondary" data-close>Cancelar</button></div>
    </form>`);
  const sel = $('#edit-role', m);
  const sync = () => $('#edit-loc-field', m).classList.toggle('hidden', sel.value !== 'loja');
  sel.addEventListener('change', sync);
  sync();
  const form = $('#form-edit-user', m);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitWith(form, async (data) => {
      if (!data.senha) delete data.senha;
      await api(`/api/admin/usuarios/${u.id}`, { method: 'PUT', body: data });
      toast('Usuário salvo.', 'ok');
      closeModal();
      renderConfig();
    });
  });
}

// ======================= RELATÓRIOS =======================
const REPORT_TYPES = {
  conciliacao: 'Conciliação',
  posicao: 'Posição de estoque',
  vendas: 'Vendas B2B',
  perdas: 'Perdas e divergências',
  transferencias: 'Transferências',
};
const R = { tipo: 'conciliacao', date: null, from: null, to: null };

// wholeMonth: o mês atual até o último dia (contas que ainda vão vencer), em vez de até hoje.
function monthRange(offset = 0, wholeMonth = false) {
  const [y, m] = todayLocal().split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + offset, 1));
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  return [d.toISOString().slice(0, 10), offset === 0 && !wholeMonth ? todayLocal() : last.toISOString().slice(0, 10)];
}

function reportCell(col, row) {
  const v = row[col.key];
  if (v === null || v === undefined) return col.type === 'text' ? '' : '<span class="muted">—</span>';
  switch (col.type) {
    case 'money': return money(v);
    case 'unitcost': return moneyPrecise(v);
    case 'pct': return pct(v);
    case 'int': return Number(v).toLocaleString('pt-BR');
    case 'units': return `${boxesLabel(v, row.upb)}<div class="small muted">${v} un</div>`;
    default: return esc(v);
  }
}

// _class das linhas: 'danger' (vermelho) e, no financeiro, 'sub', 'total', 'strong'.
const rowClass = (c) => String(c || '').split(' ').filter(Boolean).map((k) => (k === 'danger' ? 'row-danger' : `r-${k}`)).join(' ');

function reportTable(sec) {
  const right = (c) => (c.type === 'text' ? '' : 'num nowrap');
  return `
    <div class="card report-section">
      <h2>${esc(sec.title)}</h2>
      ${sec.rows.length ? `<div class="table-wrap"><table>
        <thead><tr>${sec.columns.map((c) => `<th class="${right(c)}">${esc(c.label)}</th>`).join('')}</tr></thead>
        <tbody>${sec.rows.map((r) => `<tr class="${rowClass(r._class)}">${sec.columns.map((c) => `<td class="${right(c)}">${reportCell(c, r)}</td>`).join('')}</tr>`).join('')}</tbody>
        ${sec.total ? `<tfoot><tr class="total-row">${sec.columns.map((c, i) => `<td class="${right(c)}">${i === 0 ? 'Total' : reportCell(c, sec.total)}</td>`).join('')}</tr></tfoot>` : ''}
      </table></div>` : '<p class="muted">Nada no período.</p>'}
    </div>`;
}

async function renderReports() {
  if (!R.from) [R.from, R.to] = monthRange(0);
  if (!R.date) R.date = todayLocal();
  const isPos = R.tipo === 'posicao';
  const query = () => new URLSearchParams(isPos ? { date: R.date } : { from: R.from, to: R.to }).toString();
  app.innerHTML = `
    <div class="section-head"><h1>Relatórios</h1></div>
    <div class="chips">${Object.entries(REPORT_TYPES).map(([k, v]) => `<button class="chip ${k === R.tipo ? 'active' : ''}" data-rt="${k}">${v}</button>`).join('')}</div>
    <form class="card" id="report-filter">
      <div class="row">
        ${isPos ? `<div class="field"><label for="r-date">Posição no fim do dia</label><input type="date" id="r-date" value="${R.date}" max="${todayLocal()}"></div>` : `
          <div class="field"><label for="r-from">De</label><input type="date" id="r-from" value="${R.from}"></div>
          <div class="field"><label for="r-to">Até</label><input type="date" id="r-to" value="${R.to}"></div>
          <div class="field"><label>&nbsp;</label><div class="row">
            <button type="button" class="btn-secondary btn-sm" data-preset="0">Este mês</button>
            <button type="button" class="btn-secondary btn-sm" data-preset="-1">Mês passado</button>
            <button type="button" class="btn-secondary btn-sm" data-preset="year">Este ano</button></div></div>`}
        <span class="grow"></span>
        <div class="field"><label>&nbsp;</label><div class="row">
          <button type="submit">Atualizar</button>
          <button type="button" class="btn-secondary" data-export="xlsx">Excel</button>
          <button type="button" class="btn-secondary" data-export="csv">CSV</button></div></div>
      </div>
    </form>
    <div id="report-body"><div class="empty">Carregando…</div></div>`;

  $$('[data-rt]').forEach((b) => b.addEventListener('click', () => { R.tipo = b.dataset.rt; guard(renderReports); }));
  $$('[data-preset]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.preset === 'year') [R.from, R.to] = [`${todayLocal().slice(0, 4)}-01-01`, todayLocal()];
    else [R.from, R.to] = monthRange(Number(b.dataset.preset));
    guard(renderReports);
  }));
  $('#report-filter').addEventListener('submit', (e) => {
    e.preventDefault();
    if (isPos) R.date = $('#r-date').value || todayLocal();
    else { R.from = $('#r-from').value; R.to = $('#r-to').value; }
    guard(renderReports);
  });
  $$('[data-export]').forEach((b) => b.addEventListener('click', () => downloadUrl(`/api/admin/relatorios/${R.tipo}?${query()}&formato=${b.dataset.export}`)));

  const { report } = await api(`/api/admin/relatorios/${R.tipo}?${query()}`);
  const closes = R.tipo === 'conciliacao' && report.check && !report.check.units && !report.check.value;
  $('#report-body').innerHTML = `
    <div class="report-head"><h2>${esc(report.title)}</h2><p class="small muted">${esc(report.subtitle || '')}</p></div>
    ${closes ? '<div class="alert alert-ok"><strong>A conciliação fecha:</strong> estoque inicial + movimentações = estoque final, em unidades e em R$.</div>' : ''}
    ${(report.warnings || []).map((w) => `<div class="alert ${/NÃO fecha/.test(w) ? 'alert-error' : 'alert-warn'}">${esc(w)}</div>`).join('')}
    ${report.sections.map(reportTable).join('')}`;
}

// ======================= USUÁRIO DA LOJA =======================
let storeSearch = '';
async function renderStoreStock() {
  const { products, location: loc } = await api('/api/admin/loja/estoque');
  A.products = sortByHierarchy(products);
  app.innerHTML = `
    <div class="section-head"><h1>Estoque da câmara</h1><span class="spacer"></span>
      <input type="search" id="store-search" placeholder="Buscar produto…" style="max-width:260px" value="${esc(storeSearch)}">
      <button id="btn-go-restock">Repor ${esc(loc || 'loja')}</button></div>
    <p class="small muted">Quantidades na câmara agora. “Reservado” são pedidos de clientes ainda não separados: não use esses produtos para repor a loja.</p>
    <div class="card" style="padding:0"><div class="table-wrap"><table>
      <thead><tr><th></th><th>Produto</th><th class="num">Na câmara</th><th class="num hide-sm">Reservado</th><th class="num">Livre para repor</th></tr></thead>
      <tbody id="store-body"></tbody></table></div></div>`;
  const draw = () => {
    const term = storeSearch.toLowerCase();
    const list = A.products.filter((p) => !term || p.name.toLowerCase().includes(term) || p.category.toLowerCase().includes(term) || (p.barcode || '').includes(term));
    $('#store-body').innerHTML = list.map((p) => `
      <tr ${p.stock_units ? '' : 'style="opacity:.55"'}>
        <td style="width:52px">${thumb(p)}</td>
        <td>${esc(p.name)}<div class="small muted">${esc(productPath(p))}</div></td>
        <td class="num nowrap">${boxesLabel(p.stock_units, p.units_per_box)}</td>
        <td class="num nowrap hide-sm">${p.reserved_units ? boxesLabel(p.reserved_units, p.units_per_box) : '—'}</td>
        <td class="num nowrap"><strong>${boxesLabel(Math.max(0, p.available_units), p.units_per_box)}</strong></td>
      </tr>`).join('') || '<tr><td colspan="5" class="empty">Nenhum produto.</td></tr>';
  };
  draw();
  $('#store-search').addEventListener('input', (e) => { storeSearch = e.target.value; draw(); });
  productSuggest($('#store-search'), {
    products: () => products,
    detail: (p) => `livre: ${boxesLabel(Math.max(0, p.available_units), p.units_per_box)}`,
    onPick: (p) => { storeSearch = p.name; draw(); },
  });
  $('#btn-go-restock').addEventListener('click', () => setView('loja-repor'));
}

async function renderVault() {
  const { cash_account: cash, vault, transfers } = await api('/api/admin/loja/cofre');
  if (!cash || !vault) {
    app.innerHTML = '<div class="alert alert-warn">O caixa desta loja ou o cofre não está cadastrado. Fale com o master.</div>';
    return;
  }
  app.innerHTML = `
    <div class="section-head"><h1>Enviar ao cofre</h1></div>
    <div class="card" style="max-width:520px">
      <p class="muted" style="margin-top:0">Registre o dinheiro que saiu do <strong>${esc(cash.name)}</strong> e foi guardado no <strong>${esc(vault.name)}</strong>.</p>
      <form id="form-vault">
        <div class="form-grid">
          <div class="field"><label>Valor (R$) *</label><input name="amount" inputmode="decimal" required autofocus></div>
          <div class="field"><label>Data</label><input type="date" name="date" value="${todayLocal()}"></div>
        </div>
        <div class="field"><label>Observação</label><input name="note" placeholder="Ex.: fechamento do caixa da tarde"></div>
        <button type="submit" class="btn-ok">Registrar envio</button>
      </form>
    </div>
    <div class="card"><h2>Últimos envios</h2><div class="table-wrap"><table>
      <thead><tr><th>Data</th><th class="num">Valor</th><th>Por</th><th class="hide-sm">Observação</th></tr></thead>
      <tbody>${transfers.map((t) => `<tr><td class="nowrap">${fmtDate(t.date, false)}</td><td class="num">${money(t.amount_cents)}</td>
        <td class="small">${esc(t.created_by || '')}</td><td class="hide-sm small">${esc(t.note || '')}</td></tr>`).join('')
        || '<tr><td colspan="4" class="empty">Nenhum envio ainda.</td></tr>'}</tbody></table></div></div>`;
  const form = $('#form-vault');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitWith(form, async (data) => {
      if (!confirm(`Confirmar envio de R$ ${data.amount} ao cofre?`)) return;
      await api('/api/admin/loja/cofre', { method: 'POST', body: data });
      toast('Envio ao cofre registrado.', 'ok');
      renderVault();
    });
  });
}

let restockLines = [];
async function renderRestock() {
  const [{ products, location: loc }, { movements }] = await Promise.all([api('/api/admin/loja/estoque'), api('/api/admin/loja/reposicoes')]);
  A.products = products;
  app.innerHTML = `
    <div class="section-head"><h1>Repor ${esc(loc || 'loja')}</h1></div>
    <div class="card">
      <p class="muted" style="margin-top:0">Bipe o que você está levando da câmara para a loja (o código da caixa conta a caixa inteira), ou digite o nome do produto e Enter.</p>
      <input class="scan-input" id="rs-scan" placeholder="Bipe o código de barras ou comece a digitar o nome" autocomplete="off">
      <div id="rs-picker"></div>
      <div class="table-wrap" style="margin-top:14px"><table>
        <thead><tr><th>Produto</th><th class="num">Caixas</th><th class="num">Unid.</th><th class="num">Total un</th><th></th></tr></thead>
        <tbody id="rs-body"></tbody>
      </table></div>
      <div class="field" style="margin-top:12px"><label for="rs-note">Observação</label><input id="rs-note" placeholder="Opcional"></div>
      <div class="row"><button class="btn-ok" id="rs-confirm">Confirmar reposição</button><button class="btn-secondary" id="rs-clear">Limpar lista</button></div>
    </div>
    <div class="card">
      <h2>Últimas reposições</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>Data</th><th>Produto</th><th class="num">Qtd</th><th class="hide-sm">Por</th></tr></thead>
        <tbody>${movements.slice(0, 50).map((m) => `
          <tr ${m.reversed ? 'style="opacity:.5"' : ''}><td class="nowrap">${fmtDate(m.created_at)}</td><td>${esc(m.product_name)}${m.reversed ? ' <span class="tag tag-cancelado">estornado</span>' : ''}</td>
            <td class="num nowrap">${boxesLabel(-m.quantity, m.units_per_box)}</td><td class="hide-sm small">${esc(m.created_by || '')}</td></tr>`).join('')
          || '<tr><td colspan="4" class="empty">Nenhuma reposição ainda.</td></tr>'}</tbody>
      </table></div>
    </div>`;
  const draw = (hl) => {
    $('#rs-body').innerHTML = restockLines.map((l, i) => {
      const p = productById(l.product_id);
      const cx = Math.floor(l.units / p.units_per_box);
      const over = l.units > Math.max(0, p.available_units);
      return `<tr ${l.product_id === hl ? 'style="background:var(--ok-soft)"' : ''} class="${over ? 'row-danger' : ''}">
        <td>${esc(p.name)}<div class="small ${over ? '' : 'muted'}">${over ? `só há ${boxesLabel(Math.max(0, p.available_units), p.units_per_box)} livre na câmara` : `Caixa c/ ${p.units_per_box} un`}</div></td>
        <td class="num"><input type="number" min="0" class="qty-input" data-rcx="${i}" value="${cx}" ${p.units_per_box <= 1 ? 'disabled' : ''}></td>
        <td class="num"><input type="number" min="0" class="qty-input" data-run="${i}" value="${l.units - cx * p.units_per_box}"></td>
        <td class="num"><strong>${l.units}</strong></td>
        <td><button class="btn-danger btn-sm" data-rdel="${i}">✕</button></td></tr>`;
    }).join('') || '<tr><td colspan="5" class="empty">Nenhum item. Bipe o primeiro produto.</td></tr>';
    const upd = (i) => {
      const p = productById(restockLines[i].product_id);
      restockLines[i].units = Math.max(0, Number($(`[data-rcx="${i}"]`).value) || 0) * p.units_per_box + Math.max(0, Number($(`[data-run="${i}"]`).value) || 0);
      draw();
    };
    $$('[data-rcx]').forEach((x) => x.addEventListener('change', () => upd(Number(x.dataset.rcx))));
    $$('[data-run]').forEach((x) => x.addEventListener('change', () => upd(Number(x.dataset.run))));
    $$('[data-rdel]').forEach((x) => x.addEventListener('click', () => { restockLines.splice(Number(x.dataset.rdel), 1); draw(); }));
  };
  const addUnits = (p, units) => {
    let l = restockLines.find((x) => x.product_id === p.id);
    if (!l) { l = { product_id: p.id, units: 0 }; restockLines.unshift(l); }
    l.units += units;
    draw(p.id);
  };
  draw();
  const scan = $('#rs-scan');
  productSuggest(scan, {
    products: () => products,
    detail: (p) => `livre: ${boxesLabel(Math.max(0, p.available_units), p.units_per_box)}`,
    clearOnPick: true,
    onPick: (p) => { $('#rs-picker').innerHTML = ''; addUnits(p, 0); scan.focus(); },
  });
  scan.focus();
  scan.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const term = scan.value.trim();
    scan.value = '';
    $('#rs-picker').innerHTML = '';
    if (!term) return;
    const exact = products.find((p) => p.barcode === term || p.box_barcode === term || p.sku === term);
    if (exact) { beep(true); addUnits(exact, exact.box_barcode === term ? exact.units_per_box : 1); return; }
    const matches = products.filter((p) => p.name.toLowerCase().includes(term.toLowerCase()));
    if (matches.length === 1) { addUnits(matches[0], 0); return; }
    if (!matches.length) { beep(false); toast(`Nada encontrado para "${term}".`, 'error'); return; }
    $('#rs-picker').innerHTML = `<div class="chips" style="margin-top:10px">${matches.slice(0, 30).map((p) => `<button class="chip" data-rpick="${p.id}">${esc(p.name)}</button>`).join('')}</div>`;
    $$('[data-rpick]').forEach((b) => b.addEventListener('click', () => { addUnits(productById(b.dataset.rpick), 0); $('#rs-picker').innerHTML = ''; scan.focus(); }));
  });
  $('#rs-clear').addEventListener('click', () => { restockLines = []; draw(); });
  $('#rs-confirm').addEventListener('click', () => guard(async () => {
    const lines = restockLines.filter((l) => l.units > 0);
    if (!lines.length) return toast('Informe as quantidades.', 'error');
    const total = lines.reduce((s, l) => s + l.units, 0);
    if (!confirm(`Confirmar reposição de ${lines.length} produto(s), ${total} unidades, para ${loc || 'a loja'}?`)) return;
    await api('/api/admin/loja/reposicao', { method: 'POST', body: { lines, note: $('#rs-note').value } });
    toast('Reposição registrada!', 'ok');
    restockLines = [];
    renderRestock();
  }));
}

// ======================= INTEGRAÇÕES (CPlug) =======================
const INT = { date: null, result: null };
async function renderIntegrations() {
  if (!INT.date) INT.date = todayLocal();
  const st = await api('/api/admin/integracoes/cplug');
  const c = st.configured;
  const ok = c.empresa && c.usuario && c.senha;
  const flag = (v, label) => `<li>${v ? '✅' : '❌'} <span class="mono">${label}</span> ${v ? 'preenchida' : '<strong>faltando</strong>'}</li>`;
  const r = INT.result || st.last;
  app.innerHTML = `
    <div class="section-head"><h1>Integrações</h1></div>
    <div class="card" id="auto-card"><div class="empty">Carregando…</div></div>
    <div class="card">
      <h2 style="margin-top:0">CPlug (vendas das lojas)</h2>
      <p class="small muted">O sistema entra no CPlug com a conta cadastrada nas variáveis do Render e lê as vendas do dia de cada loja:
        por produto e por forma de pagamento. Por enquanto é só um <strong>teste</strong>: nada é lançado no estoque nem no Financeiro.</p>
      <ul class="small" style="padding-left:18px">${flag(c.empresa, 'CPLUG_EMPRESA')}${flag(c.usuario, 'CPLUG_USUARIO')}${flag(c.senha, 'CPLUG_SENHA')}</ul>
      ${ok ? '' : '<div class="alert alert-warn small">Cadastre as três variáveis no Render (serviço → Environment) e espere o sistema atualizar.</div>'}
      <div class="row">
        <div class="field"><label>Dia</label><input type="date" id="int-date" value="${INT.date}"></div>
        <div class="field"><label>&nbsp;</label><button id="btn-int-test" ${ok ? '' : 'disabled'}>Testar conexão e buscar vendas</button></div>
        <div class="field"><label>&nbsp;</label><a class="btn btn-secondary ${r ? '' : 'hidden'}" href="/api/admin/integracoes/cplug/diagnostico">Baixar diagnóstico</a></div>
      </div>
      <p class="small muted" style="margin:0">O diagnóstico traz as páginas que o sistema leu, sem senha, usuário nem códigos de segurança. Se algo não aparecer certo, mande o arquivo para o Claude.</p>
      <h3 style="margin-bottom:4px">Caixa do CPlug (diagnóstico)</h3>
      <p class="small muted">Abre, só para consulta, os relatórios de caixa de cada loja (abertura, sangrias, fechamento) no dia escolhido acima
        e mostra o que o CPlug guarda. Nada é alterado no CPlug. Escolha um dia em que as lojas abriram e fecharam o caixa.</p>
      <div class="row">
        <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="btn-int-cash" ${ok ? '' : 'disabled'}>Ler o caixa do CPlug</button></div>
        <div class="field"><label>&nbsp;</label><a class="btn btn-secondary ${INT.cash ? '' : 'hidden'}" href="/api/admin/integracoes/cplug/caixa/diagnostico">Baixar diagnóstico do caixa</a></div>
      </div>
      <div id="int-cash">${INT.cash ? cashProbeResult(INT.cash) : ''}</div>
      <h3 style="margin-bottom:4px">Onde o CPlug guarda o reforço?</h3>
      <p class="small muted">O sistema procura sozinho, só lendo, em outras telas do CPlug (PDV, logs de usuários, fluxo de caixa, extrato, relatórios)
        o valor digitado na abertura do caixa no dia escolhido acima e mostra o resumo aqui. Leva de 3 a 5 minutos; pode sair da tela e voltar depois.
        Nada é alterado no CPlug.</p>
      <div class="row">
        <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="btn-int-search" ${ok ? '' : 'disabled'}>Procurar o reforço no CPlug</button></div>
        <div class="field"><label>&nbsp;</label><a class="btn btn-secondary ${INT.search && INT.search.summary ? '' : 'hidden'}" href="/api/admin/integracoes/cplug/caixa/procurar/diagnostico">Baixar detalhes</a></div>
      </div>
      <div id="int-search">${INT.search ? cashSearchResult(INT.search) : ''}</div>
      <h3 style="margin-bottom:4px">Histórico de vendas</h3>
      <p class="small muted">Busca no CPlug, só lendo, as vendas por produto dos dias antigos que ainda não estão no sistema (sem o caixa),
        um dia por vez, em segundo plano. Serve para o pedido de reposição e as análises. Pode levar cerca de 1 hora; pode sair da tela.</p>
      <div class="row">
        <div class="field"><label>De</label><input type="date" id="hist-from" value="2026-06-01"></div>
        <div class="field"><label>Até</label><input type="date" id="hist-to" value="2026-11-11"></div>
        <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="btn-int-hist" ${ok ? '' : 'disabled'}>Buscar o histórico de vendas</button></div>
      </div>
      <div id="int-hist" class="small"></div>
    </div>
    <div id="int-result">${r ? integrationResult(r) : ''}</div>
    <div class="card" id="custos-card"><div class="empty">Carregando…</div></div>
    <div class="card" id="fiscal-card"><div class="empty">Carregando…</div></div>
    <div class="card" id="rede-card"><div class="empty">Carregando…</div></div>
    <div class="card" id="itau-card"><div class="empty">Carregando…</div></div>
    <div class="card" id="santander-card"><div class="empty">Carregando…</div></div>
    <div class="card" id="getnet-card"><div class="empty">Carregando…</div></div>
    <div class="card" id="whatsapp-card"><div class="empty">Carregando…</div></div>`;
  renderWhatsappCard();
  renderRedeCard();
  renderFiscalCard().catch(() => {});
  renderCostsCard().catch(() => {});
  renderItauCard();
  renderSantanderCard();
  renderGetnetCard();
  renderAutoCard();
  $('#int-date').addEventListener('change', (e) => { INT.date = e.target.value; });
  const cashBtn = $('#btn-int-cash');
  cashBtn.addEventListener('click', () => guard(async () => {
    cashBtn.disabled = true;
    cashBtn.textContent = 'Lendo o caixa no CPlug… (pode levar 1 a 2 minutos)';
    try {
      INT.cash = await api('/api/admin/integracoes/cplug/caixa', { method: 'POST', body: { date: INT.date } });
    } finally {
      cashBtn.disabled = false;
    }
    renderIntegrations();
  }));
  const histBox = () => $('#int-hist');
  const pollHist = async () => {
    const r = await api('/api/admin/integracoes/cplug/historico');
    const box = histBox(); if (!box) return;
    const h = r.history; const sv = r.saved || {};
    box.innerHTML = `Vendas guardadas: ${sv.n || 0} dias${sv.first ? ` (de ${fmtDate(sv.first, false)} a ${fmtDate(sv.last, false)})` : ''}.`
      + (h ? ` Busca de ${fmtDate(h.from, false)} a ${fmtDate(h.to, false)}: ${h.done} de ${h.total} dias${h.failed.length ? `, ${h.failed.length} com erro` : ''}${h.finished_at ? ' — concluída.' : ' — em andamento…'}` : '');
    if (h && !h.finished_at) setTimeout(() => pollHist().catch(() => {}), 10000);
  };
  pollHist().catch(() => {});
  $('#btn-int-hist').addEventListener('click', () => guard(async () => {
    await api('/api/admin/integracoes/cplug/historico', { method: 'POST', body: { from: $('#hist-from').value, to: $('#hist-to').value } });
    toast("Busca do histórico iniciada.", "ok");
    pollHist().catch(() => {});
  }));
  const searchBtn = $('#btn-int-search');
  const pollSearch = async () => {
    INT.search = await api('/api/admin/integracoes/cplug/caixa/procurar');
    const box = $('#int-search');
    if (!box) return; // saiu da tela
    box.innerHTML = cashSearchResult(INT.search);
    searchBtn.disabled = INT.search.running;
    searchBtn.textContent = INT.search.running ? 'Procurando no CPlug…' : 'Procurar o reforço no CPlug';
    if (INT.search.running) setTimeout(() => pollSearch().catch(() => {}), 5000);
    else if (INT.search.summary) renderIntegrations();
  };
  if (!INT.search) pollSearch().catch(() => {});
  else if (INT.search.running) setTimeout(() => pollSearch().catch(() => {}), 5000);
  searchBtn.addEventListener('click', () => guard(async () => {
    INT.search = await api('/api/admin/integracoes/cplug/caixa/procurar', { method: 'POST', body: { date: INT.date } });
    await pollSearch();
  }));
  const btn = $('#btn-int-test');
  btn.addEventListener('click', () => guard(async () => {
    btn.disabled = true;
    btn.textContent = 'Buscando no CPlug… (pode levar até 1 minuto)';
    try {
      INT.result = await api('/api/admin/integracoes/cplug/testar', { method: 'POST', body: { date: INT.date } });
    } finally {
      btn.disabled = false;
    }
    renderIntegrations();
  }));
}

function cashSearchResult(r) {
  if (!r) return '';
  if (r.running) return `<div class="alert small">Procurando no CPlug desde ${fmtDate(String(r.started_at).replace('T', ' ').slice(0, 19), true)}… o resumo aparece aqui quando terminar (3 a 5 minutos).</div>`;
  const s = r.summary;
  if (!s) return '';
  const rows = s.rows.length ? `<table class="small"><thead><tr><th>Loja</th><th>Operador</th><th>Quando</th><th>Tipo</th><th>Valor</th><th>Tela</th></tr></thead><tbody>
    ${s.rows.map((x) => `<tr><td>${esc(x.loja)}</td><td>${esc(x.operador ?? '—')}</td><td>${esc(x.quando ?? '—')}</td><td>${esc(x.tipo)}</td><td>${esc(x.valor ?? '—')}</td><td class="mono">${esc(x.tela)}</td></tr>`).join('')}</tbody></table>` : '';
  const pages = s.pages.length ? `<details class="small"><summary>Trechos encontrados (${s.pages.length})</summary><table class="small"><thead><tr><th>Loja</th><th>Tela</th><th>Trecho</th></tr></thead><tbody>
    ${s.pages.map((f) => `<tr><td>${esc(f.loja)}</td><td class="mono">${esc(f.path)}</td><td>${f.hits.map((h) => esc(h)).join('<hr style="margin:2px 0">')}</td></tr>`).join('')}</tbody></table></details>` : '';
  return `<p class="small"><strong>Resumo (dia ${fmtDate(r.date, false)}):</strong> ${esc(s.verdict)}</p>${rows}${pages}
    <p class="small muted">${s.requests} tela(s)/lista(s) abertas, terminado em ${fmtDate(String(r.finished_at).replace('T', ' ').slice(0, 19), true)}.</p>`;
}

function cashProbeResult(r) {
  if (r.error) return `<div class="alert alert-warn small">${esc(r.error)}</div>`;
  const menu = r.menu.length ? r.menu.map((l) => `${esc(l.label || l.path)} <span class="mono muted">${esc(l.path)}</span>`).join('<br>') : 'nenhum link de caixa achado no menu';
  return `<p class="small"><strong>Dia ${fmtDate(r.date, false)}</strong> · ${r.pages_count} página(s) lida(s).<br><span class="muted">Menu:</span><br>${menu}</p>
    ${r.stores.map((st) => `<p class="small" style="margin-bottom:2px"><strong>${esc(st.name)}</strong>${st.errors.length ? ` · <span class="text-danger">${esc(st.errors.join(' '))}</span>` : ''}</p>
      <table class="small"><thead><tr><th>Página</th><th>Resposta</th><th>Tabelas/listas</th><th>Linhas</th></tr></thead><tbody>
      ${st.probes.map((p) => `<tr><td class="mono">${esc(p.path)}</td><td>${p.status === 200 ? 'abriu' : `não abriu (${p.status})`}${p.submitted ? ', relatório gerado' : ''}${p.pdf ? (p.pdf.is_pdf ? `, PDF baixado (${Math.round(p.pdf.bytes / 1024)} KB)` : ', PDF não veio') : ''}</td><td>${p.found}</td><td>${p.rows}</td></tr>`).join('')}
      </tbody></table>`).join('')}
    <p class="small muted">Baixe o diagnóstico e mande para o Claude: ele mostra o que o CPlug guarda de cada caixa.</p>`;
}

// Itaú: extrato e saldo pela API oficial (certificado + credencial). Grava em Financeiro → Bancos.
let ITAU_RESULT = null;
async function renderItauCard() {
  const box = $('#itau-card');
  if (!box) return;
  const st = await api('/api/admin/integracoes/itau');
  const c = st.certificate || {};
  const flag = (v, label, extra = '') => `<li>${v ? '✅' : '❌'} ${label}${extra}</li>`;
  const certLine = c.cert_found
    ? (c.valid_to ? ` — vale até <strong>${fmtDate(c.valid_to, false)}</strong>${c.days_left <= 30 ? ` <span class="qty-neg"><strong>(faltam ${c.days_left} dias: renove no Itaú for Developers!)</strong></span>` : ` (faltam ${c.days_left} dias)`}` : ` — ${esc(c.cert_error || '')}`)
    : ' <strong>faltando</strong> (Secret File itau.crt)';
  const creds = st.credentials || [];
  const ready = creds.length > 0 || (st.configured.client_id && st.configured.client_secret && c.cert_found && c.key_found && st.configured.contas.length);
  const certTxt = (x) => (x.valid_to ? `vale até <strong>${fmtDate(x.valid_to, false)}</strong>${x.days_left <= 30 ? ` <span class="qty-neg"><strong>(faltam ${x.days_left} dias: renove!)</strong></span>` : ` (faltam ${x.days_left} dias)`}` : '');
  const r = ITAU_RESULT;
  const statusName = { ok: 'OK', parcial: 'Parcial', erro: 'Erro', rodando: 'Rodando' };
  box.innerHTML = `
    <h2 style="margin-top:0">Itaú (extrato e saldo da conta)</h2>
    <p class="small muted">API oficial do Itaú, só leitura. Os lançamentos entram em <strong>Financeiro → Bancos</strong>, junto com os OFX, sem duplicar; a conciliação continua sendo feita lá.</p>
    ${creds.length ? `<div class="table-wrap"><table><thead><tr><th>Credencial</th><th>Client ID</th><th>Contas</th><th>Certificado</th><th></th></tr></thead><tbody>
      ${creds.map((x) => `<tr><td>${esc(x.label || '—')}${x.cnpj ? `<div class="small muted">${esc(fmtCnpj(x.cnpj))}</div>` : ''}</td><td class="mono small">${esc(x.client_id)} <button type="button" class="btn-link small" data-itau-copy="${esc(x.client_id_full)}">copiar</button></td>
        <td class="small">${x.accounts.map(esc).join('<br>')}</td><td class="small">✅ ${certTxt(x)}${x.has_secret ? '' : '<div class="qty-neg">sem Client Secret</div>'}</td>
        <td><button class="btn-secondary btn-sm" data-itau-del="${x.id}">Desativar</button></td></tr>`).join('')}
      </tbody></table></div>`
    : !(st.configured.client_id || c.cert_found) ? '<p class="small"><strong>Ainda sem credencial.</strong> Gere o certificado abaixo com a planilha que o Itaú mandou.</p>'
    : `<ul class="small" style="padding-left:18px">
      ${flag(st.configured.client_id, '<span class="mono">ITAU_CLIENT_ID</span>')}${flag(st.configured.client_secret, '<span class="mono">ITAU_CLIENT_SECRET</span>')}
      ${flag(c.cert_found, 'certificado <span class="mono">itau.crt</span>', certLine)}${flag(c.key_found, 'chave <span class="mono">itau.key</span>', c.key_found ? '' : ' <strong>faltando</strong> (Secret File)')}
      ${flag(st.configured.contas.length, '<span class="mono">ITAU_CONTAS</span>', st.configured.contas.length ? ` — ${st.configured.contas.map(esc).join(', ')}` : ' <strong>faltando</strong> (ex.: 1234/0012345-6)')}
    </ul>`}
    <details ${creds.length ? '' : 'open'} style="margin:10px 0"><summary><strong>Gerar certificado com a planilha do Itaú</strong> (Client ID + token temporário)</summary>
      <p class="small muted">Use uma linha da planilha que o Itaú mandou por e-mail. O token temporário vale <strong>7 dias</strong> e só serve para gerar o certificado.
        O sistema cria a chave, pede o certificado ao Itaú e guarda tudo; o Client Secret vem junto e fica guardado. Nada disso aparece na tela nem no registro de alterações.</p>
      <form id="itau-cert-form" autocomplete="off">
        <div class="grid grid-2" style="gap:4px 14px">
          <div class="field"><label>Nome desta credencial</label><input name="label" placeholder="Ex.: Matriz (Loja 1)"></div>
          <div class="field"><label>CNPJ da linha da planilha</label><input name="cnpj" placeholder="63.532.954/0001-65"></div>
          <div class="field"><label>Client ID</label><input name="client_id" required autocomplete="off" data-lpignore="true" spellcheck="false"></div>
          <div class="field"><label>Token temporário</label><input name="token" type="password" required autocomplete="new-password" data-lpignore="true"></div>
          <div class="field"><label>Nome da empresa (sem acento)</label><input name="organization" value="GELARE LOJA MT01 LTDA" required></div>
          <div class="field"><label>Cidade / UF</label><div class="row"><input name="city" value="SINOP" required style="max-width:200px"><input name="state" value="MT" required style="max-width:70px"></div></div>
        </div>
        <div class="field"><label>Contas desta credencial</label>
          ${st.store_accounts.map((a) => `<label class="small" style="display:block"><input type="checkbox" name="accounts" value="${esc(a.itau_account)}"> ${esc(a.itau_account)} — ${esc(a.name)}${a.cnpj ? ` (${esc(fmtCnpj(a.cnpj))})` : ''}</label>`).join('') || '<span class="small muted">Cadastre a conta do Itaú em Lojas → Cadastro das lojas.</span>'}
          <input name="accounts_extra" placeholder="Outra conta (agência/conta-dígito), se precisar" style="max-width:320px;margin-top:4px"></div>
        <button type="submit" id="btn-itau-cert">Gerar certificado</button>
      </form>
    </details>
    <div class="row">
      <div class="field"><label>Período</label><select id="itau-days"><option value="3">últimos 3 dias</option><option value="7" selected>últimos 7 dias</option><option value="30">últimos 30 dias</option><option value="60">últimos 60 dias</option></select></div>
      <div class="field"><label>&nbsp;</label><button id="btn-itau" ${ready ? '' : 'disabled'}>Buscar extrato agora</button></div>
      <div class="field"><label>&nbsp;</label><a class="btn btn-secondary ${st.has_diagnostic ? '' : 'hidden'}" href="/api/admin/integracoes/itau/diagnostico">Baixar diagnóstico</a></div>
      <div class="field"><label>&nbsp;</label><label class="small"><input type="checkbox" id="itau-auto" ${st.auto ? 'checked' : ''}> Buscar sozinho a cada 3 horas (6h–22h)</label></div>
    </div>
    ${r ? (r.problems && r.problems.length && !(r.results || []).length ? `<div class="alert alert-error small"><strong>Não deu certo:</strong> ${r.problems.map(esc).join('<br>')}</div>`
      : `<div class="alert alert-ok small">Extrato do Itaú lido.${r.problems && r.problems.length ? ` Avisos: ${r.problems.map(esc).join('; ')}` : ''}</div>
        <div class="table-wrap"><table><thead><tr><th>Conta</th><th class="num">Lançamentos lidos</th><th class="num">Novos</th><th class="num">Já existiam</th><th class="num">Saldo (banco)</th></tr></thead><tbody>
        ${(r.results || []).map((x) => `<tr><td>${esc(x.conta)}</td><td class="num">${x.eventos}</td><td class="num">${x.new}</td><td class="num">${x.duplicate}</td><td class="num">${x.saldo_cents === null ? '—' : money(x.saldo_cents)}</td></tr>`).join('')}
        </tbody></table></div>`) : ''}
    ${st.runs.length ? `<details style="margin-top:8px"><summary class="small">Últimas buscas</summary><div class="table-wrap"><table><thead><tr><th>Quando</th><th>Tipo</th><th>Situação</th><th>Detalhe</th></tr></thead><tbody>
      ${st.runs.map((x) => `<tr><td class="small nowrap">${fmtDate(x.started_at)}</td><td class="small">${x.kind === 'auto' ? 'Automática' : 'Manual'}</td><td class="small">${statusName[x.status] || esc(x.status)}</td><td class="small">${esc(x.message || '')}</td></tr>`).join('')}
      </tbody></table></div></details>` : ''}`;
  $$('[data-itau-del]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    if (!confirm('Desativar esta credencial do Itaú? O sistema para de buscar o extrato com ela.')) return;
    await api(`/api/admin/integracoes/itau/certificado/${b.dataset.itauDel}`, { method: 'DELETE' });
    renderItauCard();
  })));
  // marca sozinho as contas da loja com o mesmo CNPJ digitado
  const form = $('#itau-cert-form');
  form.cnpj.addEventListener('change', () => {
    const d = form.cnpj.value.replace(/\D/g, '');
    st.store_accounts.forEach((a, i) => { const cb = form.querySelectorAll('[name=accounts]')[i]; if (cb && d) cb.checked = String(a.cnpj || '') === d; });
  });
  // o navegador costuma preencher Client ID e token com o e-mail e a senha salvos: limpa e confere
  setTimeout(() => { if (/@/.test(form.client_id.value)) { form.client_id.value = ''; form.token.value = ''; } }, 600);
  box.querySelectorAll('[data-itau-copy]').forEach((b) => b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(b.dataset.itauCopy); b.textContent = 'copiado!'; } catch { prompt('Client ID:', b.dataset.itauCopy); }
  }));
  form.addEventListener('submit', (e) => guard(async () => {
    e.preventDefault();
    if (/@/.test(form.client_id.value)) throw new Error('O campo Client ID está com um e-mail: o navegador preencheu sozinho. Apague e cole o Client ID da planilha do Itaú.');
    const fd = new FormData(form);
    const accounts = [...fd.getAll('accounts'), ...String(fd.get('accounts_extra') || '').split(/[,;]+/)].map((x) => String(x).trim()).filter(Boolean);
    const btn = $('#btn-itau-cert');
    btn.disabled = true;
    btn.textContent = 'Pedindo o certificado ao Itaú…';
    try {
      const r = await api('/api/admin/integracoes/itau/certificado', { method: 'POST', body: {
        label: fd.get('label'), cnpj: fd.get('cnpj'), client_id: fd.get('client_id'), token: fd.get('token'),
        organization: fd.get('organization'), city: fd.get('city'), state: fd.get('state'), accounts } });
      alert(`Certificado gerado! Vale até ${fmtDate(r.valid_to, false)}.\n${r.secret_received ? 'O Client Secret veio junto e ficou guardado.' : 'ATENÇÃO: o Itaú não mandou o Client Secret. Avise o suporte do sistema.'}\n${r.token_ok ? 'Acesso testado: OK.' : `Teste de acesso ainda não passou${r.token_error ? ` (${r.token_error})` : ''}. O Itaú avisa que as permissões levam até 2 dias úteis.`}`);
    } finally {
      btn.disabled = false;
    }
    renderItauCard();
  }));
  $('#itau-auto').addEventListener('change', (e) => guard(async () => {
    await api('/api/admin/integracoes/itau/automacao', { method: 'PUT', body: { auto: e.target.checked } });
  }));
  const btn = $('#btn-itau');
  btn.addEventListener('click', () => guard(async () => {
    btn.disabled = true;
    btn.textContent = 'Consultando o Itaú…';
    try {
      ITAU_RESULT = await api('/api/admin/integracoes/itau/buscar', { method: 'POST', body: { days: Number($('#itau-days').value) } });
    } finally {
      btn.disabled = false;
    }
    renderItauCard();
  }));
}

// Santander: extrato pela API oficial (e-CNPJ A1). Grava em Financeiro → Bancos, como o Itaú e os OFX.
let SANTANDER_RESULT = null;
async function renderSantanderCard() {
  const box = $('#santander-card');
  if (!box) return;
  const st = await api('/api/admin/integracoes/santander');
  const flag = (v, label, extra = '') => `<li>${v ? '✅' : '❌'} ${label}${extra}</li>`;
  const conns = st.conexoes || [st];
  const okConn = (x) => x.configured.client_id && x.configured.client_secret && x.configured.cert && x.cert_check && x.cert_check.ok && x.configured.contas.length;
  const ready = conns.some(okConn);
  const r = SANTANDER_RESULT;
  const statusName = { ok: 'OK', parcial: 'Parcial', erro: 'Erro', rodando: 'Rodando' };
  const connHtml = (x) => {
    const c = x.configured; const P = x.prefixo || 'SANTANDER_'; const m = (k) => `<span class="mono">${P}${k}</span>`;
    return `${conns.length > 1 ? `<div class="small" style="margin-top:6px"><strong>${esc(x.nome)}</strong> (variáveis ${esc(P)}…)</div>` : ''}
    <ul class="small" style="padding-left:18px;margin-top:4px">
      ${flag(c.client_id, m('CLIENT_ID'))}${flag(c.client_secret, m('CLIENT_SECRET'))}
      ${flag(c.cert && x.cert_check && x.cert_check.ok, `${m('CERT_PFX')} + ${m('CERT_SENHA')}`, x.cert_check && !x.cert_check.ok ? ` — <strong>${esc(x.cert_check.error)}</strong>` : c.cert ? ` — certificado abriu com a senha${x.cert_check && x.cert_check.subject ? `: ${esc(x.cert_check.subject)}` : ''}${x.cert_check && x.cert_check.valid_to ? `, vale até ${fmtDate(x.cert_check.valid_to, false)}` : ''}` : '')}
      ${x.cert_check && x.cert_check.ok ? `<li style="list-style:none;margin:2px 0 4px -18px"><a class="btn btn-secondary btn-sm" href="/api/admin/integracoes/santander/certificado-publico?c=${conns.indexOf(x) + 1}">Baixar certificado público (.cer) para o portal</a></li>` : ''}
      ${flag(c.contas.length, m('CONTAS'), c.contas.length ? ` — ${c.contas.map(esc).join(', ')}` : ' <strong>faltando</strong> (ex.: 4316.13005206-3)')}
      ${flag(x.ambiente === 'producao', '<span class="mono">SANTANDER_AMBIENTE</span>', x.ambiente === 'producao' ? ' = producao' : ' = sandbox (para as contas reais, use producao)')}
    </ul>`;
  };
  box.innerHTML = `
    <h2 style="margin-top:0">Santander (extrato da conta)</h2>
    <p class="small muted">API oficial do Santander (Portal do Desenvolvedor), com o certificado e-CNPJ A1 da empresa. Só leitura. Ambiente: <strong>${st.ambiente === 'producao' ? 'produção' : 'teste (sandbox)'}</strong>.
      Os lançamentos entram em <strong>Financeiro → Bancos</strong>, sem duplicar com os OFX.
      Para uma conta de outro CNPJ (ex.: a filial), com outra aplicação no portal, use as mesmas variáveis com <span class="mono">SANTANDER_2_</span>.</p>
    ${conns.map(connHtml).join('')}
    <div class="row">
      <div class="field"><label>Período</label><select id="sant-days"><option value="3">últimos 3 dias</option><option value="7" selected>últimos 7 dias</option><option value="30">últimos 30 dias</option><option value="60">últimos 60 dias</option></select></div>
      <div class="field"><label>&nbsp;</label><button id="btn-sant" ${ready ? '' : 'disabled'}>Buscar extrato agora</button></div>
      <div class="field"><label>&nbsp;</label><a class="btn btn-secondary ${st.has_diagnostic ? '' : 'hidden'}" href="/api/admin/integracoes/santander/diagnostico">Baixar diagnóstico</a></div>
      <div class="field"><label>&nbsp;</label><label class="small"><input type="checkbox" id="sant-auto" ${st.auto ? 'checked' : ''}> Buscar sozinho a cada 3 horas (6h–22h)</label></div>
    </div>
    ${r ? (r.problems && r.problems.length && !(r.results || []).length ? `<div class="alert alert-error small"><strong>Não deu certo:</strong> ${r.problems.map(esc).join('<br>')}</div>`
      : `<div class="alert alert-ok small">Extrato do Santander lido.${r.problems && r.problems.length ? ` Avisos: ${r.problems.map(esc).join('; ')}` : ''}</div>
        <div class="table-wrap"><table><thead><tr><th>Conta</th><th class="num">Lançamentos lidos</th><th class="num">Novos</th><th class="num">Já existiam</th><th class="num">Saldo</th></tr></thead><tbody>
        ${(r.results || []).map((x) => `<tr><td>${esc(x.conta)}</td><td class="num">${x.eventos}</td><td class="num">${x.new}</td><td class="num">${x.duplicate}</td><td class="num">${x.saldo_cents === null ? '—' : money(x.saldo_cents)}</td></tr>`).join('')}
        </tbody></table></div>`) : ''}
    ${st.runs.length ? `<details style="margin-top:8px"><summary class="small">Últimas buscas</summary><div class="table-wrap"><table><thead><tr><th>Quando</th><th>Tipo</th><th>Situação</th><th>Detalhe</th></tr></thead><tbody>
      ${st.runs.map((x) => `<tr><td class="small nowrap">${fmtDate(x.started_at)}</td><td class="small">${x.kind === 'auto' ? 'Automática' : 'Manual'}</td><td class="small">${statusName[x.status] || esc(x.status)}</td><td class="small">${esc(x.message || '')}</td></tr>`).join('')}
      </tbody></table></div></details>` : ''}`;
  $('#sant-auto').addEventListener('change', (e) => guard(async () => {
    await api('/api/admin/integracoes/santander/automacao', { method: 'PUT', body: { auto: e.target.checked } });
  }));
  const btn = $('#btn-sant');
  btn.addEventListener('click', () => guard(async () => {
    btn.disabled = true;
    btn.textContent = 'Consultando o Santander…';
    try {
      SANTANDER_RESULT = await api('/api/admin/integracoes/santander/buscar', { method: 'POST', body: { days: Number($('#sant-days').value) } });
    } finally {
      btn.disabled = false;
    }
    renderSantanderCard();
  }));
}

// WhatsApp dos sócios: o mesmo número da consultoria como mais um aparelho conectado; só envia, só para o grupo escolhido.
const WA = { groups: null, preview: null, tipo: 'diario', data: '', poll: null, cxLoja: '', cxData: '', cxPreview: null, dest: 'eu' };
const WA_STATUS = { conectado: '🟢 Conectado', qr: '🟡 Aguardando a leitura do QR Code', conectando: '🟡 Conectando…', desligado: '⚪ Desligado', erro: '🔴 Erro' };
async function renderWhatsappCard() {
  const box = $('#whatsapp-card');
  if (!box) { if (WA.poll) { clearTimeout(WA.poll); WA.poll = null; } return; }
  const st = await api('/api/admin/integracoes/whatsapp');
  const on = st.status === 'conectado';
  const hours = Array.from({ length: 15 }, (_, i) => i + 6);
  const kinds = { diario: 'Diário', semanal: 'Semanal', teste: 'Teste (para mim)', manual: 'Manual', caixa: 'Caixa' };
  box.innerHTML = `
    <h2 style="margin-top:0">WhatsApp dos sócios</h2>
    <p class="small muted">O mesmo número da consultoria entra aqui como mais um <strong>aparelho conectado</strong> (o WhatsApp aceita até 4).
      O sistema <strong>só envia</strong> mensagens, e só para o grupo escolhido abaixo. Não lê as conversas.</p>
    <p><strong>${WA_STATUS[st.status] || esc(st.status)}</strong>${on && st.me ? ` — número ${esc(st.me.number)}${st.me.name ? ` (${esc(st.me.name)})` : ''}` : ''}</p>
    ${st.error ? `<p class="small" style="color:#b45309">${esc(st.error)}</p>` : ''}
    ${!st.persistent ? '<p class="small" style="color:#b91c1c">Sem disco permanente: a conexão não fica guardada.</p>' : ''}
    ${st.qr_image ? `<div class="row" style="align-items:flex-start;gap:18px">
        <img src="${st.qr_image}" alt="QR Code do WhatsApp" style="width:240px;height:240px;border:1px solid #ddd;border-radius:8px">
        <ol class="small" style="max-width:420px">
          <li>No celular do número, abra o <strong>WhatsApp</strong>.</li>
          <li>Toque em <strong>⋮</strong> (Android) ou <strong>Configurações</strong> (iPhone) → <strong>Aparelhos conectados</strong>.</li>
          <li>Toque em <strong>Conectar um aparelho</strong> e aponte a câmera para este código.</li>
          <li>O código muda a cada ~20 segundos; a tela atualiza sozinha.</li>
        </ol></div>` : ''}
    <div class="row">
      ${!on && st.status !== 'qr' ? '<button id="wa-connect">Conectar (mostrar QR Code)</button>' : ''}
      ${on || st.session_saved || st.status === 'qr' ? '<button class="btn-secondary" id="wa-disconnect">Desconectar</button>' : ''}
    </div>
    ${on ? `
    <h3 style="margin-bottom:4px">Grupo dos sócios</h3>
    <div class="row">
      <div class="field grow"><label>Grupo</label><select id="wa-group">
        ${st.target.id && !(WA.groups || []).some((g) => g.id === st.target.id) ? `<option value="${esc(st.target.id)}">${esc(st.target.name || st.target.id)}</option>` : ''}
        ${!st.target.id ? '<option value="">— escolha —</option>' : ''}
        ${(WA.groups || []).map((g) => `<option value="${esc(g.id)}" ${g.id === st.target.id ? 'selected' : ''}>${esc(g.name)} (${g.size})</option>`).join('')}
      </select></div>
      <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="wa-load-groups">${WA.groups ? 'Atualizar lista' : 'Carregar grupos'}</button></div>
      <div class="field"><label>&nbsp;</label><button id="wa-save-group">Salvar grupo</button></div>
    </div>
    <p class="small muted">O grupo só aparece depois que o número for adicionado a ele.</p>
    <h3 style="margin-bottom:4px">Envio automático</h3>
    <div class="row">
      <label class="small"><input type="checkbox" id="wa-diario" ${st.config.diario ? 'checked' : ''}> Relatório diário (vendas do dia anterior)</label>
      <label class="small"><input type="checkbox" id="wa-semanal" ${st.config.semanal ? 'checked' : ''}> Resumo da semana (às segundas)</label>
      <div class="field"><label>Horário</label><select id="wa-hora">${hours.map((h) => `<option value="${h}" ${h === st.config.hora ? 'selected' : ''}>${h}h</option>`).join('')}</select></div>
      <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="wa-save-config">Salvar</button></div>
    </div>
    <p class="small muted">Se as vendas do CPlug ainda não chegaram no horário, o sistema espera até as 11h. Nada é enviado duas vezes.</p>` : ''}
    <h3 style="margin-bottom:4px">Relatório de caixa de uma loja</h3>
    <div class="row">
      <div class="field"><label>Loja</label><select id="wa-cx-loja">${st.lojas.map((l) => `<option value="${l.id}" ${String(l.id) === String(WA.cxLoja) ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Dia</label><input type="date" id="wa-cx-data" value="${esc(WA.cxData)}" max="${todayLocal()}"></div>
      <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="wa-cx-preview">Ver prévia</button></div>
      ${on ? `<div class="field"><label>Enviar para</label><select id="wa-dest">
          <option value="eu" ${WA.dest === 'eu' ? 'selected' : ''}>O próprio número (teste)</option>
          ${st.target.id ? `<option value="grupo" ${WA.dest === 'grupo' ? 'selected' : ''}>Grupo: ${esc(st.target.name || '')}</option>` : ''}
          ${st.contacts.map((c) => `<option value="c:${esc(c.number)}" ${WA.dest === `c:${c.number}` ? 'selected' : ''}>${esc(c.name)} (${esc(c.number)})</option>`).join('')}
        </select></div>
        <div class="field"><label>&nbsp;</label><button id="wa-cx-send">Enviar</button></div>` : ''}
    </div>
    <p class="small muted">Se o fechamento desse dia ainda não foi lido do CPlug, o sistema busca antes (leva ~1 minuto).
      <strong>Hoje</strong> = prévia: atualiza as vendas e lê o caixa ao vivo no CPlug (1 a 2 minutos), sem guardar.</p>
    ${WA.cxPreview ? `<img src="${WA.cxPreview}" alt="Relatório de caixa" style="max-width:520px;width:100%;border:1px solid #e5e7eb;border-radius:10px">
      <p class="small muted">É esta imagem que vai no WhatsApp.</p>` : ''}
    <h3 style="margin-bottom:4px">Contatos autorizados</h3>
    <p class="small muted">Números que podem receber relatórios individualmente (além do grupo). Use DDD + número.</p>
    <div class="table-wrap"><table><tbody>
      ${st.contacts.map((c, i) => `<tr><td>${esc(c.name)}</td><td>${esc(c.number)}</td><td><button class="btn-secondary btn-sm" data-wa-del="${i}">Remover</button></td></tr>`).join('') || '<tr><td class="muted small">Nenhum contato.</td></tr>'}
    </tbody></table></div>
    <div class="row">
      <div class="field"><label>Nome</label><input id="wa-c-nome" placeholder="Ex.: Eugenio"></div>
      <div class="field"><label>Número (com DDD)</label><input id="wa-c-num" inputmode="tel" placeholder="(00) 00000-0000"></div>
      <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="wa-c-add">Adicionar</button></div>
    </div>
    <h3 style="margin-bottom:4px">Prévia do relatório</h3>
    <div class="row">
      <div class="field"><label>Tipo</label><select id="wa-tipo"><option value="diario" ${WA.tipo === 'diario' ? 'selected' : ''}>Diário</option><option value="semanal" ${WA.tipo === 'semanal' ? 'selected' : ''}>Semanal</option></select></div>
      <div class="field"><label>${WA.tipo === 'semanal' ? 'Segunda-feira da semana' : 'Dia'} (vazio = o último)</label><input type="date" id="wa-data" value="${esc(WA.data)}"></div>
      <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="wa-preview">Ver prévia</button></div>
      ${on ? `<div class="field"><label>&nbsp;</label><button class="btn-secondary" id="wa-send-me">Enviar teste para mim</button></div>
      <div class="field"><label>&nbsp;</label><button id="wa-send-group" ${st.target.id ? '' : 'disabled'}>Enviar no grupo agora</button></div>` : ''}
    </div>
    ${WA.preview ? `<p class="small muted">Os * viram <strong>negrito</strong> no WhatsApp.</p><pre style="white-space:pre-wrap;background:#f6f7f9;border-radius:8px;padding:12px;max-width:520px">${esc(WA.preview)}</pre>` : ''}
    ${st.history.length ? `<h3 style="margin-bottom:4px">Últimos envios</h3><div class="table-wrap"><table><thead><tr><th>Quando</th><th>Tipo</th><th>Referente a</th><th>Para</th><th>Situação</th></tr></thead><tbody>
      ${st.history.map((h) => `<tr><td>${esc(fmtDate(h.created_at))}</td><td>${esc(kinds[h.kind] || h.kind)}</td><td>${h.ref ? esc(fmtDate(h.ref.slice(0, 10), false)) : ''}</td>
        <td>${esc(h.target_name || '')}</td><td>${h.status === 'enviado' ? '✅ enviado' : `❌ ${esc(h.error || 'erro')}`}</td></tr>`).join('')}
    </tbody></table></div>` : ''}`;

  const b = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', () => guard(fn)); };
  b('#wa-connect', async () => { $('#wa-connect').disabled = true; await api('/api/admin/integracoes/whatsapp/conectar', { method: 'POST', body: {} }); renderWhatsappCard(); });
  b('#wa-disconnect', async () => {
    if (!confirm('Desconectar o WhatsApp deste sistema? (o celular e a consultoria continuam normais)')) return;
    await api('/api/admin/integracoes/whatsapp/desconectar', { method: 'POST', body: {} }); WA.groups = null; renderWhatsappCard();
  });
  b('#wa-load-groups', async () => { WA.groups = (await api(`/api/admin/integracoes/whatsapp/grupos${WA.groups ? '?refresh=1' : ''}`)).groups; renderWhatsappCard(); });
  b('#wa-save-group', async () => {
    const sel = $('#wa-group'); if (!sel.value) return toast('Escolha o grupo.', 'error');
    await api('/api/admin/integracoes/whatsapp/config', { method: 'PUT', body: { grupo_id: sel.value, grupo_nome: sel.selectedOptions[0].textContent.replace(/ \(\d+\)$/, '') } });
    toast('Grupo salvo.', 'ok'); renderWhatsappCard();
  });
  b('#wa-save-config', async () => {
    await api('/api/admin/integracoes/whatsapp/config', { method: 'PUT', body: { diario: $('#wa-diario').checked, semanal: $('#wa-semanal').checked, hora: Number($('#wa-hora').value) } });
    toast('Envio automático salvo.', 'ok'); renderWhatsappCard();
  });
  const tipoEl = $('#wa-tipo'); if (tipoEl) tipoEl.addEventListener('change', (e) => { WA.tipo = e.target.value; WA.preview = null; renderWhatsappCard(); });
  const dataEl = $('#wa-data'); if (dataEl) dataEl.addEventListener('change', (e) => { WA.data = e.target.value; });
  const q = () => `tipo=${WA.tipo}${WA.data ? `&data=${WA.data}` : ''}`;
  b('#wa-preview', async () => { WA.preview = (await api(`/api/admin/integracoes/whatsapp/previa?${q()}`)).text; renderWhatsappCard(); });
  const sendTo = async (para) => {
    const r = await api('/api/admin/integracoes/whatsapp/enviar', { method: 'POST', body: { tipo: WA.tipo, data: WA.data || undefined, para } });
    toast(`Enviado para ${r.to}.`, 'ok'); renderWhatsappCard();
  };
  b('#wa-send-me', () => sendTo('eu'));
  b('#wa-send-group', async () => { if (confirm('Enviar este relatório agora no grupo dos sócios?')) await sendTo('grupo'); });

  const cxSel = $('#wa-cx-loja'); if (cxSel) { if (!WA.cxLoja) WA.cxLoja = cxSel.value; cxSel.addEventListener('change', (e) => { WA.cxLoja = e.target.value; WA.cxPreview = null; }); }
  const cxD = $('#wa-cx-data'); if (cxD) cxD.addEventListener('change', (e) => { WA.cxData = e.target.value; WA.cxPreview = null; });
  const destEl = $('#wa-dest'); if (destEl) destEl.addEventListener('change', (e) => { WA.dest = e.target.value; });
  const cxQ = () => { if (!WA.cxData) throw new Error('Escolha o dia.'); return `loja=${WA.cxLoja}&data=${WA.cxData}`; };
  b('#wa-cx-preview', async () => {
    const btn = $('#wa-cx-preview'); btn.disabled = true; btn.textContent = 'Lendo o caixa…';
    try { WA.cxPreview = (await api(`/api/admin/integracoes/whatsapp/caixa?${cxQ()}&buscar=1`)).image; } finally { renderWhatsappCard(); }
  });
  b('#wa-cx-send', async () => {
    cxQ();
    const dest = WA.dest || 'eu';
    const body = { loja: WA.cxLoja, data: WA.cxData, para: dest.startsWith('c:') ? 'contato' : dest, numero: dest.startsWith('c:') ? dest.slice(2) : undefined };
    const btn = $('#wa-cx-send'); btn.disabled = true; btn.textContent = 'Enviando…';
    try {
      const r = await api('/api/admin/integracoes/whatsapp/caixa/enviar', { method: 'POST', body });
      toast(`Relatório de caixa enviado para ${r.to}.`, 'ok');
      WA.cxPreview = (await api(`/api/admin/integracoes/whatsapp/caixa?${cxQ()}`)).image;
    } finally { renderWhatsappCard(); }
  });
  const saveContacts = (list) => api('/api/admin/integracoes/whatsapp/contatos', { method: 'PUT', body: { contatos: list } });
  b('#wa-c-add', async () => {
    const nome = $('#wa-c-nome').value.trim(); const numero = $('#wa-c-num').value.trim();
    if (!numero) return toast('Informe o número.', 'error');
    await saveContacts([...st.contacts, { nome, numero }]); toast('Contato adicionado.', 'ok'); renderWhatsappCard();
  });
  $$('[data-wa-del]').forEach((el) => el.addEventListener('click', () => guard(async () => {
    const i = Number(el.dataset.waDel);
    if (!confirm(`Remover ${st.contacts[i].name}?`)) return;
    await saveContacts(st.contacts.filter((_, j) => j !== i)); renderWhatsappCard();
  })));

  // enquanto espera o QR Code / a conexão, atualiza sozinho
  if (WA.poll) { clearTimeout(WA.poll); WA.poll = null; }
  if (['qr', 'conectando'].includes(st.status)) WA.poll = setTimeout(() => renderWhatsappCard().catch(() => {}), 3000);
}

// Getnet: Extrato Eletrônico (arquivo TXT diário com vendas e pagamentos das duas lojas).
let GETNET_RESULT = null;
async function renderGetnetCard() {
  const box = $('#getnet-card');
  if (!box) return;
  const st = await api('/api/admin/integracoes/getnet');
  const r = GETNET_RESULT;
  box.innerHTML = `
    <h2 style="margin-top:0">Getnet (vendas das maquininhas)</h2>
    <p class="small muted">A Getnet entrega as vendas pelo <strong>Extrato Eletrônico</strong>: um arquivo TXT por dia com as vendas, as taxas e os pagamentos dos estabelecimentos.
      Até a entrega automática ser ligada, envie aqui os arquivos que chegarem. O mesmo arquivo enviado duas vezes não duplica.
      As vendas entram na <strong>Conferência</strong> (CPlug × maquininhas).</p>
    <p class="small">${st.stores.map((s) => `EC <strong>${esc(s.ec)}</strong> ${esc(s.name || '')} → ${s.location_name ? esc(s.location_name) : '<strong>sem loja</strong>'}`).join(' · ') || 'Nenhum estabelecimento ligado.'}</p>
    <div class="small"><strong>Busca automática no diretório da Getnet (SFTP):</strong>
      ${(st.sftp.conexoes || [st.sftp]).map((c) => { const P = c.prefixo || 'GETNET_SFTP_'; return `${(st.sftp.conexoes || []).length > 1 ? `<div style="margin-top:4px"><strong>${esc(c.nome)}</strong></div>` : ''}
      <ul style="padding-left:18px;margin:4px 0">
        <li>${c.configured.host ? '✅' : '❌'} <span class="mono">${P}HOST</span>${c.configured.porta !== 22 ? ` (porta ${c.configured.porta})` : ''}</li>
        <li>${c.configured.usuario ? '✅' : '❌'} <span class="mono">${P}USUARIO</span></li>
        <li>${c.configured.senha || c.configured.chave ? '✅' : '❌'} <span class="mono">${P}SENHA</span>${c.configured.chave ? ' (chave privada)' : ''}</li>
        <li>Pasta: <span class="mono">${esc(c.configured.pasta)}</span>${c.host_key ? ` · servidor reconhecido (${esc(c.host_key.slice(0, 16))}…)` : ''}</li>
      </ul>`; }).join('')}</div>
    <div class="row">
      <div class="field"><label>&nbsp;</label><button id="btn-getnet-sync" ${st.sftp.ready ? '' : 'disabled'}>Buscar arquivos agora</button></div>
      <div class="field"><label>&nbsp;</label><label class="small"><input type="checkbox" id="getnet-auto" ${st.auto ? 'checked' : ''}> Buscar sozinho a cada 3 horas (6h–22h)</label></div>
    </div>
    ${st.runs.length ? `<details style="margin:6px 0"><summary class="small">Últimas buscas</summary><div class="table-wrap"><table><thead><tr><th>Quando</th><th>Situação</th><th>Detalhe</th></tr></thead><tbody>
      ${st.runs.map((x) => `<tr><td class="small nowrap">${fmtDate(x.started_at)}</td><td class="small">${esc(x.status)}</td><td class="small">${esc(x.message || '')}</td></tr>`).join('')}</tbody></table></div></details>` : ''}
    <p class="small muted" style="margin-bottom:4px">Ou envie os arquivos à mão:</p>
    <div class="row"><input type="file" id="getnet-files" accept=".txt,.TXT,.ret,.RET" multiple class="grow"><button id="btn-getnet">Enviar arquivos</button></div>
    ${r && r.info ? `<div class="alert alert-ok small" style="margin-top:8px">${esc(r.info)}</div>` : ''}
    ${r ? `<div class="small" style="margin-top:8px">${r.results.map((x) => x.error ? `<div class="alert alert-error">${esc(x.file)}: ${esc(x.error)}</div>`
      : `<div>${x.duplicate ? '↺' : '✅'} ${esc(x.file)}${x.movement_date ? ` (movimento de ${fmtDate(x.movement_date, false)})` : ''}: ${x.duplicate ? 'já tinha sido enviado' : `${x.sales} venda(s), ${x.payments || 0} pagamento(s), ${x.adjusts || 0} ajuste(s)`}${(x.warnings || []).length ? `<div class="muted">${x.warnings.map(esc).join('<br>')}</div>` : ''}</div>`).join('')}</div>` : ''}
    ${st.days.length ? `<div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>Dia</th><th>Loja</th><th class="num">Crédito</th><th class="num">Débito</th><th class="num">Vale (VA/VR)</th><th class="num">Taxa (MDR)</th><th class="num">Vendas</th></tr></thead><tbody>
      ${st.days.map((d) => `<tr><td class="nowrap">${fmtDate(d.date, false)}</td><td class="small">${esc(d.location_name || `EC ${d.ec}`)}</td><td class="num">${money(d.credito)}</td><td class="num">${money(d.debito)}</td><td class="num">${money(d.voucher)}</td>
        <td class="num">${money(d.mdr)}</td><td class="num">${d.vendas}${d.canceladas ? `<div class="small muted">${d.canceladas} cancelada(s)</div>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="small muted">Ainda não há vendas da Getnet no sistema.</p>'}
    ${st.files.length ? `<details style="margin-top:8px"><summary class="small">Arquivos enviados (${st.files.length})</summary><div class="table-wrap"><table><thead><tr><th>Arquivo</th><th>Movimento</th><th class="num">Vendas</th><th>Enviado</th></tr></thead><tbody>
      ${st.files.map((f) => `<tr><td class="small">${esc(f.file_name || '')}</td><td class="small">${f.movement_date ? fmtDate(f.movement_date, false) : '—'}</td><td class="num">${f.sales}</td><td class="small">${fmtDate(f.imported_at)} ${esc(f.imported_by || '')}</td></tr>`).join('')}
      </tbody></table></div></details>` : ''}`;
  $('#getnet-auto').addEventListener('change', (e) => guard(async () => {
    await api('/api/admin/integracoes/getnet/automacao', { method: 'PUT', body: { auto: e.target.checked } });
  }));
  const sbtn = $('#btn-getnet-sync');
  sbtn.addEventListener('click', () => guard(async () => {
    sbtn.disabled = true;
    sbtn.textContent = 'Buscando na Getnet…';
    try {
      const r = await api('/api/admin/integracoes/getnet/buscar', { method: 'POST', body: {} });
      GETNET_RESULT = { results: r.results.concat(r.problems.map((p) => ({ file: 'Aviso', error: p }))) };
      GETNET_RESULT.info = (r.summary || []).join(' · ') || null;
    } finally { sbtn.disabled = false; }
    renderGetnetCard();
  }));
  const btn = $('#btn-getnet');
  btn.addEventListener('click', () => guard(async () => {
    const list = [...$('#getnet-files').files];
    if (!list.length) throw new Error('Escolha os arquivos do Extrato Eletrônico da Getnet.');
    btn.disabled = true;
    try {
      const files = await Promise.all(list.map((f) => new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve({ name: f.name, data: String(fr.result).split(',')[1] || '' });
        fr.onerror = reject;
        fr.readAsDataURL(f);
      })));
      GETNET_RESULT = await api('/api/admin/integracoes/getnet/importar', { method: 'POST', body: { files } });
    } finally { btn.disabled = false; }
    renderGetnetCard();
  }));
}

// Rede (maquininhas): teste da API oficial de Gestão de Vendas.
const RD = { date: null, pv: '', result: null };
async function renderRedeCard() {
  const box = $('#rede-card');
  if (!box) return;
  const st = await api('/api/admin/integracoes/rede');
  if (!RD.date) RD.date = todayLocal();
  if (!RD.pv && st.pvs.length) RD.pv = st.pvs[0];
  const ok = st.configured.client_id && st.configured.client_secret;
  const flag = (v, label) => `<li>${v ? '✅' : '❌'} <span class="mono">${label}</span> ${v ? 'preenchida' : '<strong>faltando</strong>'}</li>`;
  const r = RD.result || st.last;
  box.innerHTML = `
    <h2 style="margin-top:0">Rede (maquininhas de cartão)</h2>
    <p class="small muted">API oficial de Gestão de Vendas da Rede. Ambiente atual: <strong>${st.ambiente === 'producao' ? 'produção (lojas reais)' : 'teste (sandbox, dados fictícios da Rede)'}</strong>.
      Por enquanto é só um teste: nada é lançado.</p>
    <ul class="small" style="padding-left:18px">${flag(st.configured.client_id, 'REDE_CLIENT_ID')}${flag(st.configured.client_secret, 'REDE_CLIENT_SECRET')}${st.ambiente === 'producao' ? flag(st.configured.usuario, 'REDE_USUARIO') + flag(st.configured.senha, 'REDE_SENHA') : ''}</ul>
    <div class="row">
      <div class="field"><label>Estabelecimento (PV)</label><input id="rd-pv" inputmode="numeric" value="${esc(RD.pv)}" list="rd-pvs" style="max-width:180px">
        <datalist id="rd-pvs">${st.pvs.map((p) => `<option value="${esc(p)}">`).join('')}</datalist></div>
      <div class="field"><label>Dia</label><input type="date" id="rd-date" value="${RD.date}"></div>
      <div class="field"><label>&nbsp;</label><button id="btn-rd-test" ${ok ? '' : 'disabled'}>Testar conexão com a Rede</button></div>
      <div class="field"><label>&nbsp;</label><a class="btn btn-secondary ${r ? '' : 'hidden'}" href="/api/admin/integracoes/rede/diagnostico">Baixar diagnóstico</a></div>
    </div>
    ${st.ambiente === 'sandbox' ? '<p class="small muted" style="margin:0">No teste, use um dos PVs fictícios da Rede (13381369 ou 22523510) e um dia em que o ambiente de teste tenha vendas: se vier vazio, o diagnóstico mostra o que a Rede respondeu.</p>' : ''}
    <div id="rd-result" style="margin-top:12px">${r ? redeResult(r) : ''}</div>
    <div id="rd-optin" style="margin-top:16px"></div>`;
  renderRedeOptin(ok);
  $('#rd-pv').addEventListener('change', (e) => { RD.pv = e.target.value; });
  $('#rd-date').addEventListener('change', (e) => { RD.date = e.target.value; });
  const btn = $('#btn-rd-test');
  btn.addEventListener('click', () => guard(async () => {
    btn.disabled = true;
    btn.textContent = 'Consultando a Rede…';
    try {
      RD.result = await api('/api/admin/integracoes/rede/testar', { method: 'POST', body: { date: RD.date, pv: RD.pv } });
    } finally {
      btn.disabled = false;
    }
    renderRedeCard();
  }));
}

// Opt-in: pedido de acesso aos extratos (a Rede só libera as vendas depois que o dono aprova no portal).
let OPTIN_RESULT = null;
async function renderRedeOptin(ok) {
  const box = $('#rd-optin');
  if (!box) return;
  const o = await api('/api/admin/integracoes/rede/optin');
  const r = OPTIN_RESULT;
  box.innerHTML = `
    <h3 style="margin:0 0 6px">Acesso aos extratos (Opt-in)</h3>
    <p class="small muted" style="margin-top:0">Se o teste acima disser <em>"Partner not allowed"</em>, a Rede ainda não liberou os extratos para o sistema.
      1) Clique em <strong>Pedir acesso</strong> (vai em nome da matriz ${esc(o.matriz || '—')}, tipo <strong>total</strong>: matriz e todas as filiais).
      2) Em até 1 hora, no <strong>portal da Rede</strong> com o perfil master: ícone da loja → <strong>Minha Rede</strong> → escolha o PV → <strong>Conciliação</strong> → <strong>Compartilhar</strong>.
      3) Clique em <strong>Consultar situação</strong> até aparecer Aprovado e teste a conexão de novo.</p>
    <div class="row">
      <div class="field"><label>&nbsp;</label><button id="btn-optin" ${ok && o.matriz ? '' : 'disabled'}>Pedir acesso aos extratos</button></div>
      <div class="field"><label>&nbsp;</label><a class="btn btn-secondary ${o.has_diagnostic ? '' : 'hidden'}" href="/api/admin/integracoes/rede/optin/diagnostico">Baixar diagnóstico do pedido</a></div>
    </div>
    ${r ? (r.error ? `<div class="alert alert-error small"><strong>Não deu certo:</strong> ${esc(r.error)}</div>`
      : `<div class="alert alert-ok small">${r.request_id ? `Pedido feito (nº ${esc(r.request_id)})` : 'Consulta feita'}: ${esc(r.status_label || r.status || 'enviado')}.</div>`) : ''}
    ${o.requests.length ? `<div class="table-wrap"><table><thead><tr><th>Pedido</th><th>Matriz</th><th>Tipo</th><th>Feito em</th><th>Situação</th><th></th></tr></thead><tbody>
      ${o.requests.map((x) => `<tr><td class="mono small">${esc(x.request_id ?? '—')}</td><td>${esc(x.matriz)}</td><td>${x.tipo === 'PARCIAL' ? 'Parcial' : 'Total'}</td>
        <td class="small">${fmtDate(x.created_at)}</td><td>${esc(x.status_label)}${x.checked_at ? `<div class="small muted">consultado ${fmtDate(x.checked_at)}</div>` : ''}</td>
        <td>${x.request_id ? `<button class="btn-secondary btn-sm" data-optin-check="${esc(x.request_id)}">Consultar situação</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : ''}`;
  const btn = $('#btn-optin');
  btn.addEventListener('click', () => guard(async () => {
    const pending = o.requests.find((x) => /Pendente/.test(x.status_label));
    if (pending && !confirm(`Já existe um pedido pendente (nº ${pending.request_id}). Fazer outro mesmo assim?`)) return;
    btn.disabled = true;
    btn.textContent = 'Enviando à Rede…';
    try {
      OPTIN_RESULT = await api('/api/admin/integracoes/rede/optin', { method: 'POST', body: { tipo: 'TOTAL' } });
    } finally {
      btn.disabled = false;
    }
    renderRedeOptin(ok);
  }));
  box.querySelectorAll('[data-optin-check]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    b.disabled = true;
    OPTIN_RESULT = await api(`/api/admin/integracoes/rede/optin/${encodeURIComponent(b.dataset.optinCheck)}/consultar`, { method: 'POST' });
    renderRedeOptin(ok);
  })));
}

function redeResult(r) {
  if (r.error) return `<div class="alert alert-error"><strong>Não deu certo:</strong> ${esc(r.error)}</div>`;
  const list = r.summary || [];
  const mods = Object.entries(r.by_modality || {});
  const modName = (m) => ({ CREDIT: 'Crédito', DEBIT: 'Débito' }[m] || m);
  return `<div class="alert alert-ok small">Conexão com a Rede funcionou: ${fmtDate(r.date, false)}, PV ${esc(r.pv)} · ${r.approved_count} venda(s) aprovada(s)
      ${r.cancelled_count ? ` · ${r.cancelled_count} cancelada(s) (${money(r.cancelled_cents)}, fora do total)` : ''}.</div>
    <div class="grid grid-4" style="margin-bottom:10px">
      <div class="card stat"><div class="label">Vendido (bruto)</div><div class="value">${money(r.total_cents)}</div></div>
      <div class="card stat"><div class="label">Descontos da Rede</div><div class="value qty-neg">${money((r.fee_cents || 0) + (r.other_cents || 0))}</div>
        <div class="small muted">${r.total_cents ? pct(((r.fee_cents || 0) + (r.other_cents || 0)) / r.total_cents) : '—'} do bruto · taxa ${money(r.fee_cents)}${r.other_cents ? ` + outros descontos ${money(r.other_cents)} (antecipação?)` : ''}</div></div>
      <div class="card stat"><div class="label">A receber (líquido)</div><div class="value qty-pos">${money(r.net_cents)}</div></div>
    </div>
    ${mods.length ? `<div class="table-wrap" style="margin-bottom:10px"><table><thead><tr><th>Modalidade</th><th class="num">Vendas</th><th class="num">Bruto</th><th class="num">Taxa</th><th class="num">Outros desc.</th><th class="num">Líquido</th></tr></thead><tbody>
      ${mods.map(([m, v]) => `<tr><td>${esc(modName(m))}</td><td class="num">${v.count}</td><td class="num">${money(v.gross_cents)}</td><td class="num">${money(v.fee_cents)}</td><td class="num">${money(v.other_cents || 0)}</td><td class="num">${money(v.net_cents)}</td></tr>`).join('')}
      </tbody></table></div>` : ''}
    ${list.length ? `<details><summary>Ver as ${list.length} vendas</summary><div class="table-wrap"><table><thead><tr><th>Hora</th><th>Bandeira</th><th>Modalidade</th><th class="num">Parc.</th><th class="num">Bruto</th><th class="num">Taxa</th><th class="num">Outros desc.</th><th class="num">Líquido</th><th>Status</th></tr></thead><tbody>
      ${list.slice(0, 200).map((s) => `<tr ${/cancel/i.test(s.status || '') ? 'style="opacity:.5"' : ''}><td class="nowrap small">${esc(s.hour || s.date || '')}</td><td class="small">${esc(s.brand ?? '—')}</td><td>${esc(modName(s.modality ?? '—'))}</td><td class="num">${esc(s.installments ?? '—')}</td>
        <td class="num">${s.gross_cents === null ? '—' : money(s.gross_cents)}</td><td class="num">${s.fee_cents === null ? '—' : money(s.fee_cents)}</td><td class="num">${s.other_cents ? money(s.other_cents) : '—'}</td>
        <td class="num">${s.net_cents === null ? '—' : money(s.net_cents)}</td><td class="small">${esc(s.status ?? '')}</td></tr>`).join('')}
      </tbody></table></div></details>` : ''}`;
}

// Rotina automática do CPlug: liga/desliga, busca manual, histórico das buscas, lojas e de-para.
async function renderAutoCard() {
  const box = $('#auto-card');
  if (!box) return;
  const a = await api('/api/admin/integracoes/cplug/automacao');
  const count = (st) => (a.products.find((x) => x.status === st) || {}).n || 0;
  const runLabel = { hoje: 'Hoje (de hora em hora)', fechamento: 'Fechamento do dia', manual: 'Manual' };
  const stTag = { ok: '<span class="tag tag-entregue">ok</span>', parcial: '<span class="tag tag-low">parcial</span>', erro: '<span class="tag tag-cancelado">erro</span>', rodando: '<span class="tag tag-confirmado">rodando</span>' };
  const locOptions = (sel) => `<option value="">— escolher —</option>${a.locations.map((l) => `<option value="${l.id}" ${l.id === sel ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}`;
  box.innerHTML = `
    <h2 style="margin-top:0">Rotina automática do CPlug</h2>
    <p class="small muted">De hora em hora (8h às 23h) o sistema busca as vendas de hoje de cada loja; a partir das 3h busca o fechamento de ontem.
      Por enquanto ele só <strong>guarda</strong> as vendas (painel “Vendas das lojas”): nada é lançado na DRE, no caixa ou no estoque.</p>
    ${a.configured ? '' : '<div class="alert alert-warn small">Cadastre CPLUG_EMPRESA, CPLUG_USUARIO e CPLUG_SENHA no Render para a rotina funcionar.</div>'}
    <div class="row" style="align-items:flex-end">
      <label class="check" style="margin:0 16px 10px 0"><input type="checkbox" id="auto-on" ${a.auto ? 'checked' : ''}> Rotina ligada</label>
      <div class="field"><label>Buscar agora o dia</label><input type="date" id="auto-date" value="${todayLocal()}"></div>
      <div class="field"><label>&nbsp;</label><button id="btn-auto-run" ${a.configured && !a.running ? '' : 'disabled'}>${a.running ? 'Buscando…' : 'Buscar e guardar'}</button></div>
    </div>
    <div class="grid grid-2" style="margin-top:6px">
      <div>
        <h3>Lojas do CPlug</h3>
        ${a.stores.length ? `<div class="table-wrap"><table><thead><tr><th>Empresa no CPlug</th><th>É a nossa loja</th><th class="hide-sm">Último dia</th></tr></thead><tbody>
          ${a.stores.map((s) => `<tr><td>${esc(s.name)}<div class="small muted">${esc(s.cnpj || '')}</div></td>
            <td><select data-store="${s.id}">${locOptions(s.location_id)}</select></td><td class="hide-sm small">${s.last_date ? fmtDate(s.last_date, false) : '—'}</td></tr>`).join('')}
          </tbody></table></div>` : '<p class="small muted">As lojas aparecem depois da primeira busca.</p>'}
        <h3 style="margin-top:14px">Produtos do CPlug (de-para)</h3>
        <p class="small">${count('confirmado')} ligado(s) · <strong>${count('sugerido')}</strong> com sugestão para confirmar · ${count('pendente')} sem sugestão · ${count('ignorar')} ignorado(s)</p>
        <button class="btn-secondary btn-sm" id="btn-depara" ${a.products.length ? '' : 'disabled'}>Abrir de-para</button>
      </div>
      <div>
        <h3>Últimas buscas</h3>
        <div class="table-wrap"><table><thead><tr><th>Quando</th><th>Tipo</th><th>Dia(s)</th><th></th></tr></thead><tbody>
          ${a.runs.map((r) => `<tr title="${esc(r.message || '')}"><td class="nowrap small">${fmtDate(r.started_at)}</td><td class="small">${esc(runLabel[r.kind] || r.kind)}</td>
            <td class="small">${esc(r.dates.split(',').map((d) => fmtDate(d, false)).join(', '))}</td><td>${stTag[r.status] || esc(r.status)}${r.message ? `<div class="small muted" style="max-width:260px">${esc(r.message.slice(0, 160))}</div>` : ''}</td></tr>`).join('')
            || '<tr><td colspan="4" class="empty">Nenhuma busca ainda.</td></tr>'}</tbody></table></div>
      </div>
    </div>`;
  $('#auto-on').addEventListener('change', (e) => guard(async () => {
    await api('/api/admin/integracoes/cplug/automacao', { method: 'PUT', body: { auto: e.target.checked } });
    toast(e.target.checked ? 'Rotina ligada.' : 'Rotina desligada.', 'ok');
  }));
  const run = $('#btn-auto-run');
  run.addEventListener('click', () => guard(async () => {
    run.disabled = true;
    run.textContent = 'Buscando… (até 1 minuto)';
    try {
      const { run: r } = await api('/api/admin/integracoes/cplug/buscar', { method: 'POST', body: { date: $('#auto-date').value } });
      toast(r.status === 'erro' ? `Não deu certo: ${r.message}` : `Vendas guardadas (${r.stores} loja(s)).`, r.status === 'erro' ? 'error' : 'ok');
    } finally {
      renderAutoCard();
    }
  }));
  $$('[data-store]', box).forEach((sel) => sel.addEventListener('change', () => guard(async () => {
    await api(`/api/admin/integracoes/lojas/${sel.dataset.store}`, { method: 'PUT', body: { location_id: sel.value || null } });
    toast('Loja ligada.', 'ok');
  })));
  const dp = $('#btn-depara');
  if (dp) dp.addEventListener('click', () => guard(openDePara));
}

async function openDePara() {
  const { items, products } = await api('/api/admin/integracoes/cplug/produtos');
  const opts = (sel) => `<option value="">— escolher —</option>${products.map((p) => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}`;
  const tag = { confirmado: '<span class="tag tag-entregue">ligado</span>', sugerido: '<span class="tag tag-low">sugestão</span>', pendente: '<span class="tag tag-cancelado">sem par</span>', ignorar: '<span class="tag">ignorado</span>' };
  const sugeridos = items.filter((i) => i.status === 'sugerido').length;
  const m = openModal(`
    <div class="modal-head"><h2>De-para: produtos do CPlug → nosso cadastro</h2><button class="modal-close" data-close>×</button></div>
    <p class="small muted">Cada produto vendido no CPlug precisa estar ligado a um produto do nosso cadastro (é isso que vai dar baixa no estoque da loja e calcular o custo).
      Os marcados como <strong>sugestão</strong> foram ligados pelo nome: confira e confirme. “Ignorar” é para itens que não são produto (taxas, serviços).</p>
    ${sugeridos ? `<button class="btn-ok btn-sm" id="dp-all" style="margin-bottom:10px">Confirmar as ${sugeridos} sugestões</button>` : ''}
    <div class="table-wrap" style="max-height:60vh;overflow:auto"><table><thead><tr><th>No CPlug</th><th>No nosso cadastro</th><th></th><th></th></tr></thead><tbody>
      ${items.map((i) => `<tr><td>${esc(i.name)}<div class="small muted">cód. ${esc(i.code || '—')}${i.sold_qty ? ` · ${Number(i.sold_qty).toLocaleString('pt-BR')} un vendidas` : ''}</div></td>
        <td><select data-dp="${i.id}" style="min-width:240px">${opts(i.product_id)}</select></td><td>${tag[i.status]}</td>
        <td class="nowrap"><button class="btn-secondary btn-sm" data-dp-ok="${i.id}">Confirmar</button> <button class="btn-link small" data-dp-ign="${i.id}">Ignorar</button></td></tr>`).join('')}
    </tbody></table></div>`, { wide: true });
  const save = (id, body) => guard(async () => {
    await api(`/api/admin/integracoes/cplug/produtos/${id}`, { method: 'PUT', body });
    toast('Salvo.', 'ok');
    closeModal();
    await openDePara();
    renderAutoCard();
  });
  $$('[data-dp-ok]', m).forEach((b) => b.addEventListener('click', () => save(b.dataset.dpOk, { product_id: $(`[data-dp="${b.dataset.dpOk}"]`, m).value, status: 'confirmado' })));
  $$('[data-dp-ign]', m).forEach((b) => b.addEventListener('click', () => save(b.dataset.dpIgn, { status: 'ignorar' })));
  const all = $('#dp-all', m);
  if (all) all.addEventListener('click', () => guard(async () => {
    const r = await api('/api/admin/integracoes/cplug/produtos/confirmar-sugestoes', { method: 'POST', body: {} });
    toast(`${r.confirmed} produto(s) ligado(s).`, 'ok');
    closeModal();
    await openDePara();
    renderAutoCard();
  }));
}

// ======================= VENDAS DAS LOJAS =======================
const VL = { date: null };
// ======================= PAINEL EXECUTIVO =======================
// Os números da rede numa tela: vendas das lojas, distribuição, caixa, conferência, estoque e alertas.
async function renderExecutive() {
  const d = await api('/api/admin/executivo');
  const t = d.stores_total;
  const growth = (g) => (g === null || g === undefined ? '<span class="muted">sem comparação</span>'
    : `<span class="${g >= 0 ? 'qty-pos' : 'qty-neg'}">${g >= 0 ? '▲' : '▼'} ${pct(Math.abs(g))}</span> <span class="muted">vs mesmo período do mês anterior</span>`);
  const monthName = (ym) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('pt-BR', { month: 'short', year: '2-digit', timeZone: 'UTC' });
  // gráfico: barras empilhadas por loja, últimos 12 meses (vendas do balcão)
  const colors = ['#d6195b', '#7a2c8f', '#f08a24', '#1f9d8a', '#3a6fd8', '#8a8a96'];
  const max = Math.max(1, ...d.chart.map((m) => m.stores.reduce((a, s) => a + s.cents, 0)));
  const W = 760; const H = 200; const bw = W / d.chart.length;
  const bars = d.chart.map((m, i) => {
    let y = H;
    const parts = m.stores.map((s, k) => {
      const h = (s.cents / max) * (H - 20);
      y -= h;
      return h > 0 ? `<rect x="${i * bw + 6}" y="${y}" width="${bw - 12}" height="${h}" fill="${colors[k % colors.length]}"><title>${esc(s.name)} · ${esc(monthName(m.month))}: ${money(s.cents)}</title></rect>` : '';
    }).join('');
    return `${parts}<text x="${i * bw + bw / 2}" y="${H + 14}" text-anchor="middle" font-size="11" fill="#6b6b76">${esc(monthName(m.month))}</text>`;
  }).join('');
  const hasChart = d.chart.some((m) => m.stores.some((s) => s.cents));
  const integ = (r, name) => (r ? `${r.status === 'erro' ? '❌' : r.status === 'parcial' ? '⚠️' : '✅'} ${name}: ${fmtDate(r.started_at)}` : `— ${name}: nunca buscou`);
  app.innerHTML = `
    <div class="section-head"><h1>Painel executivo</h1><span class="spacer"></span><span class="small muted">${fmtDate(d.today, false)} · mês até hoje</span></div>
    ${d.alerts.length ? `<div class="card"><h2 style="margin-top:0">Atenção (${d.alerts.length})</h2><ul class="alert-list">
      ${d.alerts.map((a) => `<li class="${a.level}" data-go="${esc(a.view || '')}">${a.level === 'alto' ? '🔴' : a.level === 'medio' ? '🟠' : '⚪'} ${esc(a.text)}</li>`).join('')}</ul></div>` : '<div class="alert alert-ok small">Nenhum alerta no momento.</div>'}

    <h2>Lojas (balcão)</h2>
    <div class="kpi-grid">
      <div class="card kpi"><div class="label">Vendas no mês</div><div class="value">${money(t.mtd)}</div><div class="sub">${growth(t.growth)}</div></div>
      <div class="card kpi"><div class="label">Hoje (até agora)</div><div class="value">${money(t.today)}</div><div class="sub muted">ontem: ${money(t.yesterday)}</div></div>
      <div class="card kpi"><div class="label">Últimos 12 meses</div><div class="value">${money(t.ltm)}</div><div class="sub muted">base de qualquer valuation</div></div>
      <div class="card kpi"><div class="label">Lojas ativas</div><div class="value">${d.stores.length}</div><div class="sub muted">meta: 20</div></div>
    </div>
    <div class="card">
      <div class="table-wrap"><table><thead><tr><th>Loja</th><th class="num">Hoje</th><th class="num">Ontem</th><th class="num">Mês</th><th class="num">Média/dia</th><th class="num">Vs mês anterior</th><th class="num">Aluguel % venda</th><th class="num">12 meses</th></tr></thead><tbody>
        ${d.stores.map((s) => `<tr><td>${esc(s.name)}${s.linked ? '' : ' <span class="tag tag-low">sem CPlug</span>'}</td>
          <td class="num">${money(s.today)}</td><td class="num">${money(s.yesterday)}</td><td class="num"><strong>${money(s.mtd)}</strong></td>
          <td class="num">${s.avg_day === null ? '—' : money(s.avg_day)}</td>
          <td class="num">${s.growth === null ? '—' : `<span class="${s.growth >= 0 ? 'qty-pos' : 'qty-neg'}">${s.growth >= 0 ? '▲' : '▼'} ${pct(Math.abs(s.growth))}</span>`}</td>
          <td class="num">${s.rent_pct === null ? '<span class="muted">—</span>' : pct(s.rent_pct)}</td><td class="num">${money(s.ltm)}</td></tr>`).join('')}
      </tbody></table></div>
      ${hasChart ? `<h3 style="margin:14px 0 4px">Vendas por mês (12 meses)</h3>
        <svg viewBox="0 0 ${W} ${H + 20}" style="width:100%;max-width:${W}px;height:auto">${bars}</svg>
        <div class="small">${d.stores.map((s, k) => `<span style="display:inline-block;width:10px;height:10px;background:${colors[k % colors.length]};border-radius:2px"></span> ${esc(s.name)}`).join(' &nbsp; ')}</div>` : '<p class="small muted">O gráfico de 12 meses aparece conforme o CPlug for guardando os dias.</p>'}
    </div>

    <h2>Distribuição (câmara / B2B)</h2>
    <div class="kpi-grid">
      <div class="card kpi"><div class="label">Faturamento no mês</div><div class="value">${money(d.b2b.revenue)}</div><div class="sub">${growth(d.b2b.growth)}</div></div>
      <div class="card kpi"><div class="label">Margem bruta</div><div class="value">${money(d.b2b.margin)}</div><div class="sub muted">${d.b2b.margin_pct === null ? '' : pct(d.b2b.margin_pct)}${d.b2b.uncosted ? ' · há venda sem custo' : ''}</div></div>
      <div class="card kpi"><div class="label">Pedidos / clientes</div><div class="value">${d.b2b.orders} / ${d.b2b.buyers}</div><div class="sub muted">${d.b2b.open_orders} pedido(s) em andamento</div></div>
      <div class="card kpi"><div class="label">A receber de clientes</div><div class="value">${money(d.b2b.receivable)}</div><div class="sub ${d.b2b.receivable_late ? 'qty-neg' : 'muted'}">${d.b2b.receivable_late ? `atrasado: ${money(d.b2b.receivable_late)}` : 'nada atrasado'}</div></div>
    </div>

    <h2>Caixa e contas</h2>
    <div class="kpi-grid">
      <div class="card kpi"><div class="label">Saldo em bancos e cofre</div><div class="value">${d.cash.total === null ? '—' : money(d.cash.total)}</div><div class="sub muted">cadastre os saldos iniciais em Financeiro</div></div>
      <div class="card kpi"><div class="label">Menor saldo nos próximos 30 dias</div><div class="value ${d.cash.min30 && d.cash.min30.balance < 0 ? 'qty-neg' : ''}">${d.cash.min30 ? money(d.cash.min30.balance) : '—'}</div><div class="sub muted">${d.cash.min30 ? `em ${fmtDate(d.cash.min30.date, false)}` : ''}</div></div>
      <div class="card kpi"><div class="label">A pagar em 7 dias</div><div class="value">${money(d.cash.payables_week)}</div><div class="sub ${d.cash.payables_late ? 'qty-neg' : 'muted'}">${d.cash.payables_late ? `vencido: ${money(d.cash.payables_late)}` : 'nada vencido'}</div></div>
      <div class="card kpi"><div class="label">Estoque da câmara</div><div class="value">${Math.round(d.stock.boxes)} cx</div><div class="sub ${d.stock.uncosted ? 'qty-neg' : 'muted'}">${d.stock.uncosted ? `${d.stock.uncosted} produto(s) sem custo` : `valor: ${money(d.stock.value)}`}</div></div>
    </div>

    <div class="grid grid-2">
      <div class="card"><h2 style="margin-top:0">Conferência (últimos 7 dias)</h2>
        ${d.conferencia.length ? `<table><tbody>${d.conferencia.map((c) => `<tr><td>${esc(c.name)}</td><td class="num">${c.checks ? `${c.ok}/${c.checks} batem` : '<span class="muted">sem dados</span>'}</td><td>${c.diff ? `<strong class="qty-neg">${c.diff} diferença(s)</strong>` : c.checks ? '✅' : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">Sem lojas.</p>'}
        <button class="btn-secondary btn-sm" data-go="conferencia" style="margin-top:8px">Abrir conferência</button></div>
      <div class="card"><h2 style="margin-top:0">Integrações</h2>
        <div class="small">${integ(d.integrations.cplug, 'CPlug')}<br>${integ(d.integrations.rede, 'Rede')}<br>${integ(d.integrations.itau, 'Itaú')}<br>${integ(d.integrations.santander, 'Santander')}
        ${d.certificate ? `<br>Certificado Itaú vale até ${fmtDate(d.certificate.valid_to, false)} (${d.certificate.days_left} dias)` : ''}</div></div>
    </div>
    <p class="small muted">Em breve: ${d.pending.map(esc).join(' ')}</p>`;
  $$('[data-go]').forEach((el) => el.addEventListener('click', () => { if (el.dataset.go) setView(el.dataset.go); }));
}

// ======================= CADASTRO DAS LOJAS =======================
async function renderStoresRegistry() {
  const [d, f] = await Promise.all([api('/api/admin/lojas/cadastro'), api('/api/admin/feriados')]);
  const statusName = { planejada: 'Planejada', obras: 'Em obras', ativa: 'Ativa', fechada: 'Fechada' };
  const val = (v, fn) => (v === null || v === undefined || v === '' ? '<span class="muted">—</span>' : fn(v));
  app.innerHTML = `
    <div class="section-head"><h1>Cadastro das lojas</h1><span class="spacer"></span><button id="st-new">+ Nova loja</button></div>
    <p class="small muted">A ficha de cada unidade: base da DRE por loja, do retorno do investimento e das conferências. Ligue aqui a loja do CPlug, o PV da Rede e a conta do Itaú.</p>
    ${d.stores.map((s) => `
      <div class="card">
        <div class="section-head" style="margin:0"><h2 style="margin:0">${esc(s.name)} <span class="tag ${s.status === 'ativa' ? 'tag-ok' : 'tag-low'}">${statusName[s.status] || esc(s.status)}</span></h2>
          <span class="spacer"></span><button class="btn-secondary btn-sm" data-st-edit="${s.id}">Editar</button></div>
        <div class="grid grid-4 small" style="margin-top:10px;gap:8px 16px">
          <div><span class="muted">CNPJ</span><br>${val(s.cnpj, fmtCnpj)}</div>
          <div><span class="muted">Inauguração</span><br>${val(s.opened_at, (v) => `${fmtDate(v, false)}${s.months_open !== null ? ` (${s.months_open} meses)` : ''}`)}</div>
          <div><span class="muted">Área</span><br>${val(s.area_m2, (v) => `${String(v).replace('.', ',')} m²`)}</div>
          <div><span class="muted">Aluguel mensal</span><br>${val(s.rent_cents, money)}</div>
          <div><span class="muted">Investimento (CAPEX)</span><br>${val(s.capex_cents, money)}</div>
          <div><span class="muted">Royalties / marketing</span><br>${s.royalty_pct === null && s.marketing_pct === null ? '<span class="muted">—</span>' : `${s.royalty_pct ?? '—'}% / ${s.marketing_pct ?? '—'}%`}</div>
          <div><span class="muted">CPlug</span><br>${s.cplug ? esc(s.cplug.name) : '<span class="qty-neg">não ligado</span>'}</div>
          <div><span class="muted">Rede (PV)</span><br>${s.pvs.length ? s.pvs.map(esc).join(', ') : '<span class="qty-neg">sem PV</span>'}</div>
          <div><span class="muted">Itaú</span><br>${val(s.itau_account, esc)}</div>
          <div><span class="muted">Caixa da loja</span><br>${val(s.cash_account, esc)}</div>
          <div style="grid-column:span 2"><span class="muted">Endereço</span><br>${val(s.address, esc)}</div>
        </div>
        ${s.missing.length ? `<p class="small" style="margin-bottom:0"><span class="tag tag-low">Falta preencher</span> ${s.missing.map(esc).join(', ')}</p>` : ''}
      </div>`).join('')}
    <div class="card">
      <h2 style="margin-top:0">Feriados ${f.year}</h2>
      <p class="small muted">Usados no "dia útil": depósitos da Rede e vencimento do B2B. Os nacionais e bancários (Carnaval, Sexta-feira Santa, Corpus Christi) já entram sozinhos.
        Cadastre aqui os extras (municipais, pontes): <span class="mono">AAAA-MM-DD</span> para um dia, ou <span class="mono">MM-DD</span> para todo ano.</p>
      <div class="small" style="columns:2">${f.holidays.map((h) => `<div>${fmtDate(h.date, false)} — ${esc(h.name)}${h.extra ? ' <span class="tag">extra</span>' : ''}</div>`).join('')}</div>
      <div id="hol-extras" style="margin-top:10px">${f.extras.map((x, i) => `<div class="row" data-hol="${i}"><input value="${esc(x.date)}" data-hol-date style="max-width:140px"><input value="${esc(x.name)}" data-hol-name style="max-width:280px"><button class="btn-secondary btn-sm" data-hol-del="${i}">Remover</button></div>`).join('')}</div>
      <div class="row" style="margin-top:6px"><input id="hol-date" placeholder="09-14 ou 2026-12-24" style="max-width:180px"><input id="hol-name" placeholder="Nome (ex.: Aniversário de Sinop)" style="max-width:280px">
        <button class="btn-secondary btn-sm" id="hol-add">Adicionar</button><button class="btn-sm" id="hol-save">Salvar feriados</button></div>
    </div>`;
  $('#st-new').addEventListener('click', () => storeForm(null, d));
  $$('[data-st-edit]').forEach((b) => b.addEventListener('click', () => storeForm(d.stores.find((s) => s.id === Number(b.dataset.stEdit)), d)));
  const extras = () => $$('#hol-extras [data-hol]').map((r) => ({ date: r.querySelector('[data-hol-date]').value.trim(), name: r.querySelector('[data-hol-name]').value.trim() }));
  const saveHol = (list) => guard(async () => { await api('/api/admin/feriados', { method: 'PUT', body: { extras: list } }); toast('Feriados salvos.'); renderStoresRegistry(); });
  $('#hol-add').addEventListener('click', () => {
    const date = $('#hol-date').value.trim(); const name = $('#hol-name').value.trim();
    if (!date) return toast('Informe a data.', 'error');
    return saveHol([...extras(), { date, name: name || 'Feriado' }]);
  });
  $('#hol-save').addEventListener('click', () => saveHol(extras()));
  $$('[data-hol-del]').forEach((b) => b.addEventListener('click', () => saveHol(extras().filter((_, i) => i !== Number(b.dataset.holDel)))));
}

function storeForm(s, d) {
  const v = (x) => (x === null || x === undefined ? '' : esc(String(x)));
  const reais = (c) => (c === null || c === undefined ? '' : centsToInput(c));
  const m = openModal(`
    <div class="modal-head"><h2>${s ? `Editar ${esc(s.name)}` : 'Nova loja'}</h2><button class="modal-close" data-close>×</button></div>
    <form id="st-form">
      <div class="grid grid-2" style="gap:4px 14px">
        <div class="field"><label>Nome</label><input name="name" value="${v(s && s.name)}" required></div>
        <div class="field"><label>Situação</label><select name="status">${d.statuses.map((x) => `<option value="${x}" ${(s ? s.status : 'planejada') === x ? 'selected' : ''}>${{ planejada: 'Planejada', obras: 'Em obras', ativa: 'Ativa', fechada: 'Fechada' }[x]}</option>`).join('')}</select></div>
        <div class="field"><label>CNPJ</label><input name="cnpj" value="${v(s && s.cnpj ? fmtCnpj(s.cnpj) : '')}"></div>
        <div class="field"><label>Inauguração</label><input type="date" name="opened_at" value="${v(s && s.opened_at)}"></div>
        <div class="field"><label>Área (m²)</label><input name="area_m2" inputmode="decimal" value="${v(s && s.area_m2 !== null && s.area_m2 !== undefined ? String(s.area_m2).replace('.', ',') : '')}"></div>
        <div class="field"><label>Aluguel mensal (R$)</label><input name="rent_cents" inputmode="decimal" value="${reais(s && s.rent_cents)}"></div>
        <div class="field"><label>Investimento total na loja (R$)</label><input name="capex_cents" inputmode="decimal" value="${reais(s && s.capex_cents)}"></div>
        <div class="field"><label>Royalties (% do faturamento)</label><input name="royalty_pct" inputmode="decimal" value="${v(s && s.royalty_pct !== null ? String(s.royalty_pct).replace('.', ',') : '')}"></div>
        <div class="field"><label>Fundo de marketing (%)</label><input name="marketing_pct" inputmode="decimal" value="${v(s && s.marketing_pct !== null ? String(s.marketing_pct).replace('.', ',') : '')}"></div>
        <div class="field"><label>Conta Itaú (agência/conta-dígito)</label><input name="itau_account" placeholder="1364/97535-7" value="${v(s && s.itau_account)}"></div>
        <div class="field"><label>Loja do CPlug</label><select name="cplug_store_id"><option value="">— nenhuma —</option>
          ${d.cplug_stores.map((c) => `<option value="${c.id}" ${s && s.cplug && s.cplug.id === c.id ? 'selected' : ''} ${c.location_id && (!s || c.location_id !== s.id) ? 'disabled' : ''}>${esc(c.name)}${c.location_id && (!s || c.location_id !== s.id) ? ' (já ligada)' : ''}</option>`).join('')}</select></div>
        <div class="field"><label>PV da Rede (um ou mais, separados por vírgula)</label><input name="pvs" inputmode="numeric" value="${v(s ? s.pvs.join(', ') : '')}"></div>
      </div>
      <div class="field"><label>Endereço</label><input name="address" value="${v(s && s.address)}"></div>
      <div class="field"><label>Observações</label><textarea name="notes" rows="2">${v(s && s.notes)}</textarea></div>
      <div class="row"><span class="spacer"></span><button type="button" class="btn-secondary" data-close>Cancelar</button><button type="submit">Salvar</button></div>
    </form>`, { wide: true });
  m.querySelector('#st-form').addEventListener('submit', (e) => guard(async () => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target).entries());
    data.cplug_store_id = data.cplug_store_id ? Number(data.cplug_store_id) : null;
    if (s) await api(`/api/admin/lojas/cadastro/${s.id}`, { method: 'PUT', body: data });
    else await api('/api/admin/lojas/cadastro', { method: 'POST', body: data });
    closeModal();
    toast('Loja salva.');
    renderStoresRegistry();
  }));
}

// ======================= REGISTRO DE ALTERAÇÕES =======================
const RG = { from: null, to: null, area: '', user: '', q: '' };
async function renderAudit() {
  if (!RG.to) { RG.to = todayLocal(); RG.from = addDaysLocal(RG.to, -6); }
  const qs = new URLSearchParams({ from: RG.from, to: RG.to, area: RG.area, user: RG.user, q: RG.q });
  const d = await api(`/api/admin/registro?${qs}`);
  app.innerHTML = `
    <div class="section-head"><h1>Registro de alterações</h1></div>
    <p class="small muted">Tudo o que foi gravado pelo painel: quem, quando, onde e o que foi enviado (senhas e chaves nunca aparecem). Nada daqui pode ser apagado.</p>
    <div class="row">
      <input type="date" id="rg-from" value="${RG.from}" style="max-width:170px"><input type="date" id="rg-to" value="${RG.to}" style="max-width:170px">
      <select id="rg-area" style="max-width:200px"><option value="">Todas as áreas</option>${d.areas.map((a) => `<option ${a === RG.area ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
      <select id="rg-user" style="max-width:200px"><option value="">Todas as pessoas</option>${d.users.map((a) => `<option ${a === RG.user ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
      <input id="rg-q" placeholder="Procurar (ex.: número do pedido)" value="${esc(RG.q)}" style="max-width:240px"><button class="btn-secondary btn-sm" id="rg-go">Filtrar</button>
    </div>
    <div class="card"><div class="table-wrap"><table><thead><tr><th>Quando</th><th>Quem</th><th>O quê</th><th>Onde</th><th>Detalhes</th></tr></thead><tbody>
      ${d.rows.map((r) => `<tr><td class="nowrap small">${fmtDate(r.at)}</td><td class="small">${esc(r.user_name || '—')}</td><td class="small">${esc(r.action || r.method)}</td>
        <td class="small mono">${esc(r.method)} ${esc(r.path)}</td>
        <td class="small">${r.details ? `<details><summary>ver</summary><pre style="white-space:pre-wrap;max-width:520px;font-size:.8rem">${esc(JSON.stringify(JSON.parse(r.details), null, 1))}</pre></details>` : '—'}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">Nada no período.</td></tr>'}
    </tbody></table></div>${d.rows.length >= 300 ? '<p class="small muted">Mostrando as 300 mais recentes: use os filtros.</p>' : ''}</div>`;
  const go = () => { RG.from = $('#rg-from').value; RG.to = $('#rg-to').value; RG.area = $('#rg-area').value; RG.user = $('#rg-user').value; RG.q = $('#rg-q').value.trim(); guard(renderAudit); };
  $('#rg-go').addEventListener('click', go);
  ['#rg-from', '#rg-to', '#rg-area', '#rg-user'].forEach((id) => $(id).addEventListener('change', go));
}

// Conferência diária por loja: CPlug × Rede × Itaú (valor exato).
const CF = { from: null, to: null };
async function renderConciliation() {
  if (!CF.to) { CF.to = addDaysLocal(todayLocal(), -1); CF.from = `${CF.to.slice(0, 7)}-01`; }
  const [d, rt] = await Promise.all([api(`/api/admin/conferencia?from=${CF.from}&to=${CF.to}`), api('/api/admin/integracoes/rede/rotina')]);
  const cell = (c, aName, bName) => {
    if (!c) return '<td class="num muted">—</td>';
    if (c.ok) return `<td class="num" title="${aName} = ${bName}">✅ ${money(c.a)}</td>`;
    return `<td class="num" style="background:#fdecea" title="${aName} ${money(c.a)} × ${bName} ${money(c.b)}"><strong class="qty-neg">❌ ${money(c.diff)}</strong>
      <div class="small muted">${aName} ${money(c.a)}<br>${bName} ${money(c.b)}</div></td>`;
  };
  const depCell = (x) => {
    if (!x.deposit) return '<td class="small muted">—</td>';
    const when = fmtDate(x.deposit.date, false);
    if (x.deposit.ok === null) return `<td class="small muted">${when}<br>sem extrato / parcial</td>`;
    return x.deposit.ok ? `<td class="small">✅ ${when}</td>` : `<td class="small" style="background:#fdecea"><strong class="qty-neg">❌ ${when}</strong></td>`;
  };
  const cashCell = (x) => {
    if (!x.caixa) return '<td class="num small muted">—</td>';
    const n = x.caixa.sessions.length;
    const tip = x.caixa.sessions.map((c) => `${c.operator || 'Caixa'} ${(c.opened_at || '').slice(0, 5)}–${c.closed_at ? c.closed_at.slice(0, 5) : 'aberto'}: informado ${money(c.informed)} · registrado ${money(c.registered)} · diferença ${money(c.diff)}`).join('\n');
    if (!x.caixa.alerts.length) return `<td class="num small" title="${esc(tip)}">✅ ${n} caixa(s)${x.caixa.cash_diff ? `<div class="muted">dif. ${money(x.caixa.cash_diff)}</div>` : ''}</td>`;
    return `<td class="small" style="background:#fdecea" title="${esc(tip)}"><strong class="qty-neg">⚠️ ${x.caixa.alerts.length} alerta(s)</strong>${x.caixa.alerts.map((a) => `<div>${esc(a.text)}</div>`).join('')}</td>`;
  };
  const sessionsTable = (s) => {
    const rows = s.days.filter((x) => x.caixa && x.caixa.sessions.length).flatMap((x) => x.caixa.sessions.map((c) => ({ ...c, date: x.date, tol: x.caixa.tolerance })));
    if (!rows.length) return '';
    const bad = (c) => c.diff !== null && Math.abs(c.diff) > c.tol;
    return `<details style="margin-top:8px"><summary class="small">Caixas do período (${rows.length} abertura(s)) e diferenças por operador</summary>
      <div class="table-wrap"><table><thead><tr><th>Operador</th><th class="num">Caixas</th><th class="num">Dias</th><th class="num">Soma das diferenças</th><th class="num">Acima de R$ ${(rows[0].tol / 100).toFixed(2).replace('.', ',')}</th><th class="num">Não fechados</th></tr></thead><tbody>
        ${s.caixa_ops.map((o) => `<tr><td>${esc(o.operator)}</td><td class="num">${o.sessions}</td><td class="num">${o.days}</td><td class="num">${money(o.diff)}${o.abs !== Math.abs(o.diff) ? `<div class="small muted">em módulo ${money(o.abs)}</div>` : ''}</td>
          <td class="num">${o.over ? `<strong class="qty-neg">${o.over}</strong>` : '0'}</td><td class="num">${o.open ? `<strong class="qty-neg">${o.open}</strong>` : '0'}</td></tr>`).join('')}
      </tbody></table></div>
      <div class="table-wrap" style="margin-top:8px"><table><thead><tr><th>Dia</th><th>Operador</th><th>Horário</th><th class="num">Dinheiro informado</th><th class="num">Registrado</th><th class="num">Diferença</th><th class="num">Débito</th><th class="num">Crédito</th><th class="num">Pix/outros</th></tr></thead><tbody>
        ${rows.map((c) => `<tr ${bad(c) || !c.closed_at ? 'style="background:#fdecea"' : ''}><td class="nowrap">${fmtDate(c.date, false)}</td><td>${esc(c.operator || '—')}</td>
          <td class="nowrap small">${(c.opened_at || '').slice(0, 5)} – ${c.closed_at ? c.closed_at.slice(0, 5) : '<strong class="qty-neg">não fechado</strong>'}</td>
          <td class="num">${money(c.informed)}</td><td class="num">${money(c.registered)}</td><td class="num">${bad(c) ? `<strong class="qty-neg">${money(c.diff)}</strong>` : money(c.diff)}</td>
          ${['debito', 'credito', 'outros'].map((k) => `<td class="num small">${money((c.rows.registrado || {})[k] || 0)}${(c.rows.diferenca || {})[k] ? `<div class="qty-neg">dif. ${money(c.rows.diferenca[k])}</div>` : ''}</td>`).join('')}</tr>`).join('')}
      </tbody></table></div>
      <p class="small muted">Diferença = informado pelo funcionário − registrado pelo CPlug (positivo = sobra). O registrado do dinheiro inclui o fundo de troco e as sangrias.</p></details>`;
  };
  const lastRun = rt.runs[0];
  app.innerHTML = `
    <div class="section-head"><h1>Conferência das lojas</h1><span class="spacer"></span>
      <input type="date" id="cf-from" value="${CF.from}" style="max-width:170px"> <input type="date" id="cf-to" value="${CF.to}" style="max-width:170px"></div>
    <p class="small muted">Valor exato, dia a dia: <strong>cartão</strong> = CPlug × maquininhas (Rede + Getnet, bruto); <strong>Pix</strong> = CPlug × "PIX QR CODE RECEBIDO" no Itaú da loja;
      <strong>depósito</strong> = líquido do débito e do crédito antecipado da Rede × "RECEBIMENTO REDE" no Itaú no dia útil seguinte;
      <strong>caixa</strong> = fechamento de cada caixa no CPlug (dinheiro contado × registrado; alerta acima de R$ 1,00, caixa não fechado ou diferença em cartão/Pix). ✅ bateu · ❌ diferença (CPlug − outro) · — sem dados de um dos lados.</p>
    <div class="card small">
      <strong>Vendas da Rede:</strong> ${rt.configured ? `rotina ${rt.auto ? 'ligada' : 'desligada'} (busca os 3 últimos dias a partir das 6h, de 8 em 8 horas).` : 'configure a Rede em produção (REDE_PVS) para a rotina rodar.'}
      ${lastRun ? ` Última busca: ${fmtDate(lastRun.started_at)} (${esc(lastRun.status)})${lastRun.message ? ` — ${esc(lastRun.message)}` : ''}.` : ''}
      <div class="row" style="margin-top:6px">
        <button class="btn-secondary btn-sm" id="cf-rede" ${rt.configured ? '' : 'disabled'}>Buscar vendas da Rede deste período</button>
        <label class="small"><input type="checkbox" id="cf-rede-auto" ${rt.auto ? 'checked' : ''}> busca automática</label>
        <span class="small muted">O extrato do Itaú vem de Financeiro → Bancos (OFX) ou da integração do Itaú.</span>
      </div>
    </div>
    ${d.stores.map((s) => `
      <div class="card">
        <h2 style="margin-top:0">${esc(s.name)} <span class="small muted">${s.summary.checks ? `${s.summary.ok} de ${s.summary.checks} conferências batem${s.summary.diff ? ` · <strong class="qty-neg">${s.summary.diff} com diferença</strong>` : ''}` : 'sem dados para conferir'}</span></h2>
        <p class="small muted" style="margin-top:0">CPlug: ${s.has_cplug ? 'ligado' : '<strong>não ligado</strong> (Integrações → lojas)'} · Rede: ${s.pvs.length ? `PV ${s.pvs.map(esc).join(', ')}` : '<strong>sem PV</strong>'} · Getnet: ${s.ecs && s.ecs.length ? `EC ${s.ecs.map(esc).join(', ')}` : '—'} ·
          Itaú: ${s.bank_account ? esc(s.bank_account) : `<strong>sem extrato</strong>${s.bank_account_hint ? ` (conta …${esc(s.bank_account_hint)}: importe o OFX em Financeiro → Bancos)` : ''}`}</p>
        <div class="table-wrap"><table><thead><tr><th>Dia</th><th class="num">Crédito</th><th class="num">Débito</th><th class="num">Pix</th><th>Depósito Rede</th><th class="num">Taxas (maquininhas)</th><th class="num">Dinheiro (CPlug)</th><th>Caixa (fechamento)</th></tr></thead><tbody>
          ${s.days.filter((x) => x.cplug || x.rede || x.getnet || x.itau || x.caixa).map((x) => `<tr>
            <td class="nowrap">${fmtDate(x.date, false)}</td>
            ${cell(x.check.credito, 'CPlug', 'maquininhas')}${cell(x.check.debito, 'CPlug', 'maquininhas')}${cell(x.check.pix, 'CPlug', 'Itaú')}
            ${depCell(x)}
            <td class="num small">${x.cards ? `${money(x.cards.fees)}${x.cards.cancelled_count ? `<div class="muted">${x.cards.cancelled_count} cancelada(s)</div>` : ''}` : '—'}</td>
            <td class="num small">${x.cplug ? money(x.cplug.dinheiro) : '—'}</td>${cashCell(x)}</tr>`).join('') || '<tr><td colspan="8" class="muted">Sem dados no período.</td></tr>'}
        </tbody></table></div>
        ${sessionsTable(s)}
        ${s.deposits.length ? `<details style="margin-top:8px"><summary class="small">Depósitos da Rede no Itaú (${s.deposits.length})</summary><div class="table-wrap"><table>
          <thead><tr><th>Dia do depósito</th><th>Vendas de</th><th class="num">Previsto</th><th class="num">Recebido</th><th class="num">Diferença</th><th>Linhas do extrato</th></tr></thead><tbody>
          ${s.deposits.map((x) => `<tr ${x.ok === false ? 'style="background:#fdecea"' : ''}><td class="nowrap">${fmtDate(x.date, false)}</td><td class="small">${x.sale_days.map((y) => fmtDate(y, false)).join(', ')}${x.partial ? '<div class="muted">inclui dias antes do período</div>' : ''}</td>
            <td class="num">${money(x.expected)}</td><td class="num">${x.received === null ? '<span class="muted">sem extrato</span>' : money(x.received)}</td>
            <td class="num">${x.received === null ? '—' : `${x.ok ? '✅' : x.ok === false ? '❌' : ''} ${money(x.received - x.expected)}`}</td>
            <td class="small">${x.lines.map((l) => `${esc(l.brand)} ${esc(l.type)} ${money(l.amount_cents)}`).join(' · ')}${x.credit_cd ? `<div class="muted">CD (crédito de ~30 dias atrás): ${money(x.credit_cd)}</div>` : ''}</td></tr>`).join('')}
          </tbody></table></div></details>` : ''}
      </div>`).join('')}`;
  const reload = () => guard(renderConciliation);
  $('#cf-from').addEventListener('change', (e) => { CF.from = e.target.value; reload(); });
  $('#cf-to').addEventListener('change', (e) => { CF.to = e.target.value; reload(); });
  $('#cf-rede-auto').addEventListener('change', (e) => guard(async () => { await api('/api/admin/integracoes/rede/rotina/automacao', { method: 'PUT', body: { auto: e.target.checked } }); }));
  const btn = $('#cf-rede');
  btn.addEventListener('click', () => guard(async () => {
    btn.disabled = true;
    btn.textContent = 'Buscando na Rede… (pode levar alguns minutos)';
    try { await api('/api/admin/integracoes/rede/rotina/buscar', { method: 'POST', body: { from: CF.from, to: CF.to } }); } finally { btn.disabled = false; }
    reload();
  }));
}

// Caixa e cofre de cada loja. Leitura em forma de demonstrativo (de cima para baixo, como uma conta):
// por dia, uma coluna para cada caixa e uma para o cofre; abaixo, o histórico de 1 linha por dia.
const CV = { loc: '', from: null, to: null, day: null };
async function renderCashVault() {
  const q = new URLSearchParams();
  if (CV.loc) q.set('location_id', CV.loc);
  if (CV.from) q.set('from', CV.from);
  if (CV.to) q.set('to', CV.to);
  const d = await api(`/api/admin/caixa-cofre?${q}`);
  CV.loc = String(d.location.id); CV.from = d.from; CV.to = d.to;
  const shown = d.days.filter((x) => x.moves.length || x.alerts.length || x.caixas.some((c) => c.esperado !== null));
  if (!CV.day || !d.days.some((x) => x.date === CV.day)) CV.day = (shown[0] || d.days[0] || {}).date || null;
  const day = d.days.find((x) => x.date === CV.day);
  const brl = (c) => (c === null || c === undefined ? '—' : money(c));
  const red = (c) => (c < 0 ? 'qty-neg' : '');
  const lojaSel = d.lojas.length > 1
    ? `<select id="cv-loc" style="max-width:200px">${d.lojas.map((l) => `<option value="${l.id}" ${String(l.id) === CV.loc ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>`
    : `<strong>${esc(d.location.name)}</strong>`;

  // Demonstrativo do dia: linhas = etapas da conta; colunas = Caixa 1, Caixa 2, Cofre.
  const statement = (x) => {
    const cs = x.caixas;
    const cf = x.cofre;
    const col = (vals) => vals.map((v) => `<td class="num">${v}</td>`).join('');
    const line = (label, vals, { strong = false, sign = '', muted = false, top = false } = {}) => `<tr ${top ? 'style="border-top:2px solid #444"' : ''}>
      <td class="${muted ? 'small muted' : ''}">${sign ? `<span style="display:inline-block;width:14px">${sign}</span>` : '<span style="display:inline-block;width:14px"></span>'}${strong ? `<strong>${label}</strong>` : label}</td>${col(vals.map((v) => (strong ? `<strong>${v}</strong>` : v)))}</tr>`;
    const dash = (v) => (v ? brl(v) : '<span class="muted">0,00</span>');
    const diffCell = (c) => {
      if (c.diferenca === null) return '<span class="muted">sem fechamento no CPlug</span>';
      if (c.diferenca === 0) return '✅ bateu';
      const ok = Math.abs(c.diferenca) <= 100;
      return `<span class="${ok ? '' : 'qty-neg'}"><strong>${c.diferenca > 0 ? 'sobra' : 'falta'} ${brl(Math.abs(c.diferenca))}</strong></span>`;
    };
    const cofreIn = cf.entradas;
    const cofreOut = cf.depositos + cf.pagamentos + cf.retiradas;
    return `<div class="table-wrap"><table class="statement">
      <thead><tr><th></th>${cs.map((c) => `<th class="num">${esc(c.name)}<div class="small muted">${esc(c.operator || '')}</div></th>`).join('')}<th class="num">Cofre</th></tr></thead>
      <tbody>
        ${line('Saldo inicial', [...cs.map((c) => brl(c.inicial)), brl(cf.inicial)], { strong: true })}
        ${line('Reforço (cofre → caixa)', [...cs.map((c) => dash(c.reforcos)), cf.reforcos ? `<span class="qty-neg">−${brl(cf.reforcos)}</span>` : dash(0)], { sign: '+' })}
        ${line('Vendas em dinheiro', [...cs.map((c) => (c.vendas === null ? '<span class="muted">—</span>' : c.vendas < 0 ? '<span class="qty-neg" title="O saldo inicial, os reforços ou as sangrias lançados não conferem com o CPlug">não confere</span>' : dash(c.vendas))), ''], { sign: '+' })}
        ${line('Sangrias (caixa → cofre)', [...cs.map((c) => dash(c.sangrias)), cf.sangrias ? `+${brl(cf.sangrias)}` : dash(0)], { sign: '−' })}
        ${line('Esperado no fechamento', [...cs.map((c) => brl(c.esperado ?? (c.inicial + c.reforcos - c.sangrias))), ''], { strong: true, sign: '=', top: true })}
        ${line('Contado pelo funcionário', [...cs.map((c) => brl(c.contado)), ''])}
        ${line('Diferença', [...cs.map(diffCell), ''], { muted: true })}
        ${line('Recolhido ao cofre no fechamento', [...cs.map((c) => dash(c.recolhido)), cf.recolhido ? `+${brl(cf.recolhido)}` : dash(0)], { sign: '−' })}
        ${line('Outras entradas no cofre', [...cs.map(() => ''), dash(cofreIn)], { sign: '+' })}
        ${line('Depósitos e pagamentos', [...cs.map(() => ''), cofreOut ? `<span class="qty-neg">−${brl(cofreOut)}</span>` : dash(0)], { sign: '−' })}
        ${line('Saldo final', [...cs.map((c) => `<span class="${red(c.final)}">${brl(c.final)}</span>`), `<span class="${red(cf.final)}">${brl(cf.final)}</span>`], { strong: true, sign: '=', top: true })}
      </tbody></table></div>
      ${x.cash_sales !== null && x.cash_sales !== undefined ? `<p class="small" style="margin:6px 0 0">Vendas em dinheiro da loja no CPlug: <strong>${money(x.cash_sales)}</strong>
        ${x.cash_sales_calc !== undefined && cs.some((c) => c.vendas !== null) ? (x.cash_sales_calc === x.cash_sales ? ' · ✅ confere com a soma dos caixas' : ` · <span class="qty-neg">soma dos caixas ${money(x.cash_sales_calc)}</span>`) : ''}</p>` : ''}
      ${cf.ajuste ? `<p class="small qty-neg" style="margin:4px 0 0">Contagem do cofre: ${cf.ajuste > 0 ? 'sobrou' : 'faltou'} ${money(Math.abs(cf.ajuste))} em relação ao sistema.</p>` : ''}`;
  };

  const status = (x) => {
    if (x.alerts.length) return `<span class="qty-neg">⚠️ ${x.alerts.length}</span>`;
    if (x.caixas.some((c) => c.esperado !== null)) return '✅';
    return '<span class="muted">—</span>';
  };
  const dayDiff = (x) => x.caixas.reduce((a, c) => a + (c.diferenca || 0), 0);
  const daySales = (x) => (x.cash_sales !== null && x.cash_sales !== undefined ? x.cash_sales : null); // o que o CPlug registrou (fato)
  const idx = shown.findIndex((x) => x.date === CV.day);

  app.innerHTML = `
    <div class="section-head"><h1>Caixa e cofre</h1><span class="spacer"></span>${lojaSel}
      <button class="btn-ok" id="cv-new">+ Lançar movimento</button></div>
    <div class="grid grid-3" style="margin-bottom:14px">
      ${d.places.map((p) => `<div class="card stat"><div class="label">${esc(p.name)}</div>
        <div class="value ${red(p.balance)}">${p.balance === null ? '—' : money(p.balance)}</div><div class="small muted">saldo agora</div></div>`).join('')}
    </div>
    ${!d.started ? `<div class="alert alert-warn">Para começar: conte o dinheiro do Caixa 1, do Caixa 2 e do cofre e lance cada um como <strong>Saldo inicial</strong> (botão "+ Lançar movimento").</div>` : ''}
    ${day ? `<div class="card">
      <div class="row" style="align-items:center;gap:8px;margin-bottom:8px">
        <button class="btn-secondary btn-sm" id="cv-prev" ${idx < 0 || idx >= shown.length - 1 ? 'disabled' : ''}>◀</button>
        <h2 style="margin:0">${fmtDate(day.date, false)}</h2>
        <button class="btn-secondary btn-sm" id="cv-next" ${idx <= 0 ? 'disabled' : ''}>▶</button>
      </div>
      ${statement(day)}
      ${day.alerts.length ? `<div class="alert alert-warn small" style="margin-top:10px">${day.alerts.map((a) => `⚠️ ${esc(a)}`).join('<br>')}</div>` : ''}
      ${day.moves.length ? `<details style="margin-top:10px"><summary class="small">Movimentos lançados neste dia (${day.moves.length})</summary>
        <table class="small"><tbody>${d.moves.filter((m) => m.date === day.date).map((m) => `<tr ${m.deleted_at ? 'style="opacity:.5;text-decoration:line-through"' : ''}>
          <td>${esc(m.label)}</td><td>${esc(m.place || '')}</td><td class="num">${money(m.amount_cents)}</td><td>${esc(m.note || '')}</td><td class="muted">${esc(m.created_by || '')}</td>
          <td>${d.can_delete && !m.deleted_at ? `<button class="btn-secondary btn-sm" data-del="${m.id}">Apagar</button>` : ''}</td></tr>`).join('')}</tbody></table></details>` : ''}
    </div>` : ''}
    <div class="card">
      <div class="row" style="align-items:center;gap:8px"><h2 style="margin:0">Histórico</h2><span class="spacer"></span>
        <input type="date" id="cv-from" value="${d.from}" style="max-width:170px"> <input type="date" id="cv-to" value="${d.to}" style="max-width:170px"></div>
      ${shown.length ? `<div class="table-wrap" style="margin-top:8px"><table>
        <thead><tr><th>Dia</th><th class="num">Vendas em dinheiro (CPlug)</th><th class="num">Sangrias + recolhido</th><th class="num">Diferença</th>
          ${d.places.map((p) => `<th class="num">Saldo final ${esc(p.name)}</th>`).join('')}<th></th></tr></thead>
        <tbody>${shown.map((x) => `<tr data-day="${x.date}" style="cursor:pointer;${x.date === CV.day ? 'background:#f6f3fa' : ''}">
          <td class="nowrap">${fmtDate(x.date, false)}</td><td class="num">${brl(daySales(x))}</td>
          <td class="num">${brl(x.cofre.sangrias + x.cofre.recolhido)}</td>
          <td class="num ${Math.abs(dayDiff(x)) > 100 ? 'qty-neg' : ''}">${x.caixas.some((c) => c.diferenca !== null) ? brl(dayDiff(x)) : '—'}</td>
          ${x.caixas.map((c) => `<td class="num ${red(c.final)}">${brl(c.final)}</td>`).join('')}<td class="num ${red(x.cofre.final)}">${brl(x.cofre.final)}</td>
          <td class="num">${status(x)}</td></tr>`).join('')}</tbody></table></div>
        <p class="small muted">Clique num dia para ver o demonstrativo. Dias sem caixa e sem movimento não aparecem.</p>` : '<p class="muted">Nada neste período.</p>'}
    </div>
    <p class="small muted">Como ler: <strong>esperado</strong> = saldo inicial + reforço + vendas em dinheiro − sangrias (valor do CPlug; Operador 1 = Caixa 1,
      Operador 2 = Caixa 2). <strong>Saldo final</strong> do caixa = contado − recolhido ao cofre; ele vira o saldo inicial do dia seguinte.
      Diferença até R$ 1,00 é tolerada. Só controle: nada é lançado no financeiro.</p>`;

  const reload = () => guard(renderCashVault);
  const loc = $('#cv-loc');
  if (loc) loc.addEventListener('change', (e) => { CV.loc = e.target.value; CV.day = null; reload(); });
  $('#cv-from').addEventListener('change', (e) => { CV.from = e.target.value; reload(); });
  $('#cv-to').addEventListener('change', (e) => { CV.to = e.target.value; reload(); });
  $$('[data-day]').forEach((tr) => tr.addEventListener('click', () => { CV.day = tr.dataset.day; reload(); }));
  const prev = $('#cv-prev');
  if (prev) prev.addEventListener('click', () => { CV.day = shown[idx + 1].date; reload(); });
  const next = $('#cv-next');
  if (next) next.addEventListener('click', () => { CV.day = shown[idx - 1].date; reload(); });
  $$('[data-del]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    if (!confirm('Apagar este movimento? Ele fica riscado no histórico.')) return;
    await api(`/api/admin/caixa-cofre/movimentos/${b.dataset.del}`, { method: 'DELETE' });
    reload();
  })));
  $('#cv-new').addEventListener('click', () => {
    const bg = openModal(`<h2 style="margin-top:0">Lançar movimento · ${esc(d.location.name)}</h2>
      <form id="cv-form">
        <div class="field"><label>O que aconteceu *</label><select name="type" id="cv-type">${d.types.map((t) => `<option value="${t.key}" data-place="${t.place}">${esc(t.label)}</option>`).join('')}</select></div>
        <div class="field" id="cv-place-field"><label>Qual caixa *</label><select name="place_id" id="cv-place">${d.places.map((p) => `<option value="${p.id}" data-kind="${p.kind}">${esc(p.name)}</option>`).join('')}</select></div>
        <div class="form-grid">
          <div class="field"><label>Valor (R$) *</label><input name="amount" inputmode="decimal" required></div>
          <div class="field"><label>Data</label><input type="date" name="date" value="${todayLocal()}" max="${todayLocal()}"></div>
        </div>
        <div class="field"><label>Observação</label><input name="note" placeholder="Ex.: envelope nº 12 · depósito Santander · gelo"></div>
        <div class="row"><button type="submit" class="btn-ok">Registrar</button><button type="button" class="btn-secondary" data-close>Cancelar</button></div>
      </form>`);
    const typeSel = $('#cv-type', bg);
    const placeSel = $('#cv-place', bg);
    const syncPlace = () => {
      const kind = typeSel.selectedOptions[0].dataset.place;
      $('#cv-place-field', bg).classList.toggle('hidden', kind === 'cofre');
      $('#cv-place-field label', bg).textContent = kind === 'any' ? 'Onde *' : 'Qual caixa *';
      [...placeSel.options].forEach((o) => { o.disabled = kind === 'caixa' && o.dataset.kind !== 'caixa'; });
      if (placeSel.selectedOptions[0].disabled) placeSel.value = [...placeSel.options].find((o) => !o.disabled).value;
    };
    typeSel.addEventListener('change', syncPlace);
    syncPlace();
    const form = $('#cv-form', bg);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      submitWith(form, async (data) => {
        await api('/api/admin/caixa-cofre/movimentos', { method: 'POST', body: { ...data, location_id: CV.loc } });
        closeModal();
        toast('Movimento registrado.', 'ok');
        CV.day = data.date || CV.day;
        reload();
      });
    });
  });
}

// Histórico dos caixas (fechamento no CPlug): por dia e loja, cada abertura, diferença e alertas; resumo por operador.
const CX = { from: null, to: null, loc: '' };
async function renderCashHistory() {
  const q = new URLSearchParams();
  if (CX.from) q.set('from', CX.from);
  if (CX.to) q.set('to', CX.to);
  if (CX.loc) q.set('location_id', CX.loc);
  const d = await api(`/api/admin/lojas/caixas?${q}`);
  CX.from = d.from; CX.to = d.to;
  const brl = (c) => (c === null || c === undefined ? '—' : money(c));
  const hm = (t) => (t ? t.slice(0, 5) : '');
  const sessionsRows = (day) => day.caixa.sessions.map((c) => {
    const over = c.diff !== null && Math.abs(c.diff) > day.caixa.tolerance;
    const other = ['debito', 'credito', 'voucher', 'outros'].filter((k) => (c.rows.diferenca || {})[k]);
    return `<tr ${over || !c.closed_at || other.length ? 'style="background:#fdecea"' : ''}>
      <td>${esc(c.operator || '—')}</td><td class="nowrap small">${hm(c.opened_at)} – ${c.closed_at ? hm(c.closed_at) : '<strong class="qty-neg">não fechado</strong>'}</td>
      <td class="num">${brl(c.informed)}</td><td class="num">${brl(c.registered)}</td>
      <td class="num">${over ? `<strong class="qty-neg">${brl(c.diff)}</strong>` : brl(c.diff)}${c.diff ? `<div class="small muted">${c.diff > 0 ? 'sobra' : 'falta'}</div>` : ''}</td>
      <td class="num small">${money((c.rows.registrado || {}).debito || 0)}</td><td class="num small">${money((c.rows.registrado || {}).credito || 0)}</td>
      <td class="num small">${money((c.rows.registrado || {}).outros || 0)}</td>
      <td class="small">${other.map((k) => `<span class="qty-neg">dif. ${k === 'outros' ? 'Pix' : k} ${money(c.rows.diferenca[k])}</span>`).join('<br>')}</td></tr>`;
  }).join('');
  const lastRun = d.runs[0];
  app.innerHTML = `
    <div class="section-head"><h1>Caixas das lojas</h1><span class="spacer"></span>
      <select id="cx-loc" style="max-width:200px"><option value="">Todas as lojas</option>${d.stores.map((s) => `<option value="${s.location_id}" ${String(CX.loc) === String(s.location_id) ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
      <input type="date" id="cx-from" value="${d.from}" min="${d.since}" style="max-width:170px"> <input type="date" id="cx-to" value="${d.to}" style="max-width:170px"></div>
    <p class="small muted">Fechamento de cada caixa no CPlug (relatório "Movimento de Caixa"), lido toda madrugada. <strong>Diferença</strong> = dinheiro contado pelo
      funcionário − registrado pelo CPlug (positivo = sobra). O registrado do dinheiro inclui o fundo de troco e as sangrias. Alerta: diferença acima de
      R$ 1,00, caixa não fechado ou diferença em cartão/Pix. Só consulta: nada é lançado no financeiro. Histórico desde ${fmtDate(d.since, false)}.</p>
    <div class="card small">
      ${d.running ? '<strong>Buscando no CPlug agora…</strong> atualize a página em alguns minutos.' : d.missing.length
        ? `Faltam ${d.missing.length} dia(s) no histórico (${d.missing.slice(0, 6).map((x) => fmtDate(x, false)).join(', ')}${d.missing.length > 6 ? '…' : ''}). A busca automática completa sozinho de madrugada.`
        : 'Histórico completo até ontem.'}
      ${lastRun ? `<div class="muted">Última leitura: ${fmtDate(lastRun.started_at)} (${esc(lastRun.status || 'em andamento')})${lastRun.message ? ` — ${esc(lastRun.message)}` : ''}.</div>` : ''}
      ${d.missing.length && !d.running ? '<button class="btn-secondary btn-sm" id="cx-fetch" style="margin-top:6px">Buscar os dias que faltam agora</button> <span class="muted">(leva cerca de 1 minuto por dia)</span>' : ''}
    </div>
    ${d.stores.map((s) => {
      const days = [...s.days].reverse();
      const alerts = days.reduce((a, x) => a + x.caixa.alerts.length, 0);
      const diff = days.reduce((a, x) => a + x.caixa.cash_diff, 0);
      return `<div class="card">
        <h2 style="margin-top:0">${esc(s.name)} <span class="small muted">${days.length} dia(s) · ${days.reduce((a, x) => a + x.caixa.sessions.length, 0)} caixa(s) ·
          soma das diferenças ${money(diff)}${alerts ? ` · <strong class="qty-neg">${alerts} alerta(s)</strong>` : ' · sem alertas'}</span></h2>
        ${!s.has_cplug ? '<p class="muted">CPlug não ligado a esta loja (Integrações).</p>' : !days.length ? '<p class="muted">Nenhum caixa lido neste período.</p>' : `
        ${s.caixa_ops.length ? `<h3>Por operador</h3><div class="table-wrap"><table><thead><tr><th>Operador</th><th class="num">Caixas</th><th class="num">Dias</th><th class="num">Soma das diferenças</th><th class="num">Acima de R$ 1,00</th><th class="num">Não fechados</th></tr></thead><tbody>
          ${s.caixa_ops.map((o) => `<tr><td>${esc(o.operator)}</td><td class="num">${o.sessions}</td><td class="num">${o.days}</td><td class="num">${money(o.diff)}${o.abs !== Math.abs(o.diff) ? `<div class="small muted">em módulo ${money(o.abs)}</div>` : ''}</td>
            <td class="num">${o.over ? `<strong class="qty-neg">${o.over}</strong>` : '0'}</td><td class="num">${o.open ? `<strong class="qty-neg">${o.open}</strong>` : '0'}</td></tr>`).join('')}
        </tbody></table></div>` : ''}
        <h3>Dia a dia</h3>
        ${days.map((x) => `<details ${x.caixa.alerts.length ? 'open' : ''} style="margin-bottom:6px"><summary>
            <strong>${fmtDate(x.date, false)}</strong> · ${x.caixa.sessions.length} caixa(s) · diferença ${money(x.caixa.cash_diff)}
            ${x.caixa.alerts.length ? `· <strong class="qty-neg">⚠️ ${x.caixa.alerts.length} alerta(s)</strong>` : '· ✅'}
            ${x.cplug_dinheiro !== null ? `<span class="small muted">· vendas em dinheiro no CPlug ${money(x.cplug_dinheiro)}</span>` : ''}</summary>
          ${x.caixa.alerts.length ? `<ul class="small" style="margin:6px 0">${x.caixa.alerts.map((a) => `<li>${esc(a.text)}</li>`).join('')}</ul>` : ''}
          ${x.caixa.sessions.length ? `<div class="table-wrap"><table><thead><tr><th>Operador</th><th>Horário</th><th class="num">Dinheiro contado</th><th class="num">Registrado</th><th class="num">Diferença</th><th class="num">Débito</th><th class="num">Crédito</th><th class="num">Pix/outros</th><th></th></tr></thead>
            <tbody>${sessionsRows(x)}</tbody></table></div>` : '<p class="small muted">Nenhum caixa aberto neste dia.</p>'}
        </details>`).join('')}`}
      </div>`;
    }).join('') || '<div class="empty">Nenhuma loja.</div>'}`;
  const reload = () => guard(renderCashHistory);
  $('#cx-from').addEventListener('change', (e) => { CX.from = e.target.value; reload(); });
  $('#cx-to').addEventListener('change', (e) => { CX.to = e.target.value; reload(); });
  $('#cx-loc').addEventListener('change', (e) => { CX.loc = e.target.value; reload(); });
  const btn = $('#cx-fetch');
  if (btn) btn.addEventListener('click', () => guard(async () => {
    btn.disabled = true;
    const r = await api('/api/admin/lojas/caixas/buscar', { method: 'POST', body: {} });
    btn.textContent = r.started ? `Buscando ${r.dates.length} dia(s)… atualize a página em alguns minutos` : 'Nada a buscar';
  }));
}

async function renderStoreSales() {
  if (!VL.date) VL.date = todayLocal();
  const d = await api(`/api/admin/lojas/vendas?date=${VL.date}`);
  const withData = d.stores.filter((s) => s.total_cents !== null);
  const total = withData.reduce((x, s) => x + s.total_cents, 0);
  const prevTotal = withData.reduce((x, s) => x + (s.last_week_cents || 0), 0);
  const methods = {};
  for (const s of withData) for (const p of s.payments) methods[p.method] = (methods[p.method] || 0) + p.value_cents;
  const vs = (cur, prev) => (prev ? `<span class="${cur >= prev ? 'qty-pos' : 'qty-neg'}">${cur >= prev ? '▲' : '▼'} ${pct(Math.abs(cur - prev) / prev)}</span> <span class="muted">vs mesmo dia da semana passada</span>` : '<span class="muted">sem comparação</span>');
  app.innerHTML = `
    <div class="section-head"><h1>Vendas das lojas</h1><span class="spacer"></span>
      <input type="date" id="vl-date" value="${VL.date}" style="max-width:180px"></div>
    <p class="small muted">Vendas do balcão trazidas do CPlug. ${d.last_run ? `Última busca: ${fmtDate(d.last_run.started_at)} (${esc(d.last_run.status)}).` : 'Nenhuma busca ainda: veja Integrações.'}</p>
    <div class="grid grid-4" style="margin-bottom:14px">
      <div class="card stat"><div class="label">Total das lojas</div><div class="value">${money(total)}</div><div class="small">${vs(total, prevTotal)}</div></div>
      ${Object.entries(methods).sort((a, b) => b[1] - a[1]).map(([m, v]) => `<div class="card stat"><div class="label">${esc(m)}</div><div class="value">${money(v)}</div><div class="small muted">${total ? pct(v / total) : ''}</div></div>`).join('')}
    </div>
    ${d.stores.map((s) => `
      <div class="card">
        <h2 style="margin-top:0">${esc(s.location_name || s.name)} <span class="small muted">${s.location_name ? esc(s.name) : '<span class="tag tag-low">ligar à nossa loja em Integrações</span>'}</span></h2>
        ${s.total_cents === null ? '<p class="muted">Sem dados deste dia.</p>' : `
        <div class="grid grid-2">
          <div>
            <div class="value" style="font-size:1.6rem;font-weight:700">${money(s.total_cents)}</div>
            <div class="small">${vs(s.total_cents, s.last_week_cents)}</div>
            <div class="small muted">${s.items} produto(s) diferentes${s.other_cents ? ` · descontos ${money(s.other_cents)}` : ''} · atualizado ${fmtDate(s.fetched_at)}</div>
            <div class="table-wrap" style="margin-top:8px"><table><tbody>${s.payments.map((p) => `<tr><td>${esc(p.method)}</td><td class="num">${money(p.value_cents)}</td></tr>`).join('')}</tbody></table></div>
          </div>
          <div><h3 style="margin-top:0">Mais vendidos</h3><div class="table-wrap"><table><tbody>
            ${s.top.map((t) => `<tr><td>${esc(t.product_name || t.name)}${t.product_name ? '' : ' <span class="tag tag-low">sem de-para</span>'}</td><td class="num">${Number(t.quantity).toLocaleString('pt-BR')} un</td><td class="num">${money(t.value_cents)}</td></tr>`).join('')}
          </tbody></table></div></div>
        </div>`}
      </div>`).join('') || '<div class="empty">Nenhuma loja ainda. Faça a primeira busca em Integrações.</div>'}`;
  $('#vl-date').addEventListener('change', (e) => { VL.date = e.target.value; guard(renderStoreSales); });
}

function integrationResult(r) {
  if (r.error) return `<div class="alert alert-error"><strong>Não deu certo:</strong> ${esc(r.error)}</div>`;
  const qty = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 3 }));
  return `<p class="small muted">Busca de ${fmtDate(r.date, false)} feita em ${new Date(r.fetched_at).toLocaleString('pt-BR', { timeZone: TZ })}: ${r.stores.length} loja(s).</p>
    ${r.stores.map((s) => `
      <div class="card">
        <h2 style="margin-top:0">${esc(s.name)}${s.cnpj ? ` <span class="small muted">${esc(s.cnpj)}</span>` : ''}</h2>
        ${s.errors.map((e) => `<div class="alert alert-warn small">${esc(e)}</div>`).join('')}
        <div class="grid grid-2">
          <div>
            <h3>Formas de pagamento</h3>
            ${s.payments ? `<div class="table-wrap"><table><thead><tr><th>Forma</th><th class="num">Qtd</th><th class="num">Valor</th></tr></thead><tbody>
              ${s.payments.methods.map((m) => `<tr><td>${esc(m.method)}</td><td class="num">${qty(m.count)}</td><td class="num">${money(m.value_cents)}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">Sem vendas.</td></tr>'}
              <tr class="total-row"><td>Total</td><td></td><td class="num">${money(s.payments.total_cents)}</td></tr></tbody></table></div>` : '<p class="muted">—</p>'}
          </div>
          <div>
            <h3>Resumo dos produtos</h3>
            ${s.products ? `<p>${s.products.items.length} produto(s) · <strong>${money(s.products.total_cents)}</strong>
              ${s.products.other_cents ? `<br><span class="small muted">inclui descontos/outras despesas de ${money(s.products.other_cents)}</span>` : ''}</p>
              ${s.payments && s.payments.total_cents !== s.products.total_cents ? `<div class="alert alert-info small">O total por produto (${money(s.products.total_cents)}) e o total por forma de pagamento (${money(s.payments.total_cents)}) não batem: vamos entender pelo diagnóstico.</div>` : ''}` : '<p class="muted">—</p>'}
          </div>
        </div>
        ${s.products && s.products.items.length ? `<details style="margin-top:8px"><summary>Ver os ${s.products.items.length} produtos</summary>
          <div class="table-wrap"><table><thead><tr><th>Código</th><th>Produto</th><th class="num">Qtd</th><th class="num">Valor</th></tr></thead><tbody>
          ${s.products.items.map((i) => `<tr><td class="mono small">${esc(i.code || '')}</td><td>${esc(i.name)}</td><td class="num">${qty(i.quantity)}</td><td class="num">${money(i.value_cents)}</td></tr>`).join('')}
          </tbody></table></div></details>` : ''}
      </div>`).join('')}`;
}

// ======================= ANÁLISES =======================
const AN = { from: null, to: null };
async function renderAnalytics() {
  if (!AN.from) [AN.from, AN.to] = monthRange(0);
  const d = await api(`/api/admin/analises?from=${AN.from}&to=${AN.to}`);
  const c = d.current;
  const p = d.previous;
  // variação contra o período anterior; good = 'up' quando subir é bom
  const delta = (cur, prev, good = 'up', isPct = false) => {
    if (cur === null || prev === null || prev === undefined) return '<span class="muted">sem comparação</span>';
    const diff = isPct ? cur - prev : (prev ? (cur - prev) / Math.abs(prev) : null);
    if (diff === null) return '<span class="muted">sem base anterior</span>';
    if (Math.abs(diff) < 0.0005) return '<span class="muted">= igual ao anterior</span>';
    const up = diff > 0;
    const cls = (up && good === 'up') || (!up && good === 'down') ? 'qty-pos' : 'qty-neg';
    const txt = isPct ? `${(Math.abs(diff) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} p.p.` : pct(Math.abs(diff));
    return `<span class="${cls}">${up ? '▲' : '▼'} ${txt}</span> <span class="muted">vs anterior</span>`;
  };
  const card = (label, value, sub) => `<div class="card stat"><div class="label">${label}</div><div class="value">${value}</div><div class="small">${sub}</div></div>`;
  const tag = (cls) => `<span class="tag ${cls === 'A' ? 'tag-entregue' : cls === 'B' ? 'tag-confirmado' : 'tag-cancelado'}">${cls}</span>`;
  const table = (head, rows, empty) => `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${rows || `<tr><td colspan="9" class="empty">${empty}</td></tr>`}</tbody></table></div>`;
  const pp = (v) => (v === null ? '—' : pct(v));
  const box = (title, sub, body) => `<div class="card" style="padding:0"><div style="padding:14px 14px 0"><h2 style="margin:0">${title}</h2>${sub ? `<p class="small muted">${sub}</p>` : ''}</div>${body}</div>`;
  const moneyRows = (list) => list.map((t) => `<tr><td>${esc(t.label)}</td><td class="num">${money(t.revenue)}</td><td class="num">${money(t.margin)}</td><td class="num">${pp(t.margin_pct)}</td></tr>`).join('');
  app.innerHTML = `
    <div class="section-head"><h1>Análises</h1><span class="spacer"></span></div>
    <form class="card" id="an-filter"><div class="row">
      <div class="field"><label>De</label><input type="date" id="an-from" value="${AN.from}"></div>
      <div class="field"><label>Até</label><input type="date" id="an-to" value="${AN.to}"></div>
      <div class="field"><label>&nbsp;</label><div class="row">
        <button type="button" class="btn-secondary btn-sm" data-an="0">Este mês</button>
        <button type="button" class="btn-secondary btn-sm" data-an="-1">Mês passado</button>
        <button type="button" class="btn-secondary btn-sm" data-an="3m">Últimos 3 meses</button>
        <button type="button" class="btn-secondary btn-sm" data-an="year">Este ano</button></div></div>
      <span class="grow"></span><div class="field"><label>&nbsp;</label><button type="submit">Atualizar</button></div>
    </div><p class="small muted" style="margin:0">Comparado com ${fmtDate(d.prev_from, false)} a ${fmtDate(d.prev_to, false)}.</p></form>
    ${d.warnings.map((w) => `<div class="alert alert-info small">${esc(w)}</div>`).join('')}
    <div class="grid grid-4" style="margin-bottom:14px">
      ${card('Receita B2B', money(c.revenue), delta(c.revenue, p.revenue))}
      ${card('Margem bruta', `${money(c.margin)} <span class="small muted">${pp(c.margin_pct)}</span>`, delta(c.margin_pct, p.margin_pct, 'up', true))}
      ${card('Pedidos', c.orders, delta(c.orders, p.orders))}
      ${card('Ticket médio', c.ticket === null ? '—' : money(c.ticket), delta(c.ticket, p.ticket))}
      ${card('Clientes que compraram', c.buyers, delta(c.buyers, p.buyers))}
      ${card('Perdas (a custo)', `${money(c.losses)} <span class="small muted">${pp(c.losses_pct)}</span>`, `${delta(c.losses, p.losses, 'down')}<div class="muted">% de tudo o que saiu da câmara</div>`)}
      ${card('Estoque a custo hoje', money(d.stock.value), d.stock.days_cover === null ? '<span class="muted">sem saídas no período</span>' : `dura cerca de <strong>${d.stock.days_cover} dias</strong> no ritmo do período`)}
      ${card('A receber dos pedidos', money(d.receivables.open), d.receivables.late ? `<span class="qty-neg">${money(d.receivables.late)} vencido (${d.receivables.late_count})</span>` : '<span class="muted">nada vencido</span>')}
      ${card('Prazo médio de recebimento', d.receivables.avg_days === null ? '—' : `${d.receivables.avg_days} dias`, `<span class="muted">${d.receivables.paid_count} pedido(s) recebido(s) no período</span>`)}
    </div>
    <div style="margin-bottom:14px">${box('Evolução — últimos 6 meses', '',
      table('<th>Mês</th><th class="num">Receita</th><th class="num">Margem</th><th class="num">Margem %</th><th class="num">Pedidos</th><th class="num">Ticket</th><th class="num">Clientes</th><th class="num">Perdas</th>',
        d.months.map((m) => `<tr><td>${m.month.slice(5)}/${m.month.slice(0, 4)}</td><td class="num">${money(m.revenue)}</td><td class="num">${money(m.margin)}</td>
          <td class="num">${pp(m.margin_pct)}</td><td class="num">${m.orders}</td><td class="num">${m.ticket === null ? '—' : money(m.ticket)}</td>
          <td class="num">${m.buyers}</td><td class="num">${money(m.losses)}</td></tr>`).join(''), ''))}</div>
    <div class="grid grid-2" style="margin-bottom:14px">
      ${box('Por tipo de produto', '', table('<th>Tipo</th><th class="num">Receita</th><th class="num">Margem</th><th class="num">Margem %</th>', moneyRows(d.types), 'Sem vendas no período.'))}
      ${box('Por linha (maior margem primeiro)', '', table('<th>Linha</th><th class="num">Receita</th><th class="num">Margem</th><th class="num">Margem %</th>', moneyRows(d.lines), 'Sem vendas no período.'))}
    </div>
    <div class="grid grid-2">
      ${box('Curva ABC de produtos (pela margem)', 'A = os que fazem 80% da margem; B = os próximos 15%; C = o resto.',
        table('<th></th><th>Produto</th><th class="num">Margem</th><th class="num">% da margem</th><th class="num">Margem %</th>',
          d.products.map((r) => `<tr><td>${tag(r.cls)}</td><td>${esc(r.label)}<div class="small muted">${r.units} un · ${money(r.revenue)}</div></td>
            <td class="num">${money(r.margin)}</td><td class="num">${pp(r.share)}</td><td class="num">${pp(r.margin_pct)}</td></tr>`).join(''), 'Sem vendas no período.'))}
      ${box('Curva ABC de clientes (pela receita)', 'Quem são os clientes que sustentam as vendas.',
        table('<th></th><th>Cliente</th><th class="num">Receita</th><th class="num">% da receita</th><th class="num">Pedidos</th><th class="num">Margem %</th>',
          d.customers.map((r) => `<tr><td>${tag(r.cls)}</td><td>${esc(r.label)}</td><td class="num">${money(r.revenue)}</td><td class="num">${pp(r.share)}</td>
            <td class="num">${r.orders}</td><td class="num">${pp(r.margin_pct)}</td></tr>`).join(''), 'Sem vendas no período.'))}
    </div>`;
  $('#an-filter').addEventListener('submit', (e) => { e.preventDefault(); AN.from = $('#an-from').value; AN.to = $('#an-to').value; guard(renderAnalytics); });
  $$('[data-an]').forEach((b) => b.addEventListener('click', () => {
    const v = b.dataset.an;
    const today = todayLocal();
    if (v === 'year') [AN.from, AN.to] = [`${today.slice(0, 4)}-01-01`, today];
    else if (v === '3m') [AN.from, AN.to] = [monthRange(-2)[0], today];
    else [AN.from, AN.to] = monthRange(Number(v));
    guard(renderAnalytics);
  }));
}

// ======================= CRM =======================
const CRM = { customer: null, kind: '', q: '', days: 30 };
const CRM_ICON = { visita: '🚗', ligacao: '📞', whatsapp: '💬', email: '✉️', reuniao: '🤝', outro: '•' };
const crmName = (i) => (i.customer_id ? (i.nome_fantasia || i.razao_social) : `${i.prospect_name} (prospecção)`);

async function renderCrm() {
  const qs = new URLSearchParams({ customer_id: CRM.customer || '', kind: CRM.kind, q: CRM.q }).toString();
  const [{ interactions, kinds }, sum, { customers }] = await Promise.all([
    api(`/api/admin/crm?${qs}`), api(`/api/admin/crm/resumo?dias=${CRM.days}`), api('/api/admin/clientes')]);
  A.crmCustomers = customers;
  A.crmKinds = kinds;
  const overdue = sum.pending.filter((p) => p.overdue).length;
  const week = sum.pending.filter((p) => !p.overdue && p.next_action_date && p.next_action_date <= addDaysLocal(todayLocal(), 7)).length;
  const selected = CRM.customer && customers.find((c) => c.id === CRM.customer);
  app.innerHTML = `
    <div class="section-head"><h1>CRM${selected ? ` · ${esc(selected.nome_fantasia || selected.razao_social)}` : ''}</h1><span class="spacer"></span>
      <button id="btn-new-crm">+ Registrar contato</button></div>
    <div class="grid grid-4" style="margin-bottom:14px">
      <div class="card stat"><div class="label">Contatos no mês</div><div class="value">${sum.month.total}</div>
        <div class="small muted">${Object.entries(sum.month.by_kind).map(([k, n]) => `${esc(kinds[k])}: ${n}`).join(' · ') || '—'}</div></div>
      <div class="card stat"><div class="label">Ações atrasadas</div><div class="value ${overdue ? 'qty-neg' : ''}">${overdue}</div></div>
      <div class="card stat"><div class="label">Ações nos próximos 7 dias</div><div class="value">${week}</div></div>
      <div class="card stat"><div class="label">Clientes sem contato há ${sum.days}+ dias</div><div class="value">${sum.quiet.length}</div></div>
    </div>
    <div class="grid grid-2" style="margin-bottom:14px">
      <div class="card" style="padding:0"><div style="padding:14px 14px 0"><h2 style="margin:0">Próximas ações</h2></div><div class="table-wrap"><table>
        <tbody>${sum.pending.map((p) => `<tr class="${p.overdue ? 'row-danger' : ''}">
          <td class="nowrap">${p.next_action_date ? fmtDate(p.next_action_date, false) : '<span class="muted">sem data</span>'}${p.overdue ? '<div class="small qty-neg">atrasada</div>' : ''}</td>
          <td><strong>${esc(crmName(p))}</strong><div class="small">${esc(p.next_action)}</div></td>
          <td class="nowrap"><button class="btn-ok btn-sm" data-crm-done="${p.id}">Feito</button></td></tr>`).join('')
          || '<tr><td class="empty">Nenhuma ação pendente.</td></tr>'}</tbody></table></div></div>
      <div class="card" style="padding:0"><div class="row" style="padding:14px 14px 0"><h2 style="margin:0" class="grow">Sem contato há mais de</h2>
        <select id="crm-days" style="width:auto">${[15, 30, 60, 90].map((d) => `<option value="${d}" ${d === CRM.days ? 'selected' : ''}>${d} dias</option>`).join('')}</select></div>
        <div class="table-wrap"><table><tbody>${sum.quiet.slice(0, 50).map((c) => `<tr>
          <td><strong>${esc(c.nome_fantasia || c.razao_social)}</strong><div class="small muted">${esc(c.cidade || '')}${c.telefone ? ` · ${esc(c.telefone)}` : ''}</div></td>
          <td class="small nowrap">último contato: ${c.last_contact ? fmtDate(c.last_contact, false) : 'nunca'}<div class="muted">último pedido: ${c.last_order_at ? fmtDate(c.last_order_at, false) : 'nunca'}</div></td>
          <td><button class="btn-secondary btn-sm" data-crm-new="${c.id}">Registrar</button></td></tr>`).join('')
          || '<tr><td class="empty">Todos os clientes tiveram contato recente. 👏</td></tr>'}</tbody></table></div></div>
    </div>
    <form class="card" id="crm-filter"><div class="row">
      <div class="field grow"><label>Cliente</label><select id="crm-f-customer"><option value="">Todos</option>
        ${customers.map((c) => `<option value="${c.id}" ${c.id === CRM.customer ? 'selected' : ''}>${esc(c.nome_fantasia || c.razao_social)}</option>`).join('')}</select></div>
      <div class="field"><label>Tipo</label><select id="crm-f-kind"><option value="">Todos</option>
        ${Object.entries(kinds).map(([k, l]) => `<option value="${k}" ${k === CRM.kind ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>
      <div class="field grow"><label>Buscar no texto</label><input type="search" id="crm-f-q" value="${esc(CRM.q)}"></div>
      <div class="field"><label>&nbsp;</label><button type="submit">Filtrar</button></div>
    </div></form>
    <div class="card" style="padding:0"><div class="table-wrap"><table>
      <thead><tr><th>Data</th><th>Cliente / contato</th><th>Como foi</th><th class="hide-sm">Próxima ação</th><th></th></tr></thead>
      <tbody>${interactions.map((i) => `<tr>
        <td class="nowrap">${fmtDate(i.date, false)}<div class="small muted">${CRM_ICON[i.kind] || ''} ${esc(kinds[i.kind])}</div></td>
        <td><strong>${esc(crmName(i))}</strong>${i.contact_person ? `<div class="small muted">com ${esc(i.contact_person)}</div>` : ''}</td>
        <td class="small" style="white-space:pre-wrap">${esc(i.summary)}</td>
        <td class="hide-sm small">${i.next_action ? `${esc(i.next_action)}${i.next_action_date ? `<div class="muted">${fmtDate(i.next_action_date, false)}</div>` : ''}${i.next_done ? ' <span class="tag tag-entregue">feito</span>' : ''}` : '—'}</td>
        <td class="nowrap"><button class="btn-secondary btn-sm" data-crm-edit="${i.id}">Editar</button></td></tr>`).join('')
        || '<tr><td colspan="5" class="empty">Nenhum contato registrado. Use “+ Registrar contato”.</td></tr>'}</tbody></table></div></div>`;
  $('#btn-new-crm').addEventListener('click', () => openCrmForm(null, CRM.customer));
  $$('[data-crm-new]').forEach((b) => b.addEventListener('click', () => openCrmForm(null, Number(b.dataset.crmNew))));
  $$('[data-crm-edit]').forEach((b) => b.addEventListener('click', () => openCrmForm(interactions.find((i) => i.id === Number(b.dataset.crmEdit)))));
  $$('[data-crm-done]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    await api(`/api/admin/crm/${b.dataset.crmDone}`, { method: 'PUT', body: { next_done: true } });
    toast('Ação concluída.', 'ok');
    renderCrm();
  })));
  $('#crm-days').addEventListener('change', (e) => { CRM.days = Number(e.target.value); guard(renderCrm); });
  $('#crm-filter').addEventListener('submit', (e) => {
    e.preventDefault();
    CRM.customer = Number($('#crm-f-customer').value) || null;
    CRM.kind = $('#crm-f-kind').value;
    CRM.q = $('#crm-f-q').value.trim();
    guard(renderCrm);
  });
}

const addDaysLocal = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

function openCrmForm(i, customerId = null) {
  const v = i || { kind: 'visita', date: todayLocal(), customer_id: customerId };
  const isProspect = i ? !i.customer_id : false;
  const m = openModal(`
    <div class="modal-head"><h2>${i ? 'Editar contato' : 'Registrar contato'}</h2><button class="modal-close" data-close>×</button></div>
    <form id="form-crm">
      <div class="tabs"><button type="button" data-who="cliente" class="${isProspect ? '' : 'active'}">Cliente</button>
        <button type="button" data-who="prospect" class="${isProspect ? 'active' : ''}">Ainda não é cliente</button></div>
      <div class="form-grid">
        <div class="field ${isProspect ? 'hidden' : ''}" id="crm-who-c"><label>Cliente *</label><select name="customer_id"><option value="">Escolha…</option>
          ${A.crmCustomers.map((c) => `<option value="${c.id}" ${c.id === v.customer_id ? 'selected' : ''}>${esc(c.nome_fantasia || c.razao_social)}</option>`).join('')}</select></div>
        <div class="field ${isProspect ? '' : 'hidden'}" id="crm-who-p"><label>Nome do estabelecimento *</label><input name="prospect_name" value="${esc(v.prospect_name || '')}"></div>
        <div class="field"><label>Tipo</label><select name="kind">${Object.entries(A.crmKinds).map(([k, l]) => `<option value="${k}" ${k === v.kind ? 'selected' : ''}>${CRM_ICON[k]} ${esc(l)}</option>`).join('')}</select></div>
        <div class="field"><label>Data</label><input type="date" name="date" value="${esc(v.date)}" required></div>
        <div class="field"><label>Falou com</label><input name="contact_person" value="${esc(v.contact_person || '')}" placeholder="Ex.: João (gerente)"></div>
      </div>
      <div class="field"><label>Como foi *</label><textarea name="summary" required rows="4" placeholder="Assuntos, pedidos, reclamações, oportunidades…">${esc(v.summary || '')}</textarea></div>
      <div class="form-grid">
        <div class="field"><label>Próxima ação</label><input name="next_action" value="${esc(v.next_action || '')}" placeholder="Ex.: levar amostra do Sensa"></div>
        <div class="field"><label>Até quando</label><input type="date" name="next_action_date" value="${esc(v.next_action_date || '')}"></div>
      </div>
      ${i && i.next_action ? `<label class="check" style="margin-bottom:10px"><input type="checkbox" name="next_done" ${i.next_done ? 'checked' : ''}> Próxima ação já feita</label>` : ''}
      <div class="row"><button type="submit">Salvar</button><button type="button" class="btn-secondary" data-close>Cancelar</button>
        ${i ? '<span style="flex:1"></span><button type="button" class="btn-danger" id="btn-del-crm">Excluir</button>' : ''}</div>
    </form>`, { wide: true });
  let who = isProspect ? 'prospect' : 'cliente';
  $$('[data-who]', m).forEach((b) => b.addEventListener('click', () => {
    who = b.dataset.who;
    $$('[data-who]', m).forEach((x) => x.classList.toggle('active', x === b));
    $('#crm-who-c', m).classList.toggle('hidden', who !== 'cliente');
    $('#crm-who-p', m).classList.toggle('hidden', who !== 'prospect');
  }));
  const form = $('#form-crm', m);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitWith(form, async (data) => {
      if (who === 'cliente') data.prospect_name = ''; else data.customer_id = '';
      if (i) await api(`/api/admin/crm/${i.id}`, { method: 'PUT', body: data });
      else await api('/api/admin/crm', { method: 'POST', body: data });
      toast('Contato salvo.', 'ok');
      closeModal();
      renderCrm();
    });
  });
  const del = $('#btn-del-crm', m);
  if (del) del.addEventListener('click', () => guard(async () => {
    if (!confirm('Excluir este registro do CRM?')) return;
    await api(`/api/admin/crm/${i.id}`, { method: 'DELETE' });
    closeModal();
    renderCrm();
  }));
}

// ======================= FINANCEIRO (DRE / DFC) =======================
const F = { tab: 'lancamentos', from: null, to: null, campo: 'competencia', status: '', kind: '', opts: null };

async function renderFinance() {
  if (!F.from) [F.from, F.to] = monthRange(0, true);
  F.opts = await api('/api/admin/financeiro/opcoes');
  const tabs = { lancamentos: 'Lançamentos', recorrentes: 'Contas recorrentes', saldos: 'Saldos e contas', fluxo: 'Fluxo futuro', bancos: 'Bancos e conciliação', dre: 'DRE', dfc: 'DFC (caixa)', extratos: 'Extratos por banco', contas: 'Plano de contas' };
  app.innerHTML = `
    <div class="section-head"><h1>Financeiro</h1><span class="spacer"></span>
      ${F.tab === 'lancamentos' ? '<button id="btn-new-entry">+ Novo lançamento</button>' : ''}
      ${F.tab === 'recorrentes' ? '<button id="btn-new-rec">+ Nova conta recorrente</button>' : ''}
      ${F.tab === 'saldos' ? '<button class="btn-secondary" id="btn-new-bankacc">+ Nova conta</button><button id="btn-new-transfer">Transferir entre contas</button>' : ''}</div>
    <div class="chips">${Object.entries(tabs).map(([k, v]) => `<button class="chip ${k === F.tab ? 'active' : ''}" data-ft="${k}">${v}</button>`).join('')}</div>
    ${!['contas', 'bancos', 'recorrentes', 'saldos', 'fluxo'].includes(F.tab) ? `
    <form class="card" id="fin-filter"><div class="row">
      ${F.tab === 'lancamentos' ? `<div class="field"><label>Período por</label><select id="f-campo">
        <option value="competencia" ${F.campo === 'competencia' ? 'selected' : ''}>Competência</option>
        <option value="vencimento" ${F.campo === 'vencimento' ? 'selected' : ''}>Vencimento</option>
        <option value="pagamento" ${F.campo === 'pagamento' ? 'selected' : ''}>Pagamento</option></select></div>` : ''}
      <div class="field"><label for="f-from">De</label><input type="date" id="f-from" value="${F.from}"></div>
      <div class="field"><label for="f-to">Até</label><input type="date" id="f-to" value="${F.to}"></div>
      ${F.tab === 'lancamentos' ? `<div class="field"><label>Situação</label><select id="f-status">
        <option value="">Todos</option><option value="aberto" ${F.status === 'aberto' ? 'selected' : ''}>Em aberto</option><option value="pago" ${F.status === 'pago' ? 'selected' : ''}>Pagos</option></select></div>
        <div class="field"><label>Tipo</label><select id="f-kind"><option value="">Receitas e despesas</option>
        <option value="receita" ${F.kind === 'receita' ? 'selected' : ''}>Receitas</option><option value="despesa" ${F.kind === 'despesa' ? 'selected' : ''}>Despesas</option></select></div>` : ''}
      <div class="field"><label>&nbsp;</label><div class="row">
        <button type="button" class="btn-secondary btn-sm" data-fp="0">Este mês</button>
        <button type="button" class="btn-secondary btn-sm" data-fp="-1">Mês passado</button>
        <button type="button" class="btn-secondary btn-sm" data-fp="year">Este ano</button></div></div>
      <span class="grow"></span>
      <div class="field"><label>&nbsp;</label><div class="row"><button type="submit">Atualizar</button>
        ${F.tab !== 'lancamentos' ? '<button type="button" class="btn-secondary" data-fexp="xlsx">Excel</button><button type="button" class="btn-secondary" data-fexp="csv">CSV</button>' : ''}</div></div>
    </div></form>` : ''}
    <div id="fin-body"><div class="empty">Carregando…</div></div>`;
  $$('[data-ft]').forEach((b) => b.addEventListener('click', () => { F.tab = b.dataset.ft; guard(renderFinance); }));
  const filter = $('#fin-filter');
  if (filter) {
    filter.addEventListener('submit', (e) => {
      e.preventDefault();
      F.from = $('#f-from').value; F.to = $('#f-to').value;
      if ($('#f-campo')) { F.campo = $('#f-campo').value; F.status = $('#f-status').value; F.kind = $('#f-kind').value; }
      guard(renderFinance);
    });
    $$('[data-fp]').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.fp === 'year') [F.from, F.to] = [`${todayLocal().slice(0, 4)}-01-01`, todayLocal()];
      else [F.from, F.to] = monthRange(Number(b.dataset.fp), true);
      guard(renderFinance);
    }));
    $$('[data-fexp]').forEach((b) => b.addEventListener('click', () => downloadUrl(`/api/admin/relatorios/${F.tab === 'extratos' ? 'bancos' : F.tab}?from=${F.from}&to=${F.to}&formato=${b.dataset.fexp}`)));
  }
  const nb = $('#btn-new-entry');
  if (nb) nb.addEventListener('click', () => openEntryForm(null));
  const nr = $('#btn-new-rec');
  if (nr) nr.addEventListener('click', () => openRecurrenceForm(null));
  if (F.tab === 'lancamentos') return renderEntries();
  if (F.tab === 'recorrentes') return renderRecurrences();
  if (F.tab === 'saldos') return renderBalances();
  if (F.tab === 'fluxo') return renderCashflow();
  if (F.tab === 'contas') return renderAccounts();
  if (F.tab === 'bancos') return renderBanks();
  const { report } = await api(`/api/admin/relatorios/${F.tab === 'extratos' ? 'bancos' : F.tab}?from=${F.from}&to=${F.to}`);
  $('#fin-body').innerHTML = `
    <div class="report-head"><h2>${esc(report.title)}</h2><p class="small muted">${esc(report.subtitle || '')}</p></div>
    ${(report.warnings || []).map((w) => `<div class="alert alert-info small">${esc(w)}</div>`).join('')}
    ${report.sections.map(reportTable).join('')}`;
}

async function renderEntries() {
  const qs = new URLSearchParams({ from: F.from, to: F.to, campo: F.campo, status: F.status, kind: F.kind }).toString();
  const { entries, open, open_all: openAll } = await api(`/api/admin/financeiro/lancamentos?${qs}`);
  const allNote = (k) => ((openAll[k] || 0) !== (open[k] || 0) ? `<div class="small muted">total em aberto, todos os meses: ${money(openAll[k] || 0)}</div>` : '');
  const sign = (e) => (e.kind === 'receita' ? 1 : -1);
  const net = entries.reduce((s, e) => s + sign(e) * e.amount_cents, 0);
  $('#fin-body').innerHTML = `
    <div class="grid grid-4" style="margin-bottom:16px">
      <div class="card stat"><div class="label">A receber em aberto no período</div><div class="value qty-pos">${money(open.receita || 0)}</div>${allNote('receita')}</div>
      <div class="card stat"><div class="label">A pagar em aberto no período</div><div class="value qty-neg">${money(open.despesa || 0)}</div>${allNote('despesa')}</div>
      <div class="card stat"><div class="label">Saldo dos lançamentos listados</div><div class="value">${money(net)}</div><div class="small muted">${entries.length} lançamento(s)</div></div>
    </div>
    <div class="card" style="padding:0"><div class="table-wrap"><table>
      <thead><tr><th>${F.campo === 'pagamento' ? 'Pago em' : F.campo === 'vencimento' ? 'Vencimento' : 'Competência'}</th><th>Conta</th><th>Descrição</th><th class="num">Valor</th>
        <th class="hide-sm">Vencimento</th><th>Situação</th><th></th></tr></thead>
      <tbody>${entries.map((e) => `
        <tr>
          <td class="nowrap">${fmtDate(F.campo === 'pagamento' ? e.paid_date : F.campo === 'vencimento' ? e.due_date : e.competence_date, false)}</td>
          <td>${esc(e.account_name)}<div class="small muted">${esc(e.location_name || 'Empresa')}</div></td>
          <td>${esc(e.description)}${e.recurrence_id ? ' <span class="tag tag-confirmado" title="Conta recorrente">↻ recorrente</span>' : ''}${e.counterparty ? `<div class="small muted">${esc(e.counterparty)}</div>` : ''}</td>
          <td class="num nowrap ${e.kind === 'receita' ? 'qty-pos' : 'qty-neg'}">${e.kind === 'receita' ? '' : '−'}${money(e.amount_cents)}</td>
          <td class="hide-sm nowrap">${e.due_date ? fmtDate(e.due_date, false) : '—'}</td>
          <td>${e.paid_date ? `<span class="tag tag-entregue">${e.kind === 'receita' ? 'recebido' : 'pago'} ${fmtDate(e.paid_date, false)}</span>${e.bank_account_name ? `<div class="small muted">${esc(e.bank_account_name)}</div>` : ''}`
            : `<button class="btn-ok btn-sm" data-pay="${e.id}">${e.kind === 'receita' ? 'Receber' : 'Pagar'}</button>`}</td>
          <td class="nowrap"><button class="btn-secondary btn-sm" data-edit-entry="${e.id}">Editar</button></td>
        </tr>`).join('') || '<tr><td colspan="7" class="empty">Nenhum lançamento no período. Use “+ Novo lançamento”.</td></tr>'}</tbody>
    </table></div></div>`;
  $$('[data-pay]').forEach((b) => b.addEventListener('click', () => openPayForm(entries.find((e) => e.id === Number(b.dataset.pay)))));
  $$('[data-edit-entry]').forEach((b) => b.addEventListener('click', () => openEntryForm(entries.find((e) => e.id === Number(b.dataset.editEntry)))));
}

// Meses entre duas datas (só ano e mês): 2026-10-31 → 2026-11-05 = 1.
const monthsBetween = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));

async function renderRecurrences() {
  const { recurrences } = await api('/api/admin/financeiro/recorrentes');
  const active = recurrences.filter((r) => r.active);
  const monthly = (kind) => active.filter((r) => r.kind === kind).reduce((s, r) => s + r.amount_cents / r.interval_months, 0);
  $('#fin-body').innerHTML = `
    <p class="small muted">Contas que se repetem (aluguel, internet, salários, mensalidades…). O sistema lança sozinho as parcelas até o fim do mês seguinte,
      e elas aparecem em <strong>Lançamentos</strong> para pagar. Alterar uma conta aqui muda as parcelas de hoje em diante que ainda estão em aberto.</p>
    <div class="grid grid-4" style="margin-bottom:16px">
      <div class="card stat"><div class="label">Despesas fixas por mês</div><div class="value qty-neg">${money(monthly('despesa'))}</div><div class="small muted">média mensal das ativas</div></div>
      <div class="card stat"><div class="label">Receitas fixas por mês</div><div class="value qty-pos">${money(monthly('receita'))}</div></div>
    </div>
    <div class="card" style="padding:0"><div class="table-wrap"><table>
      <thead><tr><th>Descrição</th><th>Conta</th><th class="num">Valor</th><th>Repete</th><th>Próximo vencimento</th><th class="hide-sm">Termina</th><th></th></tr></thead>
      <tbody>${recurrences.map((r) => `
        <tr ${r.active ? '' : 'style="opacity:.55"'}>
          <td>${esc(r.description)}${r.counterparty ? `<div class="small muted">${esc(r.counterparty)}</div>` : ''}${r.active ? '' : ' <span class="tag tag-cancelado">encerrada</span>'}</td>
          <td>${esc(r.account_name)}<div class="small muted">${esc(r.location_name || 'Empresa')}</div></td>
          <td class="num nowrap ${r.kind === 'receita' ? 'qty-pos' : 'qty-neg'}">${r.kind === 'receita' ? '' : '−'}${money(r.amount_cents)}</td>
          <td class="nowrap">${esc(r.interval_label)}<div class="small muted">dia ${Number(r.start_date.slice(8, 10))}${r.competence_offset ? ` · competência ${r.competence_offset < 0 ? 'no mês anterior' : 'no mês seguinte'}` : ''}</div></td>
          <td class="nowrap">${r.next_due ? fmtDate(r.next_due, false) : '—'}${r.overdue ? `<div><span class="tag tag-low">${r.overdue} vencida(s) em aberto</span></div>` : ''}</td>
          <td class="hide-sm nowrap">${r.end_date ? fmtDate(r.end_date, false) : 'sem fim'}</td>
          <td class="nowrap"><button class="btn-secondary btn-sm" data-edit-rec="${r.id}">Editar</button>
            ${r.active ? `<button class="btn-danger btn-sm" data-stop-rec="${r.id}">Encerrar</button>` : ''}</td>
        </tr>`).join('') || '<tr><td colspan="7" class="empty">Nenhuma conta recorrente. Use “+ Nova conta recorrente” ou marque “Repetir” ao lançar.</td></tr>'}</tbody>
    </table></div></div>`;
  $$('[data-edit-rec]').forEach((b) => b.addEventListener('click', () => openRecurrenceForm(recurrences.find((r) => r.id === Number(b.dataset.editRec)))));
  $$('[data-stop-rec]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    const r = recurrences.find((x) => x.id === Number(b.dataset.stopRec));
    if (!confirm(`Encerrar "${r.description}"?\n\nO sistema para de lançar as próximas e apaga as parcelas futuras ainda em aberto. O que já foi pago ou já venceu continua.`)) return;
    const { removed } = await api(`/api/admin/financeiro/recorrentes/${r.id}/encerrar`, { method: 'POST', body: {} });
    toast(`Conta encerrada${removed ? ` · ${removed} parcela(s) futura(s) removida(s)` : ''}.`, 'ok');
    renderRecurrences();
  })));
}

function openRecurrenceForm(r) {
  const accounts = F.opts.accounts.filter((a) => a.active || (r && a.id === r.account_id));
  const kind = r ? r.kind : 'despesa';
  const v = r || { start_date: todayLocal(), interval_months: 1, competence_offset: 0 };
  const accOptions = (k) => accounts.filter((a) => a.kind === k).map((a) => `<option value="${a.id}" ${r && a.id === r.account_id ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
  const m = openModal(`
    <div class="modal-head"><h2>${r ? 'Editar conta recorrente' : 'Nova conta recorrente'}</h2><button class="modal-close" data-close>×</button></div>
    <form id="form-rec">
      <div class="tabs"><button type="button" data-k="despesa" class="${kind === 'despesa' ? 'active' : ''}">Despesa (a pagar)</button>
        <button type="button" data-k="receita" class="${kind === 'receita' ? 'active' : ''}">Receita (a receber)</button></div>
      <div class="form-grid">
        <div class="field"><label>Conta *</label><select name="account_id" id="rec-account">${accOptions(kind)}</select></div>
        <div class="field"><label>Valor de cada parcela (R$) *</label><input name="amount" inputmode="decimal" required value="${r ? centsToInput(r.amount_cents) : ''}"></div>
        <div class="field"><label>Descrição</label><input name="description" value="${esc(v.description || '')}" placeholder="Ex.: aluguel da câmara"></div>
        <div class="field"><label>Favorecido / cliente</label><input name="counterparty" value="${esc(v.counterparty || '')}"></div>
        <div class="field"><label>1º vencimento * (o dia se repete)</label><input type="date" name="start_date" required value="${esc(v.start_date)}"></div>
        <div class="field"><label>Repete</label><select name="interval_months">${Object.entries(F.opts.intervals).map(([k, l]) => `<option value="${k}" ${Number(k) === v.interval_months ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>
        <div class="field"><label>Competência (mês do resultado)</label><select name="competence_offset">
          <option value="0" ${v.competence_offset === 0 ? 'selected' : ''}>Mesmo mês do vencimento</option>
          <option value="-1" ${v.competence_offset === -1 ? 'selected' : ''}>Mês anterior (ex.: salário pago no dia 5)</option></select></div>
        <div class="field"><label>Termina em (vazio = sem fim)</label><input type="date" name="end_date" value="${esc(v.end_date || '')}"></div>
        <div class="field"><label>Loja</label><select name="location_id"><option value="">Empresa (as duas lojas)</option>
          ${F.opts.locations.map((l) => `<option value="${l.id}" ${v.location_id === l.id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Documento</label><input name="document" value="${esc(v.document || '')}" placeholder="Contrato, boleto…"></div>
      </div>
      <div class="field"><label>Observação</label><input name="note" value="${esc(v.note || '')}"></div>
      ${r ? '<p class="small muted">Salvar refaz as parcelas de hoje em diante que ainda estão em aberto. O que já foi pago ou já venceu não muda.</p>' : ''}
      <div class="row"><button type="submit">Salvar</button><button type="button" class="btn-secondary" data-close>Cancelar</button></div>
    </form>`, { wide: true });
  $$('[data-k]', m).forEach((b) => b.addEventListener('click', () => {
    $$('[data-k]', m).forEach((x) => x.classList.toggle('active', x === b));
    $('#rec-account', m).innerHTML = accOptions(b.dataset.k);
  }));
  const form = $('#form-rec', m);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitWith(form, async (data) => {
      if (r) await api(`/api/admin/financeiro/recorrentes/${r.id}`, { method: 'PUT', body: data });
      else await api('/api/admin/financeiro/recorrentes', { method: 'POST', body: data });
      toast('Conta recorrente salva. As parcelas já estão em Lançamentos.', 'ok');
      closeModal();
      F.tab = 'recorrentes';
      renderFinance();
    });
  });
}

// Opções de conta / caixa onde o dinheiro entrou ou saiu.
const bankAccountOptions = (selected) => `<option value="">— não informar —</option>${F.opts.bank_accounts
  .map((a) => `<option value="${a.id}" ${Number(selected) === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}`;
const lastPayAccount = () => { try { return localStorage.getItem('oggi_pay_account') || ''; } catch { return ''; } };

function openPayForm(e) {
  const rec = e.kind === 'receita';
  const m = openModal(`
    <div class="modal-head"><h2>${rec ? 'Registrar recebimento' : 'Registrar pagamento'}</h2><button class="modal-close" data-close>×</button></div>
    <p><strong>${esc(e.description)}</strong> · ${money(e.amount_cents)}${e.counterparty ? `<br><span class="small muted">${esc(e.counterparty)}</span>` : ''}</p>
    <form id="form-pay">
      <div class="form-grid">
        <div class="field"><label>${rec ? 'Recebido em' : 'Pago em'}</label><input type="date" name="paid_date" required value="${todayLocal()}"></div>
        <div class="field"><label>${rec ? 'Entrou em qual conta?' : 'Saiu de qual conta?'}</label><select name="bank_account_id">${bankAccountOptions(e.bank_account_id || lastPayAccount())}</select></div>
      </div>
      <div class="row"><button type="submit" class="btn-ok">Confirmar</button><button type="button" class="btn-secondary" data-close>Cancelar</button></div>
    </form>`);
  const form = $('#form-pay', m);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitWith(form, async (data) => {
      await api(`/api/admin/financeiro/lancamentos/${e.id}/pagar`, { method: 'POST', body: data });
      try { localStorage.setItem('oggi_pay_account', data.bank_account_id); } catch { /* sem armazenamento */ }
      toast('Baixa registrada.', 'ok');
      closeModal();
      renderEntries();
    });
  });
}

// ---------- saldos, contas e transferências ----------
async function renderBalances() {
  const [{ accounts, total_cents: total }, { transfers }] = await Promise.all([
    api('/api/admin/financeiro/saldos'), api('/api/admin/financeiro/transferencias')]);
  const shown = accounts.filter((a) => a.active && a.kind === 'corrente');
  const card = (a) => `
    <div class="card account-card ${a.in_total ? '' : 'muted-card'}">
      <div class="row" style="align-items:flex-start"><div class="grow"><div class="small muted">${esc(a.type_label)}</div><strong>${esc(a.name)}</strong></div>
        <button class="btn-link small" data-edit-bacc="${a.id}">Editar</button></div>
      ${a.type === 'caixa'
        ? `<div class="small muted" style="margin-top:6px">Não entra no total: as vendas do balcão ainda não vêm do PDV.</div>
           <div class="small" style="margin-top:4px">Enviado ao cofre: <strong>${money(Math.max(0, -a.current_cents))}</strong></div>`
        : `<div class="value ${a.current_cents < 0 ? 'qty-neg' : ''}" style="font-size:1.5rem;font-weight:700;margin-top:6px">${money(a.current_cents)}</div>
           <div class="small muted">${a.statement ? `extrato até ${fmtDate(a.statement_date, false)}${a.after_statement_cents ? ` · ${money(a.after_statement_cents)} lançado depois` : ''}${a.ok ? '' : ' · <span class="qty-neg">extrato não fecha</span>'}`
             : a.opening_date ? `saldo inicial ${money(a.opening_balance_cents || 0)} em ${fmtDate(a.opening_date, false)}` : '<span class="qty-neg">informe o saldo inicial em Editar</span>'}</div>`}
    </div>`;
  $('#fin-body').innerHTML = `
    <div class="card stat" style="margin-bottom:14px"><div class="label">Saldo total hoje (bancos + cofre)</div><div class="value ${total < 0 ? 'qty-neg' : ''}">${money(total)}</div>
      <div class="small muted">Banco com extrato OFX: saldo do último extrato + o que foi pago/recebido nele depois. Sem extrato: saldo inicial + movimentos desde então.</div></div>
    <div class="grid grid-3 accounts-grid">${shown.map(card).join('') || '<div class="empty">Nenhuma conta.</div>'}</div>
    <div class="card" style="padding:0;margin-top:14px"><div style="padding:14px 14px 0"><h2 style="margin:0">Transferências entre contas</h2>
      <p class="small muted">Movem dinheiro entre contas sem virar receita nem despesa (ex.: caixa da loja → cofre → banco).</p></div>
      <div class="table-wrap"><table><thead><tr><th>Data</th><th>De</th><th>Para</th><th class="num">Valor</th><th class="hide-sm">Por</th><th></th></tr></thead>
      <tbody>${transfers.map((t) => `<tr><td class="nowrap">${fmtDate(t.date, false)}</td><td>${esc(t.from_name)}</td><td>${esc(t.to_name)}${t.note ? `<div class="small muted">${esc(t.note)}</div>` : ''}</td>
        <td class="num nowrap">${money(t.amount_cents)}</td><td class="hide-sm small">${esc(t.created_by || '')}</td>
        <td><button class="btn-danger btn-sm" data-del-transfer="${t.id}">Excluir</button></td></tr>`).join('')
        || '<tr><td colspan="6" class="empty">Nenhuma transferência ainda.</td></tr>'}</tbody></table></div></div>`;
  $$('[data-edit-bacc]').forEach((b) => b.addEventListener('click', () => openBankAccountForm(accounts.find((a) => a.id === Number(b.dataset.editBacc)))));
  $$('[data-del-transfer]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    if (!confirm('Excluir esta transferência? Os saldos das duas contas voltam ao que eram.')) return;
    await api(`/api/admin/financeiro/transferencias/${b.dataset.delTransfer}`, { method: 'DELETE' });
    renderBalances();
  })));
  $('#btn-new-bankacc').addEventListener('click', () => openBankAccountForm(null));
  $('#btn-new-transfer').addEventListener('click', () => openTransferForm(accounts.filter((a) => a.active && a.kind === 'corrente')));
}

const BANK_CHOICES = [['341', 'Itaú'], ['033', 'Santander'], ['237', 'Bradesco'], ['336', 'C6 Bank'], ['001', 'Banco do Brasil'], ['104', 'Caixa'], ['260', 'Nubank'], ['077', 'Inter'], ['748', 'Sicredi'], ['756', 'Sicoob']];
function openBankAccountForm(a) {
  const v = a || { type: 'banco' };
  const m = openModal(`
    <div class="modal-head"><h2>${a ? 'Editar conta' : 'Nova conta'}</h2><button class="modal-close" data-close>×</button></div>
    <form id="form-bacc">
      <div class="form-grid">
        ${a ? '' : `<div class="field"><label>Tipo</label><select name="type" id="bacc-type"><option value="banco">Banco</option><option value="cofre">Cofre</option></select></div>
        <div class="field" id="bacc-bank"><label>Banco</label><select name="bank_code">${BANK_CHOICES.map(([c, n]) => `<option value="${c}">${n}</option>`).join('')}</select></div>`}
        <div class="field"><label>Nome *</label><input name="name" required value="${esc(v.name || '')}" placeholder="Ex.: Itaú PJ"></div>
        ${v.type === 'banco' ? `<div class="field"><label>Agência</label><input name="branch" value="${esc(v.branch || '')}"></div>
        <div class="field"><label>Conta (vazio = preenche no 1º OFX)</label><input name="account_number" value="${esc(v.account_number || '')}" ${a && a.statement ? 'disabled' : ''}></div>` : ''}
        <div class="field"><label>Saldo inicial (R$)</label><input name="opening_balance" inputmode="decimal" value="${v.opening_balance_cents === null || v.opening_balance_cents === undefined ? '' : centsToInput(v.opening_balance_cents)}"></div>
        <div class="field"><label>Saldo em (data)</label><input type="date" name="opening_date" value="${esc(v.opening_date || '')}"></div>
        ${a ? `<div class="field"><label>Situação</label><select name="active"><option value="1" ${v.active ? 'selected' : ''}>Ativa</option><option value="0" ${v.active ? '' : 'selected'}>Desativada</option></select></div>` : ''}
      </div>
      <p class="small muted">${a && a.statement ? 'Esta conta tem extrato OFX: o saldo vem do banco e o saldo inicial informado aqui não é usado.'
        : 'Saldo inicial: quanto havia na conta no começo do dia informado. A partir dele o sistema soma pagamentos, recebimentos e transferências.'}</p>
      <div class="row"><button type="submit">Salvar</button><button type="button" class="btn-secondary" data-close>Cancelar</button></div>
    </form>`);
  const type = $('#bacc-type', m);
  if (type) type.addEventListener('change', () => { $('#bacc-bank', m).classList.toggle('hidden', type.value !== 'banco'); });
  const form = $('#form-bacc', m);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitWith(form, async (data) => {
      if (data.active !== undefined) data.active = data.active === '1';
      if (a) await api(`/api/admin/financeiro/contas-bancarias/${a.id}`, { method: 'PUT', body: data });
      else await api('/api/admin/financeiro/contas-bancarias', { method: 'POST', body: data });
      toast('Conta salva.', 'ok');
      closeModal();
      F.opts = await api('/api/admin/financeiro/opcoes');
      renderBalances();
    });
  });
}

function openTransferForm(list) {
  const opts = (sel) => list.map((a) => `<option value="${a.id}" ${a.type === sel ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
  const m = openModal(`
    <div class="modal-head"><h2>Transferir entre contas</h2><button class="modal-close" data-close>×</button></div>
    <form id="form-transfer">
      <div class="form-grid">
        <div class="field"><label>De</label><select name="from_account_id">${opts('cofre')}</select></div>
        <div class="field"><label>Para</label><select name="to_account_id">${opts('banco')}</select></div>
        <div class="field"><label>Valor (R$) *</label><input name="amount" inputmode="decimal" required></div>
        <div class="field"><label>Data</label><input type="date" name="date" value="${todayLocal()}"></div>
      </div>
      <div class="field"><label>Observação</label><input name="note" placeholder="Ex.: depósito do cofre"></div>
      <div class="row"><button type="submit">Transferir</button><button type="button" class="btn-secondary" data-close>Cancelar</button></div>
    </form>`);
  const form = $('#form-transfer', m);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitWith(form, async (data) => {
      await api('/api/admin/financeiro/transferencias', { method: 'POST', body: data });
      toast('Transferência registrada.', 'ok');
      closeModal();
      renderBalances();
    });
  });
}

// ---------- fluxo de caixa futuro ----------
F.days = 90;
async function renderCashflow() {
  const p = await api(`/api/admin/financeiro/fluxo-futuro?dias=${F.days}`);
  $('#fin-body').innerHTML = `
    <div class="row" style="margin-bottom:12px">
      <div class="chips" style="margin:0">${[30, 60, 90, 180].map((d) => `<button class="chip ${d === F.days ? 'active' : ''}" data-days="${d}">${d} dias</button>`).join('')}</div>
      <span class="grow"></span>
      <button class="btn-secondary btn-sm" data-fexp="xlsx">Excel</button><button class="btn-secondary btn-sm" data-fexp="csv">CSV</button>
    </div>
    ${p.first_negative ? `<div class="alert alert-error">⚠ <strong>O caixa fica negativo em ${fmtDate(p.first_negative.date, false)}</strong> (${money(p.first_negative.balance)}), se nada mudar.</div>` : ''}
    <div class="grid grid-4" style="margin-bottom:14px">
      <div class="card stat"><div class="label">Saldo hoje</div><div class="value">${money(p.start_cents)}</div><div class="small muted">bancos + cofre</div></div>
      <div class="card stat"><div class="label">Entradas previstas</div><div class="value qty-pos">${money(p.total_in)}</div>${p.overdue_in ? `<div class="small muted">${money(p.overdue_in)} já vencido</div>` : ''}</div>
      <div class="card stat"><div class="label">Saídas previstas</div><div class="value qty-neg">${money(p.total_out)}</div>${p.overdue_out ? `<div class="small muted">${money(p.overdue_out)} já vencido</div>` : ''}</div>
      <div class="card stat"><div class="label">Saldo em ${fmtDate(p.until, false)}</div><div class="value ${p.end_cents < 0 ? 'qty-neg' : ''}">${money(p.end_cents)}</div>
        <div class="small muted">menor saldo: ${money(p.min.balance)} em ${fmtDate(p.min.date, false)}</div></div>
    </div>
    <div class="card chart-card"><h2 style="margin:0 0 4px">Saldo projetado, dia a dia</h2>
      <p class="small muted" style="margin:0 0 8px">Contas vencidas e não pagas entram hoje. Inclui as próximas parcelas das contas recorrentes. As vendas do balcão ainda não entram.</p>
      <div id="cf-chart"></div></div>
    <div class="card" style="padding:0;margin-top:14px"><div class="table-wrap"><table>
      <thead><tr><th>Semana</th><th class="num">Saldo inicial</th><th class="num">Entradas</th><th class="num">Saídas</th><th class="num">Saldo final</th></tr></thead>
      <tbody>${p.weeks.map((w) => `<tr><td class="nowrap">${fmtDate(w.from, false)} a ${fmtDate(w.to, false)}</td><td class="num">${money(w.start)}</td>
        <td class="num qty-pos">${w.in ? money(w.in) : '—'}</td><td class="num qty-neg">${w.out ? `−${money(w.out)}` : '—'}</td>
        <td class="num ${w.end < 0 ? 'qty-neg' : ''}"><strong>${money(w.end)}</strong></td></tr>`).join('')}</tbody></table></div></div>
    <div class="card" style="padding:0;margin-top:14px"><div style="padding:14px 14px 0"><h2 style="margin:0">Contas previstas</h2></div><div class="table-wrap"><table>
      <thead><tr><th>Data</th><th>Descrição</th><th class="hide-sm">Conta</th><th class="num">Valor</th></tr></thead>
      <tbody>${p.events.map((e) => `<tr><td class="nowrap">${fmtDate(e.date, false)}</td>
        <td>${esc(e.description)}${e.counterparty ? `<div class="small muted">${esc(e.counterparty)}</div>` : ''}
          ${e.overdue ? ' <span class="tag tag-low">vencida</span>' : ''}${e.projected ? ' <span class="tag tag-confirmado">↻ a lançar</span>' : ''}</td>
        <td class="hide-sm small">${esc(e.account_name)}</td>
        <td class="num nowrap ${e.kind === 'receita' ? 'qty-pos' : 'qty-neg'}">${e.kind === 'receita' ? '' : '−'}${money(e.amount_cents)}</td></tr>`).join('')
        || '<tr><td colspan="4" class="empty">Nada previsto no período.</td></tr>'}</tbody></table></div></div>`;
  drawBalanceChart($('#cf-chart'), p);
  $$('[data-days]').forEach((b) => b.addEventListener('click', () => { F.days = Number(b.dataset.days); guard(renderCashflow); }));
  $$('[data-fexp]', $('#fin-body')).forEach((b) => b.addEventListener('click', () => downloadUrl(`/api/admin/relatorios/fluxo?dias=${F.days}&formato=${b.dataset.fexp}`)));
}

// Linha do saldo projetado (SVG): grade discreta, linha do zero, ponto mais baixo marcado e cruz + dica ao passar o mouse.
function drawBalanceChart(el, p) {
  const W = Math.max(320, el.clientWidth || 800);
  const H = 280;
  const pad = { l: 72, r: 16, t: 16, b: 28 };
  const s = p.series;
  const vals = s.map((x) => x.balance);
  let lo = Math.min(0, ...vals);
  let hi = Math.max(0, ...vals);
  if (lo === hi) hi = lo + 100;
  const span = hi - lo;
  lo -= span * 0.06; hi += span * 0.06;
  const x = (i) => pad.l + (i / Math.max(1, s.length - 1)) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
  // passos "redondos" no eixo de valores
  const raw = (hi - lo) / 5;
  const mag = 10 ** Math.floor(Math.log10(Math.abs(raw) || 1));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((k) => k >= raw) || raw;
  const ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
  const short = (c) => (Math.abs(c) >= 100000000 ? `${(c / 100000000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mi`
    : Math.abs(c) >= 100000 ? `${(c / 100000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mil` : (c / 100).toLocaleString('pt-BR', { maximumFractionDigits: 0 }));
  const months = s.map((d, i) => [d, i]).filter(([d], i) => i === 0 || d.date.slice(8) === '01');
  // em degraus: o saldo muda de um dia para o outro, não aos poucos
  const path = s.map((d, i) => (i ? `L${x(i).toFixed(1)},${y(s[i - 1].balance).toFixed(1)}L${x(i).toFixed(1)},${y(d.balance).toFixed(1)}`
    : `M${x(0).toFixed(1)},${y(d.balance).toFixed(1)}`)).join('');
  const minI = s.findIndex((d) => d.date === p.min.date);
  const neg = lo < 0 ? `<rect x="${pad.l}" y="${y(0)}" width="${W - pad.l - pad.r}" height="${Math.max(0, y(lo) - y(0))}" fill="var(--danger-soft)" opacity=".55"/>` : '';
  el.innerHTML = `
    <div class="chart-wrap" style="position:relative">
      <svg width="${W}" height="${H}" role="img" aria-label="Saldo projetado de ${money(p.start_cents)} hoje até ${money(p.end_cents)} em ${fmtDate(p.until, false)}">
        ${neg}
        ${ticks.map((v) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)" stroke-width="1"/>
          <text x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end" class="chart-axis">${short(v)}</text>`).join('')}
        <line x1="${pad.l}" x2="${W - pad.r}" y1="${y(0)}" y2="${y(0)}" stroke="var(--muted)" stroke-width="1"/>
        ${months.map(([d, i]) => `<text x="${x(i)}" y="${H - 8}" text-anchor="${i === 0 ? 'start' : 'middle'}" class="chart-axis">${i === 0 ? 'hoje' : `${d.date.slice(5, 7)}/${d.date.slice(2, 4)}`}</text>`).join('')}
        <path d="${path}" fill="none" stroke="var(--brand)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        <circle cx="${x(minI)}" cy="${y(p.min.balance)}" r="5" fill="var(--brand)" stroke="#fff" stroke-width="2"/>
        <text x="${Math.min(Math.max(x(minI), pad.l + 60), W - pad.r - 60)}" y="${y(p.min.balance) + (y(p.min.balance) > H - 60 ? -12 : 20)}" text-anchor="middle" class="chart-label">menor: ${money(p.min.balance)}</text>
        <line id="cf-cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" stroke="var(--muted)" stroke-width="1" stroke-dasharray="3 3" visibility="hidden"/>
        <circle id="cf-dot" r="5" fill="var(--brand)" stroke="#fff" stroke-width="2" visibility="hidden"/>
        <rect x="${pad.l}" y="${pad.t}" width="${W - pad.l - pad.r}" height="${H - pad.t - pad.b}" fill="transparent" id="cf-hit"/>
      </svg>
      <div class="chart-tip hidden" id="cf-tip"></div>
    </div>`;
  const hit = $('#cf-hit', el);
  const tip = $('#cf-tip', el);
  const show = (clientX) => {
    const r = hit.getBoundingClientRect();
    const i = Math.max(0, Math.min(s.length - 1, Math.round(((clientX - r.left) / r.width) * (s.length - 1))));
    const d = s[i];
    $('#cf-cross', el).setAttribute('x1', x(i)); $('#cf-cross', el).setAttribute('x2', x(i));
    $('#cf-cross', el).setAttribute('visibility', 'visible');
    $('#cf-dot', el).setAttribute('cx', x(i)); $('#cf-dot', el).setAttribute('cy', y(d.balance));
    $('#cf-dot', el).setAttribute('visibility', 'visible');
    tip.innerHTML = `<strong>${fmtDate(d.date, false)}</strong><div>Saldo: <strong>${money(d.balance)}</strong></div>
      ${d.in ? `<div class="qty-pos">+ ${money(d.in)}</div>` : ''}${d.out ? `<div class="qty-neg">− ${money(d.out)}</div>` : ''}`;
    tip.classList.remove('hidden');
    tip.style.left = `${Math.min(x(i) + 12, W - 170)}px`;
    tip.style.top = `${Math.max(0, y(d.balance) - 70)}px`;
  };
  hit.addEventListener('mousemove', (e) => show(e.clientX));
  hit.addEventListener('touchstart', (e) => show(e.touches[0].clientX), { passive: true });
  hit.addEventListener('touchmove', (e) => show(e.touches[0].clientX), { passive: true });
  hit.addEventListener('mouseleave', () => {
    tip.classList.add('hidden');
    $('#cf-cross', el).setAttribute('visibility', 'hidden');
    $('#cf-dot', el).setAttribute('visibility', 'hidden');
  });
}

function openEntryForm(e) {
  const accounts = F.opts.accounts.filter((a) => a.active || (e && a.id === e.account_id));
  const v = e || { kind: 'despesa', competence_date: todayLocal() };
  const kind = e ? e.kind : 'despesa';
  const accOptions = (k) => accounts.filter((a) => a.kind === k).map((a) => `<option value="${a.id}" ${e && a.id === e.account_id ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
  const m = openModal(`
    <div class="modal-head"><h2>${e ? 'Editar lançamento' : 'Novo lançamento'}</h2><button class="modal-close" data-close>×</button></div>
    <form id="form-entry">
      <div class="tabs"><button type="button" data-k="despesa" class="${kind === 'despesa' ? 'active' : ''}">Despesa / pagamento</button>
        <button type="button" data-k="receita" class="${kind === 'receita' ? 'active' : ''}">Receita / recebimento</button></div>
      <div class="form-grid">
        <div class="field"><label>Conta *</label><select name="account_id" id="entry-account">${accOptions(kind)}</select></div>
        <div class="field"><label>Valor (R$) *</label><input name="amount" inputmode="decimal" required value="${e ? centsToInput(e.amount_cents) : ''}"></div>
        <div class="field"><label>Descrição</label><input name="description" value="${esc(v.description || '')}" placeholder="Ex.: aluguel de outubro"></div>
        <div class="field"><label>Favorecido / cliente</label><input name="counterparty" value="${esc(v.counterparty || '')}"></div>
        <div class="field"><label>Competência * (mês do resultado)</label><input type="date" name="competence_date" required value="${esc(v.competence_date || '')}"></div>
        <div class="field"><label>Vencimento</label><input type="date" name="due_date" value="${esc(v.due_date || '')}"></div>
        <div class="field"><label>Pago / recebido em (vazio = em aberto)</label><input type="date" name="paid_date" value="${esc(v.paid_date || '')}"></div>
        <div class="field"><label>Conta / caixa do pagamento</label><select name="bank_account_id">${bankAccountOptions(v.bank_account_id || '')}</select></div>
        <div class="field"><label>Loja</label><select name="location_id"><option value="">Empresa (as duas lojas)</option>
          ${F.opts.locations.map((l) => `<option value="${l.id}" ${v.location_id === l.id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Documento</label><input name="document" value="${esc(v.document || '')}" placeholder="NF, boleto…"></div>
      </div>
      <div class="field"><label>Observação</label><input name="note" value="${esc(v.note || '')}"></div>
      ${e ? (e.recurrence_id ? '<p class="small muted">↻ Parcela de uma conta recorrente: as mudanças aqui valem só para esta parcela. Para mudar todas, use a aba “Contas recorrentes”.</p>' : '') : `
      <div class="form-grid">
        <div class="field"><label>Repetir</label><select name="interval_months" id="entry-repeat"><option value="">Não repete</option>
          ${Object.entries(F.opts.intervals).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select></div>
        <div class="field hidden" id="entry-times-wrap"><label>Quantas vezes (vazio = sem fim)</label><input name="times" type="number" min="1" max="600" placeholder="Ex.: 12"></div>
      </div>
      <p class="small muted hidden" id="entry-repeat-hint">O sistema lança sozinho as parcelas até o fim do mês seguinte e vai criando as próximas conforme os meses passam.
        O dia do vencimento (ou da competência, se não houver vencimento) se repete.</p>`}
      <p class="small muted" id="entry-hint"></p>
      <div class="row"><button type="submit">Salvar</button><button type="button" class="btn-secondary" data-close>Cancelar</button>
        ${e ? '<span style="flex:1"></span><button type="button" class="btn-danger" id="btn-del-entry">Excluir</button>' : ''}</div>
    </form>`, { wide: true });
  const hint = () => {
    const a = F.opts.accounts.find((x) => x.id === Number($('#entry-account', m).value));
    $('#entry-hint', m).textContent = !a ? '' : `${a.dre_group ? `Entra na DRE em “${F.opts.dre_groups[a.dre_group]}”` : 'Não entra na DRE (o estoque já calcula, ou é só movimento de caixa)'}`
      + ` · na DFC: ${F.opts.dfc_activities[a.dfc_activity || 'operacional']}.`;
  };
  $$('[data-k]', m).forEach((b) => b.addEventListener('click', () => {
    $$('[data-k]', m).forEach((x) => x.classList.toggle('active', x === b));
    $('#entry-account', m).innerHTML = accOptions(b.dataset.k);
    hint();
  }));
  $('#entry-account', m).addEventListener('change', hint);
  hint();
  const repeat = $('#entry-repeat', m);
  if (repeat) repeat.addEventListener('change', () => {
    $('#entry-times-wrap', m).classList.toggle('hidden', !repeat.value);
    $('#entry-repeat-hint', m).classList.toggle('hidden', !repeat.value);
  });
  const form = $('#form-entry', m);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitWith(form, async (data) => {
      if (e) await api(`/api/admin/financeiro/lancamentos/${e.id}`, { method: 'PUT', body: data });
      else if (data.interval_months) {
        // vira uma conta recorrente: o 1º vencimento é a data base; a competência mantém a mesma distância em meses
        const start = data.due_date || data.competence_date;
        const offset = monthsBetween(start, data.competence_date || start);
        await api('/api/admin/financeiro/recorrentes', { method: 'POST', body: { ...data, start_date: start, competence_offset: offset } });
      } else await api('/api/admin/financeiro/lancamentos', { method: 'POST', body: data });
      toast(data.interval_months && !e ? 'Conta recorrente criada. Ela aparece também na aba “Contas recorrentes”.' : 'Lançamento salvo.', 'ok');
      closeModal();
      renderEntries();
    });
  });
  const del = $('#btn-del-entry', m);
  if (del) del.addEventListener('click', () => guard(async () => {
    if (!confirm(e.recurrence_id ? 'Excluir só esta parcela da conta recorrente? As outras continuam.' : 'Excluir este lançamento?')) return;
    await api(`/api/admin/financeiro/lancamentos/${e.id}`, { method: 'DELETE' });
    toast('Lançamento excluído.', 'ok');
    closeModal();
    renderEntries();
  }));
}

function renderAccounts() {
  const o = F.opts;
  const dreOptions = (sel) => `<option value="">— não entra na DRE —</option>${Object.entries(o.dre_groups).map(([k, v]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${esc(v)}</option>`).join('')}`;
  const dfcOptions = (sel) => Object.entries(o.dfc_activities).map(([k, v]) => `<option value="${k}" ${k === (sel || 'operacional') ? 'selected' : ''}>${esc(v)}</option>`).join('');
  $('#fin-body').innerHTML = `
    <form class="card row" id="form-opening">
      <div class="field grow"><label>Saldo inicial em dinheiro (fora dos bancos). O saldo dos bancos vem sozinho dos extratos OFX.</label>
        <input name="valor" inputmode="decimal" value="${centsToInput(o.cash_opening_cents)}"></div>
      <div class="field"><label>&nbsp;</label><button type="submit">Salvar saldo inicial</button></div>
    </form>
    <div class="alert alert-info small">Venda B2B, CMV, perdas, brindes e transferências para as lojas entram <strong>sozinhos</strong> na DRE, vindos do estoque.
      Por isso “1.2 Vendas B2B (câmara) – recebimentos” e “9.1 Pagamento de notas de mercadoria” não entram na DRE, só no caixa (DFC): assim nada é contado duas vezes.</div>
    <div class="card" style="padding:0"><div class="table-wrap"><table>
      <thead><tr><th>Conta</th><th>Tipo</th><th>Linha da DRE</th><th>DFC</th><th></th></tr></thead>
      <tbody>${o.accounts.map((a) => `
        <tr ${a.active ? '' : 'style="opacity:.5"'}>
          <td><input value="${esc(a.name)}" data-acc-name="${a.id}"></td>
          <td>${a.kind === 'receita' ? '<span class="tag tag-ok">receita</span>' : '<span class="tag tag-out">despesa</span>'}</td>
          <td><select data-acc-dre="${a.id}">${dreOptions(a.dre_group)}</select></td>
          <td><select data-acc-dfc="${a.id}">${dfcOptions(a.dfc_activity)}</select></td>
          <td class="nowrap"><button class="btn-secondary btn-sm" data-acc-save="${a.id}">Salvar</button>
            <button class="btn-secondary btn-sm" data-acc-toggle="${a.id}" data-active="${a.active}">${a.active ? 'Desativar' : 'Ativar'}</button></td>
        </tr>`).join('')}</tbody>
    </table></div></div>
    <form class="card" id="form-acc">
      <h2>Nova conta</h2>
      <div class="form-grid">
        <div class="field"><label>Nome</label><input name="name" required></div>
        <div class="field"><label>Tipo</label><select name="kind"><option value="despesa">Despesa</option><option value="receita">Receita</option></select></div>
        <div class="field"><label>Linha da DRE</label><select name="dre_group">${dreOptions('despesas_administrativas')}</select></div>
        <div class="field"><label>DFC</label><select name="dfc_activity">${dfcOptions('operacional')}</select></div>
      </div>
      <button type="submit" class="btn-secondary">+ Adicionar conta</button>
    </form>`;
  const reload = async () => { F.opts = await api('/api/admin/financeiro/opcoes'); renderAccounts(); };
  const fo = $('#form-opening');
  fo.addEventListener('submit', (e) => { e.preventDefault(); submitWith(fo, async (d) => { await api('/api/admin/financeiro/saldo-inicial', { method: 'PUT', body: d }); toast('Saldo inicial salvo.', 'ok'); await reload(); }); });
  const fa = $('#form-acc');
  fa.addEventListener('submit', (e) => { e.preventDefault(); submitWith(fa, async (d) => { await api('/api/admin/financeiro/contas', { method: 'POST', body: d }); toast('Conta criada.', 'ok'); await reload(); }); });
  $$('[data-acc-save]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    const id = b.dataset.accSave;
    await api(`/api/admin/financeiro/contas/${id}`, { method: 'PUT', body: { name: $(`[data-acc-name="${id}"]`).value, dre_group: $(`[data-acc-dre="${id}"]`).value, dfc_activity: $(`[data-acc-dfc="${id}"]`).value } });
    toast('Conta salva.', 'ok');
    await reload();
  })));
  $$('[data-acc-toggle]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    await api(`/api/admin/financeiro/contas/${b.dataset.accToggle}`, { method: 'PUT', body: { active: b.dataset.active !== '1' } });
    await reload();
  })));
}

// ======================= BANCOS (OFX) E CONCILIAÇÃO =======================
const BK = { conta: '', status: 'pendente', from: '', to: '', selected: new Set() };
const IGNORE_REASONS = ['Transferência entre contas próprias', 'Aplicação / resgate financeiro', 'Pagamento de fatura do cartão (já lançado no cartão)', 'Outro'];

function toBase64(buf) {
  let bin = '';
  const bytes = new Uint8Array(buf);
  for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(k, k + 0x8000));
  return btoa(bin);
}

async function renderBanks() {
  const [{ accounts }, { transactions }, { rules }] = await Promise.all([
    api('/api/admin/banco/contas'),
    api(`/api/admin/banco/transacoes?${new URLSearchParams({ conta: BK.conta, status: BK.status, from: BK.from, to: BK.to })}`),
    api('/api/admin/banco/regras'),
  ]);
  BK.selected = new Set([...BK.selected].filter((id) => transactions.some((t) => t.id === id && t.status === 'pendente')));
  const finAcc = F.opts.accounts.filter((a) => a.active);
  const accOptions = (kind, sel) => `<option value="">Escolha a conta…</option>${finAcc.filter((a) => a.kind === kind)
    .map((a) => `<option value="${a.id}" ${a.id === sel ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}`;
  const pendingCount = accounts.reduce((s, a) => s + a.pending, 0);
  $('#fin-body').innerHTML = `
    <div class="card">
      <h2>Importar extratos (OFX)</h2>
      <p class="small muted">No internet banking, exporte o extrato em <strong>OFX</strong> (Itaú, Santander, Bradesco, C6 e outros). Pode enviar vários arquivos e meses de uma vez:
        o que já foi importado é ignorado, mesmo que os períodos se sobreponham.</p>
      <div class="row"><input type="file" id="ofx-files" accept=".ofx,.OFX" multiple class="grow"><button id="btn-ofx">Importar</button></div>
      <div id="ofx-result" style="margin-top:10px"></div>
    </div>
    ${accounts.length ? `
    <div class="card" style="padding:0"><div class="table-wrap"><table>
      <thead><tr><th>Conta</th><th>Período importado</th><th class="num">Saldo (pelos extratos)</th><th>Conferência</th><th class="num">Pendentes</th><th></th></tr></thead>
      <tbody>${accounts.map((a) => `
        <tr ${a.active ? '' : 'style="opacity:.5"'}>
          <td><input value="${esc(a.name)}" data-bk-name="${a.id}"><div class="small muted">${esc(a.bank_name || '')} · ${a.kind === 'cartao' ? 'cartão de crédito' : `ag. ${esc(a.branch || '—')} c/c ${esc(a.account_number)}`}</div></td>
          <td class="small nowrap">${a.first ? `${fmtDate(a.first, false)} a ${fmtDate(a.last, false)}` : '—'}<div class="muted">${a.count} movimentos</div></td>
          <td class="num nowrap">${a.balance_cents === null ? '—' : money(a.balance_cents)}</td>
          <td>${!a.checks.length ? '<span class="tag tag-low">sem saldo no OFX</span>' : a.ok ? '<span class="tag tag-ok">bate com o banco</span>' : '<span class="tag tag-out">não bate: falta período?</span>'}</td>
          <td class="num">${a.pending ? `<button class="btn-link" data-bk-filter="${a.id}">${a.pending}</button>` : '0'}</td>
          <td class="nowrap"><button class="btn-secondary btn-sm" data-bk-save="${a.id}">Salvar nome</button>
            <button class="btn-secondary btn-sm" data-bk-toggle="${a.id}" data-active="${a.active}">${a.active ? 'Desativar' : 'Ativar'}</button></td>
        </tr>`).join('')}</tbody>
    </table></div></div>
    <div class="card">
      <h2>Exportar extrato</h2>
      <p class="small muted">Gera o extrato com os lançamentos que o sistema recebeu do banco (pela conexão automática ou pelos OFX) para mandar ao contador.
        O <strong>OFX</strong> é o formato que os sistemas contábeis importam (uma conta por arquivo). Não substitui o extrato oficial do banco.</p>
      <div class="row">
        <div class="field"><label>Conta</label><select id="bx-conta"><option value="">Todas as contas</option>${accounts.filter((a) => a.active).map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Período</label><select id="bx-preset"><option value="last">Mês passado</option><option value="this">Este mês</option><option value="custom">Escolher datas</option></select></div>
        <div class="field"><label>De</label><input type="date" id="bx-from"></div>
        <div class="field"><label>Até</label><input type="date" id="bx-to"></div>
        <div class="field"><label>Formato</label><select id="bx-fmt"><option value="xlsx">Excel (.xlsx)</option><option value="pdf">PDF</option><option value="ofx">OFX (sistema contábil)</option><option value="csv">CSV</option></select></div>
        <div class="field"><label>&nbsp;</label><button id="bx-go">Baixar</button></div>
      </div>
      <div class="small muted" id="bx-msg"></div>
    </div>` : ''}
    <div class="card">
      <div class="section-head"><h2>Conciliação ${pendingCount ? `<span class="tag tag-low">${pendingCount} pendente(s)</span>` : '<span class="tag tag-ok">tudo conciliado</span>'}</h2></div>
      <form class="row" id="bk-filter">
        <div class="field"><label>Conta</label><select id="bk-conta"><option value="">Todas</option>${accounts.map((a) => `<option value="${a.id}" ${String(a.id) === String(BK.conta) ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Situação</label><select id="bk-status">
          ${[['pendente', 'Pendentes'], ['conciliado', 'Conciliados'], ['ignorado', 'Ignorados'], ['', 'Todos']].map(([v, l]) => `<option value="${v}" ${v === BK.status ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>De</label><input type="date" id="bk-from" value="${BK.from}"></div>
        <div class="field"><label>Até</label><input type="date" id="bk-to" value="${BK.to}"></div>
        <div class="field"><label>&nbsp;</label><button type="submit" class="btn-secondary">Filtrar</button></div>
      </form>
      ${BK.status === 'pendente' && transactions.length ? `
      <div class="row bulk-bar">
        <label class="check"><input type="checkbox" id="bk-all"> Selecionar todos</label>
        <span class="small muted" id="bk-count"></span><span class="grow"></span>
        <button class="btn-secondary btn-sm" id="bk-accept">Aceitar sugestões dos selecionados</button>
        <select id="bk-bulk-acc" class="per-select"><option value="">ou lançar todos na conta…</option>
          <optgroup label="Entradas">${finAcc.filter((a) => a.kind === 'receita').map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</optgroup>
          <optgroup label="Saídas">${finAcc.filter((a) => a.kind === 'despesa').map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</optgroup></select>
        <button class="btn-sm" id="bk-bulk">Lançar</button>
      </div>` : ''}
      <div class="table-wrap"><table>
        <thead><tr>${BK.status === 'pendente' ? '<th></th>' : ''}<th>Data</th><th>Descrição no extrato</th><th class="num">Valor</th><th>Conciliação</th></tr></thead>
        <tbody>${transactions.map((t) => {
          const kind = t.amount_cents > 0 ? 'receita' : 'despesa';
          const s = t.suggestion;
          let action;
          if (t.status === 'conciliado') {
            action = `<span class="tag tag-entregue">${t.link_type === 'baixado' ? 'baixa em' : 'lançado em'}</span> ${esc(t.entry_account_name || '')} <button class="btn-link small" data-bk-undo="${t.id}">desfazer</button>`;
          } else if (t.status === 'ignorado') {
            action = `<span class="tag tag-cancelado">ignorado</span> <span class="small muted">${esc(t.note || '')}</span> <button class="btn-link small" data-bk-undo="${t.id}">desfazer</button>`;
          } else if (s && s.type === 'baixar') {
            action = `<div class="small">Paga o lançamento em aberto <strong>${esc(s.entry.description)}</strong> (${esc(s.entry.account_name)}, venc. ${fmtDate(s.entry.due_date || s.entry.competence_date, false)})</div>
              <div class="row"><button class="btn-ok btn-sm" data-bk-pay="${t.id}" data-entry="${s.entry.id}">Dar baixa</button>
              <button class="btn-link small" data-bk-other="${t.id}">lançar em outra conta</button> <button class="btn-link small" data-bk-ignore="${t.id}">ignorar</button></div>`;
          } else {
            action = `<div class="row conc-row"><select data-bk-acc="${t.id}" class="per-select">${accOptions(kind, s ? s.account_id : null)}</select>
              <button class="btn-sm" data-bk-create="${t.id}">Lançar</button>
              <label class="check small"><input type="checkbox" data-bk-remember="${t.id}" ${s ? '' : 'checked'}> lembrar</label>
              <button class="btn-link small" data-bk-ignore="${t.id}">ignorar</button></div>
              ${s ? `<div class="small muted">sugestão pelo ${esc(s.source)}</div>` : ''}`;
          }
          return `<tr data-row="${t.id}">
            ${BK.status === 'pendente' ? `<td><input type="checkbox" data-bk-sel="${t.id}" ${BK.selected.has(t.id) ? 'checked' : ''}></td>` : ''}
            <td class="nowrap">${fmtDate(t.posted_date, false)}<div class="small muted">${esc(t.bank_account_name)}</div></td>
            <td>${esc(t.description)}</td>
            <td class="num nowrap ${t.amount_cents > 0 ? 'qty-pos' : 'qty-neg'}">${money(t.amount_cents)}</td>
            <td>${action}</td></tr>`;
        }).join('') || `<tr><td colspan="5" class="empty">${BK.status === 'pendente' ? 'Nada pendente. Importe extratos acima.' : 'Nada encontrado.'}</td></tr>`}</tbody>
      </table></div>
    </div>
    ${rules.length ? `<div class="card"><h2>Regras aprendidas</h2><p class="small muted">Quando a descrição do extrato contém o texto, o sistema sugere a conta.</p>
      <div class="table-wrap"><table><tbody>${rules.map((r) => `<tr><td class="mono small">${esc(r.pattern)}</td><td>${esc(r.account_name)}</td>
        <td><button class="btn-danger btn-sm" data-rule-del="${r.id}">Apagar</button></td></tr>`).join('')}</tbody></table></div></div>` : ''}`;

  const reload = () => guard(renderBanks);
  const count = () => { const el = $('#bk-count'); if (el) el.textContent = BK.selected.size ? `${BK.selected.size} selecionado(s)` : ''; };
  count();
  if ($('#bx-go')) {
    const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const setPreset = () => {
      const now = new Date();
      const p = $('#bx-preset').value;
      if (p === 'custom') return;
      const start = p === 'last' ? new Date(now.getFullYear(), now.getMonth() - 1, 1) : new Date(now.getFullYear(), now.getMonth(), 1);
      const end = p === 'last' ? new Date(now.getFullYear(), now.getMonth(), 0) : now;
      $('#bx-from').value = ymd(start);
      $('#bx-to').value = ymd(end);
    };
    setPreset();
    $('#bx-preset').addEventListener('change', setPreset);
    ['#bx-from', '#bx-to'].forEach((id) => $(id).addEventListener('input', () => { $('#bx-preset').value = 'custom'; }));
    $('#bx-go').addEventListener('click', () => {
      const fmt = $('#bx-fmt').value;
      const conta = $('#bx-conta').value;
      if (fmt === 'ofx' && !conta) { $('#bx-msg').textContent = 'O OFX é gerado por conta: escolha uma conta (ou use Excel/PDF/CSV para todas).'; return; }
      if (!$('#bx-from').value || !$('#bx-to').value || $('#bx-from').value > $('#bx-to').value) { $('#bx-msg').textContent = 'Confira as datas.'; return; }
      $('#bx-msg').textContent = '';
      window.location.href = `/api/admin/banco/exportar?${new URLSearchParams({ conta, from: $('#bx-from').value, to: $('#bx-to').value, formato: fmt })}`;
    });
  }
  $('#btn-ofx').addEventListener('click', () => guard(async () => {
    const files = [...$('#ofx-files').files];
    if (!files.length) return toast('Escolha os arquivos OFX.', 'error');
    const payload = await Promise.all(files.map(async (f) => ({ name: f.name, data: toBase64(await f.arrayBuffer()) })));
    const { results } = await api('/api/admin/banco/importar', { method: 'POST', body: { files: payload } });
    const ok = results.filter((r) => !r.error);
    toast(`${ok.reduce((s, r) => s + r.new, 0)} movimento(s) novos importados.`, 'ok');
    await renderBanks();
    $('#ofx-result').innerHTML = `<div class="table-wrap"><table class="small"><tbody>${results.map((r) => `<tr class="${r.error ? 'row-danger' : ''}">
      <td>${esc(r.file)}</td><td>${r.error ? esc(r.error) : `${esc(r.account)} · ${r.period_start ? `${fmtDate(r.period_start, false)} a ${fmtDate(r.period_end, false)}` : ''}`}</td>
      <td class="num">${r.error ? '' : `${r.new} novos · ${r.duplicate} já importados`}</td></tr>`).join('')}</tbody></table></div>`;
  }));
  const bf = $('#bk-filter');
  bf.addEventListener('submit', (e) => {
    e.preventDefault();
    Object.assign(BK, { conta: $('#bk-conta').value, status: $('#bk-status').value, from: $('#bk-from').value, to: $('#bk-to').value });
    reload();
  });
  $$('[data-bk-filter]').forEach((b) => b.addEventListener('click', () => { Object.assign(BK, { conta: b.dataset.bkFilter, status: 'pendente' }); reload(); }));
  $$('[data-bk-save]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    await api(`/api/admin/banco/contas/${b.dataset.bkSave}`, { method: 'PUT', body: { name: $(`[data-bk-name="${b.dataset.bkSave}"]`).value } });
    toast('Nome salvo.', 'ok');
  })));
  $$('[data-bk-toggle]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    await api(`/api/admin/banco/contas/${b.dataset.bkToggle}`, { method: 'PUT', body: { active: b.dataset.active !== '1' } });
    reload();
  })));
  const conc = (id, body) => guard(async () => {
    await api(`/api/admin/banco/transacoes/${id}/conciliar`, { method: 'POST', body });
    BK.selected.delete(Number(id));
    const row = $(`[data-row="${id}"]`);
    if (row) row.remove();
    toast('Conciliado.', 'ok');
  });
  $$('[data-bk-create]').forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.bkCreate;
    const accountId = $(`[data-bk-acc="${id}"]`).value;
    if (!accountId) return toast('Escolha a conta.', 'error');
    conc(id, { action: 'criar', account_id: accountId, remember: $(`[data-bk-remember="${id}"]`).checked });
  }));
  $$('[data-bk-pay]').forEach((b) => b.addEventListener('click', () => conc(b.dataset.bkPay, { action: 'baixar', entry_id: b.dataset.entry })));
  $$('[data-bk-other]').forEach((b) => b.addEventListener('click', () => {
    const t = transactions.find((x) => x.id === Number(b.dataset.bkOther));
    t.suggestion = null;
    const cell = b.closest('td');
    cell.innerHTML = `<div class="row"><select data-bk-acc="${t.id}" class="per-select">${accOptions(t.amount_cents > 0 ? 'receita' : 'despesa', null)}</select>
      <button class="btn-sm" data-bk-create2="${t.id}">Lançar</button></div>`;
    $(`[data-bk-create2="${t.id}"]`).addEventListener('click', () => {
      const accountId = $(`[data-bk-acc="${t.id}"]`).value;
      if (!accountId) return toast('Escolha a conta.', 'error');
      conc(t.id, { action: 'criar', account_id: accountId });
    });
  }));
  $$('[data-bk-ignore]').forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.bkIgnore;
    const m = openModal(`
      <div class="modal-head"><h2>Ignorar movimento</h2><button class="modal-close" data-close>×</button></div>
      <p class="small">Use para o que <strong>não é receita nem despesa</strong>: dinheiro que só mudou de lugar. Não entra na DRE nem no caixa.</p>
      <div class="field"><label for="ign-reason">Motivo</label><select id="ign-reason">${IGNORE_REASONS.map((r) => `<option>${esc(r)}</option>`).join('')}</select></div>
      <div class="row"><button id="ign-ok">Ignorar</button><button class="btn-secondary" data-close>Cancelar</button></div>`);
    $('#ign-ok', m).addEventListener('click', () => { closeModal(); conc(id, { action: 'ignorar', note: $('#ign-reason', m).value }); });
  }));
  $$('[data-bk-undo]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    await api(`/api/admin/banco/transacoes/${b.dataset.bkUndo}/desfazer`, { method: 'POST', body: {} });
    toast('Desfeito: voltou para pendente.', 'ok');
    reload();
  })));
  $$('[data-bk-sel]').forEach((c) => c.addEventListener('change', () => {
    const id = Number(c.dataset.bkSel);
    if (c.checked) BK.selected.add(id); else BK.selected.delete(id);
    count();
  }));
  const all = $('#bk-all');
  if (all) all.addEventListener('change', () => {
    $$('[data-bk-sel]').forEach((c) => { c.checked = all.checked; const id = Number(c.dataset.bkSel); if (all.checked) BK.selected.add(id); else BK.selected.delete(id); });
    count();
  });
  const bulk = async (accountId) => {
    if (!BK.selected.size) return toast('Selecione os movimentos.', 'error');
    const r = await api('/api/admin/banco/conciliar-lote', { method: 'POST', body: { ids: [...BK.selected], account_id: accountId || null } });
    toast(`${r.done} conciliado(s)${r.skipped.length ? ` · ${r.skipped.length} sem sugestão ou de tipo diferente (ficaram pendentes)` : ''}.`, 'ok');
    BK.selected.clear();
    reload();
  };
  const acc = $('#bk-accept');
  if (acc) acc.addEventListener('click', () => guard(() => bulk(null)));
  const bb = $('#bk-bulk');
  if (bb) bb.addEventListener('click', () => guard(() => { if (!$('#bk-bulk-acc').value) return toast('Escolha a conta.', 'error'); return bulk($('#bk-bulk-acc').value); }));
  $$('[data-rule-del]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    await api(`/api/admin/banco/regras/${b.dataset.ruleDel}`, { method: 'DELETE' });
    reload();
  })));
}

// ======================= INICIALIZAÇÃO =======================
async function boot() {
  applyBranding();
  try {
    A.admin = (await api('/api/admin/me')).admin;
  } catch {
    return renderLogin();
  }
  $('#nav').classList.remove('hidden');
  // cada perfil vê só o seu menu
  const role = A.admin.role === 'master' ? 'master' : 'loja';
  $$('#nav [data-roles]').forEach((b) => b.classList.toggle('hidden', !b.dataset.roles.split(',').includes(role)));
  const initial = location.hash.slice(1);
  const allowed = role === 'master' ? !!VIEW_GROUP[initial] : STORE_VIEWS.includes(initial);
  setView(initial && allowed ? initial : (role === 'master' ? 'visao-geral' : 'loja-estoque'));
}

$$('#nav [data-view]').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
// área: abre a primeira tela dela (ou continua na atual, se já estiver nela)
$$('#nav [data-group]').forEach((b) => b.addEventListener('click', () => {
  const g = GROUPS[b.dataset.group];
  setView(VIEW_GROUP[A.view] === b.dataset.group ? A.view : g.items[0][0]);
}));
$('#btn-logout').addEventListener('click', async () => {
  await api('/api/admin/logout', { method: 'POST' }).catch(() => {});
  A.admin = null;
  renderLogin();
});

// atualiza o contador de pedidos novos a cada minuto
setInterval(() => { if (isMaster()) refreshBadges(); }, 60000);
$('#btn-my-pass').addEventListener('click', openMyPassword);

function openMyPassword() {
  const m = openModal(`
    <div class="modal-head"><h2>Minha senha</h2><button class="modal-close" data-close>×</button></div>
    <form id="form-my-pass">
      <div class="field"><label>Senha atual</label><input name="atual" type="password" required autocomplete="current-password"></div>
      <div class="field"><label>Nova senha (mín. 8)</label><input name="nova" type="password" minlength="8" required autocomplete="new-password"></div>
      <div class="row"><button type="submit">Alterar senha</button><button type="button" class="btn-secondary" data-close>Cancelar</button></div>
    </form>`);
  const form = $('#form-my-pass', m);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitWith(form, async (data) => {
      await api('/api/admin/senha', { method: 'POST', body: data });
      toast('Senha alterada.', 'ok');
      closeModal();
    });
  });
}

boot();

// Custo dos produtos no CPlug (só leitura) e CMV estimado pelas vendas de cada loja.
async function renderCostsCard(dias = 30) {
  const box = $('#custos-card');
  if (!box) return;
  const st = await api(`/api/admin/integracoes/cplug/custos?dias=${dias}`);
  const r = st.report;
  const pct = (v) => (v === null || v === undefined ? '—' : `${String(v).replace('.', ',')}%`);
  box.innerHTML = `
    <h2 style="margin-top:0">Custo dos produtos e CMV (CPlug)</h2>
    <p class="small muted">Lê, <strong>só para consulta</strong>, o preço de custo e o preço de venda na ficha de cada produto do CPlug e calcula o
      <strong>CMV</strong> (quanto da venda vai para a mercadoria) com as vendas reais de cada loja. Não lança nada no financeiro.</p>
    <div class="row">
      <div class="field"><label>Período das vendas</label><select id="cc-dias">${[30, 60, 90].map((d) => `<option value="${d}" ${d === dias ? 'selected' : ''}>últimos ${d} dias</option>`).join('')}</select></div>
      <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="cc-run" ${st.running ? 'disabled' : ''}>${st.running ? 'Lendo os produtos… (uns 5 minutos)' : 'Ler o custo dos produtos no CPlug'}</button></div>
    </div>
    ${!r ? '<p class="small muted">Ainda não foi lido.</p>' : r.error ? `<div class="alert alert-warn small">${esc(r.error)}</div>` : `
      <p class="small">Leitura de ${fmtDate(String(r.fetched_at).replace('T', ' ').slice(0, 19), true)}: ${r.produtos.length} produtos;
        <strong>${r.com_custo}</strong> com custo, ${r.sem_custo} sem custo.
        Campo de custo: <code>${esc(r.campo_custo || 'não achado')}</code> · campo de venda: <code>${esc(r.campo_venda || 'não achado')}</code>.</p>
      ${r.lojas.length ? `<table class="small"><thead><tr><th>Loja</th><th>Vendas</th><th>Vendas com custo</th><th>Custo da mercadoria</th><th>CMV</th></tr></thead><tbody>
        ${r.lojas.map((l) => `<tr><td>${esc(l.loja)}</td><td>${money(l.vendas_cents)}</td><td>${money(l.vendas_com_custo_cents)} (${pct(l.cobertura_pct)})</td><td>${money(l.custo_cents)}</td><td><strong>${pct(l.cmv_pct)}</strong></td></tr>`).join('')}
      </tbody></table><p class="small muted">Vendas de ${fmtDate(r.periodo.from)} a ${fmtDate(r.periodo.until)}. O CMV considera só os produtos que têm custo no CPlug.</p>` : '<p class="small muted">Sem vendas do CPlug no período.</p>'}
      ${r.vendidos_sem_custo.length ? `<details class="small"><summary>Mais vendidos sem custo no CPlug (${r.vendidos_sem_custo.length})</summary><table class="small"><tbody>
        ${r.vendidos_sem_custo.map((x) => `<tr><td>${esc(x.nome)}</td><td>${money(x.vendas_cents)}</td></tr>`).join('')}</tbody></table></details>` : ''}
      <details class="small"><summary>Produto a produto (${r.produtos.length})</summary><table class="small"><thead><tr><th>Código</th><th>Produto</th><th>Custo</th><th>Venda</th><th>CMV</th></tr></thead><tbody>
        ${r.produtos.map((p) => `<tr><td>${esc(p.codigo || '')}</td><td>${esc(p.nome)}</td><td>${p.custo_cents ? money(p.custo_cents) : '—'}</td><td>${p.venda_cents ? money(p.venda_cents) : '—'}</td><td>${pct(p.cmv_pct)}</td></tr>`).join('')}
      </tbody></table></details>
      ${r.erros.length ? `<p class="small text-danger">Erros: ${esc(r.erros.slice(0, 5).join('; '))}</p>` : ''}`}`;
  $('#cc-dias').addEventListener('change', () => renderCostsCard(Number($('#cc-dias').value)));
  $('#cc-run').addEventListener('click', () => guard(async () => {
    await api('/api/admin/integracoes/cplug/custos', { method: 'POST', body: {} });
    const poll = async () => { const x = await api('/api/admin/integracoes/cplug/custos'); if (x.running) setTimeout(() => poll().catch(() => {}), 8000); else renderCostsCard(dias); };
    renderCostsCard(dias); setTimeout(() => poll().catch(() => {}), 8000);
  }));
}

// Correção fiscal dos produtos no CPlug (ICMS-ST): simular (só lê) e aplicar UM produto por vez, com confirmação.
let FISCAL_RES = null;
async function renderFiscalCard() {
  const box = $('#fiscal-card');
  if (!box) return;
  const st = await api('/api/admin/integracoes/cplug/fiscal/produtos');
  const a = st.alvo; const p = st.plan;
  const rows = p && p.produtos ? p.produtos.filter((x) => x.mudancas.some((m) => m.muda) || x.erros.length) : [];
  box.innerHTML = `
    <h2 style="margin-top:0">Correção fiscal dos produtos (ICMS-ST)</h2>
    <p class="small muted">Troca, na ficha de cada sorvete no CPlug, só o <strong>grupo de ICMS</strong>, o <strong>grupo de PIS/COFINS</strong> e o <strong>CFOP</strong>.
      Primeiro <strong>simule</strong> (só lê, não muda nada). Depois aplique em <strong>um produto</strong>: o sistema salva, lê a ficha de novo e confere que nada
      além desses campos mudou. Toda alteração pode ser desfeita.</p>
    <div class="row">
      <div class="field grow"><label>Grupo de ICMS</label><input id="fx-icms" value="${esc(a.icms)}"></div>
      <div class="field grow"><label>Grupo de PIS/COFINS</label><input id="fx-pis" value="${esc(a.pis)}"></div>
      <div class="field"><label>CFOP</label><input id="fx-cfop" value="${esc(a.cfop)}" style="max-width:90px"></div>
    </div>
    <div class="row">
      <div class="field"><label><input type="checkbox" id="fx-aba1" ${a.abas.includes(1) ? 'checked' : ''}> Loja 1 - Centro</label></div>
      <div class="field"><label><input type="checkbox" id="fx-aba2" ${a.abas.includes(2) ? 'checked' : ''}> Loja 2 - Buritis</label></div>
      <div class="field"><label><input type="checkbox" id="fx-ok" ${a.confirmado_pelo_contador ? 'checked' : ''}> O contador confirmou estes valores</label></div>
      <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="fx-save">Guardar</button></div>
    </div>
    ${a.abas.includes(2) ? '<div class="alert alert-warn small">Loja 2: no CPlug ela está como <strong>Regime Normal</strong>. Os grupos do Simples só valem lá depois que o regime for trocado.</div>' : ''}
    <div class="row">
      <div class="field"><label>&nbsp;</label><button class="btn-secondary" id="fx-sim" ${st.running ? 'disabled' : ''}>${st.running ? 'Simulando… (uns 5 minutos)' : 'Simular (não altera nada)'}</button></div>
    </div>
    ${p ? (p.error ? `<div class="alert alert-warn small">${esc(p.error)}</div>` : `<p class="small"><strong>Simulação de ${fmtDate(String(p.fetched_at).replace('T', ' ').slice(0, 19), true)}:</strong>
      ${p.produtos.length} sorvete(s) lidos (NCM ${esc(p.ncm)}); <strong>${p.a_mudar}</strong> a corrigir; ${p.ja_certos} já certos.${p.erros.length ? ` Erros: ${esc(p.erros.join('; '))}` : ''}</p>
      <details class="small"><summary>Ver produto a produto (${rows.length})</summary><table class="small"><thead><tr><th>Id</th><th>Produto</th><th>Loja</th><th>Campo</th><th>Hoje</th><th>Vai ficar</th></tr></thead><tbody>
      ${rows.map((x) => (x.erros.length ? `<tr><td>${esc(x.id)}</td><td>${esc(x.nome)}</td><td colspan="4" class="text-danger">${esc(x.erros.join('; '))}</td></tr>`
        : x.mudancas.filter((m) => m.muda).map((m, i) => `<tr><td>${i ? '' : esc(x.id)}</td><td>${i ? '' : esc(x.nome)}</td><td>Loja ${m.aba}</td><td>${esc(m.tipo.toUpperCase())}</td><td>${esc(m.de_txt)}</td><td>${esc(m.para_txt)}</td></tr>`).join(''))).join('')}
      </tbody></table></details>`) : ''}
    <h3 style="margin-bottom:4px">Aplicar em um produto</h3>
    <div class="row">
      <div class="field"><label>Id do produto</label><input id="fx-id" style="max-width:110px" placeholder="ex.: 42"></div>
      <div class="field"><label>&nbsp;</label><button id="fx-apply" ${a.confirmado_pelo_contador ? '' : 'disabled'}>Aplicar neste produto</button></div>
    </div>
    ${a.confirmado_pelo_contador ? '' : '<p class="small muted">O botão libera quando a caixa "O contador confirmou estes valores" estiver marcada e guardada.</p>'}
    <div id="fx-res">${FISCAL_RES ? fiscalApplyResult(FISCAL_RES) : ''}</div>
    ${st.aplicados.length ? `<details class="small" open><summary>Alterações feitas (${st.aplicados.length})</summary><table class="small"><thead><tr><th>#</th><th>Quando</th><th>Quem</th><th>Produto</th><th>O quê</th><th>Conferido</th><th></th></tr></thead><tbody>
      ${st.aplicados.slice().reverse().map((b) => `<tr><td>${b.n}</td><td>${fmtDate(String(b.quando).replace('T', ' ').slice(0, 19), true)}</td><td>${esc(b.por || '')}</td><td>${esc(b.id)} ${esc(b.nome || '')}</td>
        <td>${b.tipo === 'desfazer' ? `desfez a nº ${b.de_n}` : b.mudancas.map((m) => `Loja ${m.aba}: ${esc(m.de)} → ${esc(m.para)}`).join('<br>')}</td><td>${b.conferido ? '✅' : '⚠️'}</td>
        <td>${b.tipo === 'aplicar' ? `<button class="btn-secondary btn-xs" data-undo="${b.n}">Desfazer</button>` : ''}</td></tr>`).join('')}</tbody></table></details>` : ''}`;
  const alvo = () => ({ icms: $('#fx-icms').value, pis: $('#fx-pis').value, cfop: $('#fx-cfop').value,
    abas: [$('#fx-aba1').checked ? 1 : null, $('#fx-aba2').checked ? 2 : null].filter(Boolean), confirmado_pelo_contador: $('#fx-ok').checked });
  $('#fx-save').addEventListener('click', () => guard(async () => { await api('/api/admin/integracoes/cplug/fiscal/produtos/alvo', { method: 'PUT', body: alvo() }); toast('Guardado.'); renderFiscalCard(); }));
  $('#fx-sim').addEventListener('click', () => guard(async () => {
    await api('/api/admin/integracoes/cplug/fiscal/produtos/simular', { method: 'POST', body: {} });
    const poll = async () => { const x = await api('/api/admin/integracoes/cplug/fiscal/produtos'); if (x.running) setTimeout(() => poll().catch(() => {}), 8000); else renderFiscalCard(); };
    renderFiscalCard(); setTimeout(() => poll().catch(() => {}), 8000);
  }));
  const ask = (msg) => { const t = prompt(`${msg}\n\nPara confirmar, digite: ALTERAR NO CPLUG`); return t && t.trim().toUpperCase() === 'ALTERAR NO CPLUG' ? t : null; };
  $('#fx-apply').addEventListener('click', () => guard(async () => {
    const id = $('#fx-id').value.trim();
    if (!/^\d+$/.test(id)) return toast('Informe o id do produto (número).', 'error');
    const c = ask(`Alterar no CPlug o produto ${id}: grupo de ICMS, PIS/COFINS e CFOP (${alvo().abas.map((n) => `Loja ${n}`).join(' e ')}).`);
    if (!c) return;
    const btn = $('#fx-apply'); btn.disabled = true; btn.textContent = 'Alterando e conferindo…';
    try { FISCAL_RES = await api('/api/admin/integracoes/cplug/fiscal/produtos/aplicar', { method: 'POST', body: { id, confirmar: c } }); } finally { btn.disabled = false; btn.textContent = 'Aplicar neste produto'; }
    renderFiscalCard();
  }));
  box.querySelectorAll('[data-undo]').forEach((b) => b.addEventListener('click', () => guard(async () => {
    const c = ask(`Desfazer a alteração nº ${b.dataset.undo} (volta a ficha como estava antes).`);
    if (!c) return;
    FISCAL_RES = await api('/api/admin/integracoes/cplug/fiscal/produtos/desfazer', { method: 'POST', body: { n: Number(b.dataset.undo), confirmar: c } });
    renderFiscalCard();
  })));
}
function fiscalApplyResult(r) {
  if (r.nada_a_fazer) return `<div class="alert small">Produto ${esc(r.id)} ${esc(r.nome)} já está com esses valores. Nada foi enviado.</div>`;
  const ok = r.conferido;
  return `<div class="alert ${ok ? '' : 'alert-warn'} small"><strong>${esc(r.id)} ${esc(r.nome)}:</strong>
    ${ok ? 'alterado e conferido — só os campos fiscais mudaram.' : (r.mudou_certo ? 'os campos fiscais mudaram, mas outros campos também ficaram diferentes — confira no CPlug e, se preciso, desfaça.' : 'o CPlug NÃO gravou o que foi pedido — confira no CPlug.')}
    ${r.mensagens && r.mensagens.length ? `<br>Mensagens do CPlug: ${esc(r.mensagens.join(' · '))}` : ''}
    ${r.diferencas_inesperadas && r.diferencas_inesperadas.length ? `<br>Outros campos diferentes: ${r.diferencas_inesperadas.map((d) => `${esc(d.campo)}: "${esc(d.antes)}" → "${esc(d.depois)}"`).join('; ')}` : ''}
    ${r.depois ? `<br>Agora: ${Object.entries(r.depois.abas || {}).map(([n, x]) => `Loja ${n}: ${esc(x.icms)} · CFOP ${esc(String(x.cfop || '').slice(0, 4))}`).join(' | ')}` : ''}</div>`;
}
