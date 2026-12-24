'use strict';

const crypto = require('crypto');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const ExcelJS = require('exceljs');
const { getSettings, storageIsPersistent } = require('./db');
const { hashPassword, verifyPassword, createSessionStore, createLoginLimiter } = require('./auth');
const { createInventory, BusinessError, OUT_TYPES } = require('./inventory');
const { createReports } = require('./reports');
const { exportReport } = require('./export');
const { loadOggiCatalog, productTypeOf, parseAllowedLines, lineFilter } = require('./catalog');
const { createFinance, DRE_GROUPS, DFC_ACTIVITIES } = require('./finance');
const { createBank } = require('./bank');
const { createRecurring, INTERVALS } = require('./recurring');
const { createAccounts } = require('./accounts');
const { createReceivables } = require('./receivables');
const { createCashflow } = require('./cashflow');
const { orderPdf } = require('./pdf');
const { createCrm } = require('./crm');
const { createAnalytics } = require('./analytics');
const cplug = require('./cplug');
const rede = require('./rede');
const redeOptin = require('./rede-optin');
const itau = require('./itau');
const { createSync } = require('./sync');
const T = require('./time');
const U = require('./util');

const IMPORT_COLUMNS = [
  ['codigo_barras', 'Código de barras da UNIDADE (EAN, o número embaixo do código no picolé/pote). Obrigatório se não tiver SKU.', 18],
  ['codigo_caixa', 'Código de barras da CAIXA fechada (DUN-14). Opcional.', 18],
  ['sku', 'Código interno/referência da franquia. Opcional.', 10],
  ['nome', 'Nome do produto como o cliente vai ver. Obrigatório.', 34],
  ['tipo', 'Picolés, Potes, Açaí, Sundae, Cones, Bombons… Se ficar vazio, sai do começo do nome.', 12],
  ['categoria', 'Linha do produto dentro do tipo. Ex.: Sensa, Clássicos, Disney, Seleções.', 14],
  ['unidades_caixa', 'Quantas unidades vêm em uma caixa fechada. Ex.: 24.', 14],
  ['preco_unidade', 'Preço de venda da unidade para o cliente B2B. Ex.: 4,50', 13],
  ['preco_caixa', 'Preço da caixa fechada. Se ficar vazio, usa unidade × quantidade.', 12],
  ['preco_varejo', 'Preço de venda ao consumidor no balcão (opcional). Usado para valorizar o que vai para as lojas.', 12],
  ['estoque_minimo', 'Em UNIDADES. Abaixo disso o painel avisa "estoque baixo".', 14],
  ['vende_unidade', 'sim ou nao: o cliente pode comprar unidade avulsa?', 13],
  ['vende_caixa', 'sim ou nao: o cliente pode comprar caixa fechada?', 12],
];

// Lê a primeira aba de um .xlsx (enviado em base64) como lista de objetos { coluna: texto }.
async function readXlsxRows(base64) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(Buffer.from(String(base64), 'base64'));
  } catch {
    throw new BusinessError('Não consegui abrir a planilha. Salve como "Pasta de Trabalho do Excel (.xlsx)" e tente de novo.');
  }
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const text = (v) => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'object') {
      if (v.richText) return v.richText.map((t) => t.text).join('');
      if (v.result !== undefined) return text(v.result);
      if (v.text !== undefined) return String(v.text);
      if (v instanceof Date) return v.toISOString().slice(0, 10);
    }
    return String(v).trim();
  };
  const header = [];
  ws.getRow(1).eachCell({ includeEmpty: true }, (cell, col) => { header[col] = text(cell.value).toLowerCase(); });
  const rows = [];
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const obj = {};
    header.forEach((h, col) => { if (h) obj[h] = text(row.getCell(col).value); });
    if (Object.values(obj).some((v) => v !== '')) rows.push(obj);
  });
  return rows;
}

function createApp(db, { testMode = false, whatsappLib = null } = {}) {
  const app = express();
  const sessions = createSessionStore(db);
  const inv = createInventory(db);
  const reports = createReports(db);
  const bank = createBank(db);
  const recurring = createRecurring(db);
  const accounts = createAccounts(db, bank);
  const receivables = createReceivables(db);
  const cashflow = createCashflow(db, accounts, recurring);
  const crm = createCrm(db);
  const analytics = createAnalytics(db, reports);
  const sync = createSync(db);
  app.locals.sync = sync; // o server.js liga a agenda (os testes não)
  const itauSync = require('./itau-sync').createItauSync(db, bank);
  app.locals.itauSync = itauSync;
  const redeSync = require('./rede-sync').createRedeSync(db);
  const santanderSync = require('./santander-sync').createSantanderSync(db, bank);
  app.locals.santanderSync = santanderSync;
  const getnetSync = require('./getnet-sync').createGetnetSync(db);
  app.locals.getnetSync = getnetSync;
  app.locals.redeSync = redeSync;
  const conciliacao = require('./conciliacao').createConciliacao(db);
  const stores = require('./stores').createStores(db, accounts);
  const executive = require('./executive').createExecutive(db, { analytics, accounts, cashflow, conciliacao });
  // WhatsApp dos sócios (conexão própria; o server.js liga a reconexão e a rotina, os testes não)
  const whatsapp = require('./whatsapp').createWhatsApp(db, whatsappLib ? { loadLib: async () => whatsappLib, authDir: whatsappLib.authDir } : {});
  const relatorioSocios = require('./relatorio-socios').createRelatorioSocios(db, { analytics, conciliacao });
  const waRotina = require('./whatsapp-rotina').createWhatsAppRotina(db, { wa: whatsapp, relatorio: relatorioSocios });
  app.locals.whatsapp = whatsapp;
  app.locals.waRotina = waRotina;
  const holidays = require('./holidays');
  try { holidays.setExtras(JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'feriados_extras'").get()?.value || '[]')); } catch { holidays.setExtras([]); }
  const finance = createFinance(db, reports, { bankOpening: () => bank.openingTotal() });
  const loginLimiter = createLoginLimiter();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '15mb' }));
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    next();
  });

  // ---------- helpers ----------
  const PRODUCT_COLS = `p.*,
    (SELECT COALESCE(SUM(oi.units_total), 0) FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE oi.product_id = p.id AND o.status IN ('novo', 'confirmado')) AS reserved_units`;

  const withAvailability = (p) => ({ ...p, available_units: p.stock_units - p.reserved_units, image_url: imageUrl(p) });
  const imageUrl = (p) => (p.image_updated_at ? `/img/produto/${p.id}?v=${encodeURIComponent(p.image_updated_at)}` : null);

  // Perfis do painel: master (tudo) e loja (só estoque sem valores e reposição da própria loja).
  const ROLES = { master: 'Master', loja: 'Loja' };
  // Acesso do Claude (assistente), autorizado pelo dono em 17/12/2026: chave CLAUDE_API_KEY no Render (mín. 32 caracteres),
  // enviada no cabeçalho X-API-Key. LÊ tudo (GET) e só roda as ações combinadas (CLAUDE_ACOES): robôs de consulta do CPlug
  // e o relatório de caixa no WhatsApp para o dono/contatos (nunca para o grupo). Fica no Registro de alterações como "Claude".
  const CLAUDE_ACOES = new Set(['/integracoes/cplug/caixa', '/integracoes/cplug/caixa/procurar', '/integracoes/cplug/testar', '/integracoes/cplug/fiscal', '/integracoes/cplug/fiscal/produtos/simular', '/integracoes/cplug/custos',
    '/lojas/caixas/buscar', '/integracoes/whatsapp/caixa/enviar', '/integracoes/cplug/historico']);
  function claudeKeyOk(req) {
    const want = process.env.CLAUDE_API_KEY || '';
    const got = req.get('x-api-key') || '';
    if (want.length < 32 || !got) return false;
    const a = Buffer.from(String(got)); const b = Buffer.from(want);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  function requireAdmin(req, res, next) {
    if (req.get('x-api-key')) {
      if (!claudeKeyOk(req)) return res.status(401).json({ error: 'Chave inválida.' });
      const okAction = req.method === 'POST' && CLAUDE_ACOES.has(req.path)
        && !(req.path === '/integracoes/whatsapp/caixa/enviar' && req.body?.para === 'grupo');
      if (req.method !== 'GET' && !okAction) return res.status(403).json({ error: 'O acesso do Claude só lê dados e roda as ações combinadas com o dono.' });
      req.admin = { id: null, name: 'Claude', email: null, role: 'master', location_id: null, can_delete_orders: 0, location_name: null, via_api: true };
      return next();
    }
    const id = sessions.userId(req, 'admin');
    const admin = id && db.prepare(`SELECT a.id, a.name, a.email, a.role, a.location_id, a.can_delete_orders, l.name AS location_name
      FROM admins a LEFT JOIN locations l ON l.id = a.location_id WHERE a.id = ? AND a.active = 1`).get(id);
    if (!admin) return res.status(401).json({ error: 'Faça login no painel.' });
    req.admin = admin;
    next();
  }

  function requireMaster(req, res, next) {
    if (req.admin.role !== 'master') return res.status(403).json({ error: 'Acesso restrito ao usuário master.' });
    next();
  }

  function requireCustomer(req, res, next) {
    const id = sessions.userId(req, 'customer');
    const c = id && db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    if (!c) return res.status(401).json({ error: 'Faça login para continuar.' });
    if (c.status !== 'ativo') {
      return res.status(403).json({
        error: c.status === 'pendente'
          ? 'Seu cadastro está em análise. Você será avisado assim que for liberado.'
          : 'Seu acesso está bloqueado. Fale com a loja.',
      });
    }
    req.customer = c;
    next();
  }

  const publicCustomer = (c) => {
    const { password_hash, notes, ...rest } = c;
    return rest;
  };

  function loadOrder(id) {
    const order = db.prepare(`
      SELECT o.*, c.razao_social, c.nome_fantasia, c.cnpj, c.telefone, c.contato, c.endereco, c.cidade, c.email
      FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ?`).get(id);
    if (!order) return null;
    order.items = db.prepare(`
      SELECT oi.*, p.barcode, p.box_barcode, p.sku, p.stock_units
      FROM order_items oi JOIN products p ON p.id = oi.product_id
      WHERE oi.order_id = ? ORDER BY oi.product_name`).all(id);
    return order;
  }

  const idParam = (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new BusinessError('Identificador inválido.', 404);
    return id;
  };

  // ---------- público ----------
  app.get('/api/health', (req, res) => {
    db.prepare('SELECT 1').get();
    res.json({ ok: true });
  });

  app.get('/api/config', (req, res) => {
    const s = getSettings(db);
    res.json({
      store_name: s.store_name,
      store_subtitle: s.store_subtitle,
      whatsapp: s.whatsapp,
      min_order_cents: Number(s.min_order_cents) || 0,
      order_notice: s.order_notice,
      test_mode: testMode,
    });
  });

  // ---------- cliente ----------
  app.post('/api/cliente/cadastro', loginLimiter, (req, res) => {
    const b = req.body || {};
    const cnpj = U.onlyDigits(b.cnpj);
    if (!U.isValidDoc(cnpj)) throw new BusinessError('CNPJ ou CPF inválido. Confira os números.');
    const razao = U.cleanText(b.razao_social, 150);
    if (!razao) throw new BusinessError(cnpj.length === 11 ? 'Informe o nome completo.' : 'Informe a razão social.');
    const telefone = U.cleanText(b.telefone, 30);
    if (!telefone) throw new BusinessError('Informe um telefone/WhatsApp.');
    if (!b.senha || String(b.senha).length < 6) throw new BusinessError('A senha precisa ter ao menos 6 caracteres.');
    if (db.prepare('SELECT 1 FROM customers WHERE cnpj = ?').get(cnpj)) {
      throw new BusinessError(`Este ${U.docLabel(cnpj)} já está cadastrado. Faça login ou fale com a loja.`, 409);
    }
    const auto = getSettings(db).auto_approve_customers === '1';
    const info = db.prepare(`
      INSERT INTO customers (cnpj, razao_social, nome_fantasia, contato, telefone, email, endereco, cidade, password_hash, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      cnpj, razao, U.cleanText(b.nome_fantasia, 150), U.cleanText(b.contato, 100), telefone,
      U.cleanText(b.email, 150), U.cleanText(b.endereco, 300), U.cleanText(b.cidade, 100),
      hashPassword(b.senha), auto ? 'ativo' : 'pendente',
    );
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(info.lastInsertRowid);
    sessions.login(res, req, 'customer', c.id);
    res.status(201).json({ customer: publicCustomer(c) });
  });

  app.post('/api/cliente/login', loginLimiter, (req, res) => {
    const cnpj = U.onlyDigits(req.body?.cnpj);
    const c = db.prepare('SELECT * FROM customers WHERE cnpj = ?').get(cnpj);
    if (!c || !verifyPassword(req.body?.senha || '', c.password_hash)) {
      throw new BusinessError('CNPJ/CPF ou senha incorretos.', 401);
    }
    sessions.login(res, req, 'customer', c.id);
    res.json({ customer: publicCustomer(c) });
  });

  app.post('/api/cliente/logout', (req, res) => {
    sessions.logout(res, req, 'customer');
    res.json({ ok: true });
  });

  app.get('/api/cliente/me', (req, res) => {
    const id = sessions.userId(req, 'customer');
    const c = id && db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    res.json({ customer: c ? publicCustomer(c) : null });
  });

  // Catálogo do cliente: NÃO informa quantidades, só se o produto está disponível para compra.
  // Só as linhas liberadas para o cliente; "favorite" marca os favoritos dele.
  app.get('/api/catalogo', requireCustomer, (req, res) => {
    const allowed = lineFilter(req.customer.allowed_lines);
    const favorites = new Set(db.prepare('SELECT product_id FROM customer_favorites WHERE customer_id = ?')
      .all(req.customer.id).map((r) => r.product_id));
    const products = db.prepare(`SELECT ${PRODUCT_COLS} FROM products p WHERE p.active = 1 ORDER BY p.category, p.name`)
      .all()
      .filter(allowed)
      .map(withAvailability)
      .map((p) => ({
        id: p.id,
        name: p.name,
        product_type: p.product_type,
        category: p.category,
        favorite: favorites.has(p.id),
        description: p.description,
        barcode: p.barcode,
        units_per_box: p.units_per_box,
        unit_price_cents: p.unit_price_cents,
        box_price_cents: p.box_price_cents,
        sell_unit: !!p.sell_unit,
        sell_box: !!p.sell_box,
        image_url: imageUrl(p),
        // disponível = dá para comprar ao menos a menor embalagem vendida
        in_stock: p.available_units >= (p.sell_unit ? 1 : p.units_per_box),
      }));
    res.json({ products });
  });

  app.put('/api/favoritos/:id', requireCustomer, (req, res) => {
    const id = idParam(req);
    const p = db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(id);
    if (!p || !lineFilter(req.customer.allowed_lines)(p)) throw new BusinessError('Produto não encontrado.', 404);
    if (req.body?.favorite === false) {
      db.prepare('DELETE FROM customer_favorites WHERE customer_id = ? AND product_id = ?').run(req.customer.id, id);
    } else {
      db.prepare('INSERT OR IGNORE INTO customer_favorites (customer_id, product_id) VALUES (?, ?)').run(req.customer.id, id);
    }
    res.json({ ok: true, favorite: req.body?.favorite !== false });
  });

  // Confere o carrinho antes de enviar: devolve só os produtos sem a quantidade pedida.
  app.post('/api/pedidos/verificar', requireCustomer, (req, res) => {
    res.json({ unavailable: inv.unavailableProducts(req.body?.items) });
  });

  app.post('/api/pedidos', requireCustomer, (req, res) => {
    const b = req.body || {};
    let deliveryDate = null;
    if (b.delivery_date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.delivery_date)) throw new BusinessError('Data de entrega inválida.');
      deliveryDate = b.delivery_date;
    }
    const orderId = inv.createOrder({
      customerId: req.customer.id,
      items: b.items,
      notes: U.cleanText(b.notes, 1000),
      deliveryDate,
      minOrderCents: Number(getSettings(db).min_order_cents) || 0,
      allowProduct: lineFilter(req.customer.allowed_lines),
    });
    res.status(201).json({ order: loadOrder(orderId) });
  });

  app.get('/api/pedidos', requireCustomer, (req, res) => {
    const orders = db.prepare('SELECT * FROM orders WHERE customer_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 100').all(req.customer.id);
    const items = db.prepare('SELECT product_id, product_name, unit_type, quantity, price_cents, subtotal_cents FROM order_items WHERE order_id = ?');
    res.json({ orders: orders.map((o) => ({ ...o, admin_notes: undefined, items: items.all(o.id) })) });
  });

  async function sendOrderPdf(res, order) {
    const pdf = await orderPdf(order, getSettings(db));
    res.type('application/pdf');
    res.set('Content-Disposition', `inline; filename="pedido-${order.id}.pdf"`);
    res.send(pdf);
  }
  app.get('/api/pedidos/:id/pdf', requireCustomer, async (req, res) => {
    const order = loadOrder(idParam(req));
    if (!order || order.customer_id !== req.customer.id || order.deleted_at) throw new BusinessError('Pedido não encontrado.', 404);
    await sendOrderPdf(res, order);
  });

  app.post('/api/pedidos/:id/cancelar', requireCustomer, (req, res) => {
    const id = idParam(req);
    const order = db.prepare('SELECT * FROM orders WHERE id = ? AND customer_id = ? AND deleted_at IS NULL').get(id, req.customer.id);
    if (!order) throw new BusinessError('Pedido não encontrado.', 404);
    if (order.status !== 'novo') throw new BusinessError('Este pedido já foi aceito pela loja. Para cancelar, fale conosco.');
    inv.changeStatus({ orderId: id, status: 'cancelado', user: `cliente:${req.customer.cnpj}` });
    res.json({ ok: true });
  });

  // ---------- admin: acesso ----------
  app.get('/api/admin/setup', (req, res) => {
    res.json({ needs_setup: db.prepare('SELECT COUNT(*) n FROM admins').get().n === 0 });
  });

  app.post('/api/admin/setup', loginLimiter, (req, res) => {
    if (db.prepare('SELECT COUNT(*) n FROM admins').get().n > 0) throw new BusinessError('O administrador já foi criado.', 403);
    const { name, email, senha } = req.body || {};
    if (!name || !email || !senha || String(senha).length < 8) {
      throw new BusinessError('Informe nome, e-mail e uma senha com ao menos 8 caracteres.');
    }
    const info = db.prepare("INSERT INTO admins (name, email, password_hash, role) VALUES (?, ?, ?, 'master')")
      .run(U.cleanText(name, 100), U.cleanText(email, 150), hashPassword(senha));
    sessions.login(res, req, 'admin', Number(info.lastInsertRowid));
    res.status(201).json({ ok: true });
  });

  app.post('/api/admin/login', loginLimiter, (req, res) => {
    const a = db.prepare('SELECT * FROM admins WHERE email = ?').get(String(req.body?.email || '').trim());
    if (!a || !verifyPassword(req.body?.senha || '', a.password_hash)) throw new BusinessError('E-mail ou senha incorretos.', 401);
    if (!a.active) throw new BusinessError('Este usuário está desativado. Fale com o responsável pela loja.', 403);
    sessions.login(res, req, 'admin', a.id);
    res.json({ admin: { id: a.id, name: a.name, email: a.email, role: a.role } });
  });

  app.post('/api/admin/logout', (req, res) => {
    sessions.logout(res, req, 'admin');
    res.json({ ok: true });
  });

  const admin = express.Router();
  admin.use(requireAdmin);
  const audit = require('./audit').createAudit(db);
  admin.use(audit.middleware); // registro de alterações (quem gravou o quê e quando)
  app.use('/api/admin', admin);

  admin.get('/me', (req, res) => res.json({ admin: req.admin }));
  admin.post('/senha', (req, res) => {
    const { atual, nova } = req.body || {};
    const a = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
    if (!verifyPassword(atual || '', a.password_hash)) throw new BusinessError('Senha atual incorreta.');
    if (!nova || String(nova).length < 8) throw new BusinessError('A nova senha precisa ter ao menos 8 caracteres.');
    db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hashPassword(nova), a.id);
    res.json({ ok: true });
  });

  // ---------- usuário da LOJA: estoque (sem custos nem preços) e reposição da própria loja ----------
  admin.get('/loja/estoque', (req, res) => {
    const products = db.prepare(`SELECT ${PRODUCT_COLS} FROM products p WHERE p.active = 1 ORDER BY p.category, p.name`).all()
      .map(withAvailability)
      .map((p) => ({
        id: p.id, name: p.name, product_type: p.product_type, category: p.category, sku: p.sku, barcode: p.barcode, box_barcode: p.box_barcode,
        units_per_box: p.units_per_box, stock_units: p.stock_units, reserved_units: p.reserved_units,
        available_units: p.available_units, image_url: p.image_url,
      }));
    res.json({ products, location: req.admin.location_name || null });
  });

  // Reposição: tira da câmara e manda para a loja do usuário (transferência). Masters escolhem a loja.
  admin.post('/loja/reposicao', (req, res) => {
    const b = req.body || {};
    const locationId = req.admin.role === 'loja' ? req.admin.location_id : Number(b.location_id);
    if (!locationId) throw new BusinessError('Seu usuário não está ligado a nenhuma loja. Peça ao master para definir a loja.');
    const results = inv.dispatch({
      type: 'transferencia',
      lines: b.lines,
      locationId,
      note: U.cleanText(b.note, 300) || 'Reposição da loja',
      user: req.admin.name,
    });
    res.json({ moved: results.length, units: results.reduce((s, r) => s - r.quantity, 0) });
  });

  admin.get('/loja/reposicoes', (req, res) => {
    const rows = db.prepare(`
      SELECT m.id, m.created_at, m.quantity, m.created_by, m.note, p.name AS product_name, p.units_per_box, l.name AS location_name,
        (SELECT 1 FROM stock_movements x WHERE x.reverses_movement_id = m.id) AS reversed
      FROM stock_movements m JOIN products p ON p.id = m.product_id LEFT JOIN locations l ON l.id = m.location_id
      WHERE m.type = 'transferencia' AND (? IS NULL OR m.location_id = ?)
      ORDER BY m.id DESC LIMIT 200`).all(req.admin.role === 'loja' ? req.admin.location_id : null, req.admin.role === 'loja' ? req.admin.location_id : null);
    res.json({ movements: rows });
  });

  // Envio do excedente do caixa da loja para o cofre (sangria). O usuário da loja só envia do caixa dele.
  const storeLocation = (req) => (req.admin.role === 'loja' ? req.admin.location_id : Number(req.body?.location_id || req.query.location_id) || null);
  admin.get('/loja/cofre', (req, res) => {
    const loc = storeLocation(req);
    const cash = loc && accounts.cashOf(loc);
    res.json({ cash_account: cash || null, vault: accounts.vault() || null,
      transfers: cash ? accounts.transfers({ accountId: cash.id, limit: 50 }) : [] });
  });
  admin.post('/loja/cofre', (req, res) => {
    const loc = storeLocation(req);
    const cash = loc && accounts.cashOf(loc);
    const vault = accounts.vault();
    if (!cash || !vault) throw new BusinessError('Caixa da loja ou cofre não encontrado. Fale com o master.');
    const id = accounts.transfer({ from: cash.id, to: vault.id, amount: req.body?.amount, date: req.body?.date, note: req.body?.note, user: req.admin.name });
    res.status(201).json({ id });
  });

  // Controle de caixa e cofre por loja (Caixa 1, Caixa 2, Cofre). O usuário da loja só vê e lança na loja dele;
  // apagar movimento é só do master.
  const cashControl = require('./cash-control').createCashControl(db);
  const cashLoc = (req) => {
    const loc = storeLocation(req) || (req.admin.role === 'master' ? db.prepare("SELECT id FROM locations WHERE kind = 'loja' AND active = 1 ORDER BY name LIMIT 1").get()?.id : null);
    if (!loc) throw new BusinessError('Escolha a loja.');
    return loc;
  };
  admin.get('/caixa-cofre', (req, res) => {
    const r = cashControl.report({ locationId: cashLoc(req), from: req.query.from, to: req.query.to });
    const lojas = req.admin.role === 'master' ? db.prepare("SELECT id, name FROM locations WHERE kind = 'loja' AND active = 1 ORDER BY name").all() : [r.location];
    res.json({ ...r, lojas, can_delete: req.admin.role === 'master' });
  });
  admin.post('/caixa-cofre/movimentos', (req, res) => {
    const b = req.body || {};
    const id = cashControl.addMove({ locationId: cashLoc(req), type: b.type, placeId: b.place_id, date: b.date, amount: b.amount, note: b.note, user: req.admin.name });
    res.status(201).json({ id });
  });
  admin.delete('/caixa-cofre/movimentos/:id', (req, res) => {
    if (req.admin.role !== 'master') return res.status(403).json({ error: 'Só o master apaga movimentos.' });
    const m = db.prepare('SELECT location_id FROM cash_moves WHERE id = ?').get(idParam(req));
    if (!m) throw new BusinessError('Movimento não encontrado.', 404);
    cashControl.removeMove(idParam(req), req.admin.name);
    res.json({ ok: true });
  });

  // ---------- daqui para baixo: só master ----------
  admin.use(requireMaster);

  // ---------- admin: painel ----------
  admin.get('/dashboard', (req, res) => {
    const counts = Object.fromEntries(
      db.prepare('SELECT status, COUNT(*) n FROM orders WHERE deleted_at IS NULL GROUP BY status').all().map((r) => [r.status, r.n]),
    );
    const lowStock = db.prepare(`SELECT ${PRODUCT_COLS} FROM products p WHERE p.active = 1`).all()
      .map(withAvailability)
      .filter((p) => p.available_units <= p.min_stock && (p.min_stock > 0 || p.stock_units > 0 || p.has_cost))
      .sort((a, b) => a.available_units - b.available_units)
      .slice(0, 50);
    const pendingCustomers = db.prepare("SELECT COUNT(*) n FROM customers WHERE status = 'pendente'").get().n;
    const [start, end] = T.utcRange(T.localDate(), T.localDate());
    const today = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN quantity > 0 THEN quantity END), 0) AS entradas,
        COALESCE(SUM(CASE WHEN quantity < 0 THEN -quantity END), 0) AS saidas
      FROM stock_movements WHERE created_at >= ? AND created_at < ?`).get(start, end);
    res.json({ counts, lowStock, pendingCustomers, today, ...reports.dashboard(), storage_ok: storageIsPersistent(), test_mode: testMode });
  });

  // ---------- admin: produtos ----------
  function readProduct(b, existing = {}) {
    const name = U.cleanText(b.name ?? existing.name, 150);
    if (!name) throw new BusinessError('Informe o nome do produto.');
    const upb = Number(b.units_per_box ?? existing.units_per_box ?? 1);
    if (!Number.isInteger(upb) || upb < 1) throw new BusinessError('Unidades por caixa deve ser um número inteiro maior que zero.');
    const unitPrice = b.unit_price !== undefined ? U.toCents(b.unit_price) : (existing.unit_price_cents ?? 0);
    // Preço da caixa vazio = unidade × quantidade. Se era calculado assim, continua acompanhando.
    const boxWasDerived = existing.box_price_cents === (existing.unit_price_cents ?? 0) * (existing.units_per_box ?? 1);
    const boxPrice = b.box_price !== undefined ? U.toCents(b.box_price) : (boxWasDerived ? 0 : (existing.box_price_cents ?? 0));
    const hasRetail = b.retail_price !== undefined && b.retail_price !== null && String(b.retail_price).trim() !== '';
    const retailPrice = b.retail_price !== undefined ? (hasRetail ? U.toCents(b.retail_price) : null) : (existing.retail_price_cents ?? null);
    if (!Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(boxPrice) || boxPrice < 0) throw new BusinessError('Preço inválido.');
    if (retailPrice !== null && (!Number.isFinite(retailPrice) || retailPrice < 0)) throw new BusinessError('Preço de varejo inválido.');
    const minStock = Number(b.min_stock ?? existing.min_stock ?? 0);
    if (!Number.isInteger(minStock) || minStock < 0) throw new BusinessError('Estoque mínimo inválido.');
    const bool = (v, d) => (v === undefined ? d : v === true || v === 1 || v === '1' || v === 'sim' || v === 'true' ? 1 : 0);
    const p = {
      sku: U.cleanText(b.sku !== undefined ? b.sku : existing.sku, 50),
      name,
      category: U.cleanText(b.category ?? existing.category, 60) || 'Geral',
      product_type: U.cleanText(b.product_type, 40) || existing.product_type || productTypeOf(name),
      barcode: U.cleanBarcode(b.barcode !== undefined ? b.barcode : existing.barcode),
      box_barcode: U.cleanBarcode(b.box_barcode !== undefined ? b.box_barcode : existing.box_barcode),
      units_per_box: upb,
      unit_price_cents: unitPrice,
      box_price_cents: boxPrice || unitPrice * upb,
      retail_price_cents: retailPrice,
      sell_unit: bool(b.sell_unit, existing.sell_unit ?? 1),
      sell_box: bool(b.sell_box, existing.sell_box ?? 1),
      min_stock: minStock,
      active: bool(b.active, existing.active ?? 1),
      description: U.cleanText(b.description !== undefined ? b.description : existing.description, 500),
    };
    if (!p.sell_unit && !p.sell_box) throw new BusinessError('O produto precisa ser vendido por unidade, por caixa ou ambos.');
    if (p.barcode && p.barcode === p.box_barcode) throw new BusinessError('O código da caixa deve ser diferente do código da unidade.');
    // Um código não pode estar em uso em outro produto (nem como unidade nem como caixa).
    for (const code of [p.barcode, p.box_barcode]) {
      if (!code) continue;
      const clash = db.prepare('SELECT id, name FROM products WHERE (barcode = ? OR box_barcode = ?) AND id <> ?').get(code, code, existing.id ?? 0);
      if (clash) throw new BusinessError(`O código ${code} já está cadastrado no produto "${clash.name}".`, 409);
    }
    return p;
  }

  function saveProduct(p, id = null) {
    if (id) {
      db.prepare(`
        UPDATE products SET sku=@sku, name=@name, product_type=@product_type, category=@category, barcode=@barcode, box_barcode=@box_barcode,
          units_per_box=@units_per_box, unit_price_cents=@unit_price_cents, box_price_cents=@box_price_cents,
          retail_price_cents=@retail_price_cents, sell_unit=@sell_unit, sell_box=@sell_box, min_stock=@min_stock,
          active=@active, description=@description, updated_at=datetime('now')
        WHERE id=@id`).run({ ...p, id });
      return id;
    }
    return Number(db.prepare(`
      INSERT INTO products (sku, name, product_type, category, barcode, box_barcode, units_per_box, unit_price_cents, box_price_cents,
        retail_price_cents, sell_unit, sell_box, min_stock, active, description)
      VALUES (@sku, @name, @product_type, @category, @barcode, @box_barcode, @units_per_box, @unit_price_cents, @box_price_cents,
        @retail_price_cents, @sell_unit, @sell_box, @min_stock, @active, @description)`).run(p).lastInsertRowid);
  }

  admin.get('/produtos', (req, res) => {
    const products = db.prepare(`SELECT ${PRODUCT_COLS} FROM products p ORDER BY p.active DESC, p.category, p.name`).all().map(withAvailability);
    res.json({ products });
  });

  admin.get('/produtos/buscar', (req, res) => {
    const code = U.cleanBarcode(req.query.codigo);
    if (!code) throw new BusinessError('Informe um código.');
    const p = db.prepare(`SELECT ${PRODUCT_COLS} FROM products p WHERE p.barcode = ? OR p.box_barcode = ? OR p.sku = ?`).get(code, code, code);
    if (!p) return res.status(404).json({ error: `Código ${code} não cadastrado.`, code });
    res.json({ product: withAvailability(p), matched: p.box_barcode === code ? 'caixa' : 'unidade' });
  });

  admin.post('/produtos', (req, res) => {
    const id = saveProduct(readProduct(req.body || {}));
    res.status(201).json({ product: db.prepare('SELECT * FROM products WHERE id = ?').get(id) });
  });

  admin.put('/produtos/:id', (req, res) => {
    const id = idParam(req);
    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!existing) throw new BusinessError('Produto não encontrado.', 404);
    saveProduct(readProduct(req.body || {}, existing), id);
    res.json({ product: db.prepare('SELECT * FROM products WHERE id = ?').get(id) });
  });

  // Importação CSV: colunas aceitas (cabeçalho): codigo_barras, codigo_caixa, sku, nome, categoria,
  // unidades_caixa, preco_unidade, preco_caixa, estoque_minimo, vende_unidade, vende_caixa
  admin.post('/produtos/importar', async (req, res) => {
    const rows = req.body?.xlsx ? await readXlsxRows(req.body.xlsx) : U.parseCsv(req.body?.csv || '');
    if (rows.length === 0) throw new BusinessError('Arquivo vazio ou sem cabeçalho.');
    const pick = (r, ...keys) => {
      for (const k of keys) if (r[k] !== undefined && r[k] !== '') return r[k];
      return undefined;
    };
    let created = 0;
    let updated = 0;
    const errors = [];
    const run = db.transaction(() => {
      rows.forEach((r, idx) => {
        const line = idx + 2;
        try {
          if (/apague esta linha/i.test(pick(r, 'nome') || '')) return;
          const barcode = U.cleanBarcode(pick(r, 'codigo_barras', 'ean', 'barcode', 'codigo'));
          const sku = U.cleanText(pick(r, 'sku', 'referencia'), 50);
          const existing = (barcode && db.prepare('SELECT * FROM products WHERE barcode = ?').get(barcode))
            || (sku && db.prepare('SELECT * FROM products WHERE sku = ?').get(sku));
          const data = {
            name: pick(r, 'nome', 'produto', 'descricao'),
            product_type: pick(r, 'tipo'),
            category: pick(r, 'categoria'),
            barcode,
            box_barcode: pick(r, 'codigo_caixa', 'dun', 'ean_caixa'),
            sku,
            units_per_box: pick(r, 'unidades_caixa', 'qtd_caixa', 'unidades_por_caixa'),
            unit_price: pick(r, 'preco_unidade', 'preco'),
            box_price: pick(r, 'preco_caixa'),
            retail_price: pick(r, 'preco_varejo'),
            min_stock: pick(r, 'estoque_minimo'),
            sell_unit: pick(r, 'vende_unidade'),
            sell_box: pick(r, 'vende_caixa'),
          };
          for (const k of Object.keys(data)) if (data[k] === undefined) delete data[k];
          if (data.units_per_box !== undefined) data.units_per_box = Number(data.units_per_box);
          if (data.min_stock !== undefined) data.min_stock = Number(data.min_stock);
          if (existing) {
            saveProduct(readProduct(data, existing), existing.id);
            updated++;
          } else {
            saveProduct(readProduct(data));
            created++;
          }
        } catch (e) {
          errors.push(`Linha ${line}: ${e.message}`);
        }
      });
    });
    run();
    res.json({ created, updated, errors });
  });

  admin.get('/produtos/modelo.xlsx', async (req, res) => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Produtos');
    ws.columns = IMPORT_COLUMNS.map(([key, , width]) => ({ header: key, key, width }));
    for (const key of ['codigo_barras', 'codigo_caixa', 'sku']) ws.getColumn(key).numFmt = '@';
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD6195B' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    const existing = db.prepare('SELECT * FROM products ORDER BY category, name').all();
    const rows = existing.length ? existing : [{
      barcode: '7890000000000', box_barcode: '17890000000007', sku: 'PIC01', name: 'Picolé Exemplo (apague esta linha)',
      category: 'Picolés', units_per_box: 24, unit_price_cents: 450, box_price_cents: 9800, min_stock: 48, sell_unit: 1, sell_box: 1,
    }];
    for (const p of rows) {
      ws.addRow({
        codigo_barras: p.barcode || '', codigo_caixa: p.box_barcode || '', sku: p.sku || '', nome: p.name,
        tipo: p.product_type || '', categoria: p.category, unidades_caixa: p.units_per_box, preco_unidade: p.unit_price_cents / 100,
        preco_caixa: p.box_price_cents / 100, preco_varejo: p.retail_price_cents === null || p.retail_price_cents === undefined ? '' : p.retail_price_cents / 100,
        estoque_minimo: p.min_stock,
        vende_unidade: p.sell_unit ? 'sim' : 'nao', vende_caixa: p.sell_box ? 'sim' : 'nao',
      });
    }
    const help = wb.addWorksheet('Como preencher');
    help.getColumn(1).width = 22;
    help.getColumn(2).width = 90;
    help.addRow(['Coluna', 'O que colocar']).font = { bold: true };
    for (const [key, desc] of IMPORT_COLUMNS) help.addRow([key, desc]);
    help.addRow([]);
    help.addRow(['', 'Preencha a aba "Produtos" (uma linha por produto) e importe no painel em Produtos → Importar planilha.']);
    help.addRow(['', 'Produtos com o mesmo código de barras são atualizados; os outros são criados. O estoque NÃO é alterado.']);
    res.attachment('produtos-oggi.xlsx');
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(Buffer.from(await wb.xlsx.writeBuffer()));
  });

  admin.get('/produtos.csv', (req, res) => {
    const rows = db.prepare(`SELECT ${PRODUCT_COLS} FROM products p ORDER BY p.category, p.name`).all().map(withAvailability);
    const csv = U.toCsv(rows, [
      { label: 'codigo_barras', value: 'barcode' },
      { label: 'codigo_caixa', value: 'box_barcode' },
      { label: 'sku', value: 'sku' },
      { label: 'nome', value: 'name' },
      { label: 'tipo', value: 'product_type' },
      { label: 'categoria', value: 'category' },
      { label: 'unidades_caixa', value: 'units_per_box' },
      { label: 'preco_unidade', value: (r) => U.centsToBr(r.unit_price_cents) },
      { label: 'preco_caixa', value: (r) => U.centsToBr(r.box_price_cents) },
      { label: 'preco_varejo', value: (r) => (r.retail_price_cents === null ? '' : U.centsToBr(r.retail_price_cents)) },
      { label: 'estoque_minimo', value: 'min_stock' },
      { label: 'vende_unidade', value: (r) => (r.sell_unit ? 'sim' : 'nao') },
      { label: 'vende_caixa', value: (r) => (r.sell_box ? 'sim' : 'nao') },
      { label: 'estoque_fisico_un', value: 'stock_units' },
      { label: 'reservado_un', value: 'reserved_units' },
      { label: 'disponivel_un', value: 'available_units' },
      { label: 'custo_medio_un', value: (r) => (r.has_cost && r.stock_units ? U.centsToBr(r.stock_value_cents / r.stock_units) : '') },
      { label: 'valor_a_custo', value: (r) => (r.has_cost ? U.centsToBr(r.stock_value_cents) : 'sem custo') },
      { label: 'ativo', value: (r) => (r.active ? 'sim' : 'nao') },
    ]);
    res.type('text/csv').attachment(`estoque-${T.localDate()}.csv`).send(csv);
  });

  // Excluir só produto que nunca teve movimentação nem pedido (o histórico é permanente).
  admin.delete('/produtos/:id', (req, res) => {
    const id = idParam(req);
    const p = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!p) throw new BusinessError('Produto não encontrado.', 404);
    const used = db.prepare(`SELECT (SELECT COUNT(*) FROM stock_movements WHERE product_id = ?)
      + (SELECT COUNT(*) FROM order_items WHERE product_id = ?) AS n`).get(id, id).n;
    if (used || p.stock_units) {
      throw new BusinessError('Este produto já tem movimentações ou pedidos, e o histórico é permanente. Para tirá-lo do catálogo, desmarque “Ativo”.', 409);
    }
    db.transaction(() => {
      db.prepare('DELETE FROM product_images WHERE product_id = ?').run(id);
      db.prepare('DELETE FROM products WHERE id = ?').run(id);
    })();
    res.json({ ok: true });
  });

  // ---------- admin: imagens e catálogo ----------
  const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
  admin.put('/produtos/:id/imagem', (req, res) => {
    const id = idParam(req);
    if (!db.prepare('SELECT 1 FROM products WHERE id = ?').get(id)) throw new BusinessError('Produto não encontrado.', 404);
    const mime = String(req.body?.mime || '');
    if (!IMAGE_TYPES.includes(mime)) throw new BusinessError('Use uma imagem JPG, PNG ou WebP.');
    const data = Buffer.from(String(req.body?.data || ''), 'base64');
    if (data.length < 100) throw new BusinessError('Imagem vazia.');
    if (data.length > 2 * 1024 * 1024) throw new BusinessError('Imagem muito grande (máx. 2 MB).');
    db.transaction(() => {
      db.prepare(`INSERT INTO product_images (product_id, mime, data, updated_at) VALUES (?, ?, ?, datetime('now'))
        ON CONFLICT(product_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`).run(id, mime, data);
      db.prepare("UPDATE products SET image_updated_at = strftime('%Y%m%d%H%M%f', 'now') WHERE id = ?").run(id);
    })();
    res.json({ product: withAvailability(db.prepare(`SELECT ${PRODUCT_COLS} FROM products p WHERE p.id = ?`).get(id)) });
  });

  admin.delete('/produtos/:id/imagem', (req, res) => {
    const id = idParam(req);
    db.prepare('DELETE FROM product_images WHERE product_id = ?').run(id);
    db.prepare('UPDATE products SET image_updated_at = NULL WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  admin.post('/produtos/catalogo-oggi', (req, res) => {
    res.json(loadOggiCatalog(db, { withImages: req.body?.images !== false }));
  });

  // Unidades por caixa de todos os produtos de uma categoria (o preço da caixa calculado acompanha).
  admin.post('/produtos/unidades-por-caixa', (req, res) => {
    const category = String(req.body?.category || '');
    const upb = Number(req.body?.units_per_box);
    if (!Number.isInteger(upb) || upb < 1) throw new BusinessError('Unidades por caixa inválidas.');
    const products = db.prepare('SELECT * FROM products WHERE category = ?').all(category);
    if (!products.length) throw new BusinessError('Categoria sem produtos.');
    db.transaction(() => { for (const p of products) saveProduct(readProduct({ units_per_box: upb }, p), p.id); })();
    res.json({ updated: products.length });
  });

  // ---------- admin: estoque ----------
  admin.get('/estoque/opcoes', (req, res) => {
    const s = getSettings(db);
    res.json({
      locations: db.prepare("SELECT * FROM locations WHERE kind = 'loja' AND active = 1 ORDER BY name").all(),
      reasons: db.prepare('SELECT * FROM loss_reasons WHERE active = 1 ORDER BY sort, name').all(),
      subtypes: db.prepare('SELECT key AS value, label, requires_note FROM nonsale_types WHERE active = 1 ORDER BY sort, label').all(),
      customers: db.prepare("SELECT id, razao_social, nome_fantasia FROM customers WHERE status <> 'bloqueado' ORDER BY COALESCE(nome_fantasia, razao_social)").all(),
      note_threshold_cents: Number(s.out_note_threshold_cents) || 0,
      default_supplier: s.default_supplier || '',
    });
  });

  admin.post('/estoque/entrada', (req, res) => {
    const b = req.body || {};
    if (!Array.isArray(b.lines)) throw new BusinessError('Nenhum item informado.');
    const lines = b.lines.map((l) => {
      const cost = U.toCents(l.cost);
      if (l.cost === undefined || l.cost === null || String(l.cost).trim() === '' || !Number.isFinite(cost)) {
        throw new BusinessError('Informe o custo de todos os itens (pode ser 0 em bonificação, com observação).');
      }
      const opening = l.opening_cost !== undefined && String(l.opening_cost).trim() !== '' ? U.toCents(l.opening_cost) : null;
      if (opening !== null && !Number.isFinite(opening)) throw new BusinessError('Custo inicial inválido.');
      return { product_id: l.product_id, units: l.units, cost_cents: cost, cost_per: l.cost_per, opening_cost_cents: opening, opening_cost_per: l.opening_cost_per };
    });
    const results = inv.receive({
      lines,
      document: U.cleanText(b.document, 100),
      supplier: U.cleanText(b.supplier, 100),
      note: U.cleanText(b.note, 300),
      user: req.admin.name,
    });
    res.json({ results });
  });

  admin.post('/estoque/saida', (req, res) => {
    const b = req.body || {};
    if (!OUT_TYPES.includes(b.type)) throw new BusinessError('Escolha o destino da saída.');
    const results = inv.dispatch({
      type: b.type,
      lines: b.lines,
      locationId: b.location_id ? Number(b.location_id) : null,
      reasonId: b.reason_id ? Number(b.reason_id) : null,
      subtype: b.subtype || null,
      customerId: b.customer_id ? Number(b.customer_id) : null,
      document: U.cleanText(b.document, 100),
      note: U.cleanText(b.note, 300),
      user: req.admin.name,
      noteThresholdCents: Number(getSettings(db).out_note_threshold_cents) || 0,
    });
    res.json({ results });
  });

  admin.post('/estoque/inventario', (req, res) => {
    const b = req.body || {};
    if (!Array.isArray(b.counts) || b.counts.length === 0) throw new BusinessError('Nenhuma contagem informada.');
    res.json({ results: inv.inventoryCount({ counts: b.counts, note: U.cleanText(b.note, 300), user: req.admin.name }) });
  });

  admin.get('/estoque/sem-custo', (req, res) => {
    const products = db.prepare(`
      SELECT p.id, p.name, p.category, p.units_per_box, p.stock_units, p.barcode,
        (SELECT value_cents * 1.0 / quantity FROM stock_movements WHERE product_id = p.id AND type = 'entrada' AND quantity > 0
          AND value_cents IS NOT NULL ORDER BY id DESC LIMIT 1) AS last_entry_unit_cost
      FROM products p WHERE p.stock_units > 0 AND p.has_cost = 0 ORDER BY p.category, p.name`).all();
    res.json({ products });
  });

  admin.post('/estoque/custo-inicial', (req, res) => {
    const b = req.body || {};
    const cost = U.toCents(b.cost);
    if (b.cost === undefined || String(b.cost).trim() === '' || !Number.isFinite(cost)) throw new BusinessError('Informe o custo.');
    const r = inv.openingCost({ productId: Number(b.product_id), costCents: cost, costPer: b.cost_per, note: U.cleanText(b.note, 300), user: req.admin.name });
    res.json({ result: r });
  });

  admin.post('/estoque/movimentos/:id/estornar', (req, res) => {
    const r = inv.reverse({ movementId: idParam(req), reason: U.cleanText(req.body?.reason, 300), user: req.admin.name });
    res.json({ result: r });
  });

  const MOV_LABELS = {
    entrada: 'Entrada', saida_pedido: 'Venda B2B', transferencia: 'Transferência', perda: 'Perda',
    saida_sem_venda: 'Saída sem venda', sobra_inventario: 'Sobra de inventário', divergencia_inventario: 'Divergência de inventário',
    abertura_custo: 'Custo inicial', estorno: 'Estorno',
  };

  function movementQuery(qs) {
    const where = [];
    const params = [];
    if (qs.product_id) { where.push('m.product_id = ?'); params.push(Number(qs.product_id)); }
    if (qs.type) { where.push('m.type = ?'); params.push(String(qs.type)); }
    if (qs.from && T.isDate(String(qs.from))) { where.push('m.created_at >= ?'); params.push(T.utcStartOfLocalDay(String(qs.from))); }
    if (qs.to && T.isDate(String(qs.to))) { where.push('m.created_at < ?'); params.push(T.utcStartOfLocalDay(T.addDays(String(qs.to), 1))); }
    const sql = `
      SELECT m.*, ${T.sqlLocalDateTime('m.created_at')} AS created_local, p.name AS product_name, p.barcode, p.units_per_box,
        l.name AS location_name, r.name AS reason_name, nt.label AS subtype_label, COALESCE(c.nome_fantasia, c.razao_social) AS customer_name,
        o.type AS reverses_type, (SELECT x.id FROM stock_movements x WHERE x.reverses_movement_id = m.id) AS reversed_by
      FROM stock_movements m JOIN products p ON p.id = m.product_id
      LEFT JOIN locations l ON l.id = m.location_id
      LEFT JOIN loss_reasons r ON r.id = m.reason_id
      LEFT JOIN nonsale_types nt ON nt.key = m.subtype
      LEFT JOIN customers c ON c.id = m.customer_id
      LEFT JOIN stock_movements o ON o.id = m.reverses_movement_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY m.id DESC LIMIT ${Math.min(Number(qs.limit) || 500, 5000)}`;
    return db.prepare(sql).all(...params);
  }

  admin.get('/estoque/movimentos', (req, res) => res.json({ movements: movementQuery(req.query) }));

  admin.get('/estoque/movimentos.csv', (req, res) => {
    const csv = U.toCsv(movementQuery({ ...req.query, limit: 5000 }), [
      { label: 'id', value: 'id' },
      { label: 'data (Cuiabá)', value: 'created_local' },
      { label: 'tipo', value: (r) => MOV_LABELS[r.type] || r.type },
      { label: 'estorno de', value: 'reverses_movement_id' },
      { label: 'produto', value: 'product_name' },
      { label: 'codigo_barras', value: 'barcode' },
      { label: 'quantidade_un', value: 'quantity' },
      { label: 'saldo_apos_un', value: 'balance_after' },
      { label: 'custo_unitario', value: (r) => (r.unit_cost_cents === null ? '' : U.centsToBr(r.unit_cost_cents)) },
      { label: 'valor', value: (r) => (r.value_cents === null ? 'sem custo' : U.centsToBr(r.value_cents)) },
      { label: 'valor_apos', value: (r) => (r.value_after_cents === null ? '' : U.centsToBr(r.value_after_cents)) },
      { label: 'receita', value: (r) => (r.revenue_cents === null ? '' : U.centsToBr(r.revenue_cents)) },
      { label: 'destino/motivo', value: (r) => r.location_name || r.reason_name || r.subtype_label || '' },
      { label: 'cliente', value: 'customer_name' },
      { label: 'pedido', value: 'order_id' },
      { label: 'fornecedor', value: 'supplier' },
      { label: 'documento', value: 'document' },
      { label: 'observacao', value: 'note' },
      { label: 'usuario', value: 'created_by' },
    ]);
    res.type('text/csv').attachment('movimentacoes.csv').send(csv);
  });

  // ---------- admin: relatórios ----------
  const REPORTS = {
    posicao: (q) => reports.position(q.date),
    conciliacao: (q) => reports.reconciliation(q.from, q.to),
    vendas: (q) => reports.sales(q.from, q.to),
    perdas: (q) => reports.losses(q.from, q.to),
    transferencias: (q) => reports.transfers(q.from, q.to),
    dre: (q) => finance.dre(q.from, q.to),
    dfc: (q) => finance.dfc(q.from, q.to),
    bancos: (q) => bank.report(q.from, q.to),
    fluxo: (q) => cashflow.report(q.days),
  };
  function reportParams(qs) {
    const today = T.localDate();
    const [mFrom] = T.monthBounds(T.localMonth());
    const date = T.isDate(String(qs.date || '')) ? String(qs.date) : today;
    const from = T.isDate(String(qs.from || '')) ? String(qs.from) : mFrom;
    const to = T.isDate(String(qs.to || '')) ? String(qs.to) : today;
    if (from > to) throw new BusinessError('A data inicial é depois da final.');
    const days = [30, 60, 90, 180].includes(Number(qs.dias)) ? Number(qs.dias) : 90;
    return { date, from, to, days };
  }
  admin.get('/relatorios/:tipo', async (req, res) => {
    const fn = REPORTS[req.params.tipo];
    if (!fn) throw new BusinessError('Relatório não encontrado.', 404);
    const params = reportParams(req.query);
    if (req.params.tipo === 'dre' || req.params.tipo === 'dfc') recurring.generate();
    const report = fn(params);
    const format = req.query.formato;
    if (format === 'xlsx' || format === 'csv') {
      const { buffer, filename, type } = await exportReport(report, format, `${req.params.tipo}-${req.params.tipo === 'posicao' ? params.date : `${params.from}_${params.to}`}`);
      return res.type(type).attachment(filename).send(buffer);
    }
    res.json({ report, params });
  });

  // ---------- admin: pedidos ----------
  admin.get('/pedidos', (req, res) => {
    const status = req.query.status;
    const rows = db.prepare(`
      SELECT o.*, c.razao_social, c.nome_fantasia, c.cnpj, c.telefone,
        (SELECT COUNT(*) FROM order_items WHERE order_id = o.id) AS item_count
      FROM orders o JOIN customers c ON c.id = o.customer_id
      WHERE o.deleted_at IS NULL ${status ? 'AND o.status = ?' : ''}
      ORDER BY CASE o.status WHEN 'novo' THEN 0 WHEN 'confirmado' THEN 1 WHEN 'separado' THEN 2 ELSE 3 END, o.id DESC
      LIMIT 300`).all(...(status ? [status] : []));
    res.json({ orders: rows });
  });

  admin.get('/pedidos/:id', (req, res) => {
    const order = loadOrder(idParam(req));
    if (!order) throw new BusinessError('Pedido não encontrado.', 404);
    res.json({ order });
  });

  // Excluir pedido (mesmo entregue): estorna o estoque, apaga a conta a receber dele e desfaz a
  // conciliação bancária dessa conta, se houver. Só para quem tem a permissão.
  admin.delete('/pedidos/:id', (req, res) => {
    if (!req.admin.can_delete_orders) throw new BusinessError('Você não tem permissão para excluir pedidos.', 403);
    const id = idParam(req);
    const result = db.transaction(() => {
      inv.deleteOrder({ orderId: id, user: req.admin.name, reason: req.body?.reason });
      const entries = db.prepare('SELECT id, paid_date FROM fin_entries WHERE order_id = ?').all(id);
      let unlinked = 0;
      for (const e of entries) {
        unlinked += db.prepare("UPDATE bank_transactions SET status = 'pendente', entry_id = NULL, link_type = NULL, note = NULL WHERE entry_id = ?").run(e.id).changes;
        db.prepare('DELETE FROM fin_entries WHERE id = ?').run(e.id);
      }
      return { receivables_removed: entries.length, received_removed: entries.filter((e) => e.paid_date).length, bank_unlinked: unlinked };
    })();
    res.json({ ok: true, ...result });
  });

  admin.get('/pedidos/:id/pdf', async (req, res) => {
    const order = loadOrder(idParam(req));
    if (!order) throw new BusinessError('Pedido não encontrado.', 404);
    await sendOrderPdf(res, order);
  });

  admin.post('/pedidos/:id/status', (req, res) => {
    const id = idParam(req);
    inv.changeStatus({ orderId: id, status: req.body?.status, user: req.admin.name, adminNotes: req.body?.admin_notes });
    if (req.body?.status === 'entregue') receivables.onDelivered(id);
    res.json({ order: loadOrder(id) });
  });

  admin.put('/pedidos/:id/itens', (req, res) => {
    const id = idParam(req);
    inv.editOrderItems({ orderId: id, changes: req.body?.changes || [] });
    res.json({ order: loadOrder(id) });
  });

  // ---------- admin: integração com o CPlug (teste de conexão) ----------
  // As credenciais ficam só nas variáveis do servidor; a tela sabe apenas se estão preenchidas.
  let cplugLast = null;
  const cplugEnv = () => ({ empresa: process.env.CPLUG_EMPRESA, usuario: process.env.CPLUG_USUARIO, senha: process.env.CPLUG_SENHA });
  admin.get('/integracoes/cplug', (req, res) => {
    const e = cplugEnv();
    res.json({
      configured: { empresa: !!e.empresa, usuario: !!e.usuario, senha: !!e.senha },
      last: cplugLast && { date: cplugLast.date, fetched_at: cplugLast.fetched_at, error: cplugLast.error || null, stores: cplugLast.stores || [] },
    });
  });
  admin.post('/integracoes/cplug/testar', async (req, res) => {
    const date = T.isDate(String(req.body?.date || '')) ? String(req.body.date) : T.localDate();
    try {
      cplugLast = await cplug.fetchDay({ date, ...cplugEnv() });
    } catch (e) {
      cplugLast = { date, fetched_at: new Date().toISOString(), error: e.message, stores: [], pages: e.pages || [] };
    }
    const { pages, ...result } = cplugLast;
    res.json({ ...result, pages_count: (pages || []).length });
  });
  // Diagnóstico para mandar ao Claude: o resultado e as páginas lidas, sem senha, usuário nem códigos de segurança.
  admin.get('/integracoes/cplug/diagnostico', (req, res) => {
    if (!cplugLast) throw new BusinessError('Faça um teste de conexão antes.');
    res.attachment(`diagnostico-cplug-${cplugLast.date}.json`);
    res.type('application/json').send(JSON.stringify(cplugLast, null, 1));
  });

  // Diagnóstico do caixa do CPlug (só leitura): abre os relatórios de caixa de cada loja num dia e
  // guarda o que veio, para definir a conferência do dinheiro. Nada é alterado no CPlug.
  let cplugCash = null;
  admin.post('/integracoes/cplug/caixa', async (req, res) => {
    const date = T.isDate(String(req.body?.date || '')) ? String(req.body.date) : T.addDays(T.localDate(), -1);
    try {
      cplugCash = await cplug.exploreCash({ date, ...cplugEnv() });
    } catch (e) {
      cplugCash = { date, fetched_at: new Date().toISOString(), error: e.message, stores: [], pages: e.pages || [] };
    }
    const { pages, ...result } = cplugCash;
    res.json({
      date: result.date, error: result.error || null, menu: result.menu || [], pages_count: (pages || []).length,
      stores: (result.stores || []).map((st) => ({
        name: st.name, errors: st.errors,
        probes: st.probes.map((p) => ({ path: p.path, status: p.page.status, title: p.page.title,
          found: (p.result || p.page).tables.length + (p.result || p.page).data.length,
          rows: [...(p.result || p.page).tables.map((t) => t.rows_count), ...(p.result || p.page).data.map((d) => d.count)].reduce((a, b) => a + b, 0),
          submitted: !!p.submitted, pdf: p.pdf ? { bytes: p.pdf.bytes, is_pdf: p.pdf.is_pdf } : null })),
      })),
    });
  });
  // Procura (só lendo) a tela do CPlug que mostra o reforço digitado na abertura do caixa. Roda em segundo plano
  // (leva alguns minutos) e devolve um RESUMO pronto; a tela consulta o andamento.
  let cplugSearch = null; let cplugSearchRun = null;
  const searchState = () => ({ running: !!cplugSearchRun, started_at: cplugSearchRun ? cplugSearchRun.started_at : null,
    date: cplugSearch ? cplugSearch.date : null, finished_at: cplugSearch ? cplugSearch.fetched_at : null,
    summary: cplugSearch ? cplug.summarizeSearch(cplugSearch) : null });
  admin.get('/integracoes/cplug/caixa/procurar', (req, res) => res.json(searchState()));
  admin.post('/integracoes/cplug/caixa/procurar', (req, res) => {
    const date = T.isDate(String(req.body?.date || '')) ? String(req.body.date) : T.addDays(T.localDate(), -1);
    if (!cplugSearchRun) {
      cplugSearchRun = { started_at: new Date().toISOString() };
      cplug.searchCash({ date, ...cplugEnv() })
        .then((r) => { cplugSearch = r; })
        .catch((e) => { cplugSearch = { date, fetched_at: new Date().toISOString(), error: e.message, found: [], stores: [], pages: e.pages || [] }; })
        .finally(() => { cplugSearchRun = null; });
    }
    res.json(searchState());
  });
  admin.get('/integracoes/cplug/caixa/procurar/diagnostico', (req, res) => {
    if (!cplugSearch) throw new BusinessError('Rode a procura antes.');
    res.attachment(`procura-reforco-cplug-${cplugSearch.date}.json`);
    res.type('application/json').send(JSON.stringify(cplugSearch, null, 1));
  });
  // Configuração fiscal do CPlug (só leitura): Configurações Fiscais, ficha de alguns produtos e XML de uma NF-e.
  let cplugFiscal = null; let cplugFiscalRun = null;
  const fiscalState = () => ({ running: !!cplugFiscalRun, started_at: cplugFiscalRun ? cplugFiscalRun.started_at : null,
    finished_at: cplugFiscal ? cplugFiscal.fetched_at : null, error: cplugFiscal ? cplugFiscal.error || null : null,
    summary: cplugFiscal && !cplugFiscal.error ? (cplugFiscal.empresas ? { ...cplugFiscal, pages: undefined } : cplug.summarizeFiscal(cplugFiscal)) : null });
  admin.get('/integracoes/cplug/fiscal', (req, res) => res.json(fiscalState()));
  admin.post('/integracoes/cplug/fiscal', (req, res) => {
    const nfeNumero = /^\d{1,9}$/.test(String(req.body?.nfe || '')) ? String(req.body.nfe) : '11';
    const nfeChave = /^\d{44}$/.test(String(req.body?.chave || '')) ? String(req.body.chave) : '';
    if (!cplugFiscalRun) {
      cplugFiscalRun = { started_at: new Date().toISOString() };
      (req.body?.modo === 'completa' ? cplug.auditFiscal({ ...cplugEnv() }) : cplug.exploreFiscal({ nfeNumero, nfeChave, ...cplugEnv() }))
        .then((r) => { cplugFiscal = r; })
        .catch((e) => { cplugFiscal = { fetched_at: new Date().toISOString(), error: e.message, stores: [], pages: e.pages || [] }; })
        .finally(() => { cplugFiscalRun = null; });
    }
    res.json(fiscalState());
  });
  admin.get('/integracoes/cplug/fiscal/diagnostico', (req, res) => {
    if (!cplugFiscal) throw new BusinessError('Rode a leitura fiscal antes.');
    res.attachment('cplug-configuracao-fiscal.json');
    res.type('application/json').send(JSON.stringify(cplugFiscal, null, 1));
  });
  // Correção fiscal dos produtos no CPlug (ICMS-ST). SIMULAR só lê (o Claude pode rodar). APLICAR e DESFAZER: só o dono,
  // logado no painel (a chave do Claude não alcança), um produto por vez, com o texto de confirmação.
  const FISCAL_ALVO_PADRAO = { abas: [1], icms: '(SN) Substituição Tributaria 22011000, 21050010 CST 060, 08119000',
    pis: '(SN) Substituição Tributaria 22011000, CST 060, 08119000', cfop: '5405', confirmado_pelo_contador: false };
  const fiscalAlvo = () => { try { return { ...FISCAL_ALVO_PADRAO, ...JSON.parse(getSettings(db).cplug_fiscal_alvo || '{}') }; } catch { return { ...FISCAL_ALVO_PADRAO }; } };
  const setSetting = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
  // Custo e preço dos produtos no CPlug (só leitura da ficha) + CMV estimado pelas vendas reais de cada loja.
  // Não grava nada no financeiro: é a base para o orçamento (o dono decide o % do CMV).
  let costsRun = null;
  const costsSaved = () => { try { return JSON.parse(getSettings(db).cplug_custos || 'null'); } catch { return null; } };
  function costsReport(days) {
    const r = costsSaved();
    if (!r) return null;
    const sum = cplug.summarizeCosts(r);
    const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
    const byCode = new Map(); const byName = new Map();
    for (const p of sum.produtos) {
      if (!p.custo_cents) continue;
      if (p.codigo) byCode.set(String(p.codigo).trim(), p);
      byName.set(norm(p.nome), p);
    }
    const until = T.localDate(); const from = T.addDays(until, -(days - 1));
    const rows = db.prepare(`SELECT s.id AS store_id, COALESCE(l.name, s.name) AS loja, d.code, d.name, SUM(d.quantity) AS qty, SUM(d.value_cents) AS value_cents
      FROM cplug_daily_products d JOIN int_stores s ON s.id = d.store_id LEFT JOIN locations l ON l.id = s.location_id
      WHERE d.date BETWEEN ? AND ? GROUP BY s.id, d.code, d.name`).all(from, until);
    const lojas = new Map(); const faltam = new Map();
    for (const x of rows) {
      const L = lojas.get(x.store_id) || { loja: x.loja, vendas_cents: 0, vendas_com_custo_cents: 0, custo_cents: 0 };
      L.vendas_cents += x.value_cents;
      const p = (x.code && byCode.get(String(x.code).trim())) || byName.get(norm(x.name));
      if (p && x.qty > 0) { L.vendas_com_custo_cents += x.value_cents; L.custo_cents += Math.round(p.custo_cents * x.qty); } else if (x.value_cents > 0) {
        const f = faltam.get(x.name) || { nome: x.name, vendas_cents: 0 }; f.vendas_cents += x.value_cents; faltam.set(x.name, f);
      }
      lojas.set(x.store_id, L);
    }
    const lojasOut = [...lojas.values()].map((L) => ({ ...L,
      cobertura_pct: L.vendas_cents ? Math.round((L.vendas_com_custo_cents / L.vendas_cents) * 1000) / 10 : 0,
      cmv_pct: L.vendas_com_custo_cents ? Math.round((L.custo_cents / L.vendas_com_custo_cents) * 1000) / 10 : null }));
    return { ...sum, periodo: { from, until, days }, lojas: lojasOut,
      vendidos_sem_custo: [...faltam.values()].sort((a, b) => b.vendas_cents - a.vendas_cents).slice(0, 30) };
  }
  admin.get('/integracoes/cplug/custos', (req, res) => {
    const days = Math.min(Math.max(Number(req.query.dias) || 30, 7), 365);
    res.json({ running: !!costsRun, started_at: costsRun?.started_at || null, report: costsReport(days) });
  });
  admin.post('/integracoes/cplug/custos', (req, res) => {
    if (!costsRun) {
      costsRun = { started_at: new Date().toISOString() };
      cplug.readProductCosts({ ...cplugEnv() })
        .then((r) => setSetting('cplug_custos', JSON.stringify(r)))
        .catch((e) => setSetting('cplug_custos', JSON.stringify({ fetched_at: new Date().toISOString(), error: e.message, produtos: [], erros: [e.message] })))
        .finally(() => { costsRun = null; });
    }
    res.json({ running: true, started_at: costsRun.started_at });
  });
  const fiscalBackups = () => { try { return JSON.parse(getSettings(db).cplug_fiscal_backups || '[]'); } catch { return []; } };
  let fiscalPlan = null; let fiscalPlanRun = null;
  admin.get('/integracoes/cplug/fiscal/produtos', (req, res) => res.json({ alvo: fiscalAlvo(), running: !!fiscalPlanRun, plan: fiscalPlan,
    aplicados: fiscalBackups().map(({ antes, ...b }) => b).slice(-50) }));
  admin.put('/integracoes/cplug/fiscal/produtos/alvo', (req, res) => {
    if (req.admin.via_api) return res.status(403).json({ error: 'Só o dono muda o alvo.' });
    const b = req.body || {};
    const abas = (Array.isArray(b.abas) ? b.abas : [1]).map(Number).filter((n) => [1, 2].includes(n));
    const alvo = { abas: abas.length ? abas : [1], icms: String(b.icms || '').trim(), pis: String(b.pis || '').trim(), cfop: String(b.cfop || '').trim(),
      confirmado_pelo_contador: !!b.confirmado_pelo_contador };
    setSetting('cplug_fiscal_alvo', JSON.stringify(alvo));
    res.json({ alvo: fiscalAlvo() });
  });
  admin.post('/integracoes/cplug/fiscal/produtos/simular', (req, res) => {
    if (!fiscalPlanRun) {
      fiscalPlanRun = { started_at: new Date().toISOString() };
      cplug.planProductFiscal({ alvo: fiscalAlvo(), ...cplugEnv() })
        .then((r) => { fiscalPlan = r; })
        .catch((e) => { fiscalPlan = { fetched_at: new Date().toISOString(), error: e.message, produtos: [] }; })
        .finally(() => { fiscalPlanRun = null; });
    }
    res.json({ running: true, started_at: fiscalPlanRun.started_at });
  });
  const applyGuard = (req) => {
    if (req.admin.via_api) return 'A chave do Claude não altera o CPlug: só o dono, logado no painel.';
    if (String(req.body?.confirmar || '').trim().toUpperCase() !== 'ALTERAR NO CPLUG') return 'Digite ALTERAR NO CPLUG para confirmar.';
    return null;
  };
  admin.post('/integracoes/cplug/fiscal/produtos/aplicar', async (req, res) => {
    const bad = applyGuard(req); if (bad) return res.status(403).json({ error: bad });
    const alvo = fiscalAlvo();
    if (!alvo.confirmado_pelo_contador) return res.status(400).json({ error: 'Marque antes que o contador confirmou o grupo de ICMS, o de PIS/COFINS e o CFOP.' });
    const id = String(req.body?.id || '');
    const r = await cplug.applyProductFiscal({ id, alvo, ...cplugEnv() });
    if (!r.nada_a_fazer) {
      const all = fiscalBackups();
      all.push({ n: (all.at(-1)?.n || 0) + 1, quando: new Date().toISOString(), por: req.admin.name, id: r.id, nome: r.nome, tipo: 'aplicar',
        conferido: r.conferido, mudancas: r.mudancas.map((m) => ({ aba: m.aba, campo: m.campo, de: m.de_txt, para: m.para_txt })), antes: r.antes });
      setSetting('cplug_fiscal_backups', JSON.stringify(all.slice(-300)));
    }
    const { antes, ...out } = r;
    res.json(out);
  });
  admin.post('/integracoes/cplug/fiscal/produtos/desfazer', async (req, res) => {
    const bad = applyGuard(req); if (bad) return res.status(403).json({ error: bad });
    const all = fiscalBackups();
    const b = all.find((x) => x.n === Number(req.body?.n) && x.tipo === 'aplicar');
    if (!b) return res.status(404).json({ error: 'Alteração não encontrada.' });
    const r = await cplug.applyProductFiscal({ id: b.id, restorePairs: b.antes, ...cplugEnv() });
    all.push({ n: all.at(-1).n + 1, quando: new Date().toISOString(), por: req.admin.name, id: b.id, nome: b.nome, tipo: 'desfazer', de_n: b.n,
      conferido: r.diferencas_inesperadas.length === 0, mudancas: [] });
    setSetting('cplug_fiscal_backups', JSON.stringify(all.slice(-300)));
    const { antes, ...out } = r;
    res.json(out);
  });
  admin.get('/integracoes/cplug/caixa/diagnostico', (req, res) => {
    if (!cplugCash) throw new BusinessError('Rode o diagnóstico do caixa antes.');
    res.attachment(`diagnostico-cplug-caixa-${cplugCash.date}.json`);
    res.type('application/json').send(JSON.stringify(cplugCash, null, 1));
  });

  // ---------- admin: automação do CPlug (rotina, lojas, de-para) ----------
  admin.get('/integracoes/cplug/automacao', (req, res) => {
    res.json({
      configured: sync.configured(),
      auto: db.prepare("SELECT value FROM settings WHERE key = 'cplug_auto'").get()?.value !== '0',
      running: sync.isRunning(),
      runs: db.prepare("SELECT * FROM sync_runs WHERE source = 'cplug' ORDER BY id DESC LIMIT 15").all(),
      stores: db.prepare(`SELECT s.*, l.name AS location_name, (SELECT MAX(date) FROM cplug_daily_totals t WHERE t.store_id = s.id) AS last_date
        FROM int_stores s LEFT JOIN locations l ON l.id = s.location_id WHERE s.source = 'cplug' ORDER BY s.name`).all(),
      locations: db.prepare("SELECT id, name FROM locations WHERE kind = 'loja' AND active = 1 ORDER BY name").all(),
      products: db.prepare('SELECT status, COUNT(*) n FROM cplug_products GROUP BY status').all(),
    });
  });
  admin.put('/integracoes/cplug/automacao', (req, res) => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('cplug_auto', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(req.body?.auto ? '1' : '0');
    res.json({ ok: true });
  });
  admin.post('/integracoes/cplug/buscar', async (req, res) => {
    const date = T.isDate(String(req.body?.date || '')) ? String(req.body.date) : T.localDate();
    const r = await sync.run([date], 'manual');
    if (r.busy) throw new BusinessError('Já existe uma busca em andamento. Tente de novo em 1 minuto.', 409);
    res.json({ run: r });
  });
  // Histórico de vendas do CPlug (só leitura do CPlug; grava as vendas por dia como a busca normal, sem o caixa).
  admin.post('/integracoes/cplug/historico', (req, res) => {
    const to = T.isDate(String(req.body?.to || '')) ? String(req.body.to) : T.addDays(T.localDate(), -1);
    const from = T.isDate(String(req.body?.from || '')) ? String(req.body.from) : T.addDays(to, -89);
    if (from > to) throw new BusinessError('A data inicial é depois da final.');
    if (to >= T.localDate()) throw new BusinessError('Use só dias já encerrados.');
    if (T.addDays(from, 400) < to) throw new BusinessError('Escolha um período de até 400 dias.');
    if (!sync.configured()) throw new BusinessError('Faltam as variáveis do CPlug no servidor.');
    const r = sync.startHistory(from, to);
    if (r.busy) throw new BusinessError('Já existe uma busca de histórico em andamento.', 409);
    res.json(r);
  });
  admin.get('/integracoes/cplug/historico', (req, res) => {
    const h = sync.historyStatus();
    const days = db.prepare('SELECT MIN(date) AS first, MAX(date) AS last, COUNT(DISTINCT date) AS n FROM cplug_daily_totals').get();
    res.json({ history: h, saved: days });
  });
  admin.put('/integracoes/lojas/:id', (req, res) => {
    const id = idParam(req);
    const loc = req.body?.location_id ? db.prepare("SELECT id FROM locations WHERE id = ? AND kind = 'loja'").get(Number(req.body.location_id)) : null;
    if (req.body?.location_id && !loc) throw new BusinessError('Loja inválida.');
    if (loc && db.prepare('SELECT 1 FROM int_stores WHERE location_id = ? AND id <> ? AND source = (SELECT source FROM int_stores WHERE id = ?)').get(loc.id, id, id)) {
      throw new BusinessError('Essa loja já está ligada a outra empresa do CPlug.');
    }
    const r = db.prepare('UPDATE int_stores SET location_id = ? WHERE id = ?').run(loc ? loc.id : null, id);
    if (!r.changes) throw new BusinessError('Loja não encontrada.', 404);
    res.json({ ok: true });
  });
  admin.get('/integracoes/cplug/produtos', (req, res) => {
    const st = ['pendente', 'sugerido', 'confirmado', 'ignorar'].includes(req.query.status) ? req.query.status : null;
    res.json({
      items: db.prepare(`SELECT c.*, p.name AS product_name,
          (SELECT COALESCE(SUM(d.quantity), 0) FROM cplug_daily_products d WHERE d.code = c.code AND d.name = c.name) AS sold_qty
        FROM cplug_products c LEFT JOIN products p ON p.id = c.product_id
        ${st ? 'WHERE c.status = ?' : ''} ORDER BY CASE c.status WHEN 'pendente' THEN 0 WHEN 'sugerido' THEN 1 WHEN 'confirmado' THEN 2 ELSE 3 END, c.name`).all(...(st ? [st] : [])),
      products: db.prepare('SELECT id, name, product_type, category FROM products WHERE active = 1 ORDER BY name').all(),
    });
  });
  admin.put('/integracoes/cplug/produtos/:id', (req, res) => {
    const id = idParam(req);
    const status = req.body?.status === 'ignorar' ? 'ignorar' : 'confirmado';
    const productId = status === 'ignorar' ? null : Number(req.body?.product_id) || null;
    if (status === 'confirmado' && (!productId || !db.prepare('SELECT 1 FROM products WHERE id = ?').get(productId))) {
      throw new BusinessError('Escolha o produto do cadastro.');
    }
    const r = db.prepare('UPDATE cplug_products SET product_id = ?, status = ? WHERE id = ?').run(productId, status, id);
    if (!r.changes) throw new BusinessError('Item não encontrado.', 404);
    res.json({ ok: true });
  });
  admin.post('/integracoes/cplug/produtos/confirmar-sugestoes', (req, res) => {
    const r = db.prepare("UPDATE cplug_products SET status = 'confirmado' WHERE status = 'sugerido' AND product_id IS NOT NULL").run();
    res.json({ confirmed: r.changes });
  });

  // ---------- admin: vendas das lojas (o que o CPlug guardou) ----------
  // Histórico do caixa (relatório Movimento de Caixa do CPlug), desde caixa_desde (13/12/2026). Só leitura.
  admin.get('/lojas/caixas', (req, res) => {
    const yesterday = T.addDays(T.localDate(), -1);
    const to = T.isDate(String(req.query.to || '')) ? String(req.query.to) : yesterday;
    let from = T.isDate(String(req.query.from || '')) ? String(req.query.from) : sync.cashSince();
    if (from > to) from = to;
    if (T.addDays(from, 366) < to) throw new BusinessError('Escolha um período de até 1 ano.');
    const stores = conciliacao.report({ from, to, locationId: req.query.location_id || null }).map((s) => ({
      location_id: s.location_id, name: s.name, has_cplug: s.has_cplug, caixa_ops: s.caixa_ops,
      days: s.days.filter((d) => d.caixa).map((d) => ({ date: d.date, caixa: d.caixa, cplug_dinheiro: d.cplug ? d.cplug.dinheiro : null })),
    }));
    const runs = db.prepare("SELECT * FROM sync_runs WHERE source = 'cplug_caixa' OR (source = 'cplug' AND kind = 'fechamento') ORDER BY id DESC LIMIT 5").all();
    res.json({ from, to, since: sync.cashSince(), missing: sync.missingCashDays(), running: !!sync.isRunning(), runs, stores });
  });
  admin.post('/lojas/caixas/buscar', (req, res) => {
    if (sync.isRunning()) throw new BusinessError('Já existe uma busca do CPlug em andamento. Tente de novo em alguns minutos.', 409);
    let dates = sync.missingCashDays();
    if (T.isDate(String(req.body?.date || ''))) dates = [String(req.body.date)];
    if (!dates.length) return res.json({ started: false, dates });
    dates = dates.slice(0, 10);
    sync.runCash(dates, 'manual').catch(() => {});
    res.json({ started: true, dates });
  });
  admin.get('/lojas/vendas', (req, res) => {
    const date = T.isDate(String(req.query.date || '')) ? String(req.query.date) : T.localDate();
    const lastWeek = T.addDays(date, -7);
    const stores = db.prepare(`SELECT s.id, s.name, s.cnpj, l.name AS location_name FROM int_stores s LEFT JOIN locations l ON l.id = s.location_id
      WHERE s.source = 'cplug' AND s.active = 1 ORDER BY COALESCE(l.name, s.name)`).all().map((s) => {
      const tot = db.prepare('SELECT * FROM cplug_daily_totals WHERE store_id = ? AND date = ?').get(s.id, date);
      const prev = db.prepare('SELECT products_cents FROM cplug_daily_totals WHERE store_id = ? AND date = ?').get(s.id, lastWeek);
      return {
        ...s, date, total_cents: tot ? (tot.products_cents ?? tot.payments_cents ?? 0) : null, fetched_at: tot ? tot.fetched_at : null,
        items: tot ? tot.item_count : 0, other_cents: tot ? tot.other_cents : 0, last_week_cents: prev ? prev.products_cents : null,
        payments: db.prepare('SELECT method, value_cents FROM cplug_daily_payments WHERE store_id = ? AND date = ? ORDER BY value_cents DESC').all(s.id, date),
        top: db.prepare(`SELECT d.name, d.quantity, d.value_cents, p.name AS product_name FROM cplug_daily_products d
          LEFT JOIN cplug_products c ON c.code = d.code AND c.name = d.name AND c.status = 'confirmado' LEFT JOIN products p ON p.id = c.product_id
          WHERE d.store_id = ? AND d.date = ? ORDER BY d.value_cents DESC LIMIT 10`).all(s.id, date),
      };
    });
    const last = db.prepare("SELECT * FROM sync_runs WHERE source = 'cplug' ORDER BY id DESC LIMIT 1").get();
    res.json({ date, stores, last_run: last || null });
  });

  // Vendas por produto de cada loja num período (base para o pedido de reposição). Só leitura.
  // Por dia e por produto do CPlug, com o produto do cadastro (de-para confirmado) e as unidades por caixa.
  admin.get('/lojas/vendas/produtos', (req, res) => {
    const to = T.isDate(String(req.query.to || '')) ? String(req.query.to) : T.addDays(T.localDate(), -1);
    let from = T.isDate(String(req.query.from || '')) ? String(req.query.from) : T.addDays(to, -27);
    if (from > to) from = to;
    if (T.addDays(from, 366) < to) throw new BusinessError('Escolha um período de até 1 ano.');
    const stores = db.prepare(`SELECT s.id, s.name, s.location_id, l.name AS location_name FROM int_stores s LEFT JOIN locations l ON l.id = s.location_id
      WHERE s.source = 'cplug' AND s.active = 1 ${req.query.location_id ? 'AND s.location_id = ?' : ''} ORDER BY COALESCE(l.name, s.name)`)
      .all(...(req.query.location_id ? [Number(req.query.location_id)] : [])).map((s) => {
        const days = db.prepare('SELECT date FROM cplug_daily_totals WHERE store_id = ? AND date BETWEEN ? AND ? ORDER BY date').all(s.id, from, to).map((d) => d.date);
        const rows = db.prepare(`SELECT d.code, d.name, p.id AS product_id, p.sku, p.name AS product_name, p.category, p.units_per_box,
            SUM(d.quantity) AS quantity, SUM(d.value_cents) AS value_cents, COUNT(DISTINCT d.date) AS days_sold,
            json_group_array(json_array(d.date, d.quantity)) AS by_day
          FROM cplug_daily_products d
          LEFT JOIN cplug_products c ON c.code = d.code AND c.name = d.name AND c.status = 'confirmado' LEFT JOIN products p ON p.id = c.product_id
          WHERE d.store_id = ? AND d.date BETWEEN ? AND ? GROUP BY d.code, d.name ORDER BY quantity DESC`).all(s.id, from, to)
          .map((r) => ({ ...r, by_day: JSON.parse(r.by_day) }));
        return { ...s, days_with_data: days.length, first_day: days[0] || null, last_day: days[days.length - 1] || null, products: rows };
      });
    res.json({ from, to, stores });
  });

  // ---------- admin: integração com a Rede (maquininhas) — teste ----------
  let redeLast = null;
  admin.get('/integracoes/rede', (req, res) => {
    const c = rede.config();
    res.json({
      configured: { client_id: !!c.clientId, client_secret: !!c.clientSecret, usuario: !!c.usuario, senha: !!c.senha }, ambiente: c.ambiente,
      pvs: c.ambiente === 'sandbox' ? rede.SANDBOX_PVS : c.pvs,
      last: redeLast && { ...redeLast, log: undefined },
    });
  });
  admin.post('/integracoes/rede/testar', async (req, res) => {
    const date = T.isDate(String(req.body?.date || '')) ? String(req.body.date) : T.localDate();
    const pv = String(req.body?.pv || '').replace(/\D/g, '');
    if (!pv) throw new BusinessError('Informe o número do estabelecimento (PV).');
    redeLast = await rede.fetchSales({ date, pv });
    res.json({ ...redeLast, log: undefined, sales: undefined, sample: redeLast.sales.slice(0, 3) });
  });
  admin.get('/integracoes/rede/diagnostico', (req, res) => {
    if (!redeLast) throw new BusinessError('Faça um teste de conexão antes.');
    res.attachment(`diagnostico-rede-${redeLast.date}.json`);
    res.type('application/json').send(JSON.stringify(redeLast, null, 1));
  });

  // ---------- admin: cadastro das lojas (ficha de cada unidade) ----------
  admin.get('/lojas/cadastro', (req, res) => {
    res.json({ stores: stores.list({ all: true }), cplug_stores: stores.cplugStores(), statuses: stores.STATUSES });
  });
  admin.post('/lojas/cadastro', (req, res) => res.status(201).json({ store: stores.save(null, req.body || {}, { create: true }) }));
  admin.put('/lojas/cadastro/:id', (req, res) => res.json({ store: stores.save(idParam(req), req.body || {}) }));

  // ---------- admin: painel executivo ----------
  admin.get('/executivo', (req, res) => res.json(executive.overview()));

  // ---------- admin: registro de alterações ----------
  admin.get('/registro', (req, res) => {
    const q = req.query;
    res.json(audit.list({ from: T.isDate(String(q.from || '')) ? q.from : null, to: T.isDate(String(q.to || '')) ? q.to : null,
      area: q.area || null, user: q.user || null, q: q.q ? String(q.q).slice(0, 80) : null, onlyOk: q.erros !== '1' }));
  });

  // ---------- admin: feriados (dia útil) ----------
  admin.get('/feriados', (req, res) => {
    const year = Number(req.query.year) || Number(T.localDate().slice(0, 4));
    res.json({ year, holidays: holidays.list(year), extras: holidays.getExtras() });
  });
  admin.put('/feriados', (req, res) => {
    const list = Array.isArray(req.body?.extras) ? req.body.extras : [];
    for (const x of list) {
      if (!/^(\d{4}-)?\d{2}-\d{2}$/.test(String(x?.date || ''))) throw new BusinessError(`Data inválida: ${x?.date || '(vazia)'}. Use AAAA-MM-DD, ou MM-DD para todo ano.`);
    }
    holidays.setExtras(list);
    db.prepare("INSERT INTO settings (key, value) VALUES ('feriados_extras', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(holidays.getExtras()));
    res.json({ extras: holidays.getExtras() });
  });

  // ---------- admin: Santander (extrato pela API oficial, com o e-CNPJ A1) ----------
  const santander = require('./santander');
  let santanderLast = null;
  admin.get('/integracoes/santander', (req, res) => {
    const conexoes = santander.configs().map((c) => ({
      nome: c.name, prefixo: c.prefix, ambiente: c.ambiente,
      configured: { client_id: !!c.clientId, client_secret: !!c.clientSecret, cert: !!c.pfxBase64, senha: !!c.senha, contas: c.accounts.map((a) => a.label) },
      cert_check: c.pfxBase64 ? santander.certCheck(c) : null,
    }));
    res.json({
      ...conexoes[0], conexoes,
      auto: db.prepare("SELECT value FROM settings WHERE key = 'santander_auto'").get()?.value !== '0',
      runs: db.prepare("SELECT * FROM sync_runs WHERE source = 'santander' ORDER BY id DESC LIMIT 10").all(),
      has_diagnostic: !!santanderLast,
    });
  });
  admin.post('/integracoes/santander/buscar', async (req, res) => {
    const days = Math.max(1, Math.min(90, Number(req.body?.days) || 7));
    santanderLast = await santanderSync.run({ days, kind: 'manual', user: req.admin.name });
    if (santanderLast.busy) throw new BusinessError('Já existe uma busca do Santander em andamento.');
    res.json({ ...santanderLast, log: undefined });
  });
  admin.put('/integracoes/santander/automacao', (req, res) => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('santander_auto', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(req.body?.auto ? '1' : '0');
    res.json({ auto: !!req.body?.auto });
  });
  // Parte pública do e-CNPJ (arquivo .cer em Base64) para enviar ao Portal do Desenvolvedor. Sem a chave privada.
  admin.get('/integracoes/santander/certificado-publico', (req, res) => {
    const list = santander.configs();
    const cfg = list[Math.max(0, Math.min(list.length - 1, (Number(req.query.c) || 1) - 1))];
    let pub;
    try { pub = santander.publicCert(cfg); } catch (e) { throw new BusinessError(e.message); }
    const nome = String(pub.subject || 'certificado').split(':')[0].normalize('NFD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'certificado';
    res.attachment(`${nome}.cer`);
    res.type('application/x-x509-ca-cert').send(pub.pem);
  });
  admin.get('/integracoes/santander/diagnostico', (req, res) => {
    if (!santanderLast) throw new BusinessError('Faça uma busca antes.');
    res.attachment('diagnostico-santander.json');
    res.type('application/json').send(JSON.stringify(santanderLast, null, 1));
  });

  // ---------- admin: Getnet — Extrato Eletrônico (arquivo TXT diário; por enquanto enviado pela tela) ----------
  const getnetEE = require('./getnet').createGetnet(db);
  admin.get('/integracoes/getnet', (req, res) => res.json({ ...getnetEE.status(), sftp: getnetSync.status() }));
  admin.post('/integracoes/getnet/buscar', async (req, res) => {
    const r = await getnetSync.run({ kind: 'manual', user: req.admin.name });
    if (r.busy) throw new BusinessError('Já existe uma busca da Getnet em andamento.');
    res.json(r);
  });
  admin.put('/integracoes/getnet/automacao', (req, res) => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('getnet_auto', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(req.body?.auto ? '1' : '0');
    res.json({ auto: !!req.body?.auto });
  });
  admin.post('/integracoes/getnet/importar', (req, res) => {
    const files = (Array.isArray(req.body?.files) ? req.body.files : []).slice(0, 60);
    if (!files.length) throw new BusinessError('Escolha ao menos um arquivo do Extrato Eletrônico (.txt).');
    const results = files.map((f) => {
      const name = U.cleanText(f.name, 120) || 'extrato-getnet.txt';
      try { return getnetEE.importFile({ name, buffer: Buffer.from(String(f.data || ''), 'base64'), user: req.admin.name }); } catch (e) { return { file: name, error: e.message }; }
    });
    res.json({ results });
  });

  // ---------- admin: WhatsApp dos sócios (só envia, só para o grupo escolhido) ----------
  const waSetting = (k, d) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? d;
  const waSet = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
  admin.get('/integracoes/whatsapp', async (req, res) => {
    const st = whatsapp.status();
    let qrImage = null;
    if (st.qr) qrImage = await require('qrcode').toDataURL(st.qr, { margin: 1, width: 280 });
    res.json({
      ...st, qr: undefined, qr_image: qrImage,
      config: { diario: waSetting('whatsapp_diario', '0') === '1', semanal: waSetting('whatsapp_semanal', '0') === '1', hora: Number(waSetting('whatsapp_hora', '8')) },
      history: waRotina.history(20),
      lojas: db.prepare("SELECT id, name FROM locations WHERE kind = 'loja' AND active = 1 ORDER BY name").all(),
    });
  });
  admin.post('/integracoes/whatsapp/conectar', async (req, res) => {
    await whatsapp.connect();
    // espera um pouco o QR Code (ou a reconexão) para a tela já mostrar
    for (let i = 0; i < 16 && ['conectando'].includes(whatsapp.status().status); i += 1) await new Promise((r) => setTimeout(r, 500));
    res.json({ status: whatsapp.status().status });
  });
  admin.post('/integracoes/whatsapp/desconectar', async (req, res) => { await whatsapp.disconnect(); res.json({ ok: true }); });
  admin.get('/integracoes/whatsapp/grupos', async (req, res) => {
    try { res.json({ groups: await whatsapp.groups({ refresh: req.query.refresh === '1' }) }); } catch (e) { throw new BusinessError(e.message); }
  });
  admin.put('/integracoes/whatsapp/config', (req, res) => {
    const b = req.body || {};
    if (b.grupo_id !== undefined) {
      try { whatsapp.setTarget(b.grupo_id ? String(b.grupo_id) : null, U.cleanText(b.grupo_nome, 120)); } catch (e) { throw new BusinessError(e.message); }
    }
    if (b.diario !== undefined) waSet('whatsapp_diario', b.diario ? '1' : '0');
    if (b.semanal !== undefined) waSet('whatsapp_semanal', b.semanal ? '1' : '0');
    if (b.hora !== undefined) {
      const h = Number(b.hora);
      if (!Number.isInteger(h) || h < 6 || h > 20) throw new BusinessError('Horário entre 6 e 20 horas.');
      waSet('whatsapp_hora', h);
    }
    res.json({ ok: true, target: whatsapp.target() });
  });
  const waText = (tipo, data) => {
    try {
      if (tipo === 'semanal') return relatorioSocios.weeklyText(data);
      return relatorioSocios.dailyText(data);
    } catch (e) { throw new BusinessError(e.message); }
  };
  const waRef = (tipo, data) => {
    const today = require('./time').localDate();
    if (tipo === 'semanal') {
      if (data) return data;
      const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
      return require('./time').addDays(today, -((dow + 6) % 7) - 7); // segunda da semana passada
    }
    return data || require('./time').addDays(today, -1);
  };
  admin.put('/integracoes/whatsapp/contatos', (req, res) => {
    try { res.json({ contacts: whatsapp.setContacts(req.body?.contatos) }); } catch (e) { throw new BusinessError(e.message); }
  });
  // Relatório curto do caixa de uma loja num dia (lê o fechamento do CPlug se ainda não tiver sido lido)
  const cashLojaDia = (q) => {
    const data = String(q.data || '');
    if (!require('./time').isDate(data)) throw new BusinessError('Escolha o dia.');
    if (data > require('./time').localDate()) throw new BusinessError('Escolha hoje ou um dia passado.');
    return { data, loja: Number(q.loja), today: data === require('./time').localDate() };
  };
  // Relatório do caixa (texto + imagem com tabela). Hoje: atualiza as vendas e lê o caixa ao vivo no CPlug, sem guardar
  // (o fechamento da madrugada guarda o definitivo); a leitura de hoje vale 5 min (prévia e envio usam a mesma).
  let liveCache = null;
  async function cashReport(loja, data, today) {
    const opts = {};
    if (today) {
      if (!liveCache || liveCache.date !== data || Date.now() - liveCache.at > 5 * 60000) {
        await sync.run([data], 'manual'); // se já houver busca em andamento, usa as vendas já guardadas
        let live;
        try { live = await sync.peekCash(data); } catch (e) { throw new BusinessError(`Caixa do CPlug: ${e.message}`); }
        liveCache = { date: data, at: Date.now(), live, now: new Date(Date.now() - 4 * 3600e3).toISOString().slice(11, 16) };
      }
      opts.live = liveCache.live; opts.now = liveCache.now;
    }
    try {
      const img = relatorioSocios.cashImage(data, loja, opts);
      return { text: relatorioSocios.cashText(data, loja, opts), png: img.png, caption: img.caption, found: today ? true : relatorioSocios.cashDay(data, loja).found };
    } catch (e) { throw new BusinessError(e.message); }
  }
  async function ensureCash(loja, data) {
    let r; try { r = relatorioSocios.cashDay(data, loja); } catch (e) { throw new BusinessError(e.message); }
    if (r.found) return false;
    const run = await sync.runCash([data], 'manual');
    if (run && run.busy) throw new BusinessError('Já existe uma busca do CPlug em andamento. Tente de novo em 1 minuto.');
    return true;
  }
  admin.get('/integracoes/whatsapp/caixa', async (req, res) => {
    const { data, loja, today } = cashLojaDia(req.query);
    const fetched = !today && req.query.buscar === '1' ? await ensureCash(loja, data) : false;
    const r = await cashReport(loja, data, today);
    res.json({ text: r.text, image: `data:image/png;base64,${r.png.toString('base64')}`, caption: r.caption, found: r.found, partial: today, fetched });
  });
  admin.post('/integracoes/whatsapp/caixa/enviar', async (req, res) => {
    const b = req.body || {};
    const { data, loja, today } = cashLojaDia(b);
    if (!today) {
      await ensureCash(loja, data);
      if (!relatorioSocios.cashDay(data, loja).found) throw new BusinessError('Não consegui ler o caixa desse dia no CPlug (veja Lojas → Caixas).');
    }
    const rep = await cashReport(loja, data, today);
    const to = ['grupo', 'contato'].includes(b.para) ? b.para : 'eu';
    const asText = b.formato === 'texto';
    const r = await waRotina.send({ kind: 'caixa', ref: `${data}#${loja}`, text: asText ? rep.text : rep.caption, image: asText ? null : rep.png, to, number: b.numero, user: req.admin.name });
    if (!r.ok) throw new BusinessError(r.error);
    res.json(r);
  });
  admin.get('/integracoes/whatsapp/previa', (req, res) => {
    const tipo = req.query.tipo === 'semanal' ? 'semanal' : 'diario';
    const ref = waRef(tipo, req.query.data);
    res.json({ tipo, ref, text: waText(tipo, ref) });
  });
  admin.post('/integracoes/whatsapp/enviar', async (req, res) => {
    const b = req.body || {};
    const tipo = b.tipo === 'semanal' ? 'semanal' : 'diario';
    const ref = waRef(tipo, b.data);
    const to = b.para === 'grupo' ? 'grupo' : 'eu';
    const r = await waRotina.send({ kind: to === 'eu' ? 'teste' : tipo, ref, text: waText(tipo, ref), to, user: req.admin.name });
    if (!r.ok) throw new BusinessError(r.error);
    res.json(r);
  });

  // ---------- admin: Rede — rotina diária (guarda as vendas) ----------
  admin.get('/integracoes/rede/rotina', (req, res) => {
    res.json({
      configured: redeSync.configured(), running: !!redeSync.isRunning(),
      auto: db.prepare("SELECT value FROM settings WHERE key = 'rede_auto'").get()?.value !== '0',
      runs: db.prepare("SELECT * FROM sync_runs WHERE source = 'rede' ORDER BY id DESC LIMIT 10").all(),
      days: db.prepare('SELECT pv, date, sales, fee_cents, fetched_at FROM rede_days ORDER BY date DESC, pv LIMIT 20').all(),
    });
  });
  admin.post('/integracoes/rede/rotina/buscar', async (req, res) => {
    const from = String(req.body?.from || ''); const to = String(req.body?.to || '');
    let dates;
    if (T.isDate(from) && T.isDate(to) && from <= to) {
      dates = [];
      for (let d = from; d <= to && dates.length < 62; d = T.addDays(d, 1)) dates.push(d);
    } else dates = redeSync.lastDays(new Date(), 3);
    const r = await redeSync.run(dates, 'manual');
    if (r.busy) throw new BusinessError('Já existe uma busca da Rede em andamento.');
    res.json(r);
  });
  admin.put('/integracoes/rede/rotina/automacao', (req, res) => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('rede_auto', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(req.body?.auto ? '1' : '0');
    res.json({ auto: !!req.body?.auto });
  });

  // ---------- admin: conferência diária CPlug × Rede × Itaú ----------
  admin.get('/conferencia', (req, res) => {
    const to = T.isDate(String(req.query.to || '')) ? String(req.query.to) : T.addDays(T.localDate(), -1);
    const from = T.isDate(String(req.query.from || '')) ? String(req.query.from) : `${to.slice(0, 7)}-01`;
    if (from > to) throw new BusinessError('A data inicial é depois da final.');
    if (T.addDays(from, 92) < to) throw new BusinessError('Escolha um período de até 3 meses.');
    res.json({ from, to, stores: conciliacao.report({ from, to, locationId: req.query.location_id || null }) });
  });

  // ---------- admin: Itaú (extrato e saldo pela API oficial) ----------
  let itauLast = null;
  const itauCert = require('./itau-cert');
  const daysLeft = (d) => (d ? Math.floor((Date.parse(`${d}T23:59:59Z`) - Date.now()) / 86400000) : null);
  const itauCredentials = () => db.prepare('SELECT id, label, cnpj, client_id, valid_to, accounts, client_secret IS NOT NULL AS has_secret, created_at, created_by FROM itau_credentials WHERE active = 1 ORDER BY id').all()
    .map((r) => ({ ...r, client_id_full: r.client_id, client_id: `${String(r.client_id).slice(0, 4)}…${String(r.client_id).slice(-4)}`, days_left: daysLeft(r.valid_to),
      accounts: String(r.accounts || '').split(/[,;]+/).map((x) => x.trim()).filter(Boolean) }));
  admin.get('/integracoes/itau', (req, res) => {
    const c = itau.config();
    const auto = db.prepare("SELECT value FROM settings WHERE key = 'itau_auto'").get()?.value !== '0';
    res.json({
      configured: { client_id: !!c.clientId, client_secret: !!c.clientSecret, contas: c.accounts.map((a) => a.label) },
      certificate: itau.certInfo(c), auto,
      credentials: itauCredentials(),
      store_accounts: db.prepare("SELECT name, cnpj, itau_account FROM locations WHERE kind = 'loja' AND active = 1 AND itau_account IS NOT NULL ORDER BY name").all(),
      runs: db.prepare("SELECT * FROM sync_runs WHERE source = 'itau' ORDER BY id DESC LIMIT 10").all(),
      has_diagnostic: !!itauLast,
    });
  });
  // Gera o certificado com o Client ID e o token temporário da planilha do Itaú e guarda a credencial.
  admin.post('/integracoes/itau/certificado', async (req, res) => {
    const b = req.body || {};
    const clientId = String(b.client_id || '').trim();
    const token = String(b.token || '').trim();
    if (!clientId || !token) throw new BusinessError('Informe o Client ID e o token temporário da planilha do Itaú.');
    const accounts = (Array.isArray(b.accounts) ? b.accounts : String(b.accounts || '').split(/[,;]+/)).map((x) => String(x).trim()).filter(Boolean);
    for (const a of accounts) if (!itau.parseAccount(a)) throw new BusinessError(`Conta inválida: ${a}. Use agência/conta-dígito, ex.: 1364/97535-7.`);
    if (!accounts.length) throw new BusinessError('Escolha ao menos uma conta para esta credencial.');
    let out;
    try {
      out = await itauCert.requestCertificate({ clientId, token, organization: b.organization, city: b.city, state: b.state, country: b.country || 'BR',
        insecure: process.env.ITAU_TLS_INSECURE === '1' });
    } catch (e) {
      throw new BusinessError(e.message);
    }
    const cnpj = U.onlyDigits(b.cnpj || '') || null;
    db.prepare(`INSERT INTO itau_credentials (label, cnpj, client_id, client_secret, key_pem, cert_pem, valid_to, accounts, active, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(client_id) DO UPDATE SET label = excluded.label, cnpj = excluded.cnpj, client_secret = COALESCE(excluded.client_secret, itau_credentials.client_secret),
        key_pem = excluded.key_pem, cert_pem = excluded.cert_pem, valid_to = excluded.valid_to, accounts = excluded.accounts, active = 1, created_by = excluded.created_by`)
      .run(U.cleanText(b.label, 80) || null, cnpj, clientId, out.clientSecret ? itauCert.seal(out.clientSecret) : null, itauCert.seal(out.keyPem), out.certPem, out.validTo,
        accounts.join(','), req.admin.name);
    // teste do acesso (o Itaú avisa que as permissões podem levar até 2 dias úteis para liberar)
    let tokenOk = false; let tokenError = null;
    if (out.clientSecret) {
      try {
        await itau.createClient({ cred: { clientId, clientSecret: out.clientSecret, certPem: out.certPem, keyPem: out.keyPem, accounts } }).getToken();
        tokenOk = true;
      } catch (e) { tokenError = e.message; }
    }
    res.status(201).json({ ok: true, valid_to: out.validTo, secret_received: !!out.clientSecret, token_ok: tokenOk, token_error: tokenError, credentials: itauCredentials() });
  });
  admin.put('/integracoes/itau/certificado/:id', (req, res) => {
    const accounts = (Array.isArray(req.body?.accounts) ? req.body.accounts : String(req.body?.accounts || '').split(/[,;]+/)).map((x) => String(x).trim()).filter(Boolean);
    for (const a of accounts) if (!itau.parseAccount(a)) throw new BusinessError(`Conta inválida: ${a}.`);
    db.prepare('UPDATE itau_credentials SET accounts = ?, label = COALESCE(?, label) WHERE id = ?').run(accounts.join(','), U.cleanText(req.body?.label, 80) || null, idParam(req));
    res.json({ credentials: itauCredentials() });
  });
  admin.delete('/integracoes/itau/certificado/:id', (req, res) => {
    db.prepare('UPDATE itau_credentials SET active = 0 WHERE id = ?').run(idParam(req));
    res.json({ credentials: itauCredentials() });
  });
  admin.post('/integracoes/itau/buscar', async (req, res) => {
    const days = Math.max(1, Math.min(90, Number(req.body?.days) || 7));
    itauLast = await itauSync.run({ days, kind: 'manual', user: req.admin.name });
    if (itauLast.busy) throw new BusinessError('Já existe uma busca do Itaú em andamento. Tente de novo em instantes.');
    res.json({ ...itauLast, log: undefined });
  });
  admin.put('/integracoes/itau/automacao', (req, res) => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('itau_auto', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(req.body?.auto ? '1' : '0');
    res.json({ auto: !!req.body?.auto });
  });
  admin.get('/integracoes/itau/diagnostico', (req, res) => {
    if (!itauLast) throw new BusinessError('Faça uma busca antes.');
    res.attachment('diagnostico-itau.json');
    res.type('application/json').send(JSON.stringify(itauLast, null, 1));
  });

  // ---------- admin: Rede — Opt-in (pedido de acesso aos extratos) ----------
  const optinList = () => { try { return JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'rede_optin'").get()?.value || '[]'); } catch { return []; } };
  const optinSave = (list) => db.prepare("INSERT INTO settings (key, value) VALUES ('rede_optin', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify(list.slice(0, 30)));
  let optinLast = null;
  admin.get('/integracoes/rede/optin', (req, res) => {
    const c = rede.config();
    res.json({ matriz: c.ambiente === 'sandbox' ? rede.SANDBOX_PVS[0] : (c.pvs[0] || ''), filiais: c.ambiente === 'sandbox' ? [] : c.pvs.slice(1),
      requests: optinList().map((x) => ({ ...x, status_label: redeOptin.statusLabel(x.status) })), has_diagnostic: !!optinLast });
  });
  admin.post('/integracoes/rede/optin', async (req, res) => {
    const c = rede.config();
    const matriz = String(req.body?.matriz || c.pvs[0] || '').replace(/\D/g, '');
    const tipo = req.body?.tipo === 'PARCIAL' ? 'PARCIAL' : 'TOTAL';
    const filiais = tipo === 'PARCIAL' ? c.pvs.filter((p) => p !== matriz) : [];
    optinLast = await redeOptin.requestAccess({ matriz, tipo, filiais });
    if (!optinLast.error) {
      optinSave([{ request_id: optinLast.request_id, matriz, tipo, status: optinLast.status, created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
        checked_at: null, ambiente: optinLast.ambiente }, ...optinList()]);
    }
    res.json({ ...optinLast, log: undefined, docs: undefined });
  });
  admin.post('/integracoes/rede/optin/:id/consultar', async (req, res) => {
    const id = String(req.params.id);
    optinLast = await redeOptin.checkAccess({ requestId: id });
    if (!optinLast.error) {
      optinSave(optinList().map((x) => (String(x.request_id) === id ? { ...x, status: optinLast.status, checked_at: new Date().toISOString().slice(0, 19).replace('T', ' ') } : x)));
    }
    res.json({ ...optinLast, log: undefined, status_label: redeOptin.statusLabel(optinLast.status) });
  });
  admin.get('/integracoes/rede/optin/diagnostico', (req, res) => {
    if (!optinLast) throw new BusinessError('Faça o pedido (ou a consulta) antes.');
    res.attachment('diagnostico-rede-optin.json');
    res.type('application/json').send(JSON.stringify(optinLast, null, 1));
  });

  // ---------- admin: análises do negócio ----------
  admin.get('/analises', (req, res) => {
    const { from, to } = reportParams(req.query);
    res.json(analytics.overview(from, to));
  });

  // ---------- admin: CRM (visitas e contatos) ----------
  admin.get('/crm', (req, res) => {
    const q = req.query;
    res.json({ interactions: crm.list({ customerId: q.customer_id, kind: q.kind, from: q.from, to: q.to, q: q.q }), kinds: crm.KINDS });
  });
  admin.get('/crm/resumo', (req, res) => {
    const days = [15, 30, 60, 90].includes(Number(req.query.dias)) ? Number(req.query.dias) : 30;
    res.json(crm.summary({ days }));
  });
  admin.post('/crm', (req, res) => res.status(201).json({ id: crm.create(req.body || {}, req.admin.name) }));
  admin.put('/crm/:id', (req, res) => {
    crm.update(idParam(req), req.body || {});
    res.json({ ok: true });
  });
  admin.delete('/crm/:id', (req, res) => {
    crm.remove(idParam(req));
    res.json({ ok: true });
  });

  // ---------- admin: clientes ----------
  // Prazo de recebimento: vazio = padrão da Config.; -1 = não gera conta a receber (loja própria).
  function readPaymentDays(v) {
    if (v === undefined || v === null || String(v).trim() === '') return null;
    const days = Number(v);
    if (!Number.isInteger(days) || days < -1 || days > 365) throw new BusinessError('Prazo de recebimento inválido.');
    return days;
  }
  // null = todas as linhas; lista = só as escolhidas ("Tipo" ou "Tipo|Linha").
  function readAllowedLines(value) {
    if (value === null || value === undefined) return null;
    if (!Array.isArray(value)) throw new BusinessError('Linhas liberadas inválidas.');
    const list = [...new Set(value.map((v) => U.cleanText(v, 120)).filter(Boolean))];
    if (!list.length) throw new BusinessError('Libere ao menos uma linha para o cliente (ou todas).');
    return JSON.stringify(list);
  }

  admin.get('/clientes', (req, res) => {
    const customers = db.prepare(`
      SELECT c.*, (SELECT COUNT(*) FROM orders WHERE customer_id = c.id AND status <> 'cancelado') AS order_count,
        (SELECT MAX(created_at) FROM orders WHERE customer_id = c.id) AS last_order_at
      FROM customers c ORDER BY CASE c.status WHEN 'pendente' THEN 0 ELSE 1 END, c.razao_social`).all()
      .map(({ password_hash, ...c }) => ({ ...c, allowed_lines: parseAllowedLines(c.allowed_lines) }));
    res.json({ customers });
  });

  admin.post('/clientes', (req, res) => {
    const b = req.body || {};
    const cnpj = U.onlyDigits(b.cnpj);
    if (!U.isValidDoc(cnpj)) throw new BusinessError('CNPJ ou CPF inválido. Confira os números.');
    if (!U.cleanText(b.razao_social)) throw new BusinessError('Informe a razão social (ou o nome, se for CPF).');
    if (!b.senha || String(b.senha).length < 6) throw new BusinessError('Defina uma senha inicial (mín. 6 caracteres).');
    if (db.prepare('SELECT 1 FROM customers WHERE cnpj = ?').get(cnpj)) throw new BusinessError(`${U.docLabel(cnpj)} já cadastrado.`, 409);
    const info = db.prepare(`
      INSERT INTO customers (cnpj, razao_social, nome_fantasia, contato, telefone, email, endereco, cidade, password_hash, status, notes, allowed_lines, payment_days)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ativo', ?, ?, ?)`).run(
      cnpj, U.cleanText(b.razao_social, 150), U.cleanText(b.nome_fantasia, 150), U.cleanText(b.contato, 100),
      U.cleanText(b.telefone, 30), U.cleanText(b.email, 150), U.cleanText(b.endereco, 300), U.cleanText(b.cidade, 100),
      hashPassword(b.senha), U.cleanText(b.notes, 500), readAllowedLines(b.allowed_lines), readPaymentDays(b.payment_days),
    );
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  });

  admin.put('/clientes/:id', (req, res) => {
    const id = idParam(req);
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    if (!c) throw new BusinessError('Cliente não encontrado.', 404);
    const b = req.body || {};
    const status = b.status ?? c.status;
    if (!['pendente', 'ativo', 'bloqueado'].includes(status)) throw new BusinessError('Situação inválida.');
    const val = (k, max) => (b[k] !== undefined ? U.cleanText(b[k], max) : c[k]);
    db.prepare(`
      UPDATE customers SET razao_social = ?, nome_fantasia = ?, contato = ?, telefone = ?, email = ?, endereco = ?,
        cidade = ?, status = ?, notes = ? WHERE id = ?`).run(
      val('razao_social', 150) || c.razao_social, val('nome_fantasia', 150), val('contato', 100), val('telefone', 30),
      val('email', 150), val('endereco', 300), val('cidade', 100), status, val('notes', 500), id,
    );
    if (b.payment_days !== undefined) db.prepare('UPDATE customers SET payment_days = ? WHERE id = ?').run(readPaymentDays(b.payment_days), id);
    if (b.allowed_lines !== undefined) {
      db.prepare('UPDATE customers SET allowed_lines = ? WHERE id = ?').run(readAllowedLines(b.allowed_lines), id);
    }
    if (b.senha) {
      if (String(b.senha).length < 6) throw new BusinessError('A senha precisa ter ao menos 6 caracteres.');
      db.prepare('UPDATE customers SET password_hash = ? WHERE id = ?').run(hashPassword(b.senha), id);
      sessions.revokeAll('customer', id);
    }
    if (status === 'bloqueado') sessions.revokeAll('customer', id);
    res.json({ ok: true });
  });

  // ---------- admin: configurações e usuários ----------
  const EDITABLE_SETTINGS = ['store_name', 'store_subtitle', 'whatsapp', 'min_order_cents', 'auto_approve_customers',
    'order_notice', 'out_note_threshold_cents', 'default_supplier', 'b2b_payment_days'];

  admin.get('/config', (req, res) => res.json({ settings: getSettings(db) }));

  admin.put('/config', (req, res) => {
    const b = req.body || {};
    const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    if (b.min_order !== undefined) {
      const cents = U.toCents(b.min_order);
      b.min_order_cents = Number.isFinite(cents) && cents > 0 ? cents : 0;
    }
    if (b.out_note_threshold !== undefined) {
      const cents = U.toCents(b.out_note_threshold);
      b.out_note_threshold_cents = Number.isFinite(cents) && cents > 0 ? cents : 0;
    }
    for (const key of EDITABLE_SETTINGS) {
      if (b[key] === undefined) continue;
      let value = String(b[key]).slice(0, 500);
      if (key === 'whatsapp') value = U.onlyDigits(value);
      if (key === 'auto_approve_customers') value = b[key] === true || b[key] === '1' ? '1' : '0';
      if (key === 'b2b_payment_days') {
        const days = Number(b[key]);
        if (!Number.isInteger(days) || days < 0 || days > 365) throw new BusinessError('Prazo de recebimento inválido (0 a 365 dias).');
        value = String(days);
      }
      upsert.run(key, value);
    }
    res.json({ settings: getSettings(db) });
  });

  // Locais (lojas) e motivos de perda. Não são apagados: desative para esconder.
  admin.get('/locais', (req, res) => res.json({ locations: db.prepare('SELECT * FROM locations ORDER BY kind, name').all() }));
  admin.post('/locais', (req, res) => {
    const name = U.cleanText(req.body?.name, 80);
    if (!name) throw new BusinessError('Informe o nome da loja.');
    const info = db.prepare("INSERT INTO locations (name, kind, description) VALUES (?, 'loja', ?)").run(name, U.cleanText(req.body?.description, 200));
    accounts.ensureCash({ id: Number(info.lastInsertRowid), name });
    res.status(201).json({ ok: true });
  });
  admin.put('/locais/:id', (req, res) => {
    const id = idParam(req);
    const l = db.prepare('SELECT * FROM locations WHERE id = ?').get(id);
    if (!l) throw new BusinessError('Local não encontrado.', 404);
    if (l.kind === 'camara' && req.body?.active === false) throw new BusinessError('A câmara não pode ser desativada.');
    db.prepare('UPDATE locations SET name = ?, description = ?, active = ? WHERE id = ?').run(
      U.cleanText(req.body?.name, 80) || l.name,
      req.body?.description !== undefined ? U.cleanText(req.body.description, 200) : l.description,
      req.body?.active === undefined ? l.active : (req.body.active ? 1 : 0), id,
    );
    res.json({ ok: true });
  });
  admin.get('/motivos', (req, res) => res.json({ reasons: db.prepare('SELECT * FROM loss_reasons ORDER BY active DESC, sort, name').all() }));
  admin.post('/motivos', (req, res) => {
    const name = U.cleanText(req.body?.name, 80);
    if (!name) throw new BusinessError('Informe o motivo.');
    const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 s FROM loss_reasons WHERE sort < 99').get().s;
    db.prepare('INSERT INTO loss_reasons (name, requires_note, sort) VALUES (?, ?, ?)').run(name, req.body?.requires_note ? 1 : 0, sort);
    res.status(201).json({ ok: true });
  });
  admin.put('/motivos/:id', (req, res) => {
    const id = idParam(req);
    const r = db.prepare('SELECT * FROM loss_reasons WHERE id = ?').get(id);
    if (!r) throw new BusinessError('Motivo não encontrado.', 404);
    db.prepare('UPDATE loss_reasons SET name = ?, requires_note = ?, active = ? WHERE id = ?').run(
      U.cleanText(req.body?.name, 80) || r.name,
      req.body?.requires_note === undefined ? r.requires_note : (req.body.requires_note ? 1 : 0),
      req.body?.active === undefined ? r.active : (req.body.active ? 1 : 0), id,
    );
    res.json({ ok: true });
  });

  // Tipos de saída sem venda (brinde, parceria…). Não são apagados: desative para esconder.
  admin.get('/tipos-saida', (req, res) => res.json({ types: db.prepare('SELECT * FROM nonsale_types ORDER BY active DESC, sort, label').all() }));
  admin.post('/tipos-saida', (req, res) => {
    const label = U.cleanText(req.body?.label, 80);
    if (!label) throw new BusinessError('Informe o nome do tipo de saída.');
    const key = label.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || `tipo_${Date.now()}`;
    if (db.prepare('SELECT 1 FROM nonsale_types WHERE key = ? OR lower(label) = lower(?)').get(key, label)) throw new BusinessError('Esse tipo já existe.', 409);
    const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 s FROM nonsale_types').get().s;
    db.prepare('INSERT INTO nonsale_types (key, label, requires_note, sort) VALUES (?, ?, ?, ?)').run(key, label, req.body?.requires_note ? 1 : 0, sort);
    res.status(201).json({ ok: true, key });
  });
  admin.put('/tipos-saida/:key', (req, res) => {
    const t = db.prepare('SELECT * FROM nonsale_types WHERE key = ?').get(String(req.params.key));
    if (!t) throw new BusinessError('Tipo não encontrado.', 404);
    db.prepare('UPDATE nonsale_types SET label = ?, requires_note = ?, active = ? WHERE key = ?').run(
      U.cleanText(req.body?.label, 80) || t.label,
      req.body?.requires_note === undefined ? t.requires_note : (req.body.requires_note ? 1 : 0),
      req.body?.active === undefined ? t.active : (req.body.active ? 1 : 0), t.key,
    );
    res.json({ ok: true });
  });

  // ---------- financeiro (DRE / DFC) ----------
  admin.get('/financeiro/opcoes', (req, res) => {
    res.json({
      accounts: db.prepare('SELECT * FROM fin_accounts ORDER BY active DESC, kind DESC, sort, name').all(),
      dre_groups: DRE_GROUPS,
      dfc_activities: DFC_ACTIVITIES,
      locations: db.prepare("SELECT id, name FROM locations WHERE active = 1 ORDER BY kind, name").all(),
      cash_opening_cents: Number(getSettings(db).cash_opening_cents) || 0,
      intervals: INTERVALS,
      bank_accounts: db.prepare("SELECT id, name, type FROM bank_accounts WHERE active = 1 AND kind = 'corrente' ORDER BY CASE type WHEN 'banco' THEN 0 WHEN 'cofre' THEN 1 ELSE 2 END, name").all(),
    });
  });

  function readAccount(b, existing = {}) {
    const name = U.cleanText(b.name ?? existing.name, 80);
    if (!name) throw new BusinessError('Informe o nome da conta.');
    const kind = (b.kind ?? existing.kind) === 'receita' ? 'receita' : 'despesa';
    const dre = b.dre_group !== undefined ? (b.dre_group || null) : (existing.dre_group ?? null);
    if (dre && !DRE_GROUPS[dre]) throw new BusinessError('Linha da DRE inválida.');
    const dfc = b.dfc_activity !== undefined ? (b.dfc_activity || null) : (existing.dfc_activity ?? 'operacional');
    if (dfc && !DFC_ACTIVITIES[dfc]) throw new BusinessError('Atividade da DFC inválida.');
    const active = b.active === undefined ? (existing.active ?? 1) : (b.active ? 1 : 0);
    return { name, kind, dre_group: dre, dfc_activity: dfc, active };
  }
  admin.post('/financeiro/contas', (req, res) => {
    const a = readAccount(req.body || {});
    if (db.prepare('SELECT 1 FROM fin_accounts WHERE lower(name) = lower(?)').get(a.name)) throw new BusinessError('Já existe uma conta com esse nome.', 409);
    const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 s FROM fin_accounts').get().s;
    db.prepare('INSERT INTO fin_accounts (name, kind, dre_group, dfc_activity, active, sort) VALUES (@name, @kind, @dre_group, @dfc_activity, @active, @sort)')
      .run({ ...a, sort });
    res.status(201).json({ ok: true });
  });
  admin.put('/financeiro/contas/:id', (req, res) => {
    const id = idParam(req);
    const existing = db.prepare('SELECT * FROM fin_accounts WHERE id = ?').get(id);
    if (!existing) throw new BusinessError('Conta não encontrada.', 404);
    const a = readAccount(req.body || {}, existing);
    if (a.kind !== existing.kind && db.prepare('SELECT 1 FROM fin_entries WHERE account_id = ? LIMIT 1').get(id)) {
      throw new BusinessError('Esta conta já tem lançamentos: não dá para trocar entre receita e despesa.');
    }
    db.prepare('UPDATE fin_accounts SET name = @name, kind = @kind, dre_group = @dre_group, dfc_activity = @dfc_activity, active = @active WHERE id = @id')
      .run({ ...a, id });
    res.json({ ok: true });
  });
  admin.put('/financeiro/saldo-inicial', (req, res) => {
    const cents = U.toCents(req.body?.valor);
    if (!Number.isFinite(cents)) throw new BusinessError('Valor inválido.');
    db.prepare("INSERT INTO settings (key, value) VALUES ('cash_opening_cents', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(cents));
    res.json({ ok: true });
  });

  function readEntry(b) {
    const account = db.prepare('SELECT * FROM fin_accounts WHERE id = ?').get(Number(b.account_id));
    if (!account) throw new BusinessError('Escolha a conta.');
    const description = U.cleanText(b.description, 200) || account.name;
    const amount = U.toCents(b.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new BusinessError('Informe um valor maior que zero.');
    const date = (v, label, required = false) => {
      const d = String(v || '').trim();
      if (!d) { if (required) throw new BusinessError(`Informe a data de ${label}.`); return null; }
      if (!T.isDate(d)) throw new BusinessError(`Data de ${label} inválida.`);
      return d;
    };
    const loc = b.location_id ? db.prepare('SELECT id FROM locations WHERE id = ?').get(Number(b.location_id)) : null;
    return {
      account_id: account.id, description, amount_cents: amount,
      competence_date: date(b.competence_date, 'competência', true), due_date: date(b.due_date, 'vencimento'), paid_date: date(b.paid_date, 'pagamento'),
      location_id: loc ? loc.id : null, counterparty: U.cleanText(b.counterparty, 120), document: U.cleanText(b.document, 80), note: U.cleanText(b.note, 300),
      bank_account_id: bankAccountId(b.bank_account_id),
    };
  }
  admin.get('/financeiro/lancamentos', (req, res) => {
    recurring.generate();
    const q = req.query;
    const field = q.campo === 'pagamento' ? 'e.paid_date' : q.campo === 'vencimento' ? 'e.due_date' : 'e.competence_date';
    const where = [];
    const params = [];
    if (T.isDate(String(q.from || ''))) { where.push(`${field} >= ?`); params.push(String(q.from)); }
    if (T.isDate(String(q.to || ''))) { where.push(`${field} <= ?`); params.push(String(q.to)); }
    if (q.status === 'aberto') where.push('e.paid_date IS NULL');
    if (q.status === 'pago') where.push('e.paid_date IS NOT NULL');
    if (q.account_id) { where.push('e.account_id = ?'); params.push(Number(q.account_id)); }
    if (q.kind === 'receita' || q.kind === 'despesa') { where.push('a.kind = ?'); params.push(q.kind); }
    const entries = db.prepare(`
      SELECT e.*, a.name AS account_name, a.kind, l.name AS location_name, b.name AS bank_account_name
      FROM fin_entries e JOIN fin_accounts a ON a.id = e.account_id LEFT JOIN locations l ON l.id = e.location_id
      LEFT JOIN bank_accounts b ON b.id = e.bank_account_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${field} DESC, e.id DESC LIMIT 1000`).all(...params);
    // Em aberto: no período escolhido (mesmo campo de data) e no total, incluindo as parcelas dos meses seguintes.
    const periodWhere = [];
    const periodParams = [];
    if (T.isDate(String(q.from || ''))) { periodWhere.push(`${field} >= ?`); periodParams.push(String(q.from)); }
    if (T.isDate(String(q.to || ''))) { periodWhere.push(`${field} <= ?`); periodParams.push(String(q.to)); }
    const openSum = (extra, params) => Object.fromEntries(db.prepare(`SELECT a.kind, COALESCE(SUM(e.amount_cents), 0) v
      FROM fin_entries e JOIN fin_accounts a ON a.id = e.account_id
      WHERE e.paid_date IS NULL ${extra.map((w) => `AND ${w}`).join(' ')} GROUP BY a.kind`).all(...params).map((r) => [r.kind, r.v]));
    res.json({ entries, open: openSum(periodWhere, periodParams), open_all: openSum([], []) });
  });
  admin.post('/financeiro/lancamentos', (req, res) => {
    const e = readEntry(req.body || {});
    const info = db.prepare(`INSERT INTO fin_entries (account_id, description, amount_cents, competence_date, due_date, paid_date, location_id,
      counterparty, document, note, bank_account_id, created_by) VALUES (@account_id, @description, @amount_cents, @competence_date, @due_date, @paid_date,
      @location_id, @counterparty, @document, @note, @bank_account_id, @created_by)`).run({ ...e, created_by: req.admin.name });
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  });
  admin.put('/financeiro/lancamentos/:id', (req, res) => {
    const id = idParam(req);
    if (!db.prepare('SELECT 1 FROM fin_entries WHERE id = ?').get(id)) throw new BusinessError('Lançamento não encontrado.', 404);
    const e = readEntry(req.body || {});
    db.prepare(`UPDATE fin_entries SET account_id = @account_id, description = @description, amount_cents = @amount_cents,
      competence_date = @competence_date, due_date = @due_date, paid_date = @paid_date, location_id = @location_id,
      counterparty = @counterparty, document = @document, note = @note, bank_account_id = @bank_account_id,
      updated_at = datetime('now') WHERE id = @id`).run({ ...e, id });
    res.json({ ok: true });
  });
  // ---------- financeiro: contas (bancos, cofre, caixas) e transferências ----------
  admin.get('/financeiro/saldos', (req, res) => {
    const list = accounts.balances();
    res.json({ accounts: list, total_cents: list.filter((a) => a.in_total).reduce((s, a) => s + a.current_cents, 0), types: accounts.TYPES });
  });
  admin.post('/financeiro/contas-bancarias', (req, res) => res.status(201).json({ id: accounts.create(req.body || {}) }));
  admin.put('/financeiro/contas-bancarias/:id', (req, res) => {
    accounts.update(idParam(req), req.body || {});
    res.json({ ok: true });
  });
  admin.get('/financeiro/fluxo-futuro', (req, res) => {
    const days = [30, 60, 90, 180].includes(Number(req.query.dias)) ? Number(req.query.dias) : 90;
    res.json(cashflow.projection(days));
  });
  admin.get('/financeiro/transferencias', (req, res) => {
    res.json({ transfers: accounts.transfers({ from: req.query.from, to: req.query.to, accountId: Number(req.query.account_id) || null }) });
  });
  admin.post('/financeiro/transferencias', (req, res) => {
    const b = req.body || {};
    res.status(201).json({ id: accounts.transfer({ from: b.from_account_id, to: b.to_account_id, amount: b.amount, date: b.date, note: b.note, user: req.admin.name }) });
  });
  admin.delete('/financeiro/transferencias/:id', (req, res) => {
    accounts.removeTransfer(idParam(req));
    res.json({ ok: true });
  });

  // ---------- financeiro: contas recorrentes ----------
  admin.get('/financeiro/recorrentes', (req, res) => {
    recurring.generate();
    res.json({ recurrences: recurring.list() });
  });
  admin.post('/financeiro/recorrentes', (req, res) => {
    const b = req.body || {};
    const paid = String(b.paid_date || '').trim();
    if (paid && !T.isDate(paid)) throw new BusinessError('Data de pagamento inválida.');
    res.status(201).json({ id: recurring.create(b, req.admin.name, { firstPaidDate: paid || null }) });
  });
  admin.put('/financeiro/recorrentes/:id', (req, res) => {
    recurring.update(idParam(req), req.body || {});
    res.json({ ok: true });
  });
  admin.post('/financeiro/recorrentes/:id/encerrar', (req, res) => {
    res.json({ removed: recurring.stop(idParam(req)) });
  });

  const bankAccountId = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const a = db.prepare('SELECT id FROM bank_accounts WHERE id = ?').get(Number(v));
    if (!a) throw new BusinessError('Conta / caixa inválida.');
    return a.id;
  };
  admin.post('/financeiro/lancamentos/:id/pagar', (req, res) => {
    const id = idParam(req);
    const d = String(req.body?.paid_date || T.localDate());
    if (!T.isDate(d)) throw new BusinessError('Data inválida.');
    const r = db.prepare("UPDATE fin_entries SET paid_date = ?, bank_account_id = COALESCE(?, bank_account_id), updated_at = datetime('now') WHERE id = ?")
      .run(d, bankAccountId(req.body?.bank_account_id), id);
    if (!r.changes) throw new BusinessError('Lançamento não encontrado.', 404);
    res.json({ ok: true });
  });
  admin.delete('/financeiro/lancamentos/:id', (req, res) => {
    const r = db.prepare('DELETE FROM fin_entries WHERE id = ?').run(idParam(req));
    if (!r.changes) throw new BusinessError('Lançamento não encontrado.', 404);
    res.json({ ok: true });
  });

  // ---------- bancos: extratos OFX e conciliação ----------
  admin.get('/banco/contas', (req, res) => res.json({ accounts: bank.accounts() }));
  admin.put('/banco/contas/:id', (req, res) => {
    const id = idParam(req);
    const a = db.prepare('SELECT * FROM bank_accounts WHERE id = ?').get(id);
    if (!a) throw new BusinessError('Conta bancária não encontrada.', 404);
    db.prepare('UPDATE bank_accounts SET name = ?, active = ? WHERE id = ?')
      .run(U.cleanText(req.body?.name, 80) || a.name, req.body?.active === undefined ? a.active : (req.body.active ? 1 : 0), id);
    res.json({ ok: true });
  });
  admin.post('/banco/importar', (req, res) => {
    const files = (Array.isArray(req.body?.files) ? req.body.files : []).slice(0, 60).map((f) => ({
      name: U.cleanText(f.name, 120) || 'extrato.ofx',
      buffer: Buffer.from(String(f.data || ''), 'base64'),
    }));
    if (!files.length) throw new BusinessError('Escolha ao menos um arquivo OFX.');
    res.json({ results: bank.importFiles({ files, user: req.admin.name }) });
  });
  admin.get('/banco/transacoes', (req, res) => {
    res.json({ transactions: bank.listTransactions({ accountId: req.query.conta, status: req.query.status, from: req.query.from, to: req.query.to }) });
  });
  // Exporta o extrato guardado (API do banco ou OFX) em Excel, PDF, OFX ou CSV, para o contador.
  admin.get('/banco/exportar', async (req, res) => {
    const { exportStatement, FORMATS } = require('./bank-export');
    const format = FORMATS.includes(req.query.formato) ? req.query.formato : 'xlsx';
    const today = T.localDate();
    const from = T.isDate(String(req.query.from || '')) ? String(req.query.from) : `${today.slice(0, 7)}-01`;
    const to = T.isDate(String(req.query.to || '')) ? String(req.query.to) : today;
    if (from > to) throw new BusinessError('A data inicial é depois da final.');
    const accountId = req.query.conta ? Number(req.query.conta) : null;
    if (accountId && !db.prepare('SELECT 1 FROM bank_accounts WHERE id = ?').get(accountId)) throw new BusinessError('Conta bancária não encontrada.', 404);
    if (format === 'ofx' && !accountId) throw new BusinessError('O OFX é gerado por conta: escolha uma conta.');
    const f = await exportStatement(db, bank, { accountId, from, to, format, storeName: getSettings(db).store_name });
    res.attachment(f.name);
    res.type(f.type).send(f.body);
  });
  admin.post('/banco/transacoes/:id/conciliar', (req, res) => {
    res.json({ result: bank.conciliate(idParam(req), req.body || {}, req.admin.name) });
  });
  admin.post('/banco/conciliar-lote', (req, res) => {
    res.json(bank.conciliateMany({ ids: req.body?.ids, accountId: req.body?.account_id || null, user: req.admin.name }));
  });
  admin.post('/banco/transacoes/:id/desfazer', (req, res) => res.json({ result: bank.undo(idParam(req)) }));
  admin.get('/banco/regras', (req, res) => {
    res.json({ rules: db.prepare('SELECT r.*, a.name AS account_name, a.kind FROM bank_rules r JOIN fin_accounts a ON a.id = r.account_id ORDER BY r.pattern').all() });
  });
  admin.delete('/banco/regras/:id', (req, res) => {
    db.prepare('DELETE FROM bank_rules WHERE id = ?').run(idParam(req));
    res.json({ ok: true });
  });

  admin.get('/usuarios', (req, res) => {
    res.json({
      admins: db.prepare(`SELECT a.id, a.name, a.email, a.role, a.location_id, a.active, a.can_delete_orders, a.created_at, l.name AS location_name
        FROM admins a LEFT JOIN locations l ON l.id = a.location_id ORDER BY a.active DESC, a.role, a.name`).all(),
    });
  });

  function readUserRole(b) {
    const role = b.role === 'loja' ? 'loja' : 'master';
    let locationId = null;
    if (role === 'loja') {
      const loc = b.location_id && db.prepare("SELECT * FROM locations WHERE id = ? AND kind = 'loja'").get(Number(b.location_id));
      if (!loc) throw new BusinessError('Escolha a loja deste usuário.');
      locationId = loc.id;
    }
    return { role, locationId };
  }
  // Só quem já pode excluir pedidos libera ou tira essa permissão; e só master pode ter.
  const deletePermission = (req, role, current) => {
    if (role !== 'master') return 0;
    if (req.body?.can_delete_orders === undefined || !req.admin.can_delete_orders) return current;
    return req.body.can_delete_orders === true || req.body.can_delete_orders === '1' ? 1 : 0;
  };
  const activeMasters = () => db.prepare("SELECT COUNT(*) n FROM admins WHERE role = 'master' AND active = 1").get().n;

  admin.post('/usuarios', (req, res) => {
    const { name, email, senha } = req.body || {};
    if (!name || !email || !senha || String(senha).length < 8) throw new BusinessError('Informe nome, e-mail e senha (mín. 8 caracteres).');
    if (db.prepare('SELECT 1 FROM admins WHERE email = ?').get(String(email).trim())) throw new BusinessError('E-mail já cadastrado.', 409);
    const { role, locationId } = readUserRole(req.body);
    db.prepare('INSERT INTO admins (name, email, password_hash, role, location_id, can_delete_orders) VALUES (?, ?, ?, ?, ?, ?)')
      .run(U.cleanText(name, 100), U.cleanText(email, 150), hashPassword(senha), role, locationId, deletePermission(req, role, 0));
    res.status(201).json({ ok: true });
  });

  admin.put('/usuarios/:id', (req, res) => {
    const id = idParam(req);
    const u = db.prepare('SELECT * FROM admins WHERE id = ?').get(id);
    if (!u) throw new BusinessError('Usuário não encontrado.', 404);
    const b = req.body || {};
    const { role, locationId } = b.role !== undefined ? readUserRole(b) : { role: u.role, locationId: u.location_id };
    const active = b.active === undefined ? u.active : (b.active ? 1 : 0);
    const losesMaster = u.role === 'master' && u.active && (role !== 'master' || !active);
    if (losesMaster && activeMasters() <= 1) throw new BusinessError('Precisa existir ao menos um usuário master ativo.');
    if (id === req.admin.id && losesMaster) throw new BusinessError('Você não pode tirar o seu próprio acesso de master.');
    db.prepare('UPDATE admins SET name = ?, role = ?, location_id = ?, active = ?, can_delete_orders = ? WHERE id = ?')
      .run(U.cleanText(b.name, 100) || u.name, role, locationId, active, deletePermission(req, role, u.can_delete_orders), id);
    if (b.senha) {
      if (String(b.senha).length < 8) throw new BusinessError('A senha precisa ter ao menos 8 caracteres.');
      db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hashPassword(b.senha), id);
    }
    if (!active || b.senha || role !== u.role) sessions.revokeAll('admin', id);
    res.json({ ok: true });
  });

  // Cópia completa do banco de dados (produtos, estoque, pedidos, clientes).
  admin.get('/backup', async (req, res) => {
    const file = path.join(os.tmpdir(), `oggi-backup-${Date.now()}.db`);
    await db.backup(file);
    res.download(file, `oggi-backup-${new Date().toISOString().slice(0, 10)}.db`, () => fs.rm(file, { force: true }, () => {}));
  });


  // ---------- imagens dos produtos (públicas; o ?v= muda quando a foto muda) ----------
  app.get('/img/produto/:id', (req, res) => {
    const img = db.prepare('SELECT mime, data FROM product_images WHERE product_id = ?').get(Number(req.params.id));
    if (!img) return res.status(404).end();
    res.set('Cache-Control', req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache');
    res.type(img.mime).send(img.data);
  });

  // ---------- arquivos estáticos ----------
  const pub = path.join(__dirname, '..', 'public');
  app.use(express.static(pub, { extensions: ['html'] }));
  app.get('/admin', (req, res) => res.sendFile(path.join(pub, 'admin.html')));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

  // ---------- erros ----------
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof BusinessError) return res.status(err.status).json({ error: err.message, ...(err.details || {}) });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Dados inválidos.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Arquivo muito grande.' });
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'Registro duplicado (código, SKU ou CNPJ já existe).' });
    console.error(err);
    res.status(500).json({ error: 'Erro interno. Tente novamente.' });
  });

  return app;
}

module.exports = { createApp };
