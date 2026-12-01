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
    SELECT t.id, t.posted_date, t.description, t.amount_cents, t.trntype, t.fitid, t.status, a.name AS entry_account_name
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

// ---------- PDF no mesmo arranjo do extrato do internet banking (Data | Histórico | Documento | Valor | Saldo,
// "SALDO ANTERIOR" na primeira linha, saldo só no último lançamento de cada dia, negativos em vermelho, quadro de
// saldo no fim). Sem a marca do banco: é um documento do sistema, para conferência, não o extrato oficial.
const num = (c) => (Number(c || 0) / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const docNumber = (fitid) => { const m = String(fitid || '').match(/^santander:(\d{6})$/); return m ? m[1] : ''; };

function toPdf(data, { from, to, storeName }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 30, info: { Title: `Extrato ${br(from)} a ${br(to)}`, Author: storeName || 'Oggi Sorvetes' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const TXT = '#555b61';
    const RED = '#e0261b';
    const RULE = '#dde1e4';
    const HEAD = '#7a7a7a';
    const L = 30;
    const W = doc.page.width - 60;
    const T0 = L + 8; // tabela um pouco recuada, como no extrato do banco
    const TW = W - 16;
    const cols = [{ w: 72, t: 'Data' }, { w: TW - 72 - 64 - 72 - 66, t: 'Histórico' }, { w: 64, t: 'Documento' }, { w: 72, t: 'Valor (R$)', r: true }, { w: 66, t: 'Saldo (R$)', r: true }];
    const ROW = 23;
    const bottom = doc.page.height - 50;
    const now = new Date().toLocaleString('pt-BR', { timeZone: T.TZ_NAME, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(', ', ' às ');
    const footer = () => {
      const keep = doc.page.margins.bottom;
      doc.page.margins.bottom = 0; // escrever no rodapé sem o pdfkit abrir outra página
      doc.font('Helvetica').fontSize(6.5).fill('#8a8f94')
        .text('Documento gerado pelo sistema de gestão com os lançamentos recebidos do banco (API ou OFX). Serve para conferência e contabilidade; não é o extrato oficial emitido pelo banco.',
          L, doc.page.height - 30, { width: W, align: 'center', lineBreak: false });
      doc.page.margins.bottom = keep;
    };
    // "Rótulo: valor" (rótulo em negrito); com right, termina na margem direita da tabela
    const label = (k, v, x, y, { right = false } = {}) => {
      doc.fontSize(7.5);
      const kw = doc.font('Helvetica-Bold').widthOfString(`${k} `);
      const vw = doc.font('Helvetica').widthOfString(v);
      const x0 = right ? T0 + TW - kw - vw : x;
      doc.font('Helvetica-Bold').fill(TXT).text(`${k} `, x0, y, { lineBreak: false });
      doc.font('Helvetica').text(v, x0 + kw, y, { lineBreak: false });
    };
    const row = (y, vals, { red = [] } = {}) => {
      let x = T0;
      doc.font('Helvetica').fontSize(7.5);
      cols.forEach((c, k) => {
        doc.fill(red.includes(k) ? RED : TXT).text(vals[k] ?? '', x + 8, y + 8, { width: c.w - 16, align: c.r ? 'right' : 'left', lineBreak: false, ellipsis: true });
        x += c.w;
      });
      doc.moveTo(T0, y + ROW).lineTo(T0 + TW, y + ROW).lineWidth(0.6).strokeColor(RULE).stroke();
      return y + ROW;
    };
    const newPage = () => {
      footer();
      doc.addPage();
      doc.moveTo(T0, 30).lineTo(T0 + TW, 30).lineWidth(0.6).strokeColor(RULE).stroke();
      return 30;
    };

    if (!data.length) { doc.font('Helvetica').fontSize(11).text('Nenhuma conta bancária encontrada.', L, 80); footer(); doc.end(); return; }
    data.forEach((d, idx) => {
      if (idx > 0) doc.addPage();
      const a = d.account;
      // cabeçalho: a empresa à esquerda (no lugar da marca do banco) e o título à direita
      doc.rect(L, 36, 150, 34).fill('#263238');
      doc.fill('#fff').font('Helvetica-Bold').fontSize(12).text(storeName || 'Oggi Sorvetes', L + 10, 47, { width: 130, lineBreak: false, ellipsis: true });
      doc.fill('#3f4a54').font('Helvetica').fontSize(19).text('Extrato de Conta Corrente', L, 40, { width: W, align: 'right' });
      doc.moveTo(L, 90).lineTo(L + W, 90).lineWidth(0.6).strokeColor('#c9ced2').stroke();
      doc.fill(TXT).font('Helvetica').fontSize(7.5).text(String(a.name || '').toUpperCase(), L, 100, { width: W / 2 });
      doc.text(`${a.bank_name || 'Banco'}     ${a.branch ? `Agência: ${a.branch}     ` : ''}Conta: ${a.account_number || ''}`, L, 100, { width: W, align: 'right' });
      doc.moveTo(L, 114).lineTo(L + W, 114).lineWidth(1).strokeColor('#c9ced2').stroke();
      doc.fill(TXT).font('Helvetica').fontSize(9).text('Conta Corrente  >  Extrato  >', L, 140);
      doc.fontSize(11).fill('#3f4a54').text('Consultar', L, 152);
      label('Período:', `${br(from)} a ${br(to)}`, T0, 190);
      label('Data/Hora:', now, T0, 190, { right: true });
      label('Opção de Pesquisa:', 'Todos', T0, 204);
      label('Saldo disponível para uso:', d.closing_cents === null ? 'não informado pelo banco' : `R$${num(d.closing_cents)}`, T0, 226, { right: true });
      let y = 240;
      doc.rect(T0, y, TW, 26).fill(HEAD);
      let x = T0;
      doc.fill('#fff').font('Helvetica-Bold').fontSize(7.5);
      for (const c of cols) { doc.text(c.t, x + 8, y + 9, { width: c.w - 16, align: c.r ? 'right' : 'left', lineBreak: false }); x += c.w; }
      y += 26;
      y = row(y, [br(from), 'SALDO ANTERIOR', '', '', d.opening_cents === null ? '' : num(d.opening_cents)], { red: d.opening_cents < 0 ? [4] : [] });
      d.lines.forEach((l, i) => {
        if (y + ROW > bottom) y = newPage();
        const endOfDay = i === d.lines.length - 1 || d.lines[i + 1].posted_date !== l.posted_date;
        const red = [];
        if (l.amount_cents < 0) red.push(3);
        if (endOfDay && l.balance_cents !== null && l.balance_cents < 0) red.push(4);
        y = row(y, [br(l.posted_date), l.description, docNumber(l.fitid), num(l.amount_cents), endOfDay && l.balance_cents !== null ? num(l.balance_cents) : ''], { red });
      });
      if (!d.lines.length) y = row(y, ['', 'Sem lançamentos no período.', '', '', '']);
      // saldo disponível numa faixa cinza, como no extrato do banco
      if (y + 60 > bottom) y = newPage();
      y += 10;
      doc.rect(T0, y, TW, 30).fill('#efefef');
      doc.fill('#6b7177').font('Helvetica-Bold').fontSize(10).text('Saldo Disponível', T0, y + 10, { width: TW - 110, align: 'right' });
      doc.fill(d.closing_cents !== null && d.closing_cents < 0 ? RED : '#6b7177').text(d.closing_cents === null ? '—' : num(d.closing_cents), T0, y + 10, { width: TW - 8, align: 'right' });
      y += 44;
      // quadro de saldo do período
      const sum = [
        ['A - Saldo anterior', d.opening_cents === null ? 'não informado' : num(d.opening_cents)],
        ['B - Entradas no período', num(d.credits)],
        ['C - Saídas no período', num(d.debits)],
        ['D - Saldo final (A + B + C)', d.closing_cents === null ? 'não informado' : num(d.closing_cents)],
        ['Quantidade de lançamentos', String(d.lines.length)],
      ];
      if (y + 60 + sum.length * ROW > bottom) y = newPage() + 10;
      doc.fill('#3f4a54').font('Helvetica').fontSize(9).text('Saldo', T0, y);
      label('Posição em:', br(to), T0, y + 18);
      y += 34;
      doc.rect(T0, y, TW, 26).fill(HEAD);
      doc.fill('#fff').font('Helvetica-Bold').fontSize(7.5).text('Saldo', T0 + 40, y + 9, { lineBreak: false });
      doc.text('Valor (R$)', T0, y + 9, { width: TW - 40, align: 'right', lineBreak: false });
      y += 26;
      sum.forEach(([k, v], i) => {
        doc.rect(T0, y, TW, ROW).fill(i % 2 ? '#ffffff' : '#f6f6f6');
        doc.fill(TXT).font('Helvetica').fontSize(7.5).text(k, T0 + 40, y + 8, { lineBreak: false });
        doc.fill(/^-/.test(v) ? RED : TXT).text(v, T0, y + 8, { width: TW - 40, align: 'right', lineBreak: false });
        doc.moveTo(T0, y + ROW).lineTo(T0 + TW, y + ROW).lineWidth(0.6).strokeColor(RULE).stroke();
        y += ROW;
      });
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
