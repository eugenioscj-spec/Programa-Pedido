'use strict';

// Getnet — Extrato Eletrônico (layout V10.1/V10.3, "CEADM100", linhas de 400 posições; manual V10.3 de 08/2026 enviado
// pelo dono em 12/12/2026; o V10 de 2022 tem as mesmas posições nos campos usados aqui). Arquivo TXT diário com as vendas (movimento de vendas, D+1) e os pagamentos (movimento
// financeiro, D+0) de todos os estabelecimentos do CNPJ matriz. Só LÊ e guarda; a conferência usa as vendas.
//   0 header · 1 resumo de vendas (RV) · 2 comprovante de venda (CV, uma linha por parcela) · 3 ajuste
//   4 antecipação · 5 operação (PG = pagamento creditado; CS/GV/CF = cessão/gravame) · 6 unidade de recebível · 9 trailer
// Valores (12 N): em centavos (2 decimais implícitos). Datas DDMMAAAA. Conferir no 1º arquivo real.

const crypto = require('node:crypto');

// Tabela 1 — produtos. Débito: Maestro/Debit Mastercard, Visa Electron, Elo débito e pagamento de carnê no débito.
const PRODUCTS = {
  SM: 'Crédito Mastercard', SV: 'Crédito Visa', SR: 'Débito Mastercard', SE: 'Débito Visa', ED: 'Débito Elo', EC: 'Crédito Elo',
  AC: 'Crédito Amex', HC: 'Crédito Hipercard', CM: 'Crediário Mastercard', CV: 'Crediário Visa', CL: 'Crediário Elo',
  CA: 'Crediário Amex', CH: 'Crediário Hipercard', BM: 'BNDES Mastercard', BV: 'BNDES Visa', PV: 'Carnê débito Visa',
  PM: 'Carnê débito Maestro', PE: 'Carnê débito Elo', PR: 'Pagamento recorrente',
  // V10.3: pré-pago e voucher (vale-alimentação/refeição)
  PC: 'Crédito pré-pago Mastercard', PS: 'Crédito pré-pago Visa', PL: 'Crédito pré-pago Elo', PH: 'Crédito pré-pago Hipercard',
  PX: 'Crédito pré-pago Amex', PT: 'Débito pré-pago Maestro', PN: 'Débito pré-pago Visa Electron', PO: 'Débito pré-pago Elo',
  CS: 'Carnê pré-pago Visa', CT: 'Carnê pré-pago Mastercard', CO: 'Carnê pré-pago Elo',
  VM: 'Voucher Mastercard', VV: 'Voucher Visa', VE: 'Voucher Elo',
};
const DEBIT = new Set(['SR', 'SE', 'ED', 'PV', 'PM', 'PE', 'PT', 'PN', 'PO', 'CS', 'CT', 'CO']);
const VOUCHER = new Set(['VM', 'VV', 'VE']);
const modality = (product) => {
  const p = String(product || '').trim();
  return VOUCHER.has(p) ? 'voucher' : DEBIT.has(p) ? 'debito' : 'credito';
};
// Tabela 2 — ajustes
const ADJUSTS = {
  '01': 'Ajuste', '02': 'Aluguel de POS', '03': 'Cancelamento', '04': 'Chargeback', '05': 'Recarga telecom', '06': 'Bilhetagem',
  '07': 'Consulta Serasa', '08': 'Aluguel de verticais', '09': 'Carga de cartão pré-pago', 10: 'Manutenção de cartão',
  11: 'Venda de cartão', 12: 'Cancelamento (estorno)', 13: 'Recarga com cartão', 14: 'Plataforma digital', 15: 'GetData',
  16: 'Reversão de chargeback', 17: 'Liquidação de gravame', 18: 'Débito de cessão', 19: 'Estorno de cessão', 20: 'Débito de antecipação',
  21: 'Estorno de antecipação', 22: 'Cashback conversão de moedas', 23: 'Crédito de compensação', 24: 'Débito de compensação', 25: 'Estorno',
};
// V10.3: PF previsão · LQ baixa por liquidação · PD pendente · CI cobrança interna (PG/AC das versões antigas também valem)
const PAY_TYPES = { PF: 'previsão', LQ: 'liquidado', PG: 'pago', AC: 'antecipado', RA: 'antecipação rejeitada', PR: 'antecipação rejeitada paga', PD: 'pendente', CI: 'cobrança interna', CS: 'cessão' };

// posições do manual (início e fim, contando a partir de 1)
const cut = (line, a, b) => line.slice(a - 1, b);
const txt = (line, a, b) => cut(line, a, b).trim();
const int = (line, a, b) => { const s = cut(line, a, b).trim(); return /^\d+$/.test(s) ? Number(s) : null; };
const cents = (line, a, b) => int(line, a, b) ?? 0;
const ec = (line, a, b) => txt(line, a, b).replace(/^0+(?=\d)/, '');
function date(line, a, b) {
  const s = cut(line, a, b);
  if (!/^\d{8}$/.test(s) || /^0+$/.test(s)) return null;
  return `${s.slice(4, 8)}-${s.slice(2, 4)}-${s.slice(0, 2)}`;
}
const signed = (value, sign) => (String(sign).trim() === '-' ? -value : value);

function parse(input) {
  const text = Buffer.isBuffer(input) ? input.toString('latin1') : String(input || '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const out = { header: null, rvs: [], cvs: [], adjusts: [], advances: [], ops: [], trailer: null, warnings: [] };
  let lastRv = null;
  lines.forEach((raw, i) => {
    const l = raw.padEnd(400, ' ');
    switch (l[0]) {
      case '0':
        out.header = { created: date(l, 2, 9), created_time: txt(l, 10, 15), movement_date: date(l, 16, 23), file: txt(l, 24, 31), ec: ec(l, 32, 46), sequence: int(l, 81, 89), version: txt(l, 92, 116) };
        if (out.header.file && out.header.file !== 'CEADM100') out.warnings.push(`Arquivo "${out.header.file}" (esperado CEADM100).`);
        break;
      case '1':
        lastRv = {
          ec: ec(l, 2, 16), product: txt(l, 17, 18), capture: txt(l, 19, 21), rv: txt(l, 22, 30), rv_date: date(l, 31, 38), pay_date: date(l, 39, 46),
          bank: txt(l, 47, 49), agency: txt(l, 50, 55), account: txt(l, 56, 66), gross_cents: cents(l, 85, 96), net_cents: signed(cents(l, 97, 108), l[285]),
          fee_cents: cents(l, 109, 120), discount_cents: cents(l, 121, 132), credit_cents: cents(l, 145, 156), charges_cents: cents(l, 157, 168),
          pay_type: txt(l, 169, 170), installment: int(l, 171, 172) || 1, installments: int(l, 173, 174) || 1, sign: l[285].trim() || '+',
          ur_key: txt(l, 309, 333), rv_full: txt(l, 337, 351),
        };
        out.rvs.push(lastRv);
        break;
      case '2': {
        const amount = cents(l, 71, 82);
        out.cvs.push({
          ec: ec(l, 2, 16), rv: txt(l, 17, 25), nsu: txt(l, 26, 37), txn_date: date(l, 38, 45), txn_time: txt(l, 46, 51), card: txt(l, 52, 70),
          amount_cents: signed(amount, l[171]), installments: int(l, 107, 108) || 1, installment: int(l, 109, 110) || 1,
          installment_cents: cents(l, 111, 122), pay_date: date(l, 123, 130), auth: txt(l, 131, 140),
          capture: txt(l, 141, 143) || (lastRv ? lastRv.capture : ''), status: txt(l, 144, 144), terminal: txt(l, 160, 167),
          wallet: txt(l, 173, 175), /* V10.3: indicador Receba Já (000 D0, 002 D2, 003 D30, N sem) */ mdr_cents: cents(l, 176, 187), product: lastRv && lastRv.rv === txt(l, 17, 25) ? lastRv.product : '',
        });
        break;
      }
      case '3': {
        const kind = txt(l, 167, 168);
        out.adjusts.push({
          ec: ec(l, 2, 16), rv: txt(l, 17, 25), rv_date: date(l, 26, 33), pay_date: date(l, 34, 41), adjust_id: txt(l, 42, 61),
          value_cents: signed(cents(l, 64, 75), l[62]), reason: txt(l, 76, 77), card: txt(l, 86, 104), rv_orig: txt(l, 105, 113),
          nsu: txt(l, 114, 125), txn_date: date(l, 126, 133), pay_type: txt(l, 134, 135), terminal: txt(l, 136, 143), mdr_cents: cents(l, 155, 166),
          description: kind === '03' ? txt(l, 169, 198) : '',
        });
        break;
      }
      case '4':
        out.advances.push({ ec: ec(l, 2, 16), op_date: date(l, 17, 24), credit_date: date(l, 25, 32), op_number: txt(l, 33, 47), gross_cents: cents(l, 48, 59), fee_cents: cents(l, 60, 71), net_cents: cents(l, 72, 83) });
        break;
      case '5':
        out.ops.push({
          ec: ec(l, 2, 16), op_date: date(l, 17, 24), credit_date: date(l, 25, 32), op_number: txt(l, 33, 52), op_type: txt(l, 53, 54),
          gross_cents: cents(l, 67, 78) || cents(l, 55, 66), cost_cents: cents(l, 79, 90), net_cents: cents(l, 91, 102), bank: txt(l, 116, 118), agency: txt(l, 119, 124),
          account: txt(l, 125, 144), movement: txt(l, 148, 148),
        });
        break;
      case '6': break; // unidades de recebíveis (cessão/gravame): não usamos por enquanto
      case '9':
        out.trailer = { records: int(l, 2, 10) };
        break;
      default:
        out.warnings.push(`Linha ${i + 1}: tipo de registro "${raw[0]}" desconhecido (ignorada).`);
    }
  });
  if (!out.header) out.warnings.push('Arquivo sem o registro 0 (cabeçalho): confira se é o Extrato Eletrônico da Getnet.');
  if (out.trailer && out.trailer.records !== null && out.trailer.records !== lines.length) out.warnings.push(`O rodapé diz ${out.trailer.records} registros, mas o arquivo tem ${lines.length}.`);
  return out;
}

function createGetnet(db) {
  const q = {
    file: db.prepare('SELECT * FROM getnet_files WHERE file_hash = ?'),
    insFile: db.prepare(`INSERT INTO getnet_files (file_name, file_hash, movement_date, sequence, version, records, sales, imported_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    rv: db.prepare(`INSERT INTO getnet_rv (ec, rv, installment, installments, product, capture, rv_date, pay_date, pay_type, bank, agency, account,
        gross_cents, net_cents, fee_cents, discount_cents, credit_cents, charges_cents, file_id)
      VALUES (@ec, @rv, @installment, @installments, @product, @capture, @rv_date, @pay_date, @pay_type, @bank, @agency, @account,
        @gross_cents, @net_cents, @fee_cents, @discount_cents, @credit_cents, @charges_cents, @file_id)
      ON CONFLICT (ec, rv, installment) DO UPDATE SET pay_type = excluded.pay_type, pay_date = excluded.pay_date, net_cents = excluded.net_cents,
        credit_cents = excluded.credit_cents, charges_cents = excluded.charges_cents, file_id = excluded.file_id, updated_at = datetime('now')`),
    cv: db.prepare(`INSERT INTO getnet_cv (ec, rv, nsu, txn_date, txn_time, installment, installments, amount_cents, installment_cents, mdr_cents,
        pay_date, product, modality, auth, capture, status, terminal, card, wallet, file_id)
      VALUES (@ec, @rv, @nsu, @txn_date, @txn_time, @installment, @installments, @amount_cents, @installment_cents, @mdr_cents,
        @pay_date, @product, @modality, @auth, @capture, @status, @terminal, @card, @wallet, @file_id)
      ON CONFLICT (ec, nsu, txn_date, installment) DO UPDATE SET status = excluded.status, pay_date = COALESCE(excluded.pay_date, getnet_cv.pay_date),
        product = CASE WHEN excluded.product <> '' THEN excluded.product ELSE getnet_cv.product END,
        modality = CASE WHEN excluded.product <> '' THEN excluded.modality ELSE getnet_cv.modality END, updated_at = datetime('now')`),
    adj: db.prepare(`INSERT OR IGNORE INTO getnet_adjust (ec, rv, rv_date, pay_date, adjust_id, reason, value_cents, mdr_cents, nsu, txn_date, pay_type, description, file_id)
      VALUES (@ec, @rv, @rv_date, @pay_date, @adjust_id, @reason, @value_cents, @mdr_cents, @nsu, @txn_date, @pay_type, @description, @file_id)`),
    op: db.prepare(`INSERT OR IGNORE INTO getnet_ops (ec, op_number, op_type, movement, op_date, credit_date, gross_cents, cost_cents, net_cents, bank, agency, account, file_id)
      VALUES (@ec, @op_number, @op_type, @movement, @op_date, @credit_date, @gross_cents, @cost_cents, @net_cents, @bank, @agency, @account, @file_id)`),
  };

  // Importa um arquivo (o mesmo arquivo duas vezes não duplica; arquivos seguintes atualizam a situação dos pagamentos).
  const importFile = db.transaction(({ name, buffer, user }) => {
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    const prev = q.file.get(hash);
    if (prev) return { file: name, duplicate: true, movement_date: prev.movement_date, sales: 0, warnings: [] };
    const p = parse(buffer);
    if (!p.header && !p.rvs.length && !p.cvs.length) throw new Error(`${name}: não parece um Extrato Eletrônico da Getnet.`);
    const fileId = Number(q.insFile.run(name, hash, p.header ? p.header.movement_date : null, p.header ? p.header.sequence : null,
      p.header ? p.header.version : null, p.rvs.length + p.cvs.length + p.adjusts.length + p.ops.length, p.cvs.length, user || null).lastInsertRowid);
    for (const r of p.rvs) q.rv.run({ ...r, file_id: fileId });
    for (const c of p.cvs) q.cv.run({ ...c, modality: modality(c.product), file_id: fileId });
    for (const a of p.adjusts) q.adj.run({ ...a, file_id: fileId });
    for (const o of p.ops) q.op.run({ ...o, file_id: fileId });
    return { file: name, duplicate: false, movement_date: p.header ? p.header.movement_date : null, sales: p.cvs.length, rvs: p.rvs.length, adjusts: p.adjusts.length, payments: p.ops.length, warnings: p.warnings };
  });

  // Vendas aprovadas de um dia, por EC: crédito, débito, MDR (soma das parcelas = valor da venda).
  function daySales(ecs, d) {
    const out = { credito: 0, debito: 0, voucher: 0, mdr: 0, count: 0, cancelled: 0, cancelled_count: 0 };
    if (!ecs.length) return out;
    const rows = db.prepare(`SELECT * FROM getnet_cv WHERE txn_date = ? AND ec IN (${ecs.map(() => '?').join(',')})`).all(d, ...ecs);
    const seen = new Set();
    for (const c of rows) {
      const value = c.installments > 1 ? c.installment_cents || c.amount_cents : c.amount_cents;
      if (c.status === 'X') { out.cancelled += value; if (!seen.has(c.nsu)) out.cancelled_count += 1; seen.add(c.nsu); continue; }
      out[c.modality === 'debito' || c.modality === 'voucher' ? c.modality : 'credito'] += value;
      out.mdr += c.mdr_cents;
      if (!seen.has(c.nsu)) out.count += 1;
      seen.add(c.nsu);
    }
    return out;
  }
  // O arquivo já cobre o dia? (algum arquivo com data de movimento depois do dia, ou venda daquele dia)
  const covers = (ecs, d) => !!db.prepare('SELECT 1 FROM getnet_files WHERE movement_date > ?').get(d)
    || (ecs.length && !!db.prepare(`SELECT 1 FROM getnet_cv WHERE txn_date = ? AND ec IN (${ecs.map(() => '?').join(',')})`).get(d, ...ecs));

  function status() {
    const stores = db.prepare(`SELECT s.external_id AS ec, s.name, l.name AS location_name FROM int_stores s LEFT JOIN locations l ON l.id = s.location_id
      WHERE s.source = 'getnet' ORDER BY s.external_id`).all();
    const files = db.prepare('SELECT id, file_name, movement_date, sequence, version, records, sales, imported_by, imported_at FROM getnet_files ORDER BY id DESC LIMIT 15').all();
    const auto = db.prepare("SELECT value FROM settings WHERE key = 'getnet_auto'").get()?.value !== '0';
    const runs = db.prepare("SELECT * FROM sync_runs WHERE source = 'getnet' ORDER BY id DESC LIMIT 10").all();
    const days = db.prepare(`SELECT c.txn_date AS date, c.ec, l.name AS location_name,
        SUM(CASE WHEN c.status <> 'X' AND c.modality = 'credito' THEN CASE WHEN c.installments > 1 THEN c.installment_cents ELSE c.amount_cents END ELSE 0 END) AS credito,
        SUM(CASE WHEN c.status <> 'X' AND c.modality = 'debito' THEN c.amount_cents ELSE 0 END) AS debito,
        SUM(CASE WHEN c.status <> 'X' AND c.modality = 'voucher' THEN c.amount_cents ELSE 0 END) AS voucher,
        SUM(CASE WHEN c.status <> 'X' THEN c.mdr_cents ELSE 0 END) AS mdr,
        COUNT(DISTINCT CASE WHEN c.status <> 'X' THEN c.nsu END) AS vendas, COUNT(DISTINCT CASE WHEN c.status = 'X' THEN c.nsu END) AS canceladas
      FROM getnet_cv c LEFT JOIN int_stores s ON s.source = 'getnet' AND s.external_id = c.ec LEFT JOIN locations l ON l.id = s.location_id
      GROUP BY c.txn_date, c.ec ORDER BY c.txn_date DESC, c.ec LIMIT 60`).all();
    const payments = db.prepare(`SELECT credit_date AS date, ec, SUM(net_cents) AS net, COUNT(*) n FROM getnet_ops
      WHERE op_type = 'PG' AND movement IN ('L', '') GROUP BY credit_date, ec ORDER BY credit_date DESC LIMIT 30`).all();
    return { stores, files, days, payments, auto, runs };
  }

  return { importFile, daySales, covers, status };
}

module.exports = { parse, createGetnet, modality, PRODUCTS, ADJUSTS, PAY_TYPES, VOUCHER };
