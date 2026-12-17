'use strict';

// Desenha um relatório em IMAGEM (PNG) com uma tabela, para mandar no WhatsApp (pedido do dono, 17/12/2026:
// o texto ficava torto no celular). Fontes Inter dentro do projeto (assets/fonts), para não depender do servidor.
//
// spec = {
//   title, subtitle,
//   info: [[rótulo, valor], ...]                       (linha de destaques acima da tabela)
//   columns: [{ label, align: 'left'|'right'|'center' }],
//   rows: [{ cells: [...], tones: [null|'ok'|'warn'|'bad'|'muted', ...] }],
//   total: { cells: [...], tones: [...] } | null,
//   result: { text, tone } | null,                     (faixa de resultado embaixo)
//   notes: ['...'],
// }

const path = require('path');

const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
let canvasLib = null;
function lib() {
  if (!canvasLib) {
    canvasLib = require('@napi-rs/canvas');
    canvasLib.GlobalFonts.registerFromPath(path.join(FONT_DIR, 'Inter-Regular.otf'), 'OggiInter');
    canvasLib.GlobalFonts.registerFromPath(path.join(FONT_DIR, 'Inter-SemiBold.otf'), 'OggiInterSemi');
    canvasLib.GlobalFonts.registerFromPath(path.join(FONT_DIR, 'Inter-Bold.otf'), 'OggiInterBold');
  }
  return canvasLib;
}

const C = {
  brand: '#C2185B', ink: '#1F2430', muted: '#6B7280', line: '#E5E7EB', zebra: '#F8F9FB', head: '#F1F2F6', bg: '#FFFFFF',
  ok: '#15803D', okBg: '#E8F6EC', warn: '#B45309', warnBg: '#FDF3E1', bad: '#B91C1C', badBg: '#FDECEC',
};
const TONE = { ok: [C.ok, C.okBg], warn: [C.warn, C.warnBg], bad: [C.bad, C.badBg], muted: [C.muted, null] };
const F = { title: '700 26px OggiInterBold', sub: '400 16px OggiInter', label: '400 14px OggiInter', value: '600 20px OggiInterSemi',
  head: '600 14px OggiInterSemi', cell: '400 16px OggiInter', cellB: '600 16px OggiInterSemi', result: '600 17px OggiInterSemi', note: '400 13px OggiInter' };

function renderTable(spec, { scale = 2 } = {}) {
  const { createCanvas } = lib();
  const M = 28; const PADX = 14; const ROWH = 44;
  const measure = createCanvas(10, 10).getContext('2d');
  const width = (font, t) => { measure.font = font; return measure.measureText(String(t ?? '')).width; };

  // largura das colunas pelo maior texto
  const cols = spec.columns.map((c, i) => {
    const all = [...spec.rows, ...(spec.total ? [spec.total] : [])].map((r) => width(r === spec.total ? F.cellB : F.cell, r.cells[i]));
    return Math.ceil(Math.max(width(F.head, c.label), ...all, 40) + PADX * 2);
  });
  let tableW = cols.reduce((a, b) => a + b, 0);
  const infoW = (spec.info || []).reduce((a, [l, v]) => a + Math.max(width(F.label, l), width(F.value, v)) + 36, 0);
  const minW = Math.max(width(F.title, spec.title), width(F.sub, spec.subtitle || ''), infoW, 560);
  if (tableW < minW) { const extra = (minW - tableW) / cols.length; for (let i = 0; i < cols.length; i += 1) cols[i] += extra; tableW = minW; }
  const W = Math.ceil(tableW + M * 2);

  // quebra de linha do resultado e das notas
  const wrap = (font, text, max) => {
    const words = String(text || '').split(/\s+/); const lines = []; let cur = '';
    for (const w of words) { const t = cur ? `${cur} ${w}` : w; if (width(font, t) > max && cur) { lines.push(cur); cur = w; } else cur = t; }
    if (cur) lines.push(cur);
    return lines;
  };
  const resLines = spec.result ? wrap(F.result, spec.result.text, tableW - 32) : [];
  const noteLines = (spec.notes || []).flatMap((n) => wrap(F.note, n, tableW));

  const headerH = 6 + 34 + (spec.subtitle ? 24 : 0) + 18;
  const infoH = spec.info && spec.info.length ? 64 : 0;
  const rowsN = spec.rows.length + (spec.total ? 1 : 0);
  const tableH = ROWH + rowsN * ROWH;
  const resH = resLines.length ? 20 + resLines.length * 24 + 20 : 0;
  const notesH = noteLines.length ? 14 + noteLines.length * 19 : 0;
  const H = Math.ceil(M + headerH + infoH + tableH + (resH ? 16 + resH : 0) + notesH + M);

  const cv = createCanvas(W * scale, H * scale);
  const g = cv.getContext('2d');
  g.scale(scale, scale);
  g.fillStyle = C.bg; g.fillRect(0, 0, W, H);
  g.fillStyle = C.brand; g.fillRect(0, 0, W, 6);
  g.textBaseline = 'middle';

  let y = M + 6;
  g.fillStyle = C.ink; g.font = F.title; g.textAlign = 'left'; g.fillText(spec.title, M, y + 14); y += 34;
  if (spec.subtitle) { g.fillStyle = C.muted; g.font = F.sub; g.fillText(spec.subtitle, M, y + 10); y += 24; }
  y += 18;

  if (infoH) {
    let x = M;
    for (const [l, v] of spec.info) {
      g.fillStyle = C.muted; g.font = F.label; g.fillText(l, x, y + 8);
      g.fillStyle = C.ink; g.font = F.value; g.fillText(v, x, y + 34);
      x += Math.max(width(F.label, l), width(F.value, v)) + 36;
    }
    y += infoH;
  }

  // tabela
  const xs = []; { let x = M; for (const w of cols) { xs.push(x); x += w; } }
  const textAt = (t, i, yy, font, color, bgTone) => {
    const [fg, bg] = bgTone ? TONE[bgTone] || [] : [];
    if (bg) { g.fillStyle = bg; g.fillRect(xs[i] + 4, yy + 6, cols[i] - 8, ROWH - 12); }
    g.font = font; g.fillStyle = fg || color;
    const a = spec.columns[i].align || 'left';
    g.textAlign = a;
    const x = a === 'right' ? xs[i] + cols[i] - PADX : a === 'center' ? xs[i] + cols[i] / 2 : xs[i] + PADX;
    g.fillText(String(t ?? ''), x, yy + ROWH / 2);
  };
  g.fillStyle = C.head; g.fillRect(M, y, tableW, ROWH);
  spec.columns.forEach((c, i) => textAt(c.label.toUpperCase(), i, y, F.head, C.muted));
  y += ROWH;
  spec.rows.forEach((r, ri) => {
    if (ri % 2 === 1) { g.fillStyle = C.zebra; g.fillRect(M, y, tableW, ROWH); }
    r.cells.forEach((t, i) => textAt(t, i, y, i === 0 ? F.cellB : F.cell, C.ink, (r.tones || [])[i]));
    g.strokeStyle = C.line; g.lineWidth = 1; g.beginPath(); g.moveTo(M, y + ROWH - 0.5); g.lineTo(M + tableW, y + ROWH - 0.5); g.stroke();
    y += ROWH;
  });
  if (spec.total) {
    g.strokeStyle = C.ink; g.lineWidth = 1.5; g.beginPath(); g.moveTo(M, y + 0.75); g.lineTo(M + tableW, y + 0.75); g.stroke();
    spec.total.cells.forEach((t, i) => textAt(t, i, y, F.cellB, C.ink, (spec.total.tones || [])[i]));
    y += ROWH;
  }

  if (resLines.length) {
    y += 16;
    const [fg, bg] = TONE[spec.result.tone] || [C.ink, C.head];
    g.fillStyle = bg || C.head;
    const h = resH;
    g.beginPath(); if (g.roundRect) g.roundRect(M, y, tableW, h, 10); else g.rect(M, y, tableW, h); g.fill();
    g.fillStyle = fg; g.font = F.result; g.textAlign = 'left';
    resLines.forEach((l, i) => g.fillText(l, M + 16, y + 20 + 12 + i * 24));
    y += h;
  }
  if (noteLines.length) {
    y += 14;
    g.fillStyle = C.muted; g.font = F.note; g.textAlign = 'left';
    noteLines.forEach((l, i) => g.fillText(l, M, y + 9 + i * 19));
  }
  return cv.toBuffer('image/png');
}

module.exports = { renderTable };
