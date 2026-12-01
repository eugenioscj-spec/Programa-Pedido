'use strict';

// Exportação dos extratos bancários guardados no sistema (vindos da API do banco ou de OFX enviado à mão)
// em Excel, PDF, OFX e CSV — para o contador. Os arquivos são gerados pelo sistema: trazem os mesmos lançamentos
// do banco, mas não substituem o extrato oficial emitido pelo banco.

const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const T = require('./time');

const FORMATS = ['xlsx', 'pdf', 'ofx', 'csv'];
const MONEY_FMT = '"R$" #,##0.00;[Red]-"R$" #,##0.00';
const br = (d) => (d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : '');
const brl = (c) => (Number(c || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const brNum = (c) => (Number(c) / 100).toFixed(2).replace('.', ',');

// Dados do extrato de cada conta no período: lançamentos em ordem de data, saldo inicial/final quando o banco
// informou algum saldo (senão, null), totais de entradas e saídas.
function statementData(db, bank, { accountId, from, to }) {
  const all = bank.accounts();
  const list = accountId ? all.filter((a) => String(a.id) === String(accountId)) : all.filter((a) => a.active && (a.type || 'banco') === 'banco');
  const txs = db.prepare(`
    SELECT t.id, t.posted_date, t.description, t.amount_cents, t.trntype, t.status, a.name AS entry_account_name
    FROM bank_transactions t LEFT JOIN fin_entries e ON e.id = t.entry_id LEFT JOIN fin_accounts a ON a.id = e.account_id
    WHERE t.bank_account_id = ? AND t.posted_date >= ? AND t.posted_date <= ?
    ORDER BY t.posted_date, t.id`);
  const before = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) v FROM bank_transactions WHERE bank_account_id = ? AND posted_date < ?');
  const lastImport = db.prepare('SELECT MAX(created_at) v FROM bank_imports WHERE bank_account_id = ?');
  return list.map((a) => {
    const rows = txs.all(a.id, from, to);
    const opening = a.opening_cents === null ? null : a.opening_cents + before.get(a.id, from).v;
    let run = opening;
    const lines = rows.map((r) => {
      if (run !== null) run += r.amount_cents;
      return { ...r, balance_cents: run };
    });
    const credits = rows.filter((r) => r.amount_cents > 0).reduce((s, r) => s + r.amount_cents, 0);
    const debits = rows.filter((r) => r.amount_cents < 0).reduce((s, r) => s + r.amount_cents, 0);
    return {
      account: a, lines, credits, debits,
      opening_cents: opening, closing_cents: opening === null ? null : opening + credits + debits,
      updated_at: lastImport.get(a.id).v,
    };
  });
}

const accountLabel = (a) => [a.bank_name, a.branch ? `ag. ${a.branch}` : null, a.account_number ? `c/c ${a.account_number}` : null].filter(Boolean).join(' · ');
const fileBase = (data, from, to) => {
  const who = data.length === 1 ? data[0].account.name : 'contas';
  return `extrato-${who}-${from}-a-${to}`.normalize('NFD').replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').toLowerCase();
};

// ---------- Excel: uma aba por conta ----------
async function toXlsx(data, { from, to, storeName }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = storeName || 'Oggi Sorvetes';
  const used = new Set();
  for (const d of data) {
    let name = String(d.account.name || 'Conta').replace(/[\\/?*[\]:]/g, ' ').slice(0, 28).trim() || 'Conta';
    for (let i = 2; used.has(name.toLowerCase()); i += 1) name = `${name.slice(0, 26)} ${i}`;
    used.add(name.toLowerCase());
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 7 }] });
    ws.columns = [{ width: 12 }, { width: 60 }, { width: 16 }, { width: 16 }, { width: 16 }, { width: 34 }];
    ws.getCell('A1').value = `Extrato: ${d.account.name}`;
    ws.getCell('A1').font = { bold: true, size: 14 };
    ws.getCell('A2').value = accountLabel(d.account);
    ws.getCell('A3').value = `Período: ${br(from)} a ${br(to)}`;
    ws.getCell('A4').value = 'Saldo inicial';
    ws.getCell('C4').value = d.opening_cents === null ? 'não informado pelo banco' : d.opening_cents / 100;
    ws.getCell('C4').numFmt = MONEY_FMT;
    ws.getCell('A5').value = `Gerado pelo sistema em ${br(T.localDate())} com os lançamentos recebidos do banco${d.updated_at ? ` (última atualização: ${br(String(d.updated_at).slice(0, 10))})` : ''}. Não substitui o extrato oficial do banco.`;
    ws.getCell('A5').font = { italic: true, size: 9, color: { argb: 'FF666666' } };
    const header = ws.getRow(7);
    header.values = ['Data', 'Descrição', 'Entrada', 'Saída', 'Saldo', 'Classificação no sistema'];
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF37474F' } }; });
    const first = 8;
    d.lines.forEach((l, i) => {
      const r = first + i;
      const row = ws.getRow(r);
      row.getCell(1).value = new Date(`${l.posted_date}T12:00:00Z`);
      row.getCell(1).numFmt = 'dd/mm/yyyy';
      row.getCell(2).value = l.description;
      row.getCell(3).value = l.amount_cents > 0 ? l.amount_cents / 100 : null;
      row.getCell(4).value = l.amount_cents < 0 ? -l.amount_cents / 100 : null;
      if (d.opening_cents !== null) {
        const prev = i === 0 ? 'C4' : `E${r - 1}`;
        row.getCell(5).value = { formula: `${prev}+N(C${r})-N(D${r})`, result: l.balance_cents / 100 };
      }
      row.getCell(6).value = l.status === 'conciliado' ? (l.entry_account_name || 'conciliado') : l.status === 'ignorado' ? 'ignorado' : 'pendente';
      [3, 4, 5].forEach((c) => { row.getCell(c).numFmt = MONEY_FMT; });
    });
    const last = first + d.lines.length - 1;
    const tot = ws.getRow(last + 2);
    tot.getCell(2).value = 'Totais do período';
    tot.getCell(3).value = d.lines.length ? { formula: `SUM(C${first}:C${last})`, result: d.credits / 100 } : 0;
    tot.getCell(4).value = d.lines.length ? { formula: `SUM(D${first}:D${last})`, result: -d.debits / 100 } : 0;
    tot.font = { bold: true };
    [3, 4].forEach((c) => { tot.getCell(c).numFmt = MONEY_FMT; });
    const fin = ws.getRow(last + 3);
    fin.getCell(2).value = 'Saldo final';
    fin.getCell(5).value = d.closing_cents === null ? 'não informado pelo banco'
      : { formula: `C4+C${last + 2}-D${last + 2}`, result: d.closing_cents / 100 };
    fin.getCell(5).numFmt = MONEY_FMT;
    fin.font = { bold: true };
  }
  if (!data.length) wb.addWorksheet('Extrato').getCell('A1').value = 'Nenhuma conta bancária encontrada.';
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------- CSV (separado por ponto e vírgula, números no padrão brasileiro) ----------
function toCsv(data) {
  const esc = (s) => { const v = String(s ?? ''); return /[;"\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
  const lines = [['Conta', 'Banco', 'Agência', 'Conta corrente', 'Data', 'Descrição', 'Valor', 'Tipo', 'Saldo', 'Classificação no sistema'].join(';')];
  for (const d of data) {
    for (const l of d.lines) {
      lines.push([d.account.name, d.account.bank_name, d.account.branch, d.account.account_number, br(l.posted_date), l.description,
        brNum(l.amount_cents), l.amount_cents < 0 ? 'Débito' : 'Crédito', l.balance_cents === null ? '' : brNum(l.balance_cents),
        l.status === 'conciliado' ? (l.entry_account_name || 'conciliado') : l.status].map(esc).join(';'));
    }
  }
  return Buffer.from(`﻿${lines.join('\r\n')}\r\n`, 'utf8');
}

// ---------- OFX 1.02 (SGML), o formato que os sistemas contábeis importam; uma conta por arquivo ----------
function toOfx(data, { from, to }) {
  if (data.length !== 1) throw new Error('O OFX é gerado por conta: escolha uma conta.');
  const d = data[0];
  const a = d.account;
  // o OFX vai em Windows-1252: tira o que não cabe e os caracteres de marcação
  const clean = (s) => String(s || '').normalize('NFC').replace(/[<>&]/g, ' ').replace(/[^\x20-\x7e\xa0-\xff]/g, '').replace(/\s+/g, ' ').trim();
  const dt = (date) => `${date.replace(/-/g, '')}120000[-4:AMT]`;
  const digits = (s) => String(s || '').replace(/\D/g, '');
  const now = T.localDate();
  const trn = d.lines.map((l) => [
    '<STMTTRN>',
    `<TRNTYPE>${l.amount_cents < 0 ? 'DEBIT' : 'CREDIT'}`,
    `<DTPOSTED>${dt(l.posted_date)}`,
    `<TRNAMT>${(l.amount_cents / 100).toFixed(2)}`,
    `<FITID>OGGI${l.id}`,
    `<MEMO>${clean(l.description).slice(0, 255) || 'LANCAMENTO'}`,
    '</STMTTRN>',
  ].join('\n')).join('\n');
  const body = [
    'OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', 'SECURITY:NONE', 'ENCODING:USASCII', 'CHARSET:1252',
    'COMPRESSION:NONE', 'OLDFILEUID:NONE', 'NEWFILEUID:NONE', '',
    '<OFX>',
    '<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS>',
    `<DTSERVER>${dt(now)}<LANGUAGE>POR</SONRS></SIGNONMSGSRSV1>`,
    '<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS>',
    '<STMTRS><CURDEF>BRL',
    `<BANKACCTFROM><BANKID>${digits(a.bank_code) || '000'}<BRANCHID>${digits(a.branch)}<ACCTID>${digits(a.account_number)}<ACCTTYPE>CHECKING</BANKACCTFROM>`,
    `<BANKTRANLIST><DTSTART>${dt(from)}<DTEND>${dt(to)}`,
    trn,
    '</BANKTRANLIST>',
    d.closing_cents === null ? '' : `<LEDGERBAL><BALAMT>${(d.closing_cents / 100).toFixed(2)}<DTASOF>${dt(to)}</LEDGERBAL>`,
    '</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>', '',
  ].filter((x, i, arr) => x !== '' || i < 10 || i === arr.length - 1).join('\n');
  return Buffer.from(body, 'latin1');
}

// ---------- PDF: cabeçalho por conta, tabela, totais e saldos ----------
function toPdf(data, { from, to, storeName }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36, info: { Title: `Extrato ${br(from)} a ${br(to)}`, Author: storeName || 'Oggi Sorvetes' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const L = 36;
    const W = doc.page.width - 72;
    const cols = [{ w: 62, t: 'Data' }, { w: W - 62 - 88 - 88, t: 'Descrição' }, { w: 88, t: 'Valor', r: true }, { w: 88, t: 'Saldo', r: true }];
    const bottom = doc.page.height - 50;
    const footer = () => {
      const keep = doc.page.margins.bottom;
      doc.page.margins.bottom = 0; // escrever no rodapé sem o pdfkit abrir outra página
      doc.font('Helvetica').fontSize(7).fill('#777')
        .text(`Gerado pelo sistema em ${br(T.localDate())} com os lançamentos recebidos do banco (API ou OFX). Documento de conferência: não substitui o extrato oficial do banco.`,
          L, doc.page.height - 36, { width: W, align: 'center', lineBreak: false });
      doc.page.margins.bottom = keep;
    };
    const tableHead = (y) => {
      doc.rect(L, y, W, 16).fill('#37474F');
      let x = L;
      doc.fill('#fff').font('Helvetica-Bold').fontSize(8.5);
      for (const c of cols) { doc.text(c.t, x + 4, y + 4, { width: c.w - 8, align: c.r ? 'right' : 'left', lineBreak: false }); x += c.w; }
      return y + 18;
    };
    if (!data.length) { doc.font('Helvetica').fontSize(12).text('Nenhuma conta bancária encontrada.', L, 80); footer(); doc.end(); return; }
    data.forEach((d, idx) => {
      if (idx > 0) doc.addPage();
      doc.rect(0, 0, doc.page.width, 64).fill('#263238');
      doc.fill('#fff').font('Helvetica-Bold').fontSize(15).text(`Extrato: ${d.account.name}`, L, 16, { width: W });
      doc.font('Helvetica').fontSize(9).text(`${storeName ? `${storeName} · ` : ''}${accountLabel(d.account)}`, L, 38, { width: W });
      doc.font('Helvetica-Bold').fontSize(10).text(`${br(from)} a ${br(to)}`, L, 18, { width: W, align: 'right' });
      let y = 78;
      doc.fill('#222').font('Helvetica').fontSize(9)
        .text(`Saldo inicial: ${d.opening_cents === null ? 'não informado pelo banco' : brl(d.opening_cents)}`, L, y);
      y = tableHead(y + 16);
      doc.font('Helvetica').fontSize(8.5);
      d.lines.forEach((l, i) => {
        const h = Math.max(13, doc.heightOfString(l.description, { width: cols[1].w - 8 }) + 4);
        if (y + h > bottom) { footer(); doc.addPage(); y = tableHead(40); doc.font('Helvetica').fontSize(8.5); }
        if (i % 2) doc.rect(L, y - 1, W, h).fill('#F3F5F7');
        let x = L;
        const vals = [br(l.posted_date), l.description, brl(l.amount_cents), l.balance_cents === null ? '' : brl(l.balance_cents)];
        cols.forEach((c, k) => {
          doc.fill(k === 2 && l.amount_cents < 0 ? '#B00020' : '#222').text(vals[k], x + 4, y + 2, { width: c.w - 8, align: c.r ? 'right' : 'left' });
          x += c.w;
        });
        y += h;
      });
      if (!d.lines.length) { doc.fill('#666').text('Sem lançamentos no período.', L + 4, y + 2); y += 16; }
      if (y + 60 > bottom) { footer(); doc.addPage(); y = 40; }
      doc.moveTo(L, y + 4).lineTo(L + W, y + 4).strokeColor('#90A4AE').stroke();
      doc.fill('#222').font('Helvetica-Bold').fontSize(9);
      doc.text(`Entradas: ${brl(d.credits)}     Saídas: ${brl(-d.debits)}     Lançamentos: ${d.lines.length}`, L, y + 10, { width: W });
      doc.text(`Saldo final: ${d.closing_cents === null ? 'não informado pelo banco' : brl(d.closing_cents)}`, L, y + 10, { width: W, align: 'right' });
      footer();
    });
    doc.end();
  });
}

async function exportStatement(db, bank, { accountId, from, to, format, storeName }) {
  const data = statementData(db, bank, { accountId, from, to });
  const base = fileBase(data, from, to);
  if (format === 'xlsx') return { name: `${base}.xlsx`, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: await toXlsx(data, { from, to, storeName }) };
  if (format === 'pdf') return { name: `${base}.pdf`, type: 'application/pdf', body: await toPdf(data, { from, to, storeName }) };
  if (format === 'ofx') return { name: `${base}.ofx`, type: 'application/x-ofx', body: toOfx(data, { from, to }) };
  return { name: `${base}.csv`, type: 'text/csv; charset=utf-8', body: toCsv(data) };
}

module.exports = { exportStatement, statementData, FORMATS };
