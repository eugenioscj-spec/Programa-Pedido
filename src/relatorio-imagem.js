'use strict';

// Desenha um relatório em IMAGEM (PNG) para mandar no WhatsApp (pedido do dono, 17/12/2026: o texto ficava torto no
// celular). Fontes Inter dentro do projeto (assets/fonts), para não depender do servidor. Sem emojis (a fonte não tem):
// os sinais de "ok / atenção / problema" são bolinhas coloridas.
//
// spec = {
//   title, subtitle,
//   info: [[rótulo, valor, tom?], ...]                  (destaques no topo)
//   blocks: [
//     { type: 'table', title?, columns: [{ label, align }], rows: [{ cells, tones }], total?: { cells, tones }, note? },
//     { type: 'checks', title?, items: [{ tone: 'ok'|'warn'|'bad'|'info', text }] },
//   ],
//   result: { text, tone } | null,                      (faixa de resultado embaixo)
//   notes: ['...'],
// }
// Compatível com o formato antigo (columns/rows/total direto no spec = uma tabela só).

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
  ok: '#15803D', okBg: '#E8F6EC', warn: '#B45309', warnBg: '#FDF3E1', bad: '#B91C1C', badBg: '#FDECEC', info: '#1D4ED8', infoBg: '#EAF0FD',
};
const TONE = { ok: [C.ok, C.okBg], warn: [C.warn, C.warnBg], bad: [C.bad, C.badBg], info: [C.info, C.infoBg], muted: [C.muted, null] };
const F = { title: '700 26px OggiInterBold', sub: '400 16px OggiInter', label: '400 14px OggiInter', value: '600 20px OggiInterSemi',
  block: '700 17px OggiInterBold', head: '600 13px OggiInterSemi', cell: '400 15px OggiInter', cellB: '600 15px OggiInterSemi',
  check: '400 15px OggiInter', result: '600 17px OggiInterSemi', note: '400 13px OggiInter' };
const M = 28; const PADX = 12; const ROWH = 40; const GAP = 26;

function renderReport(spec0, { scale = 2 } = {}) {
  const spec = spec0.blocks ? spec0 : { ...spec0, blocks: spec0.columns ? [{ type: 'table', columns: spec0.columns, rows: spec0.rows || [], total: spec0.total }] : [] };
  const { createCanvas } = lib();
  const measure = createCanvas(10, 10).getContext('2d');
  const width = (font, t) => { measure.font = font; return measure.measureText(String(t ?? '')).width; };
  const wrap = (font, text, max) => {
    const words = String(text || '').split(/\s+/); const lines = []; let cur = '';
    for (const w of words) { const t = cur ? `${cur} ${w}` : w; if (width(font, t) > max && cur) { lines.push(cur); cur = w; } else cur = t; }
    if (cur) lines.push(cur);
    return lines;
  };

  // largura: maior tabela / título / destaques (mínimo 620)
  const tables = spec.blocks.filter((b) => b.type === 'table');
  for (const t of tables) {
    t.cols = t.columns.map((c, i) => {
      const all = [...t.rows, ...(t.total ? [t.total] : [])].map((r) => width(r === t.total || i === 0 ? F.cellB : F.cell, r.cells[i]));
      return Math.ceil(Math.max(width(F.head, String(c.label).toUpperCase()), ...all, 30) + PADX * 2);
    });
    t.w = t.cols.reduce((a, b) => a + b, 0);
  }
  const infoW = (spec.info || []).reduce((a, [l, v]) => a + Math.max(width(F.label, l), width(F.value, v)) + 34, -34);
  const inner = Math.ceil(Math.max(620, width(F.title, spec.title), width(F.sub, spec.subtitle || ''), infoW, ...tables.map((t) => t.w)));
  for (const t of tables) { const extra = (inner - t.w) / t.cols.length; t.cols = t.cols.map((w) => w + extra); t.w = inner; }
  const W = inner + M * 2;

  // altura de cada parte
  for (const b of spec.blocks) {
    b.h = (b.title ? 30 : 0);
    if (b.type === 'table') { b.noteLines = b.note ? wrap(F.note, b.note, inner) : []; b.h += ROWH * (1 + b.rows.length + (b.total ? 1 : 0)) + (b.noteLines.length ? 8 + b.noteLines.length * 18 : 0); }
    if (b.type === 'checks') { b.lines = b.items.map((it) => wrap(F.check, it.text, inner - 30)); b.h += b.lines.reduce((a, l) => a + l.length * 21 + 9, 0); }
  }
  const resLines = spec.result ? wrap(F.result, spec.result.text, inner - 32) : [];
  const noteLines = (spec.notes || []).flatMap((n) => wrap(F.note, n, inner));
  const headerH = 6 + 34 + (spec.subtitle ? 24 : 0) + 18;
  const infoH = spec.info && spec.info.length ? 64 + 6 : 0;
  const resH = resLines.length ? 18 + resLines.length * 24 + 16 : 0;
  const H = Math.ceil(M + headerH + infoH + spec.blocks.reduce((a, b) => a + b.h + GAP, 0) + (resH ? resH + 4 : 0) + (noteLines.length ? 14 + noteLines.length * 18 : 0) + M);

  const cv = createCanvas(W * scale, H * scale);
  const g = cv.getContext('2d');
  g.scale(scale, scale);
  g.fillStyle = C.bg; g.fillRect(0, 0, W, H);
  g.fillStyle = C.brand; g.fillRect(0, 0, W, 6);
  g.textBaseline = 'middle';
  const text = (t, x, y, font, color, align = 'left') => { g.font = font; g.fillStyle = color; g.textAlign = align; g.fillText(String(t ?? ''), x, y); };

  let y = M + 6;
  text(spec.title, M, y + 14, F.title, C.ink); y += 34;
  if (spec.subtitle) { text(spec.subtitle, M, y + 10, F.sub, C.muted); y += 24; }
  y += 18;
  if (infoH) {
    let x = M;
    for (const [l, v, tone] of spec.info) {
      text(l, x, y + 8, F.label, C.muted);
      text(v, x, y + 34, F.value, tone ? (TONE[tone] || [C.ink])[0] : C.ink);
      x += Math.max(width(F.label, l), width(F.value, v)) + 34;
    }
    y += infoH;
  }

  for (const b of spec.blocks) {
    if (b.title) { text(b.title, M, y + 11, F.block, C.ink); y += 30; }
    if (b.type === 'table') {
      const xs = []; { let x = M; for (const w of b.cols) { xs.push(x); x += w; } }
      const cell = (t, i, yy, font, tone) => {
        const [fg, bg] = tone ? TONE[tone] || [] : [];
        if (bg) { g.fillStyle = bg; g.fillRect(xs[i] + 3, yy + 5, b.cols[i] - 6, ROWH - 10); }
        const a = b.columns[i].align || 'left';
        const x = a === 'right' ? xs[i] + b.cols[i] - PADX : a === 'center' ? xs[i] + b.cols[i] / 2 : xs[i] + PADX;
        text(t, x, yy + ROWH / 2, font, fg || C.ink, a);
      };
      g.fillStyle = C.head; g.fillRect(M, y, inner, ROWH);
      b.columns.forEach((c, i) => {
        const a = c.align || 'left';
        const x = a === 'right' ? xs[i] + b.cols[i] - PADX : a === 'center' ? xs[i] + b.cols[i] / 2 : xs[i] + PADX;
        text(String(c.label).toUpperCase(), x, y + ROWH / 2, F.head, C.muted, a);
      });
      y += ROWH;
      b.rows.forEach((r, ri) => {
        if (ri % 2 === 1) { g.fillStyle = C.zebra; g.fillRect(M, y, inner, ROWH); }
        r.cells.forEach((t, i) => cell(t, i, y, i === 0 ? F.cellB : F.cell, (r.tones || [])[i]));
        g.strokeStyle = C.line; g.lineWidth = 1; g.beginPath(); g.moveTo(M, y + ROWH - 0.5); g.lineTo(M + inner, y + ROWH - 0.5); g.stroke();
        y += ROWH;
      });
      if (b.total) {
        g.strokeStyle = C.ink; g.lineWidth = 1.5; g.beginPath(); g.moveTo(M, y + 0.75); g.lineTo(M + inner, y + 0.75); g.stroke();
        b.total.cells.forEach((t, i) => cell(t, i, y, F.cellB, (b.total.tones || [])[i]));
        y += ROWH;
      }
      if (b.noteLines.length) { y += 8; b.noteLines.forEach((l) => { text(l, M, y + 9, F.note, C.muted); y += 18; }); }
    }
    if (b.type === 'checks') {
      b.items.forEach((it, i) => {
        const [fg] = TONE[it.tone] || [C.muted];
        g.fillStyle = fg; g.beginPath(); g.arc(M + 8, y + 11, 6, 0, Math.PI * 2); g.fill();
        b.lines[i].forEach((l, j) => text(l, M + 26, y + 11 + j * 21, F.check, C.ink));
        y += b.lines[i].length * 21 + 9;
      });
    }
    y += GAP;
  }

  if (resLines.length) {
    const [fg, bg] = TONE[spec.result.tone] || [C.ink, C.head];
    g.fillStyle = bg || C.head;
    g.beginPath(); if (g.roundRect) g.roundRect(M, y, inner, resH, 10); else g.rect(M, y, inner, resH); g.fill();
    resLines.forEach((l, i) => text(l, M + 16, y + 18 + 12 + i * 24, F.result, fg));
    y += resH + 4;
  }
  if (noteLines.length) { y += 14; noteLines.forEach((l) => { text(l, M, y + 9, F.note, C.muted); y += 18; }); }
  return cv.toBuffer('image/png');
}

module.exports = { renderReport, renderTable: renderReport };
