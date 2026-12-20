'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db');
const { loadOggiCatalog } = require('../src/catalog');
const M = require('../src/migrations');

test('transferência de 14/11/2026 para a Loja 2: entra uma vez, depois do inventário, com a data certa', () => {
  const db = openDatabase(':memory:');
  loadOggiCatalog(db, { withImages: false });
  db.prepare("INSERT INTO settings (key, value) VALUES ('pending_inventory', '2026-11-13') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('pending_transfer_loja2', '2026-11-14') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  const log = () => {};
  assert.equal(M.applyPendingTransfer(db, { log }), null, 'espera o inventário');
  M.applyPendingInventory(db, { log });
  const r = M.applyPendingTransfer(db, { log });
  assert.equal(r.error, undefined);
  assert.equal(r.products, 49);
  assert.deepEqual(r.missing, []);
  const boxes = M.TRANSFER_LOJA2_2026_11_14.reduce((s, [, b]) => s + b, 0);
  assert.equal(boxes, 110);
  const rows = db.prepare(`SELECT m.*, p.units_per_box, l.name AS loc FROM stock_movements m JOIN products p ON p.id = m.product_id
    JOIN locations l ON l.id = m.location_id WHERE m.type = 'transferencia'`).all();
  assert.equal(rows.length, 49);
  assert.ok(rows.every((m) => m.loc === 'Loja 2' && m.created_at.startsWith('2026-11-14')));
  assert.equal(rows.reduce((s, m) => s - m.quantity / m.units_per_box, 0), 110);
  const mickey = db.prepare("SELECT stock_units, units_per_box FROM products WHERE sku = 'OG26-DISNEY-LEITE-CACAU'").get();
  assert.equal(mickey.stock_units, (9 - 3) * mickey.units_per_box);
  assert.equal(M.applyPendingTransfer(db, { log }), null, 'não repete');
});

test('custo da NF-e 567336: dá custo ao saldo da câmara sem custo, uma vez, depois do inventário e da transferência', () => {
  const db = openDatabase(':memory:');
  loadOggiCatalog(db, { withImages: false });
  for (const [k, v] of [['pending_inventory', '2026-11-13'], ['pending_transfer_loja2', '2026-11-14'], ['pending_custo_oggi', 'nf567336'], ['pending_custo_oggi_2', 'nf567411'], ['pending_custo_oggi_3', 'tipo']]) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
  }
  const log = () => {};
  assert.equal(M.applyPendingCost(db, { log }), null, 'espera o inventário');
  M.applyPendingInventory(db, { log });
  assert.equal(M.applyPendingCost(db, { log }), null, 'espera a transferência');
  M.applyPendingTransfer(db, { log });
  const r = M.applyPendingCost(db, { log });
  assert.deepEqual(r.skipped, []);
  const delicia = db.prepare("SELECT stock_units, stock_value_cents, units_per_box, has_cost FROM products WHERE sku = 'OG26-DELICIA-ABACAXI-VINHO'").get();
  assert.equal(delicia.has_cost, 1);
  assert.equal(delicia.stock_value_cents, Math.round((delicia.stock_units * 4930) / delicia.units_per_box));
  const mov = db.prepare("SELECT m.* FROM stock_movements m JOIN products p ON p.id = m.product_id WHERE p.sku = 'OG26-DELICIA-ABACAXI-VINHO' AND m.type = 'abertura_custo'").all();
  assert.equal(mov.length, 1);
  assert.equal(mov[0].quantity, 0, 'não muda as unidades');
  const sensa = db.prepare("SELECT has_cost FROM products WHERE sku = 'OG26-SENSA-CLASSICO'").get();
  assert.equal(sensa.has_cost, 1, 'veio da 2ª nota');
  assert.deepEqual(r.left, [], 'todo o saldo da câmara ficou com custo');
  const notes = db.prepare("SELECT p.sku, m.note FROM stock_movements m JOIN products p ON p.id = m.product_id WHERE m.type = 'abertura_custo'").all();
  assert.match(notes.find((n) => n.sku === 'OG26-SENSA-CLASSICO').note, /NF-e 567411/);
  assert.match(notes.find((n) => n.sku === 'OG26-ZERO-COCO').note, /mesma linha/);
  assert.match(notes.find((n) => n.sku === 'OG26-FRUTOS-UVA').note, /NF-e 567336/);
  assert.ok(!r.left.some((n) => /Sele/.test(n)));
  assert.equal(M.applyPendingCost(db, { log }), null, 'não repete');
});
