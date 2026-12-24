'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db');
const { createApp } = require('../src/app');

// Cliente HTTP mínimo que guarda cookies (um "navegador" por instância).
function client(base) {
  const jar = {};
  const call = async function call(method, path, body) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const [k, v] = pair.split('=');
      jar[k] = v;
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  call.cookie = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  return call;
}

test('fluxo completo: cadastro, aprovação, pedido, separação e entrega', async (t) => {
  const db = openDatabase(':memory:');
  const server = createApp(db).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const adm = client(base);
  const cli = client(base);

  // primeiro acesso cria o administrador
  assert.equal((await adm('GET', '/api/admin/setup')).data.needs_setup, true);
  assert.equal((await adm('POST', '/api/admin/setup', { name: 'Dono', email: 'dono@loja.com', senha: 'senha-forte-1' })).status, 201);
  assert.equal((await cli('POST', '/api/admin/setup', { name: 'X', email: 'x@x.com', senha: 'outrasenha1' })).status, 403);

  // produto + entrada de mercadoria por código de barras
  const prod = await adm('POST', '/api/admin/produtos', {
    name: 'Picolé Uva', category: 'Picolés', barcode: '7891111111111', box_barcode: '17891111111118',
    units_per_box: 20, unit_price: '5,00', box_price: '90,00',
  });
  assert.equal(prod.status, 201);
  const pid = prod.data.product.id;
  const dup = await adm('POST', '/api/admin/produtos', { name: 'Outro', barcode: '17891111111118' });
  assert.equal(dup.status, 409, 'código da caixa não pode ser reutilizado como código de outra unidade');

  const lookup = await adm('GET', '/api/admin/produtos/buscar?codigo=17891111111118');
  assert.equal(lookup.data.matched, 'caixa');
  const semCusto = await adm('POST', '/api/admin/estoque/entrada', { lines: [{ product_id: pid, units: 60, cost: '' }], document: 'NF 123' });
  assert.equal(semCusto.status, 400, 'entrada exige custo');
  await adm('POST', '/api/admin/estoque/entrada', { lines: [{ product_id: pid, units: 60, cost: '60,00', cost_per: 'caixa' }], document: 'NF 123' });

  // cliente se cadastra e fica pendente
  const cad = await cli('POST', '/api/cliente/cadastro', {
    cnpj: '11.222.333/0001-81', razao_social: 'Bar do Zé LTDA', telefone: '11999990000', senha: 'abcdef',
  });
  assert.equal(cad.status, 201);
  assert.equal(cad.data.customer.status, 'pendente');
  assert.equal(cad.data.customer.password_hash, undefined);
  assert.equal((await cli('GET', '/api/catalogo')).status, 403);
  assert.equal((await cli('GET', '/api/admin/produtos')).status, 401, 'cliente não acessa o painel');

  // loja aprova
  const { customers } = (await adm('GET', '/api/admin/clientes')).data;
  await adm('PUT', `/api/admin/clientes/${customers[0].id}`, { status: 'ativo' });

  const cat = await cli('GET', '/api/catalogo');
  assert.equal(cat.status, 200);
  assert.equal(cat.data.products[0].in_stock, true);
  assert.equal(cat.data.products[0].stock_units, undefined, 'não expõe campos internos');
  assert.equal(cat.data.products[0].available_units, undefined, 'cliente não vê a quantidade em estoque');
  assert.doesNotMatch(JSON.stringify(cat.data), /"(stock_units|available_units|reserved_units|stock_value_cents)"/);

  const ped = await cli('POST', '/api/pedidos', {
    items: [{ product_id: pid, unit_type: 'caixa', quantity: 2 }, { product_id: pid, unit_type: 'unidade', quantity: 3 }],
    notes: 'Entregar cedo',
  });
  assert.equal(ped.status, 201);
  assert.equal(ped.data.order.total_cents, 2 * 9000 + 3 * 500);
  const oid = ped.data.order.id;

  // restam 17 un: uma caixa (20) é recusada, sem revelar quanto temos
  const check = await cli('POST', '/api/pedidos/verificar', { items: [{ product_id: pid, unit_type: 'caixa', quantity: 1 }] });
  assert.deepEqual(check.data, { unavailable: [pid] });
  const ok = await cli('POST', '/api/pedidos/verificar', { items: [{ product_id: pid, unit_type: 'unidade', quantity: 17 }] });
  assert.deepEqual(ok.data, { unavailable: [] });
  const tooMuch = await cli('POST', '/api/pedidos', { items: [{ product_id: pid, unit_type: 'caixa', quantity: 1 }] });
  assert.equal(tooMuch.status, 409);
  assert.match(tooMuch.data.error, /Não temos a quantidade pedida de "Picolé Uva"/);
  assert.doesNotMatch(tooMuch.data.error, /\d/, 'a mensagem não informa quantidades');
  assert.deepEqual(tooMuch.data.unavailable, [pid]);

  // loja confirma, separa (baixa) e entrega
  await adm('POST', `/api/admin/pedidos/${oid}/status`, { status: 'confirmado' });
  assert.equal((await cli('POST', `/api/pedidos/${oid}/cancelar`)).status, 400, 'cliente não cancela pedido já aceito');
  const sep = await adm('POST', `/api/admin/pedidos/${oid}/status`, { status: 'separado' });
  assert.equal(sep.status, 200);
  assert.equal(sep.data.order.items[0].stock_units, 17);
  await adm('POST', `/api/admin/pedidos/${oid}/status`, { status: 'entregue' });

  const movs = (await adm('GET', `/api/admin/estoque/movimentos?product_id=${pid}`)).data.movements;
  assert.deepEqual(movs.map((m) => m.type).sort(), ['entrada', 'saida_pedido', 'saida_pedido']);
  assert.equal(movs.find((m) => m.type === 'entrada').value_cents, 18000, '60 un × R$ 60,00 a caixa de 20');

  const meus = (await cli('GET', '/api/pedidos')).data.orders;
  assert.equal(meus[0].status, 'entregue');
  assert.equal(meus[0].admin_notes, undefined);

  const csv = await adm('GET', '/api/admin/produtos.csv');
  assert.equal((await adm('GET', '/api/health')).data.ok, true);
  const dash = await adm('GET', '/api/admin/dashboard');
  assert.equal(dash.data.storage_ok, true);
  assert.match(csv.data, /Picolé Uva/);

  // bloqueio derruba a sessão do cliente
  await adm('PUT', `/api/admin/clientes/${customers[0].id}`, { status: 'bloqueado' });
  assert.equal((await cli('GET', '/api/catalogo')).status, 401);
});

test('importação de produtos por CSV', async (t) => {
  const db = openDatabase(':memory:');
  const server = createApp(db).listen(0);
  t.after(() => server.close());
  const adm = client(`http://127.0.0.1:${server.address().port}`);
  await adm('POST', '/api/admin/setup', { name: 'Dono', email: 'd@l.com', senha: 'senha-forte-1' });
  const csv = 'codigo_barras;codigo_caixa;nome;categoria;unidades_caixa;preco_unidade;preco_caixa\n'
    + '7890000000001;17890000000008;Pote Flocos;Potes;6;32,00;179,00\n'
    + '7890000000002;;Cone;Cones;12;8,00;\n'
    + ';;;;;;\n'
    + '7890000000003;;;Cones;12;8,00;\n';
  const r = await adm('POST', '/api/admin/produtos/importar', { csv });
  assert.equal(r.data.created, 2);
  assert.equal(r.data.errors.length, 1);
  const again = await adm('POST', '/api/admin/produtos/importar', { csv: 'codigo_barras;preco_unidade\n7890000000002;9,00\n' });
  assert.equal(again.data.updated, 1);
  const cone = db.prepare("SELECT * FROM products WHERE barcode = '7890000000002'").get();
  assert.equal(cone.unit_price_cents, 900);
  assert.equal(cone.name, 'Cone');
  assert.equal(cone.box_price_cents, 10800, 'preço da caixa calculado acompanha o preço da unidade');

  // planilha do Excel (.xlsx): baixa o modelo (já com os produtos), altera e reimporta
  const ExcelJS = require('exceljs');
  const semLogin = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/produtos/modelo.xlsx`);
  assert.equal(semLogin.status, 401, 'modelo exige login');
  assert.equal((await adm('GET', '/api/admin/produtos/modelo.xlsx')).status, 200);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Produtos');
  ws.addRow(['codigo_barras', 'nome', 'categoria', 'unidades_caixa', 'preco_unidade', 'preco_caixa']);
  ws.addRow([7890000000009, 'Açaí 2L', 'Açaí', 4, 45.9, '']);
  ws.addRow(['7890000000002', 'Cone', 'Cones', 12, '9,50', '']);
  ws.addRow(['7890000000000', 'Picolé Exemplo (apague esta linha)', 'Picolés', 24, 4.5, 98]);
  const xlsx = Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
  const rx = await adm('POST', '/api/admin/produtos/importar', { xlsx });
  assert.deepEqual([rx.data.created, rx.data.updated, rx.data.errors.length], [1, 1, 0]);
  const acai = db.prepare("SELECT * FROM products WHERE barcode = '7890000000009'").get();
  assert.equal(acai.unit_price_cents, 4590);
  assert.equal(acai.box_price_cents, 4590 * 4);
  assert.equal((await adm('POST', '/api/admin/produtos/importar', { xlsx: 'bm90IGEgemlw' })).status, 400);

  const backup = await adm('GET', '/api/admin/backup');
  assert.equal(backup.status, 200);
  assert.match(backup.data, /^SQLite format 3/);
});

test('painel v2: destinos, estorno, custo inicial, imagens, catálogo e relatórios', async (t) => {
  const db = openDatabase(':memory:');
  const server = createApp(db).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const adm = client(base);
  await adm('POST', '/api/admin/setup', { name: 'Dono', email: 'd@l.com', senha: 'senha-forte-1' });

  // catálogo Oggi 2026 com fotos
  const cat = await adm('POST', '/api/admin/produtos/catalogo-oggi', {});
  assert.deepEqual([cat.data.created, cat.data.images], [90, 90]);
  const products = (await adm('GET', '/api/admin/produtos')).data.products;
  const sensa = products.find((p) => p.name === 'Picolé Sensa Brigadeiro');
  assert.deepEqual([sensa.units_per_box, sensa.unit_price_cents, sensa.box_price_cents, sensa.retail_price_cents], [20, 599, 11980, 599]);
  assert.ok(sensa.image_url);
  const img = await fetch(base + sensa.image_url);
  assert.equal(img.headers.get('content-type'), 'image/webp');

  // unidades por caixa por linha: o preço da caixa calculado acompanha
  await adm('POST', '/api/admin/produtos/unidades-por-caixa', { category: 'Sensa', units_per_box: 24 });
  const sensa2 = db.prepare('SELECT * FROM products WHERE id = ?').get(sensa.id);
  assert.deepEqual([sensa2.units_per_box, sensa2.box_price_cents], [24, 599 * 24]);

  // imagem própria
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const big = Buffer.concat([png, Buffer.alloc(200)]).toString('base64');
  assert.equal((await adm('PUT', `/api/admin/produtos/${sensa.id}/imagem`, { mime: 'image/gif', data: big })).status, 400);
  const up = await adm('PUT', `/api/admin/produtos/${sensa.id}/imagem`, { mime: 'image/png', data: big });
  assert.notEqual(up.data.product.image_url, sensa.image_url);

  // entrada, saídas com destino, estorno e limite de observação
  const opts = (await adm('GET', '/api/admin/estoque/opcoes')).data;
  assert.deepEqual(opts.locations.map((l) => l.name), ['Loja 1 - Centro', 'Loja 2']);
  assert.equal(opts.default_supplier, 'Franqueadora Oggi');
  await adm('POST', '/api/admin/estoque/entrada', { lines: [{ product_id: sensa.id, units: 48, cost: '144,00', cost_per: 'caixa' }], supplier: 'Franqueadora Oggi', document: 'NF 77' });
  const semDestino = await adm('POST', '/api/admin/estoque/saida', { type: 'transferencia', lines: [{ product_id: sensa.id, units: 2 }] });
  assert.equal(semDestino.status, 400);
  const tr = await adm('POST', '/api/admin/estoque/saida', { type: 'transferencia', location_id: opts.locations[1].id, lines: [{ product_id: sensa.id, units: 2 }] });
  assert.equal(tr.data.results[0].value_cents, -1200);
  const muito = await adm('POST', '/api/admin/estoque/saida', { type: 'saida_sem_venda', subtype: 'consumo_interno', lines: [{ product_id: sensa.id, units: 40 }] });
  assert.match(muito.data.error, /observação/);
  const est = await adm('POST', `/api/admin/estoque/movimentos/${tr.data.results[0].id}/estornar`, { reason: 'Loja errada' });
  assert.equal(est.data.result.value_cents, 1200);
  const movs = (await adm('GET', `/api/admin/estoque/movimentos?product_id=${sensa.id}`)).data.movements;
  assert.equal(movs.find((m) => m.type === 'transferencia').reversed_by, est.data.result.id);
  assert.equal(movs.find((m) => m.type === 'transferencia').location_name, 'Loja 2');

  // custo inicial de produto com saldo sem custo
  const pote = products.find((p) => p.name === 'Pote Seleções Flocos');
  await adm('POST', '/api/admin/estoque/inventario', { counts: [{ product_id: pote.id, counted_units: 8 }] });
  assert.equal((await adm('GET', '/api/admin/estoque/sem-custo')).data.products.length, 1);
  assert.equal((await adm('GET', '/api/admin/dashboard')).data.uncosted, 1);
  await adm('POST', '/api/admin/estoque/custo-inicial', { product_id: pote.id, cost: '52,00', cost_per: 'caixa' });
  assert.equal(db.prepare('SELECT stock_value_cents v FROM products WHERE id = ?').get(pote.id).v, 10400);

  // relatórios (json, xlsx, csv)
  const conc = (await adm('GET', '/api/admin/relatorios/conciliacao')).data;
  assert.deepEqual([conc.report.check.units, conc.report.check.value], [0, 0]);
  const pos = (await adm('GET', '/api/admin/relatorios/posicao')).data.report;
  assert.equal(pos.sections[0].total.value, 48 * 600 + 10400);
  const xlsx = await fetch(`${base}/api/admin/relatorios/vendas?formato=xlsx`, { headers: { Cookie: adm.cookie() } });
  assert.match(xlsx.headers.get('content-type'), /spreadsheetml/);
  const csv = await adm('GET', '/api/admin/relatorios/perdas?formato=csv');
  assert.match(csv.data, /Perdas e divergências/);
  assert.equal((await adm('GET', '/api/admin/relatorios/xyz')).status, 404);
  assert.equal((await adm('GET', '/api/admin/relatorios/vendas?from=2026-09-10&to=2026-09-01')).status, 400);

  // excluir produto: só se nunca teve estoque nem pedido
  const nunca = products.find((p) => p.name === 'Pote Duetto Leitinho Trufado');
  assert.equal((await adm('DELETE', `/api/admin/produtos/${nunca.id}`)).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM products WHERE id = ?').get(nunca.id).n, 0);
  const usado = await adm('DELETE', `/api/admin/produtos/${sensa.id}`);
  assert.equal(usado.status, 409);
  assert.match(usado.data.error, /desmarque/);

  // locais e motivos editáveis
  await adm('POST', '/api/admin/locais', { name: 'Loja 3' });
  await adm('POST', '/api/admin/motivos', { name: 'Queda de energia', requires_note: true });
  const opts2 = (await adm('GET', '/api/admin/estoque/opcoes')).data;
  assert.equal(opts2.locations.length, 3);
  assert.ok(opts2.reasons.some((r) => r.name === 'Queda de energia' && r.requires_note));
});

test('acesso do Claude por chave: lê, roda só as ações combinadas e nunca grava nem manda ao grupo', async (t) => {
  const db = openDatabase(':memory:');
  const KEY = 'k'.repeat(40);
  const old = process.env.CLAUDE_API_KEY;
  process.env.CLAUDE_API_KEY = KEY;
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_API_KEY; else process.env.CLAUDE_API_KEY = old; });
  const server = createApp(db).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, key, body) => {
    const res = await fetch(base + path, { method, headers: { ...(key ? { 'X-API-Key': key } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return res.status;
  };
  assert.equal(await call('GET', '/api/admin/produtos'), 401, 'sem chave = sem acesso');
  assert.equal(await call('GET', '/api/admin/produtos', 'errada'), 401);
  assert.equal(await call('GET', '/api/admin/produtos', KEY), 200, 'lê com a chave');
  assert.equal(await call('POST', '/api/admin/produtos', KEY, { name: 'X' }), 403, 'não grava');
  assert.equal(await call('DELETE', '/api/admin/pedidos/1', KEY), 403, 'não apaga');
  assert.equal(await call('POST', '/api/admin/integracoes/whatsapp/caixa/enviar', KEY, { para: 'grupo' }), 403, 'não manda ao grupo');
  assert.notEqual(await call('POST', '/api/admin/integracoes/cplug/caixa/procurar', KEY, {}), 403, 'roda o robô de consulta');
  process.env.CLAUDE_API_KEY = 'curta';
  assert.equal(await call('GET', '/api/admin/produtos', 'curta'), 401, 'chave curta não vale');
});

test('CMV por loja: custo do CPlug × quantidade vendida, só nos produtos com custo', async (t) => {
  const db = openDatabase(':memory:');
  const KEY = 'c'.repeat(40);
  const old = process.env.CLAUDE_API_KEY;
  process.env.CLAUDE_API_KEY = KEY;
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_API_KEY; else process.env.CLAUDE_API_KEY = old; });
  const loc = db.prepare("SELECT id FROM locations WHERE name LIKE 'Loja 2%'").get() || db.prepare('SELECT id FROM locations LIMIT 1').get();
  const st = Number(db.prepare("INSERT INTO int_stores (source, external_id, name, location_id) VALUES ('cplug', '99', 'BURITIS', ?)").run(loc.id).lastInsertRowid);
  const T = require('../src/time');
  const ins = db.prepare('INSERT INTO cplug_daily_products (store_id, date, code, name, quantity, value_cents) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run(st, T.addDays(T.localDate(), -2), '21', 'SENSA CLASSICO', 10, 5990);
  ins.run(st, T.addDays(T.localDate(), -1), '', 'Copo 300ml', 2, 2400);
  db.prepare("INSERT INTO settings (key, value) VALUES ('cplug_custos', ?)").run(JSON.stringify({ fetched_at: new Date().toISOString(), erros: [], produtos: [
    { id: '1', codigo: '21', nome: 'SENSA CLASSICO', campos: { cost_price: '2,40', value: '5,99' } },
    { id: '2', codigo: '90', nome: 'COPO 300ML', campos: { cost_price: '', value: '12,00' } }] }));
  const server = createApp(db).listen(0);
  t.after(() => server.close());
  const r = await (await fetch(`http://127.0.0.1:${server.address().port}/api/admin/integracoes/cplug/custos`, { headers: { 'X-API-Key': KEY } })).json();
  const l = r.report.lojas[0];
  assert.deepEqual([l.vendas_cents, l.vendas_com_custo_cents, l.custo_cents, l.cmv_pct], [8390, 5990, 2400, 40.1]);
  assert.equal(r.report.vendidos_sem_custo[0].nome, 'Copo 300ml');
});

test('vendas por produto da loja num período: soma, dias e produto do cadastro', async (t) => {
  const db = openDatabase(':memory:');
  const KEY = 'v'.repeat(40);
  const old = process.env.CLAUDE_API_KEY;
  process.env.CLAUDE_API_KEY = KEY;
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_API_KEY; else process.env.CLAUDE_API_KEY = old; });
  const loc = db.prepare('SELECT id FROM locations LIMIT 1').get();
  const st = Number(db.prepare("INSERT INTO int_stores (source, external_id, name, location_id) VALUES ('cplug', '77', 'CENTRO', ?)").run(loc.id).lastInsertRowid);
  const pid = Number(db.prepare("INSERT INTO products (name, units_per_box) VALUES ('Picolé X', 39)").run().lastInsertRowid);
  const prod = { id: pid, units_per_box: 39 };
  db.prepare("INSERT INTO cplug_products (code, name, product_id, status) VALUES ('5', 'PICOLE X', ?, 'confirmado')").run(prod.id);
  const ins = db.prepare('INSERT INTO cplug_daily_products (store_id, date, code, name, quantity, value_cents) VALUES (?, ?, ?, ?, ?, ?)');
  const tot = db.prepare('INSERT INTO cplug_daily_totals (store_id, date, products_cents) VALUES (?, ?, ?)');
  for (const [d, q] of [['2026-12-01', 3], ['2026-12-02', 5]]) { ins.run(st, d, '5', 'PICOLE X', q, q * 500); tot.run(st, d, q * 500); }
  ins.run(st, '2026-11-01', '5', 'PICOLE X', 99, 1);
  const server = createApp(db).listen(0);
  t.after(() => server.close());
  const r = await (await fetch(`http://127.0.0.1:${server.address().port}/api/admin/lojas/vendas/produtos?from=2026-12-01&to=2026-12-31`, { headers: { 'X-API-Key': KEY } })).json();
  const s = r.stores[0];
  assert.equal(s.days_with_data, 2);
  assert.equal(s.products[0].quantity, 8);
  assert.equal(s.products[0].days_sold, 2);
  assert.equal(s.products[0].product_id, prod.id);
  assert.equal(s.products[0].units_per_box, prod.units_per_box);
});
