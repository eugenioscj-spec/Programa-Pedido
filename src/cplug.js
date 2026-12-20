'use strict';

// Conector do CPlug (ConnectPlug) pelo login do usuário: faz o mesmo caminho do navegador.
//   1. GET /login (pega o _token do formulário e o cookie de sessão)
//   2. POST /login com código da empresa, usuário e senha
//   3. lista as empresas (lojas) e, para cada uma, GET /sistema/empresa/escolhida/{id}/back
//   4. POST /sistema/relatorios/vendas: vendas por produto do dia e vendas por forma de pagamento
// As credenciais vêm das variáveis do servidor (CPLUG_EMPRESA, CPLUG_USUARIO, CPLUG_SENHA) e nunca
// são gravadas no banco nem mostradas na tela. O relatório vem como página pronta: lemos a tabela dela.

const BASE = process.env.CPLUG_URL || 'https://connectplug.com.br';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

class CplugError extends Error {}

// ---------- leitura de HTML (sem bibliotecas) ----------
const decode = (s) => String(s)
  .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
const text = (html) => decode(String(html).replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '')
  .replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// Todas as tabelas da página: [{ head: [...], rows: [[...], ...] }]
function tables(html) {
  const out = [];
  for (const m of String(html).matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const rows = [...m[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) => [...r[1].matchAll(/<t([hd])\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)]
      .map((c) => ({ th: c[1].toLowerCase() === 'h', v: text(c[2]) })));
    const useful = rows.filter((r) => r.length);
    if (!useful.length) continue;
    const headIdx = useful.findIndex((r) => r.every((c) => c.th)) >= 0 ? useful.findIndex((r) => r.every((c) => c.th)) : 0;
    out.push({ head: useful[headIdx].map((c) => c.v), rows: useful.slice(headIdx + 1).map((r) => r.map((c) => c.v)) });
  }
  return out;
}

// "R$ 1.234,56" → 123456 centavos; "8.0000" → 8 (quantidade com 4 casas, ponto decimal)
function cents(v) {
  let s = String(v || '').replace(/[^\d,.-]/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
function qty(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const n = s.includes(',') ? Number(s.replace(/\./g, '').replace(',', '.')) : Number(s);
  return Number.isFinite(n) ? n : null;
}
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const col = (head, ...names) => head.findIndex((h) => names.some((n) => norm(h).includes(n)));

// Listas de dados que a página entrega para as tabelas desenharem ("data": [ {...}, ... ]).
function dataArrays(html) {
  const out = [];
  const src = String(html);
  const re = /["']?data["']?\s*:\s*\[/g;
  let m;
  while ((m = re.exec(src))) {
    let i = m.index + m[0].length - 1; // no "["
    const start = i;
    let depth = 0;
    let quote = null;
    for (; i < src.length; i += 1) {
      const ch = src[i];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '[') depth += 1;
      else if (ch === ']') { depth -= 1; if (depth === 0) break; }
    }
    try {
      const arr = JSON.parse(src.slice(start, i + 1));
      if (Array.isArray(arr) && arr.length && arr.every((x) => x && typeof x === 'object' && !Array.isArray(x))) out.push(arr);
    } catch { /* não era JSON */ }
    re.lastIndex = i;
  }
  return out;
}
const keyOf = (obj, re, avoid) => Object.keys(obj).find((k) => re.test(norm(k)) && !(avoid && avoid.test(norm(k))));

// Vendas por produto: lista de dados da página (code_product, name_product, sale_date, amount_product, total_value)
// ou, se vier assim, a tabela HTML com Produto + Quantidade + Valor.
function parseProducts(html) {
  const arr = dataArrays(html).find((a) => keyOf(a[0], /name_product|produto/) && keyOf(a[0], /amount|quantidade|qtd/));
  if (arr) {
    const k = {
      code: keyOf(arr[0], /code_product|codigo/), name: keyOf(arr[0], /name_product|produto/), date: keyOf(arr[0], /date|data/),
      qty: keyOf(arr[0], /amount|quantidade|qtd/), value: keyOf(arr[0], /total|valor|value/),
    };
    const items = [];
    let other = 0;
    for (const r of arr) {
      const name = text(r[k.name] ?? '');
      const value = cents(r[k.value]);
      if (!name || value === null) continue;
      const code = k.code ? String(r[k.code] ?? '').trim() : null;
      if (/outras despesas|descontos|frete/i.test(name) && (!code || /^-+$/.test(code))) { other += value; continue; }
      items.push({ code, name, date: k.date ? r[k.date] : null, quantity: qty(r[k.qty]), value_cents: value });
    }
    return { items, other_cents: other, total_cents: items.reduce((x, i) => x + i.value_cents, 0) + other, source: 'data', keys: Object.keys(arr[0]) };
  }
  return parseProductsTable(html);
}

function parseProductsTable(html) {
  const t = tables(html).find((x) => col(x.head, 'produto') >= 0 && col(x.head, 'quantidade', 'qtd') >= 0 && col(x.head, 'valor', 'total') >= 0);
  if (!t) return null;
  const iCode = col(t.head, 'codigo', 'cod');
  const iName = col(t.head, 'produto');
  const iDate = col(t.head, 'data');
  const iQty = col(t.head, 'quantidade', 'qtd');
  const iVal = col(t.head, 'valor', 'total');
  const items = [];
  let other = 0;
  for (const r of t.rows) {
    const name = r[iName];
    const value = cents(r[iVal]);
    if (!name || value === null || /^total/i.test(norm(name)) || /^total/i.test(norm(r[0]))) continue;
    if (/outras despesas|descontos|frete/i.test(name) && (!r[iCode] || /^-+$/.test(r[iCode]))) { other += value; continue; }
    items.push({ code: iCode >= 0 ? r[iCode] : null, name, date: iDate >= 0 ? r[iDate] : null, quantity: qty(r[iQty]), value_cents: value });
  }
  return { items, other_cents: other, total_cents: items.reduce((s, i) => s + i.value_cents, 0) + other, head: t.head };
}

// Vendas por forma de pagamento: lista de dados com a forma/meio de pagamento + valor, ou a tabela HTML.
function parsePayments(html) {
  const arr = dataArrays(html).find((a) => keyOf(a[0], /method|payment|forma|pagamento|finaliz|meio/) && keyOf(a[0], /total|valor|value/));
  if (arr) {
    const kName = keyOf(arr[0], /name|nome|descri/, /product|produto/) || keyOf(arr[0], /method|payment|forma|pagamento|finaliz|meio/, /id$|_id|code/)
      || keyOf(arr[0], /method|payment|forma|pagamento|finaliz|meio/);
    // valor da venda (total_value_mask "R$ 98,75" ou total_value "98.7500"), nunca o das devoluções nem o acumulado (group_value)
    const kVal = keyOf(arr[0], /total_value_mask/) || keyOf(arr[0], /total_value|valor|value/, /devolu|group|acumul/)
      || keyOf(arr[0], /total/, /devolu|group|acumul/);
    const kDev = keyOf(arr[0], /devolu.*mask/) || keyOf(arr[0], /devolu/);
    const kCount = keyOf(arr[0], /quantidade|qtd|count|vendas|cupons/);
    const methods = [];
    for (const r of arr) {
      const name = text(r[kName] ?? '');
      const value = cents(r[kVal]);
      if (!name || value === null || /^total/.test(norm(name))) continue;
      methods.push({ method: name, count: kCount ? qty(r[kCount]) : null, value_cents: value, returns_cents: kDev ? cents(r[kDev]) || 0 : 0 });
    }
    return { methods, total_cents: methods.reduce((x, m) => x + m.value_cents, 0), returns_cents: methods.reduce((x, m) => x + m.returns_cents, 0), source: 'data', keys: Object.keys(arr[0]) };
  }
  return parsePaymentsTable(html);
}

function parsePaymentsTable(html) {
  const candidates = tables(html).filter((x) => col(x.head, 'valor', 'total') >= 0);
  const t = candidates.find((x) => col(x.head, 'forma', 'pagamento', 'meio', 'metodo', 'finalizadora') >= 0) || null;
  if (!t) return null;
  const iName = col(t.head, 'forma', 'pagamento', 'meio', 'metodo', 'finalizadora');
  const iVal = (() => {
    const all = t.head.map((h, i) => [norm(h), i]).filter(([h]) => /valor|total/.test(h));
    return (all.find(([h]) => /total/.test(h)) || all[all.length - 1])[1];
  })();
  const iCount = col(t.head, 'quantidade', 'qtd', 'vendas', 'cupons');
  const methods = [];
  for (const r of t.rows) {
    const name = r[iName];
    const value = cents(r[iVal]);
    if (!name || value === null || /^total/.test(norm(name))) continue;
    methods.push({ method: name, count: iCount >= 0 ? qty(r[iCount]) : null, value_cents: value });
  }
  return { methods, total_cents: methods.reduce((s, m) => s + m.value_cents, 0), head: t.head };
}

// Lojas (empresas) da conta: links /sistema/empresa/escolhida/{id}/...
function parseCompanies(html) {
  const map = new Map();
  for (const m of String(html).matchAll(/<a\b[^>]*href=["'][^"']*\/sistema\/empresa\/escolhida\/(\d+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const name = text(m[2]);
    if (!map.has(m[1]) || (name && name.length > (map.get(m[1]) || '').length)) map.set(m[1], name);
  }
  for (const m of String(html).matchAll(/\/sistema\/empresa\/escolhida\/(\d+)/g)) if (!map.has(m[1])) map.set(m[1], '');
  return [...map].map(([id, name]) => ({ id: Number(id), name: name || `Empresa ${id}` }));
}

const formToken = (html) => (String(html).match(/name=["']_token["'][^>]*value=["']([^"']+)/i)
  || String(html).match(/value=["']([^"']+)["'][^>]*name=["']_token["']/i)
  || String(html).match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)/i) || [])[1] || null;

// Página do diagnóstico: sem códigos de segurança (o mesmo cuidado do gravador).
const redactHtml = (html) => String(html)
  .replace(/(name=["']?_token["']?[^>]*?value=["'])[^"']*/gi, '$1***')
  .replace(/(value=["'])[^"']*(["'][^>]*name=["']?_token)/gi, '$1***$2')
  .replace(/(<meta[^>]+name=["']csrf-token["'][^>]+content=["'])[^"']*/gi, '$1***')
  .replace(/(["']?(?:_token|csrf_token|csrfToken|api_token|access_token|token|password|senha)["']?\s*[:=]\s*["'])[^"']*/gi, '$1***')
  .replace(/eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g, '***');

// ---------- sessão HTTP com cookies ----------
function createSession({ base = BASE, fetchImpl = fetch } = {}) {
  const jar = new Map();
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  async function request(path, { method = 'GET', form, referer, binary = false, ajax = false } = {}) {
    let url = new URL(path, base).toString();
    let body = form ? new URLSearchParams(form).toString() : undefined;
    for (let hop = 0; hop < 6; hop += 1) {
      const xsrf = jar.get('XSRF-TOKEN');
      let res;
      try {
        res = await fetchImpl(url, {
          method, redirect: 'manual', body,
          headers: {
            'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', 'Accept-Language': 'pt-BR,pt;q=0.9',
            ...(jar.size ? { Cookie: cookieHeader() } : {}),
            ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
            ...(xsrf ? { 'X-XSRF-TOKEN': decodeURIComponent(xsrf) } : {}),
            ...(referer ? { Referer: new URL(referer, base).toString() } : {}),
            ...(ajax ? { 'X-Requested-With': 'XMLHttpRequest' } : {}),
          },
          signal: AbortSignal.timeout(45000),
        });
      } catch (e) {
        throw new CplugError(e.name === 'TimeoutError' ? 'O CPlug demorou demais para responder. Tente de novo em alguns minutos.'
          : `Não consegui conectar ao CPlug (${e.cause?.code || e.message}). Pode ser instabilidade do CPlug ou da internet do servidor.`);
      }
      for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
        url = new URL(res.headers.get('location'), url).toString();
        if (res.status !== 307 && res.status !== 308) { method = 'GET'; body = undefined; }
        continue;
      }
      if (binary) {
        const buffer = Buffer.from(await res.arrayBuffer());
        return { status: res.status, url, type: res.headers.get('content-type') || '', buffer, html: '' };
      }
      return { status: res.status, url, html: await res.text() };
    }
    throw new CplugError('O CPlug redirecionou demais (talvez a sessão tenha caído).');
  }
  return { request };
}

// Campos do formulário do relatório de vendas, como o navegador envia (gravação de 07/11/2026).
const BLANK = ['per_start', 'per_end', 'dt_start', 'dt_end', 'mo_start2', 'mo_start', 'mo_end2', 'mo_end', 'hour_dt_start',
  'hour_dt_end', 'hr_end', 'date_start', 'date_end', 'vendor_start', 'vendor_end', 'customer_start', 'customer_end',
  'devolution_start', 'devolution_end', 'origin_start', 'origin_end', 'pdv_start', 'pdv_end', 'interval_start', 'interval_end',
  'interval_hr_start', 'interval_hr_end', 'attr_start', 'attr_end', 'sale_canceled_start', 'sale_canceled_end',
  'sale_additionals_start', 'sale_additionals_end', 'show'];
function reportForm(token, extra) {
  const f = { _token: token, tab_actived: 'sale', day_group: 'dayeach1', month_group: 'montheach1', hour_group: 'houreach1', hr_start: '00', grouping_option: 'none' };
  for (const k of BLANK) f[k] = '';
  return { ...f, ...extra };
}
const br = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// O CPlug só deixa gerar um relatório a cada poucos segundos: quando a página responde "Aguarde N
// segundo(s) para gerar esse relatório", esperamos o tempo pedido e pedimos de novo (até 5 vezes).
const WAIT_RE = /Aguarde\s+(\d+)\s+segundo/i;
const hasReport = (html) => /class=["'][^"']*title-report/i.test(html) || dataArrays(html).length > 0;
async function reportRequest(s, form, { wait = sleep } = {}) {
  let last;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    last = await s.request('/sistema/relatorios/vendas', { method: 'POST', referer: '/sistema/relatorios/vendas', form });
    if (hasReport(last.html)) return last;
    const m = last.html.match(WAIT_RE);
    if (!m) return last;
    await wait((Number(m[1]) + 1) * 1000 + (attempt ? 1000 : 0));
    form = { ...form, _token: formToken(last.html) || form._token };
  }
  return last;
}

// Login com o mesmo formulário do navegador (código da empresa, usuário e senha). Se o CPlug exigir
// verificação "não sou um robô", ele recusa e a busca para: não tentamos resolver nem contornar.
async function signIn(s, { empresa, usuario, senha, keep, pages }) {
  const login = await s.request('/login');
  keep('login', login.html);
  const token = formToken(login.html);
  if (!token) throw Object.assign(new CplugError('Não achei o formulário de login do CPlug.'), { pages });
  const home = await s.request('/login', { method: 'POST', form: { _token: token, login_code: empresa, username: usuario, password: senha }, referer: '/login' });
  if (/\/login\b/.test(new URL(home.url).pathname) || /name=["']password["']/i.test(home.html)) {
    keep('login-recusado', home.html);
    const msg = text(home.html);
    const captcha = /captcha|n[aã]o (sou|[eé]) (um )?rob[oô]|verifica[cç][aã]o de seguran[cç]a/i.test(msg)
      || /class=["'][^"']*(g-recaptcha|h-captcha|cf-turnstile)[^"']*["'][^>]*data-sitekey/i.test(home.html);
    throw Object.assign(new CplugError(captcha
      ? 'O CPlug pediu a verificação "não sou um robô" no login. A busca automática não vai contornar: nesse caso o caminho é a API do CPlug.'
      : 'O CPlug recusou o login. Confira o código da empresa, o usuário e a senha nas variáveis do Render.'), { pages });
  }
  keep('inicio', home.html);
  return home;
}

// Busca as vendas de um dia (YYYY-MM-DD) em todas as lojas da conta.
async function fetchDay({ date, empresa, usuario, senha, base, fetchImpl, keepPages = true, wait = sleep, gap = 3500 } = {}) {
  if (!empresa || !usuario || !senha) throw new CplugError('Faltam as variáveis CPLUG_EMPRESA, CPLUG_USUARIO e CPLUG_SENHA no servidor.');
  const s = createSession({ base, fetchImpl });
  const pages = [];
  const keep = (name, html) => { if (keepPages) pages.push({ name, html: redactHtml(html) }); };

  const home = await signIn(s, { empresa, usuario, senha, keep, pages });

  let companies = parseCompanies(home.html);
  if (!companies.length) {
    const rel = await s.request('/sistema/relatorios/vendas');
    companies = parseCompanies(rel.html);
  }
  if (!companies.length) companies = [{ id: null, name: 'Empresa atual' }];

  const stores = [];
  for (const c of companies) {
    const store = { id: c.id, name: c.name, products: null, payments: null, errors: [] };
    try {
      if (c.id !== null) await s.request(`/sistema/empresa/escolhida/${c.id}/back`, { referer: '/sistema/relatorios/vendas' });
      const page = await s.request('/sistema/relatorios/vendas');
      const t = formToken(page.html);
      // nome da loja como aparece no topo/relatório (ex.: "MT SINOP ... - 63.532.954/0002-46")
      const cnpj = text(page.html).match(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/);
      if (cnpj) store.cnpj = cnpj[0];

      const prod = await reportRequest(s, reportForm(t, { date_start: br(date), date_end: br(date), groupProductsByDay: '1' }), { wait });
      keep(`loja-${c.id}-produtos`, prod.html);
      store.products = parseProducts(prod.html);
      if (!store.products) store.errors.push(WAIT_RE.test(prod.html) && !hasReport(prod.html)
        ? 'O CPlug pediu para aguardar e não gerou o relatório de produtos. Tente de novo em 1 minuto.'
        : 'Não achei a tabela de vendas por produto.');

      await wait(gap); // intervalo entre relatórios, para não esbarrar no limite do CPlug
      const t2 = formToken(prod.html) || t;
      const pay = await reportRequest(s, reportForm(t2, { tab_actived: 'day', dt_start: br(date), dt_end: br(date), show: 'method' }), { wait });
      keep(`loja-${c.id}-pagamentos`, pay.html);
      store.payments = parsePayments(pay.html);
      if (!store.payments) store.errors.push(WAIT_RE.test(pay.html) && !hasReport(pay.html)
        ? 'O CPlug pediu para aguardar e não gerou o relatório de formas de pagamento. Tente de novo em 1 minuto.'
        : 'Não achei a tabela de vendas por forma de pagamento.');
      await wait(gap);
    } catch (e) {
      store.errors.push(e.message);
    }
    stores.push(store);
  }
  return { date, fetched_at: new Date().toISOString(), stores, pages };
}

// ---------- diagnóstico do caixa (só leitura) ----------
// O CPlug tem relatórios de caixa (abertura, sangria, suprimento, fechamento por operador). Antes de
// ligar a conferência do dinheiro, este diagnóstico só OLHA: acha os links de caixa do menu, abre as
// páginas, preenche os campos de data do formulário com o dia pedido e guarda o que veio (tabelas,
// listas de dados e formulários), sem senha nem códigos de segurança. Nada é alterado no CPlug.
const CASH_PATHS = ['/sistema/relatorios/movimento-caixa'];
const MAX_PAGE = 250000;
const UNSAFE = /logout|sair|abrir|fechar|reabrir|estorn|cancel|delete|excluir|remover|destroy|create|store|update|edit|novo|nova|salvar|save|imprimir|print/i;

function cashLinks(html) {
  const out = new Map();
  for (const m of String(html).matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = text(m[2]);
    let path;
    try { path = new URL(decode(m[1]), 'https://x').pathname; } catch { continue; }
    // Só páginas de consulta: nada que abra, feche, crie, altere ou apague.
    if (!/^\/sistema\//.test(path) || UNSAFE.test(path)) continue;
    if (/caixa|sangria|suprimento|fechamento/i.test(norm(label)) || /caixa|sangria|suprimento|fechamento/i.test(path)) {
      if (!out.has(path)) out.set(path, label);
    }
  }
  return [...out].map(([path, label]) => ({ path, label }));
}

function forms(html) {
  const out = [];
  for (const m of String(html).matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const attr = (a, n) => (a.match(new RegExp(`\\b${n}=["']([^"']*)["']`, 'i')) || [])[1] || '';
    const fields = [];
    for (const i of m[2].matchAll(/<input\b([^>]*)>/gi)) {
      const name = attr(i[1], 'name');
      if (!name) continue;
      const type = (attr(i[1], 'type') || 'text').toLowerCase();
      const secret = /token|password|senha/i.test(name) || type === 'password';
      fields.push({ name, type, value: secret ? (attr(i[1], 'value') ? '***' : '') : decode(attr(i[1], 'value')) });
    }
    for (const sel of m[2].matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
      const name = attr(sel[1], 'name');
      if (!name) continue;
      const options = [...sel[2].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)]
        .map((o) => ({ value: decode(attr(o[1], 'value')), label: text(o[2]), selected: /\bselected\b/i.test(o[1]) }));
      fields.push({ name, type: 'select', value: (options.find((o) => o.selected) || options[0] || {}).value || '', options: options.slice(0, 30) });
    }
    out.push({ action: attr(m[1], 'action'), method: (attr(m[1], 'method') || 'GET').toUpperCase(), fields });
  }
  return out;
}

// O que a página mostrou, resumido para leitura humana.
function pageSummary(res) {
  const all = dataArrays(res.html);
  return {
    status: res.status,
    url: new URL(res.url).pathname,
    title: text((res.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || ''),
    headings: [...res.html.matchAll(/<h[1-5]\b[^>]*>([\s\S]*?)<\/h[1-5]>/gi)].map((h) => text(h[1])).filter(Boolean).slice(0, 15),
    wait: (res.html.match(WAIT_RE) || [])[0] || null,
    tables: tables(res.html).slice(0, 6).map((t) => ({ head: t.head, rows_count: t.rows.length, rows: t.rows.slice(0, 15) })),
    data: all.slice(0, 6).map((arr) => ({ keys: Object.keys(arr[0]), count: arr.length, items: arr.slice(0, 15) })),
    forms: forms(res.html).filter((f) => f.fields.some((x) => !/token/i.test(x.name))).slice(0, 4),
    links: cashLinks(res.html).slice(0, 20),
  };
}

// Formulário com o dia pedido: campos de data recebem dd/mm/aaaa (ou aaaa-mm-dd, se o campo for type=date).
function fillDates(form, date, token) {
  const out = {};
  for (const f of form.fields) {
    if (f.type === 'submit' || f.type === 'button') continue;
    if (/token/i.test(f.name)) { out[f.name] = token || ''; continue; }
    const isDate = f.type === 'date' || /(^|_|-)(dt|date|data)(_|-|$)|(^|_)(dt|date|data)_?(start|end|ini|inicio|fim|de|ate)|^(start|end|inicio|fim)_?(dt|date|data)?$/i.test(f.name);
    out[f.name] = isDate ? (f.type === 'date' ? date : br(date)) : (f.value === '***' ? '' : f.value);
  }
  return out;
}

async function exploreCash({ date, empresa, usuario, senha, base, fetchImpl, wait = sleep, gap = 3500 } = {}) {
  if (!empresa || !usuario || !senha) throw new CplugError('Faltam as variáveis CPLUG_EMPRESA, CPLUG_USUARIO e CPLUG_SENHA no servidor.');
  const s = createSession({ base, fetchImpl });
  const pages = [];
  const keep = (name, html) => { if (pages.length < 40) pages.push({ name, html: redactHtml(html).slice(0, MAX_PAGE) }); };
  const home = await signIn(s, { empresa, usuario, senha, keep, pages });
  let companies = parseCompanies(home.html);
  const menu = cashLinks(home.html);
  const paths = [...new Set([...menu.map((l) => l.path), ...CASH_PATHS])].slice(0, 6);
  if (!companies.length) companies = [{ id: null, name: 'Empresa atual' }];

  const stores = [];
  for (const c of companies) {
    const store = { id: c.id, name: c.name, moves: [], extrato_pages: 0, probes: [], errors: [] };
    try {
      if (c.id !== null) await s.request(`/sistema/empresa/escolhida/${c.id}/back`, { referer: '/sistema' });
      for (const path of paths) {
        const page = await s.request(path, { referer: '/sistema' });
        const probe = { path, page: pageSummary(page) };
        keep(`loja-${c.id}${path.replace(/\//g, '-')}`, page.html);
        // Relatório que pede período: envia o formulário com o dia, como o navegador faria.
        // Só formulários de RELATÓRIO (endereço com /relatorios/), nunca os de abrir/fechar caixa.
        const actionOf = (f) => (f.action ? new URL(f.action, new URL(page.url)).pathname : new URL(page.url).pathname);
        const form = page.status === 200 && forms(page.html).find((f) => /\/relatorios\//.test(actionOf(f)) && !UNSAFE.test(actionOf(f))
          && f.fields.some((x) => /(dt|date|data)/i.test(x.name) || x.type === 'date'));
        if (form) {
          await wait(gap);
          const action = actionOf(form);
          let body = fillDates(form, date, formToken(page.html));
          let r = null;
          for (let attempt = 0; attempt < 4; attempt += 1) {
            r = form.method === 'POST'
              ? await s.request(action, { method: 'POST', form: body, referer: path })
              : await s.request(`${action}?${new URLSearchParams(body)}`, { referer: path });
            const m = r.html.match(WAIT_RE);
            if (!m) break;
            await wait((Number(m[1]) + 1) * 1000);
            body = { ...body, ...(formToken(r.html) && body._token !== undefined ? { _token: formToken(r.html) } : {}) };
          }
          probe.submitted = { action, method: form.method, fields: Object.fromEntries(Object.entries(body).map(([k, v]) => [k, /token/i.test(k) ? '***' : v])) };
          probe.result = pageSummary(r);
          keep(`loja-${c.id}${path.replace(/\//g, '-')}-resultado`, r.html);
          // O CPlug entrega o relatório de caixa como PDF embutido na página (<embed src=".../pdf/...">):
          // baixa o arquivo (só leitura) para ver o que ele traz.
          const pdfSrc = [...r.html.matchAll(/<(?:embed|iframe|object)\b[^>]*(?:src|data)=["']([^"']+)["']/gi)].map((m) => decode(m[1]))
            .map((u) => { try { return new URL(u, new URL(r.url)).pathname; } catch { return ''; } })
            .find((u) => /^\/sistema\/relatorios\/[^?#]*\/pdf\//.test(u) && !UNSAFE.test(u));
          if (pdfSrc) {
            await wait(gap);
            const f = await s.request(pdfSrc, { referer: action, binary: true });
            const isPdf = f.buffer.subarray(0, 5).toString() === '%PDF-';
            probe.pdf = { path: pdfSrc, status: f.status, type: f.type, bytes: f.buffer.length, is_pdf: isPdf,
              base64: isPdf && f.buffer.length <= 3000000 ? f.buffer.toString('base64') : null,
              preview: isPdf ? null : text(f.buffer.toString('utf8')).slice(0, 2000) };
          }
          // Detalhe de uma sessão de caixa, se o resultado tiver link para ela (só abre, não altera).
          const detail = cashLinks(r.html).find((l) => /\d/.test(l.path) && l.path !== path);
          if (detail) {
            await wait(gap);
            const d = await s.request(detail.path, { referer: action });
            probe.detail = { path: detail.path, page: pageSummary(d) };
            keep(`loja-${c.id}-detalhe`, d.html);
          }
        }
        store.probes.push(probe);
        await wait(gap);
      }
    } catch (e) {
      store.errors.push(e.message);
    }
    stores.push(store);
  }
  return { date, fetched_at: new Date().toISOString(), menu, paths, stores, pages };
}

// ---------- Procura, só lendo, a tela do CPlug que mostra o REFORÇO (valor digitado na abertura do caixa) ----------
// O "Movimento de Caixa" (PDF) só traz o total esperado. Aqui o robô abre telas candidatas (PDV, logs, extratos,
// fluxo de caixa, relatório dinâmico), envia os formulários de RELATÓRIO com o dia, segue as listas que a página carrega
// (DataTables) e procura as palavras abertura/suprimento/reforço/troco/sangria. Só GET (e POST de /relatorios/).
const SEARCH_PATHS = ['/sistema/pdv/gerenciamento', '/sistema/pdv', '/sistema/relatorios/logs-de-usuarios', '/sistema/fluxo-de-caixa',
  '/sistema/relatorios/self-service', '/sistema/relatorios/vendas'];

// Financeiro → Extrato do CPlug (achado na procura de 17/12/2026): o PDV lança "Reforço do PDV - Recebimento" (entrada)
// e "Sangria do PDV - Pagamento" (saída), em dinheiro, com a conta "PDV 1 (LOJA)" / "PDV 2 (LOJA)" e o valor.
// A tela aceita o filtro por GET (o mesmo endereço dos botões de página), então o robô só ABRE a lista do dia.
function extratoUrl(date, page = 1) {
  const q = new URLSearchParams({ results_per_page: '500', page: String(page), date1: date, date2: date, period: 'all', obs: '', customer: '0',
    account_plan: '', show_balance: '0', show_balance_past: '0', show_accounts: '0', show_total: '0', btn: 'btn_filter_now', show_period: '0',
    supplier: '0', show_charts: '0', cost_center: '', type_filter: 'all-type', status_filter: 'all-status', transfer: 'off', payment_method: '',
    date_period_filter: 'date', competence_date_filter: 'on', due_date_filter: '', payment_date_filter: '', recurrence_filter: 'off' });
  return `/sistema/extratos?${q}`;
}

// Linhas de reforço/sangria do PDV na tabela do Extrato.
// Colunas: [marcar, competência, pagamento, categoria, conta, descrição, método, valor original, valor final, …].
function parseExtratoMoves(html) {
  const out = [];
  for (const m of String(html).matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const row = m[1];
    if (!/check_element/.test(row)) continue;
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => text(c[1]));
    const desc = cells[5] || '';
    const kind = /refor[cç]o do pdv/i.test(desc) ? 'reforco' : /sangria do pdv/i.test(desc) ? 'sangria' : null;
    if (!kind) continue;
    const conta = cells[4] || '';
    const cm = conta.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
    const dt = (cells[1] || '').match(/(\d{2})\/(\d{2})\/(\d{2,4})/);
    out.push({
      id: (row.match(/value=["'](\d+)["']/) || [])[1] || null,
      tipo: kind, data: dt ? `${dt[3].length === 2 ? `20${dt[3]}` : dt[3]}-${dt[2]}-${dt[1]}` : null,
      pdv: cm ? cm[1].trim() : conta, loja: cm ? cm[2].trim() : null, categoria: cells[3] || '', descricao: desc,
      metodo: cells[6] || '', valor_cents: cents(cells[8] || cells[7] || ''),
    });
  }
  return out;
}

// Lê, só abrindo a tela, os reforços e sangrias do PDV de um dia na loja já escolhida (todas as páginas).
async function extratoMoves(get, date, { maxPages = 10 } = {}) {
  const moves = []; const seen = new Set(); let pages = 0; let last = 1; let firstHtml = '';
  for (let page = 1; page <= Math.min(last, maxPages); page += 1) {
    const r = await get(extratoUrl(date, page), { referer: '/sistema/extratos' });
    pages += 1;
    if (r.status !== 200) throw new CplugError(`O Extrato do CPlug não abriu (resposta ${r.status}).`);
    if (page === 1) firstHtml = r.html;
    for (const x of parseExtratoMoves(r.html)) {
      const k = x.id || JSON.stringify(x);
      if (!seen.has(k)) { seen.add(k); moves.push(x); }
    }
    const nums = [...r.html.matchAll(/[?&](?:amp;)?page=(\d+)/g)].map((x) => Number(x[1])).filter((n) => n < 1000);
    last = Math.max(last, ...nums, 1);
  }
  // Só o dia pedido (se o CPlug ignorar o filtro, não misturar outros dias).
  return { moves: moves.filter((x) => !x.data || x.data === date), pages, html: firstHtml };
}
const SEARCH_RE = /(suprimento|sangria|abertura|refor[cç]o|troco|fundo de caixa|valor inicial|saldo inicial|movimenta[cç][aã]o de caixa)/gi;

function keywordHits(raw, max = 20) {
  const t = /^\s*[[{]/.test(raw) ? String(raw).replace(/\s+/g, ' ') : text(raw);
  const out = []; const seen = new Set();
  for (const m of t.matchAll(SEARCH_RE)) {
    const ctx = t.slice(Math.max(0, m.index - 140), m.index + 160).trim();
    const key = ctx.slice(100, 220);
    if (seen.has(key)) continue;
    seen.add(key); out.push(ctx);
    if (out.length >= max) break;
  }
  return out;
}

// Endereços que a página carrega por trás (listas DataTables, ajax), só dentro de /sistema e sem ação perigosa.
function ajaxUrls(html, pageUrl) {
  const out = new Set();
  const re = /(?:url|ajax|source|sAjaxSource)\s*[:=]\s*["'`]([^"'`]+)["'`]|data-(?:url|source|ajax)=["']([^"']+)["']/gi;
  for (const m of String(html).matchAll(re)) {
    const u = decode(m[1] || m[2] || '');
    if (!u || /\$\{|\+/.test(u)) continue;
    let path; try { const x = new URL(u, pageUrl); if (x.host !== new URL(pageUrl).host) continue; path = x.pathname + x.search; } catch { continue; }
    if (!/^\/sistema\//.test(path) || UNSAFE.test(path) || /\.(js|css|png|jpg|svg|woff2?)$/i.test(path)) continue;
    out.add(path);
  }
  return [...out].slice(0, 6);
}

async function searchCash({ date, empresa, usuario, senha, base, fetchImpl, wait = sleep, gap = 2500, maxRequests = 60, deep = true } = {}) {
  if (!empresa || !usuario || !senha) throw new CplugError('Faltam as variáveis CPLUG_EMPRESA, CPLUG_USUARIO e CPLUG_SENHA no servidor.');
  const s = createSession({ base, fetchImpl });
  const pages = [];
  const keep = (name, html) => { if (pages.length < 60) pages.push({ name, html: redactHtml(html).slice(0, MAX_PAGE) }); };
  const home = await signIn(s, { empresa, usuario, senha, keep, pages });
  let companies = parseCompanies(home.html);
  if (!companies.length) companies = [{ id: null, name: 'Empresa atual' }];
  let budget = maxRequests;
  const get = async (path, opts = {}) => { budget -= 1; await wait(gap); return s.request(path, opts); };
  const stores = [];
  for (const c of companies) {
    const store = { id: c.id, name: c.name, moves: [], extrato_pages: 0, probes: [], errors: [] };
    try {
      if (c.id !== null) await s.request(`/sistema/empresa/escolhida/${c.id}/back`, { referer: '/sistema' });
      // 1º o Extrato filtrado no dia (é onde o reforço fica); depois as outras telas, se sobrar fôlego.
      try {
        const ex = await extratoMoves(get, date);
        store.moves = ex.moves; store.extrato_pages = ex.pages;
        keep(`loja-${c.id}-sistema-extratos-dia`, ex.html);
      } catch (e) { store.errors.push(`Extrato: ${e.message}`); }
      for (const path of (deep ? SEARCH_PATHS : [])) {
        if (budget <= 0) break;
        const page = await get(path, { referer: '/sistema' });
        const probe = { path, status: page.status, title: text((page.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || ''),
          hits: keywordHits(page.html), data: dataArrays(page.html).slice(0, 3).map((d) => ({ count: d.length, sample: d.slice(0, 5) })), forms: forms(page.html).map((f) => ({ action: f.action, method: f.method, fields: f.fields.map((x) => x.name) })), extra: [] };
        keep(`loja-${c.id}${path.replace(/\//g, '-')}`, page.html);
        if (page.status === 200) {
          const actionOf = (f) => (f.action ? new URL(f.action, new URL(page.url)).pathname : new URL(page.url).pathname);
          const form = forms(page.html).find((f) => /\/relatorios\//.test(actionOf(f)) && !UNSAFE.test(actionOf(f))
            && f.fields.some((x) => /(dt|date|data)/i.test(x.name) || x.type === 'date'));
          const look = [];
          if (form && budget > 0) {
            const action = actionOf(form);
            let body = fillDates(form, date, formToken(page.html)); let r = null;
            for (let attempt = 0; attempt < 3 && budget > 0; attempt += 1) {
              r = form.method === 'POST' ? await get(action, { method: 'POST', form: body, referer: path }) : await get(`${action}?${new URLSearchParams(body)}`, { referer: path });
              const m = r.html.match(WAIT_RE); if (!m) break;
              await wait((Number(m[1]) + 1) * 1000);
            }
            if (r) { look.push(['formulario', action, r]); keep(`loja-${c.id}${path.replace(/\//g, '-')}-resultado`, r.html); }
          }
          const [dd, mm, yy] = [date.slice(8, 10), date.slice(5, 7), date.slice(0, 4)];
          for (const u of ajaxUrls(page.html, page.url)) {
            if (budget <= 0) break;
            const sep = u.includes('?') ? '&' : '?';
            const url = `${u}${sep}draw=1&start=0&length=100&data_inicio=${dd}/${mm}/${yy}&data_fim=${dd}/${mm}/${yy}&dt_start=${dd}/${mm}/${yy}&dt_end=${dd}/${mm}/${yy}`;
            const r = await get(url, { referer: path, ajax: true });
            look.push(['lista', u, r]); keep(`loja-${c.id}-lista${u.replace(/[/?&=]/g, '-').slice(0, 80)}`, r.html);
          }
          // links da própria página que falam de caixa/abertura/suprimento/log (um nível, só abrir)
          const links = [];
          for (const m of String(page.html).matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
            let lp; try { const x = new URL(decode(m[1]), page.url); if (x.host !== new URL(page.url).host) continue; lp = x.pathname; } catch { continue; }
            if (!/^\/sistema\//.test(lp) || UNSAFE.test(lp) || lp === path || SEARCH_PATHS.includes(lp)) continue;
            if (/caixa|abertura|suprimento|sangria|log|moviment|turno/i.test(`${lp} ${norm(text(m[2]))}`)) links.push(lp);
          }
          for (const lp of [...new Set(links)].slice(0, 3)) {
            if (budget <= 0) break;
            const r = await get(lp, { referer: path });
            look.push(['link', lp, r]); keep(`loja-${c.id}${lp.replace(/\//g, '-')}`, r.html);
          }
          for (const [kind, p2, r] of look) probe.extra.push({ kind, path: p2, status: r.status, hits: keywordHits(r.html), data: dataArrays(r.html).slice(0, 3).map((d) => ({ count: d.length, sample: d.slice(0, 5) })) });
        }
        store.probes.push(probe);
      }
    } catch (e) { store.errors.push(e.message); }
    stores.push(store);
  }
  const found = [];
  for (const st of stores) for (const p of st.probes) {
    if (p.hits.length) found.push({ loja: st.name, path: p.path, hits: p.hits.slice(0, 5) });
    for (const x of p.extra) if (x.hits.length) found.push({ loja: st.name, path: x.path, hits: x.hits.slice(0, 5) });
  }
  return { date, fetched_at: new Date().toISOString(), found, stores, pages, requests: maxRequests - budget };
}

// Resumo da procura em linguagem simples: onde apareceram as palavras e, se a tela trouxer lista com valores,
// os lançamentos de abertura/suprimento/reforço/troco/sangria (operador, hora, tipo, valor).
function summarizeSearch(r) {
  const KEY = /suprimento|abertura|refor|troco|valor.?inicial|saldo.?inicial|sangria/i;
  const rows = []; const seen = new Set();
  const pick = (o, re) => { const k = Object.keys(o).find((x) => re.test(norm(x))); return k ? o[k] : null; };
  for (const st of r.stores || []) {
    const lists = [];
    for (const p of st.probes || []) {
      for (const d of p.data || []) lists.push([p.path, d]);
      for (const x of p.extra || []) for (const d of x.data || []) lists.push([x.path, d]);
    }
    for (const [path, d] of lists) for (const o of d.sample || []) {
      const flat = JSON.stringify(o);
      if (!KEY.test(flat)) continue;
      const tipo = Object.values(o).find((v) => typeof v === 'string' && KEY.test(v)) || Object.keys(o).find((k) => KEY.test(k)) || '';
      const row = { loja: st.name, tela: path, operador: pick(o, /operador|usuario|user|vendedor|nome/), quando: pick(o, /hora|data|date|created|abertura_em|dt_/),
        tipo: text(String(tipo)).slice(0, 60), valor: pick(o, /valor|value|total|amount|quantia/) };
      const key = JSON.stringify(row);
      if (!seen.has(key)) { seen.add(key); rows.push(row); }
    }
  }
  // Extrato do CPlug: reforço e sangria do PDV com valor (o que realmente interessa).
  const moves = [];
  for (const st of r.stores || []) for (const x of st.moves || []) {
    moves.push({ loja: st.name, tela: '/sistema/extratos', operador: x.pdv, quando: x.data ? `${x.data.slice(8, 10)}/${x.data.slice(5, 7)}/${x.data.slice(0, 4)}` : null,
      tipo: x.tipo === 'reforco' ? 'Reforço' : `Sangria${x.categoria && !/ajuste de caixa/i.test(x.categoria) ? ` (${x.categoria})` : ''}`,
      valor: (x.valor_cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) });
  }
  const totals = (r.stores || []).map((st) => {
    const sum = (k) => (st.moves || []).filter((x) => x.tipo === k).reduce((a, x) => a + x.valor_cents, 0);
    return { loja: st.name, reforco_cents: sum('reforco'), sangria_cents: sum('sangria'), lido: (st.extrato_pages || 0) > 0 };
  });
  const brl = (c) => `R$ ${(c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const pagesWith = [...new Set((r.found || []).map((f) => f.path))];
  let verdict;
  if (r.error) verdict = `Não consegui procurar: ${r.error}`;
  else if (totals.some((t) => t.lido)) {
    verdict = `Extrato do CPlug no dia: ${totals.map((t) => (t.lido ? `${t.loja}: reforço ${brl(t.reforco_cents)}, sangria ${brl(t.sangria_cents)}` : `${t.loja}: Extrato não lido`)).join(' · ')}.`;
    rows.unshift(...moves);
  } else if (rows.length) verdict = `Achei lançamentos de abertura/suprimento em ${[...new Set(rows.map((x) => x.tela))].join(', ')}. Dá para o sistema ler o reforço real dali.`;
  else if (pagesWith.length) verdict = `As palavras aparecem em ${pagesWith.length} tela(s), mas sem uma lista com valores por caixa. Veja os trechos abaixo; se nenhum mostrar o valor digitado, o CPlug não guarda o reforço numa tela de consulta e o sistema continua calculando.`;
  else verdict = 'Nenhuma tela de consulta do CPlug mostra o reforço digitado na abertura. O sistema continua calculando o reforço (gaveta de ontem e vendas em dinheiro).';
  return { verdict, totals, rows: rows.slice(0, 60), pages: (r.found || []).slice(0, 20), requests: r.requests || 0 };
}

// ---------- Configuração FISCAL do CPlug (só leitura), pedido do dono em 19/12/2026 ----------
// O contador avisou que o XML das NF-e sai "tudo como tributado" (CFOP 5102 / CSOSN 102) e sem o CFOP de ST, mesmo
// com a opção certa escolhida na tela. Aqui o robô SÓ ABRE (GET) as telas Configurações Fiscais, Produtos (alguns
// produtos) e NF-e, e baixa o XML de uma nota, para mostrar onde está a regra que manda no XML. Nunca envia formulário.
const FISCAL_BLOCK = /logout|sair|excluir|delete|destroy|remover|apagar|cancel|estorn|abrir|fechar|reabrir|transmit|enviar|emitir|inutiliz|duplicar|clonar|copiar|gerar|importar|salvar|store|update|novo|nova|create|carta-de-correcao|cce/i;
const FISCAL_RE = /cfop|csosn|\bcst\b|cest|ncm|icms|substitu|\bst\b|regime|natureza|tribut|\bcrt\b|origem|fiscal|aliq|al[ií]quota|benef|fcp|mva|pis|cofins|ipi|ibs|cbs/i;

// Todos os campos da página (dentro ou fora de <form>), com o rótulo e o valor escolhido.
function fieldValues(html) {
  const h = String(html);
  const attr = (a, n) => (a.match(new RegExp(`\\b${n}=["']([^"']*)["']`, 'i')) || [])[1] || '';
  const labels = new Map();
  for (const m of h.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi)) { const f = attr(m[1], 'for'); if (f) labels.set(f, text(m[2])); }
  const near = (idx) => { // rótulo mais próximo antes do campo
    const before = h.slice(Math.max(0, idx - 600), idx);
    const ls = [...before.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)];
    return ls.length ? text(ls[ls.length - 1][1]) : '';
  };
  const out = [];
  for (const m of h.matchAll(/<input\b([^>]*)>/gi)) {
    const a = m[1]; const name = attr(a, 'name'); const id = attr(a, 'id');
    const type = (attr(a, 'type') || 'text').toLowerCase();
    if (!name || ['hidden', 'submit', 'button', 'password'].includes(type) || /token|senha|password/i.test(name)) continue;
    const value = (type === 'checkbox' || type === 'radio') ? (/\bchecked\b/i.test(a) ? `marcado (${decode(attr(a, 'value'))})` : null) : decode(attr(a, 'value'));
    if (value === null) continue;
    out.push({ name, label: labels.get(id) || near(m.index), value });
  }
  for (const m of h.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const name = attr(m[1], 'name'); const id = attr(m[1], 'id');
    if (!name) continue;
    const opts = [...m[2].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)];
    const sel = opts.filter((o) => /\bselected\b/i.test(o[1]));
    out.push({ name, label: labels.get(id) || near(m.index), value: sel.length ? sel.map((o) => `${decode(attr(o[1], 'value'))} = ${text(o[2])}`).join(' | ') : '(nada escolhido)' });
  }
  for (const m of h.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    const name = attr(m[1], 'name'); if (!name || /token/i.test(name)) continue;
    out.push({ name, label: labels.get(attr(m[1], 'id')) || near(m.index), value: text(m[2]).slice(0, 300) });
  }
  return out;
}
const fiscalOnly = (fields) => fields.filter((f) => FISCAL_RE.test(`${f.name} ${f.label}`) || /^(5|6)\d{3}\b|^\d{3}\b.*(simples|tribut|substitu)/i.test(f.value));

// Links internos de uma página que valem abrir para ler (sem ação perigosa).
function readLinks(html, pageUrl, re) {
  const out = new Map();
  for (const m of String(html).matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let x; try { x = new URL(decode(m[1]), pageUrl); } catch { continue; }
    if (x.host !== new URL(pageUrl).host || !/^\/sistema\//.test(x.pathname) || FISCAL_BLOCK.test(x.pathname)) continue;
    const label = text(m[2]);
    if (re.test(`${x.pathname} ${norm(label)}`)) { const k = x.pathname + x.search; if (!out.has(k)) out.set(k, label); }
  }
  return [...out].map(([path, label]) => ({ path, label }));
}
// Endereços citados em JSON/HTML (listas DataTables trazem os botões como texto).
function hrefsIn(raw) {
  return [...String(raw).replace(/\\\//g, '/').matchAll(/(?:https?:\/\/[^"'\s<>]+)?(\/sistema\/[^"'\s<>\\]+)/g)].map((m) => decode(m[1]));
}

// XML da NF-e: o que a Sefaz recebeu, item a item.
function parseNfeXml(xml) {
  const x = String(xml);
  const tag = (src, t) => (src.match(new RegExp(`<${t}>([^<]*)</${t}>`)) || [])[1] || null;
  const ide = (x.match(/<ide>([\s\S]*?)<\/ide>/) || [])[1] || '';
  const emit = (x.match(/<emit>([\s\S]*?)<\/emit>/) || [])[1] || '';
  const items = [...x.matchAll(/<det\b[^>]*>([\s\S]*?)<\/det>/g)].map((m) => {
    const d = m[1]; const icms = (d.match(/<ICMS>([\s\S]*?)<\/ICMS>/) || [])[1] || '';
    return { codigo: tag(d, 'cProd'), produto: tag(d, 'xProd'), ncm: tag(d, 'NCM'), cest: tag(d, 'CEST'), cfop: tag(d, 'CFOP'),
      grupo_icms: (icms.match(/<(ICMS\w+)>/) || [])[1] || null, orig: tag(icms, 'orig'), csosn: tag(icms, 'CSOSN'), cst: tag(icms, 'CST'),
      vBCSTRet: tag(icms, 'vBCSTRet'), vICMSSTRet: tag(icms, 'vICMSSTRet'), valor: tag(d, 'vProd') };
  });
  return { numero: tag(ide, 'nNF'), serie: tag(ide, 'serie'), modelo: tag(ide, 'mod'), natureza: tag(ide, 'natOp'), emissao: tag(ide, 'dhEmi'),
    emitente: tag(emit, 'xNome'), crt: tag(emit, 'CRT'), versao: (x.match(/versao="([^"]+)"/) || [])[1] || null, items };
}

async function exploreFiscal({ empresa, usuario, senha, base, fetchImpl, wait = sleep, gap = 2500, nfeNumero = '11', nfeChave = '', maxRequests = 70 } = {}) {
  if (!empresa || !usuario || !senha) throw new CplugError('Faltam as variáveis CPLUG_EMPRESA, CPLUG_USUARIO e CPLUG_SENHA no servidor.');
  const s = createSession({ base, fetchImpl });
  const pages = [];
  const keep = (name, html) => { if (pages.length < 70) pages.push({ name, html: redactHtml(html).slice(0, MAX_PAGE) }); };
  const home = await signIn(s, { empresa, usuario, senha, keep, pages });
  let companies = parseCompanies(home.html);
  if (!companies.length) companies = [{ id: null, name: 'Empresa atual' }];
  let budget = maxRequests;
  const get = async (path, opts = {}) => {
    if (budget <= 0) throw new CplugError('Limite de telas da leitura atingido.');
    if (FISCAL_BLOCK.test(new URL(path, 'https://x').pathname)) throw new CplugError(`Endereço recusado (não é só leitura): ${path}`);
    budget -= 1; await wait(gap); return s.request(path, { method: 'GET', ...opts });
  };
  const look = (name, r) => { keep(name, r.html); return { path: new URL(r.url).pathname, status: r.status, title: text((r.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || ''),
    headings: [...r.html.matchAll(/<h[1-5]\b[^>]*>([\s\S]*?)<\/h[1-5]>/gi)].map((h) => text(h[1])).filter(Boolean).slice(0, 12),
    fiscal: fiscalOnly(fieldValues(r.html)).slice(0, 80) }; };
  const stores = [];
  for (const c of companies) {
    const st = { id: c.id, name: c.name, config: [], produtos: [], nfe: null, errors: [] };
    try {
      if (c.id !== null) await s.request(`/sistema/empresa/escolhida/${c.id}/back`, { referer: '/sistema' });
      // 1) Configurações Fiscais e as abas/telas ligadas (natureza de operação, regras, tributação…)
      const cfg = await get('/sistema/configuracoes-fiscais', { referer: '/sistema' });
      st.config.push(look(`loja-${c.id}-configuracoes-fiscais`, cfg));
      const subs = readLinks(cfg.html, cfg.url, /fiscal|tribut|natureza|regra|cfop|csosn|cst|nfe|nfc|imposto|operac/i)
        .filter((l) => l.path.split('?')[0] !== '/sistema/configuracoes-fiscais').slice(0, 8);
      for (const l of subs) {
        try { const r = await get(l.path, { referer: '/sistema/configuracoes-fiscais' }); st.config.push({ link: l.label, ...look(`loja-${c.id}${l.path.replace(/[/?&=]/g, '-').slice(0, 80)}`, r) }); }
        catch (e) { st.errors.push(`${l.path}: ${e.message}`); }
      }
      for (const u of ajaxUrls(cfg.html, cfg.url).slice(0, 3)) {
        try { const r = await get(u, { referer: '/sistema/configuracoes-fiscais', ajax: true }); keep(`loja-${c.id}-lista${u.replace(/[/?&=]/g, '-').slice(0, 60)}`, r.html);
          st.config.push({ lista: u, status: r.status, itens: dataArrays(r.html).slice(0, 2).map((d) => d.slice(0, 30)) }); } catch (e) { st.errors.push(`${u}: ${e.message}`); }
      }
      // 2) Produtos: a lista e a ficha de alguns sorvetes da nota (a aba fiscal fica na ficha)
      if (c === companies[0]) {
        const pl = await get('/sistema/produtos', { referer: '/sistema' });
        keep(`loja-${c.id}-produtos`, pl.html);
        let raw = pl.html; const lists = [];
        for (const u of ajaxUrls(pl.html, pl.url).slice(0, 2)) {
          const sep = u.includes('?') ? '&' : '?';
          try { const r = await get(`${u}${sep}draw=1&start=0&length=200&search%5Bvalue%5D=SENSA`, { referer: '/sistema/produtos', ajax: true });
            keep(`loja-${c.id}-produtos-lista`, r.html); raw += r.html; lists.push(u); } catch (e) { st.errors.push(`${u}: ${e.message}`); }
        }
        const cand = [...new Set(hrefsIn(raw).filter((h) => /^\/sistema\/produtos?\/[^?]*\d/.test(h) && !FISCAL_BLOCK.test(h.split('?')[0])))];
        st.produtos_links = cand.slice(0, 20); st.produtos_listas = lists;
        for (const h of cand.slice(0, 3)) {
          try { const r = await get(h, { referer: '/sistema/produtos' });
            st.produtos.push(look(`loja-${c.id}${h.replace(/[/?&=]/g, '-').slice(0, 80)}`, r)); } catch (e) { st.errors.push(`${h}: ${e.message}`); }
        }
      }
      // 3) NF-e: acha a nota e baixa o XML (só download)
      const nl = await get('/sistema/nfe', { referer: '/sistema' });
      keep(`loja-${c.id}-nfe`, nl.html);
      let raw = nl.html;
      for (const u of ajaxUrls(nl.html, nl.url).slice(0, 2)) {
        const sep = u.includes('?') ? '&' : '?';
        try { const r = await get(`${u}${sep}draw=1&start=0&length=100`, { referer: '/sistema/nfe', ajax: true }); keep(`loja-${c.id}-nfe-lista`, r.html); raw += r.html; }
        catch (e) { st.errors.push(`${u}: ${e.message}`); }
      }
      const links = [...new Set(hrefsIn(raw))].filter((h) => /xml/i.test(h) && !/excluir|delete|cancel|inutiliz|enviar|transmit|email/i.test(h));
      const want = nfeChave || nfeNumero;
      const mine = links.filter((h) => (nfeChave && h.includes(nfeChave)));
      st.nfe = { links_xml: links.slice(0, 20), lista_tem_a_nota: !!want && new RegExp(`\\b0*${nfeNumero}\\b`).test(text(raw)) };
      const tries = (mine.length ? mine : links).slice(0, 4);
      for (const h of tries) {
        let r; try { r = await get(h, { referer: '/sistema/nfe', binary: true }); } catch (e) { st.errors.push(`${h}: ${e.message}`); continue; }
        const body = r.buffer.toString('utf8');
        if (/<nfeProc|<NFe\b/.test(body)) {
          const parsed = parseNfeXml(body);
          if (!st.nfe.xml || String(parsed.numero) === String(Number(nfeNumero))) st.nfe.xml = { path: h, ...parsed };
          if (String(parsed.numero) === String(Number(nfeNumero))) break;
        }
      }
    } catch (e) { st.errors.push(e.message); }
    stores.push(st);
  }
  return { fetched_at: new Date().toISOString(), nfe: nfeNumero, stores, pages, requests: maxRequests - budget };
}

// ---------- 2ª leitura fiscal (19/12/2026): regime das lojas, grupos de ICMS, TODOS os produtos e XML das notas ----------
// Linhas da lista de notas (/sistema/nfe ou /sistema/nfe/lista/saidas): número, venda, modelo, cliente, data, valor, situação, XML.
function parseNfeRows(html, pageUrl) {
  const out = [];
  for (const m of String(html).matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const row = m[1];
    const id = (row.match(/\/sistema\/nfe\/editar\/(\d+)/) || [])[1];
    if (!id) continue;
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => text(c[1])).filter((c) => c !== '');
    const xmlA = [...row.matchAll(/<a\b([^>]*)>/gi)].map((a) => a[1]).find((a) => /XML/i.test(a) && /href=/.test(a));
    let xml = null;
    if (xmlA) { try { const u = new URL(decode((xmlA.match(/href=["']([^"']+)/) || [])[1]), pageUrl); xml = u.pathname + u.search; } catch { /* sem link */ } }
    const modelo = cells.find((c) => /^NFC?e$/i.test(c)) || null;
    out.push({ id, numero: cells[0] || null, venda: cells[1] || null, modelo, cliente: cells[modelo ? cells.indexOf(modelo) + 2 : 3] || null,
      data: cells.find((c) => /\d{2}\/\d{2}\/\d{4}/.test(c)) || null, valor: cells.find((c) => /^R\$/.test(c)) || null,
      situacao: cells.find((c) => /transmitida|pendente|cancelada|inutilizada|sucesso|processamento/i.test(c)) || null, xml });
  }
  return out;
}
// Ficha do produto: o essencial por loja (aba tax_groups[n]).
function productFiscal(html) {
  const f = fieldValues(html);
  const val = (name) => { const x = f.find((y) => y.name === name); return x ? x.value.replace(/^[^=]*= /, '') : null; };
  const nm = (String(html).match(/name=["']name["'][^>]*value=["']([^"']*)|value=["']([^"']*)["'][^>]*name=["']name["']/) || []);
  const abas = {};
  for (const n of [1, 2, 3, 4]) {
    if (!f.some((y) => y.name.startsWith(`tax_groups[${n}]`))) continue;
    abas[n] = { icms: val(`tax_groups[${n}][id_icms_grupo]`), pis_cofins: val(`tax_groups[${n}][id_pis_cofins_grupo]`), cfop: val(`tax_groups[${n}][cfop]`) };
  }
  return { nome: decode(nm[1] || nm[2] || ''), ncm: (val('id_ncm') || '').slice(0, 8), cest: (val('id_cest') || '').slice(0, 7), origem: (val('id_icms_origem_mercadoria') || '').slice(0, 1), abas };
}

async function auditFiscal({ empresa, usuario, senha, base, fetchImpl, wait = sleep, gap = 1500, maxRequests = 330, desde = '01/11/2026', ate = '', nfceAmostra = 3 } = {}) {
  if (!empresa || !usuario || !senha) throw new CplugError('Faltam as variáveis CPLUG_EMPRESA, CPLUG_USUARIO e CPLUG_SENHA no servidor.');
  const s = createSession({ base, fetchImpl });
  const pages = [];
  const keep = (name, html) => { if (pages.length < 40) pages.push({ name, html: redactHtml(html).slice(0, MAX_PAGE) }); };
  const home = await signIn(s, { empresa, usuario, senha, keep, pages });
  let companies = parseCompanies(home.html);
  if (!companies.length) companies = [{ id: null, name: 'Empresa atual' }];
  let budget = maxRequests;
  const get = async (path, opts = {}) => {
    if (budget <= 0) throw new CplugError('Limite de telas da leitura atingido.');
    const pth = new URL(path, 'https://x').pathname;
    if (FISCAL_BLOCK.test(pth)) throw new CplugError(`Endereço recusado (não é só leitura): ${path}`);
    budget -= 1; await wait(gap); return s.request(path, { method: 'GET', ...opts });
  };
  const fim = ate || (() => { const d = new Date(Date.now() - 4 * 3600e3); return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`; })();
  const out = { fetched_at: null, desde, ate: fim, empresas: [], grupos_icms: [], produtos: [], erros: [] };
  const tryDo = async (label, fn) => { try { await fn(); } catch (e) { out.erros.push(`${label}: ${e.message}`); } };

  for (const c of companies) {
    const emp = { id: c.id, name: c.name, dados: [], notas: [], pendentes: [], xml: [] };
    await tryDo(`${c.name}: escolher empresa`, async () => { if (c.id !== null) await s.request(`/sistema/empresa/escolhida/${c.id}/back`, { referer: '/sistema' }); });
    // Regime tributário e dados fiscais da empresa
    await tryDo(`${c.name}: dados da empresa`, async () => {
      const r = await get('/sistema/empresa/editar', { referer: '/sistema' });
      keep(`loja-${c.id}-empresa-editar`, r.html);
      emp.dados = fieldValues(r.html).filter((f) => /crt|regime|simples|tribut|cnpj|^ie$|inscri|razao|nome|fantasia|cnae|uf|estado/i.test(`${f.name} ${f.label}`)).slice(0, 40);
    });
    if (c === companies[0]) {
      await tryDo('filiais', async () => {
        const r = await get('/sistema/empresa', { referer: '/sistema' });
        keep('empresa-filiais', r.html);
        out.filiais = tables(r.html).slice(0, 3).map((t) => ({ head: t.head, rows: t.rows.slice(0, 10) }));
      });
      // Grupos de ICMS: lista e o detalhe de cada um (CSOSN/CST)
      await tryDo('grupos de ICMS', async () => {
        const r = await get('/sistema/grupo-icms', { referer: '/sistema/configuracoes-fiscais' });
        keep('grupo-icms', r.html);
        const ids = [...new Set([...r.html.matchAll(/\/sistema\/grupo-icms\/editar\/(\d+)/g)].map((m) => m[1]))].slice(0, 15);
        for (const id of ids) {
          await tryDo(`grupo ICMS ${id}`, async () => {
            const g = await get(`/sistema/grupo-icms/editar/${id}`, { referer: '/sistema/grupo-icms' });
            if (out.grupos_icms.length < 2) keep(`grupo-icms-${id}`, g.html);
            out.grupos_icms.push({ id, campos: fieldValues(g.html).filter((f) => !/^_/.test(f.name)).slice(0, 40) });
          });
        }
      });
      // TODOS os produtos: as páginas da lista e a ficha de cada um
      await tryDo('produtos', async () => {
        const ids = new Map();
        for (let page = 1; page <= 12; page += 1) {
          const r = await get(`/sistema/produtos?order_col=code&order=asc&index_service=0&page=${page}`, { referer: '/sistema/produtos' });
          if (page === 1) keep('produtos-p1', r.html);
          const before = ids.size;
          for (const m of r.html.matchAll(/\/sistema\/produto\/editar\/(\d+)/g)) ids.set(m[1], true);
          if (ids.size === before) break;
          const last = Math.max(1, ...[...r.html.matchAll(/[?&](?:amp;)?page=(\d+)/g)].map((x) => Number(x[1])));
          if (page >= last) break;
        }
        out.produtos_total = ids.size;
        for (const id of ids.keys()) {
          if (budget <= 25) { out.erros.push(`Produtos: parei em ${out.produtos.length} de ${ids.size} (limite de telas).`); break; }
          await tryDo(`produto ${id}`, async () => {
            const r = await get(`/sistema/produto/editar/${id}`, { referer: '/sistema/produtos' });
            out.produtos.push({ id, ...productFiscal(r.html) });
          });
        }
      });
    }
    // Notas fiscais do período: NF-e (55) todas, NFC-e (65) só uma amostra; e as pendentes
    for (const [mod, max] of [['55', 50], ['65', nfceAmostra]]) {
      await tryDo(`${c.name}: lista de notas ${mod}`, async () => {
        const q = new URLSearchParams({ mod, dhEmi_start: desde, dhEmi_end: fim });
        const r = await get(`/sistema/nfe/lista/saidas?${q}`, { referer: '/sistema/nfe' });
        keep(`loja-${c.id}-notas-${mod}`, r.html);
        const rows = parseNfeRows(r.html, r.url);
        emp.notas.push(...rows.map((x) => ({ ...x, mod })));
        for (const row of rows.filter((x) => x.xml && /transmitida/i.test(x.situacao || '')).slice(0, max)) {
          await tryDo(`XML ${row.numero}`, async () => {
            const f = await get(row.xml, { referer: '/sistema/nfe', binary: true });
            const body = f.buffer.toString('utf8');
            if (/<nfeProc|<NFe\b/.test(body)) {
              const x = parseNfeXml(body);
              const resumo = {};
              for (const it of x.items) { const k = `CFOP ${it.cfop} / ${it.csosn ? `CSOSN ${it.csosn}` : `CST ${it.cst}`} / CEST ${it.cest || '—'}`; resumo[k] = (resumo[k] || 0) + 1; }
              emp.xml.push({ numero: x.numero, modelo: x.modelo, serie: x.serie, natureza: x.natureza, crt: x.crt, emissao: x.emissao, itens: x.items.length, resumo, items: x.items.slice(0, 30) });
            } else emp.xml.push({ numero: row.numero, erro: `não veio XML (${f.status}, ${f.type})` });
          });
        }
      });
    }
    await tryDo(`${c.name}: notas pendentes`, async () => {
      const q = new URLSearchParams({ status: '1', dhEmi_start: desde, dhEmi_end: fim });
      const r = await get(`/sistema/nfe/lista/saidas?${q}`, { referer: '/sistema/nfe' });
      emp.pendentes = parseNfeRows(r.html, r.url).map(({ xml, ...x }) => x);
    });
    out.empresas.push(emp);
  }
  out.fetched_at = new Date().toISOString();
  out.requests = maxRequests - budget;
  out.pages = pages;
  return out;
}

// ---------- Correção fiscal dos produtos (19/12/2026): SIMULAR (só lê) e APLICAR 1 produto por vez (só o dono) ----------
// O "Salvar" da ficha envia o formulário #product-form (POST /sistema/produto/salvar/{id}, urlencoded). O robô monta o corpo
// igual ao navegador (todos os campos "bem-sucedidos" do formulário), troca SÓ os campos fiscais combinados, envia, lê a ficha
// de novo e confere que nada além deles mudou. O estado anterior volta com "desfazer" (o mesmo corpo de antes).
const FISCAL_FIELDS = (aba) => ({ icms: `tax_groups[${aba}][id_icms_grupo]`, pis: `tax_groups[${aba}][id_pis_cofins_grupo]`, cfop: `tax_groups[${aba}][cfop]` });

// Campos que o navegador enviaria ao salvar o formulário (ordem e repetições preservadas).
function formPairs(html, formId = 'product-form') {
  const h = String(html);
  const start = h.search(new RegExp(`<form\\b[^>]*id=["']${formId}["']`, 'i'));
  if (start < 0) return null;
  const open = h.slice(start).match(/^<form\b([^>]*)>/i);
  const attr = (a, n) => (a.match(new RegExp(`\\b${n}\\s*=\\s*["']([^"']*)["']`, 'i')) || [])[1];
  const has = (a, n) => new RegExp(`\\b${n}\\b(?!-)`, 'i').test(a.replace(/["'][^"']*["']/g, '""'));
  // fim do formulário: o </form> que fecha ESTE form (sem forms aninhados no HTML válido)
  const end = h.indexOf('</form>', start);
  const body = h.slice(start, end < 0 ? h.length : end);
  const pairs = [];
  // percorre os controles na ordem do documento
  const re = /<(input|select|textarea)\b([^>]*)>/gi; let m;
  while ((m = re.exec(body))) {
    const tag = m[1].toLowerCase(); const a = m[2];
    let inner = '';
    if (tag !== 'input') {
      const close = body.toLowerCase().indexOf(`</${tag}>`, re.lastIndex);
      inner = body.slice(re.lastIndex, close < 0 ? body.length : close);
      if (close >= 0) re.lastIndex = close + tag.length + 3;
    }
    const name = attr(a, 'name');
    if (!name || has(a, 'disabled')) continue;
    if (attr(a, 'form') && attr(a, 'form') !== formId) continue;
    if (tag === 'input') {
      const type = (attr(a, 'type') || 'text').toLowerCase();
      if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) continue;
      if ((type === 'checkbox' || type === 'radio') && !has(a, 'checked')) continue;
      const v = attr(a, 'value');
      pairs.push([name, decode(v === undefined ? ((type === 'checkbox' || type === 'radio') ? 'on' : '') : v)]);
    } else if (tag === 'select') {
      const opts = [...inner.matchAll(/<option\b([^>]*)>([\s\S]*?)(?=<option\b|<\/optgroup|$)/gi)].map((o) => ({ a: o[1], label: text(o[2].replace(/<\/option>[\s\S]*$/i, '')) }))
        .map((o) => ({ value: decode(attr(o.a, 'value') !== undefined ? attr(o.a, 'value') : o.label), sel: has(o.a, 'selected'), dis: has(o.a, 'disabled') }));
      if (has(a, 'multiple')) { for (const o of opts.filter((x) => x.sel && !x.dis)) pairs.push([name, o.value]); continue; }
      const sel = opts.filter((x) => x.sel); const pick = sel.length ? sel[sel.length - 1] : opts.find((x) => !x.dis);
      if (pick) pairs.push([name, pick.value]);
    } else {
      pairs.push([name, decode(inner.replace(/^\r?\n/, ''))]);
    }
  }
  return { action: attr(open[1], 'action') || '', method: (attr(open[1], 'method') || 'GET').toUpperCase(), pairs };
}
// Opções de um select (valor e texto), para achar o grupo pelo nome.
function selectOptions(html, name) {
  const esc = name.replace(/[[\]]/g, '\\$&');
  const m = String(html).match(new RegExp(`<select\\b[^>]*name=["']${esc}["'][^>]*>([\\s\\S]*?)<\\/select>`, 'i'));
  if (!m) return [];
  return [...m[1].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)].map((o) => ({ value: decode((o[1].match(/value=["']([^"']*)["']/) || [])[1] || ''), label: text(o[2]), selected: /\bselected\b/i.test(o[1]) }));
}
const optLabel = (html, name, value) => (selectOptions(html, name).find((o) => o.value === value) || {}).label || value || '(vazio)';

// Monta o que mudaria num produto: alvo = { abas: [1], icms: 'nome do grupo', pis: 'nome do grupo', cfop: '5405' }.
function fiscalChange(html, alvo) {
  const form = formPairs(html);
  if (!form) return { erro: 'Não achei o formulário da ficha do produto.' };
  if (!/^\/sistema\/produto\/salvar\/\d+$/.test(new URL(form.action || 'x:', 'https://connectplug.com.br').pathname)) return { erro: `Endereço de salvar inesperado: ${form.action}` };
  const want = []; const erros = [];
  for (const aba of alvo.abas || [1]) {
    const f = FISCAL_FIELDS(aba);
    for (const [k, campo] of Object.entries(f)) {
      if (!alvo[k]) continue;
      const opts = selectOptions(html, campo);
      if (!opts.length) { erros.push(`campo ${campo} não existe`); continue; }
      const alvoTxt = String(alvo[k]).trim();
      const o = opts.find((x) => x.value === alvoTxt) || opts.find((x) => norm(x.label) === norm(alvoTxt)) || opts.find((x) => norm(x.label).startsWith(norm(alvoTxt)));
      // O CPlug só lista o CFOP 5405 depois que o grupo de ST é escolhido na tela (a lista vem do grupo): vale o código.
      const free = !o && k === 'cfop' && /^[1-7]\d{3}$/.test(alvoTxt);
      if (!o && !free) { erros.push(`opção "${alvoTxt}" não existe em ${campo}`); continue; }
      const atual = (form.pairs.find(([n]) => n === campo) || [])[1];
      const para = o ? o.value : alvoTxt;
      want.push({ aba, campo, tipo: k, de: atual ?? '', de_txt: optLabel(html, campo, atual), para, para_txt: o ? o.label : `${alvoTxt} (fora da lista atual da tela)`, muda: atual !== para });
    }
  }
  return { form, mudancas: want, erros };
}
function applyPairs(pairs, mudancas) {
  const out = pairs.map(([n, v]) => [n, v]);
  for (const m of mudancas) {
    const i = out.findIndex(([n]) => n === m.campo);
    if (i >= 0) out[i][1] = m.para; else out.push([m.campo, m.para]);
  }
  return out;
}
// Compara dois formulários: o que mudou (por nome, na ordem).
function diffPairs(a, b) {
  const group = (ps) => { const g = new Map(); for (const [n, v] of ps) { if (/^_token$/.test(n)) continue; if (!g.has(n)) g.set(n, []); g.get(n).push(v); } return g; };
  const ga = group(a); const gb = group(b); const out = [];
  for (const n of new Set([...ga.keys(), ...gb.keys()])) {
    const x = JSON.stringify(ga.get(n) || []); const y = JSON.stringify(gb.get(n) || []);
    if (x !== y) out.push({ campo: n, antes: (ga.get(n) || []).join(' | ').slice(0, 120), depois: (gb.get(n) || []).join(' | ').slice(0, 120) });
  }
  return out;
}

async function fiscalSession({ empresa, usuario, senha, base, fetchImpl }) {
  if (!empresa || !usuario || !senha) throw new CplugError('Faltam as variáveis CPLUG_EMPRESA, CPLUG_USUARIO e CPLUG_SENHA no servidor.');
  const s = createSession({ base, fetchImpl });
  const home = await signIn(s, { empresa, usuario, senha, keep: () => {}, pages: [] });
  const companies = parseCompanies(home.html);
  if (companies.length && companies[0].id !== null) await s.request(`/sistema/empresa/escolhida/${companies[0].id}/back`, { referer: '/sistema' });
  return s;
}

// Ids de todos os produtos (lista do cadastro, página a página). Só GET.
async function listProductIds(s, wait = sleep, gap = 1500) {
  const found = new Map();
  for (let page = 1; page <= 12; page += 1) {
    await wait(gap);
    const r = await s.request(`/sistema/produtos?order_col=code&order=asc&index_service=0&page=${page}`, { referer: '/sistema/produtos' });
    const before = found.size;
    for (const m of r.html.matchAll(/\/sistema\/produto\/editar\/(\d+)/g)) found.set(m[1], true);
    if (found.size === before) break;
  }
  return [...found.keys()];
}

// ---------- Custo e preço dos produtos (para o CMV). Só LÊ a ficha de cada produto. ----------
const PRICE_FIELD = /cust|cost|pre[cç]o|price|valor|value|venda|sale|margem|margin|markup|lucro/i;
// "1.234,56" | "1234.56" | "12,5" → centavos
function moneyCents(v) {
  let t = String(v ?? '').replace(/[R$\s]/g, '');
  if (!t || !/\d/.test(t)) return null;
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  const n = Number(t);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
function productPrices(html) {
  const form = formPairs(html);
  const info = productFiscal(html);
  const campos = {};
  let codigo = null;
  for (const [k, v] of form ? form.pairs : []) {
    if (/^(code|codigo|cod|code_product)$/i.test(k) && v) codigo = String(v).trim();
    if (/^tax_groups/i.test(k) || !PRICE_FIELD.test(k)) continue;
    campos[k] = v;
  }
  return { nome: info.nome, codigo, campos };
}
async function readProductCosts({ ids = null, wait = sleep, gap = 1500, ...cred } = {}) {
  const s = await fiscalSession(cred);
  const lista = ids || await listProductIds(s, wait, gap);
  const produtos = []; const erros = [];
  for (const id of lista) {
    try {
      await wait(gap);
      const r = await s.request(`/sistema/produto/editar/${id}`, { referer: '/sistema/produtos' });
      produtos.push({ id: String(id), ...productPrices(r.html) });
    } catch (e) { erros.push(`produto ${id}: ${e.message}`); }
  }
  return { fetched_at: new Date().toISOString(), produtos, erros };
}
// Escolhe o campo de CUSTO e o de PREÇO DE VENDA (o nome mais comum com valor > 0) e monta a tabela.
function summarizeCosts(r) {
  const count = (re, not) => {
    const c = new Map();
    for (const p of r.produtos || []) for (const [k, v] of Object.entries(p.campos || {})) {
      if (!re.test(k) || (not && not.test(k)) || !(moneyCents(v) > 0)) continue;
      c.set(k, (c.get(k) || 0) + 1);
    }
    return [...c.entries()].sort((a, b) => b[1] - a[1]);
  };
  const custos = count(/cust|cost/i);
  const vendas = count(/venda|sale|pre[cç]o|price|valor|value/i, /cust|cost|promo|atacado|wholesale|min|max/i);
  const custoKey = custos[0]?.[0] || null; const vendaKey = vendas[0]?.[0] || null;
  const produtos = (r.produtos || []).map((p) => {
    const custo = custoKey ? moneyCents(p.campos[custoKey]) : null;
    const venda = vendaKey ? moneyCents(p.campos[vendaKey]) : null;
    return { id: p.id, codigo: p.codigo, nome: p.nome, custo_cents: custo > 0 ? custo : null, venda_cents: venda > 0 ? venda : null,
      cmv_pct: custo > 0 && venda > 0 ? Math.round((custo / venda) * 1000) / 10 : null };
  });
  return { fetched_at: r.fetched_at, campo_custo: custoKey, campo_venda: vendaKey, campos_custo: custos, campos_venda: vendas,
    com_custo: produtos.filter((p) => p.custo_cents).length, sem_custo: produtos.filter((p) => !p.custo_cents).length, produtos, erros: r.erros || [] };
}

// SIMULAR: lê as fichas (todos os produtos com o NCM, ou os ids dados) e mostra de → para. Não envia nada.
async function planProductFiscal({ alvo, ids = null, ncm = '21050010', wait = sleep, gap = 1500, ...cred } = {}) {
  const s = await fiscalSession(cred);
  const lista = ids || await listProductIds(s, wait, gap);
  const produtos = []; const erros = [];
  for (const id of lista) {
    try {
      await wait(gap);
      const r = await s.request(`/sistema/produto/editar/${id}`, { referer: '/sistema/produtos' });
      const info = productFiscal(r.html);
      if (!ids && ncm && info.ncm !== ncm) continue;
      const ch = fiscalChange(r.html, alvo);
      produtos.push({ id: String(id), nome: info.nome, ncm: info.ncm, cest: info.cest, campos: ch.form ? ch.form.pairs.length : 0,
        mudancas: (ch.mudancas || []).map(({ de, para, ...x }) => x), erros: [...(ch.erros || []), ...(ch.erro ? [ch.erro] : [])] });
    } catch (e) { erros.push(`produto ${id}: ${e.message}`); }
  }
  return { fetched_at: new Date().toISOString(), alvo, ncm, produtos, erros,
    a_mudar: produtos.filter((p) => p.mudancas.some((m) => m.muda)).length, ja_certos: produtos.filter((p) => p.mudancas.length && !p.mudancas.some((m) => m.muda)).length };
}

// APLICAR em UM produto: salva só os campos fiscais e confere. Devolve o corpo anterior (para desfazer).
async function applyProductFiscal({ id, alvo, restorePairs = null, wait = sleep, gap = 1500, ...cred } = {}) {
  if (!/^\d+$/.test(String(id))) throw new CplugError('Produto inválido.');
  const s = await fiscalSession(cred);
  await wait(gap);
  const before = await s.request(`/sistema/produto/editar/${id}`, { referer: '/sistema/produtos' });
  const info = productFiscal(before.html);
  let form; let body; let mudancas = [];
  if (restorePairs) {
    form = formPairs(before.html);
    if (!form) throw new CplugError('Não achei o formulário da ficha do produto.');
    body = restorePairs.map(([n, v]) => [n, /^_token$/.test(n) ? ((form.pairs.find(([x]) => x === '_token') || [])[1] || v) : v]);
  } else {
    const ch = fiscalChange(before.html, alvo);
    if (ch.erro) throw new CplugError(ch.erro);
    if (ch.erros.length) throw new CplugError(`Não dá para aplicar: ${ch.erros.join('; ')}`);
    form = ch.form; mudancas = ch.mudancas;
    if (!mudancas.some((m) => m.muda)) return { id: String(id), nome: info.nome, nada_a_fazer: true, mudancas };
    body = applyPairs(form.pairs, mudancas);
  }
  const action = new URL(form.action, 'https://connectplug.com.br').pathname;
  if (action !== `/sistema/produto/salvar/${id}`) throw new CplugError(`Endereço de salvar inesperado: ${form.action}`);
  await wait(gap);
  const saved = await s.request(action, { method: 'POST', form: body, referer: `/sistema/produto/editar/${id}` });
  const msgs = [...saved.html.matchAll(/class=["'][^"']*(?:alert|toast|help-block|has-error|error)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span|p|li)>/gi)].map((m) => text(m[1])).filter(Boolean).slice(0, 8);
  await wait(gap);
  const after = await s.request(`/sistema/produto/editar/${id}`, { referer: '/sistema/produtos' });
  const formAfter = formPairs(after.html);
  if (!formAfter) throw new CplugError('Salvou, mas não consegui ler a ficha de novo para conferir. Confira no CPlug.');
  const esperado = restorePairs ? body : body;
  const diffs = diffPairs(esperado, formAfter.pairs);
  const fiscais = new Set(mudancas.map((m) => m.campo));
  const mudouCerto = restorePairs ? true : mudancas.every((m) => (formAfter.pairs.find(([n]) => n === m.campo) || [])[1] === m.para);
  return { id: String(id), nome: info.nome, status: saved.status, url_depois: new URL(saved.url).pathname, mensagens: msgs,
    mudancas: mudancas.map(({ de, para, ...x }) => ({ ...x, de, para })), conferido: mudouCerto && diffs.length === 0, mudou_certo: mudouCerto,
    diferencas_inesperadas: diffs.filter((d) => !fiscais.has(d.campo)).slice(0, 40), antes: form.pairs, depois: productFiscal(after.html) };
}

// Resumo em linguagem simples (sem as páginas).
function summarizeFiscal(r) {
  const out = { fetched_at: r.fetched_at, requests: r.requests, lojas: [] };
  for (const st of r.stores || []) {
    out.lojas.push({ loja: st.name, erros: st.errors,
      config: (st.config || []).map((c) => ({ tela: c.path || c.lista, link: c.link, titulo: c.title, campos: c.fiscal || [], itens: c.itens })),
      produtos: (st.produtos || []).map((p) => ({ tela: p.path, titulo: p.title, campos: p.fiscal })), produtos_links: st.produtos_links || [],
      nfe: st.nfe });
  }
  return out;
}

// ---------- Caixa do CPlug: leitura diária do relatório "Movimento de Caixa" (só leitura) ----------
// O relatório vem em PDF (TCPDF). Por operador ("CAIXA Operador 1 (LOJA)"), cada abertura de caixa tem
// "DATA dd/mm/aaaa HORÁRIO hh:mm:ss' às 'hh:mm:ss" (sem o fim = caixa não fechado) e as linhas
// INFORMADO / REGISTRADO / DIFERENÇA / CANCELADO por DINHEIRO, DÉBITO, CRÉDITO, VOUCHER, OUTROS (= Pix), TOTAL.
// No fim: "TOTAL PERÍODO - N ABERTURA(S) DE CAIXA" com os totais, que usamos para conferir a leitura.
const CASH_COLS = ['dinheiro', 'debito', 'credito', 'voucher', 'outros', 'total'];
const CASH_ROWS = { INFORMADO: 'informado', REGISTRADO: 'registrado', DIFERENCA: 'diferenca', CANCELADO: 'cancelado' };
const unaccent = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '');

// Texto do PDF em linhas (itens com a mesma altura na página), cada linha como lista de pedaços.
async function pdfLines(buffer) {
  const { getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const lines = [];
  for (let i = 1; i <= pdf.numPages; i += 1) {
    const tc = await (await pdf.getPage(i)).getTextContent();
    const rows = [];
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const y = it.transform[5];
      let row = rows.find((r) => Math.abs(r.y - y) <= 2);
      if (!row) { row = { y, items: [] }; rows.push(row); }
      row.items.push([it.transform[4], it.str.trim()]);
    }
    rows.sort((a, b) => b.y - a.y);
    for (const r of rows) lines.push(r.items.sort((a, b) => a[0] - b[0]).map((x) => x[1]));
  }
  return lines;
}

const hhmm = (t) => (t ? (t.length === 5 ? `${t}:00` : t) : null);
function parseCashPdf(lines) {
  const out = { sessions: [], period: null, openings: null, problems: [] };
  let operator = null;
  let cur = null;
  let section = 'session';
  for (const cells of lines) {
    const line = cells.join(' ').replace(/\s+/g, ' ').trim();
    const up = unaccent(line).toUpperCase();
    if (/^CAIXA\s+\S/.test(up)) { operator = line.replace(/^CAIXA\s+/i, '').replace(/\s*\([^)]*\)\s*$/, '').trim(); section = 'session'; cur = null; continue; }
    if (/^DATA\s+\d{2}\/\d{2}\/\d{4}/.test(up)) {
      const m = up.match(/^DATA\s+(\d{2})\/(\d{2})\/(\d{4})\s+HORARIO\s+'?(\d{2}:\d{2}(?::\d{2})?)'?(?:\s+AS\s+'?(\d{2}:\d{2}(?::\d{2})?))?/);
      if (!m) { out.problems.push(`Linha de abertura que não entendi: "${line}"`); cur = null; continue; }
      cur = { seq: out.sessions.length + 1, operator, date: `${m[3]}-${m[2]}-${m[1]}`, opened_at: hhmm(m[4]), closed_at: hhmm(m[5] || null), rows: {} };
      out.sessions.push(cur);
      section = 'session';
      continue;
    }
    if (/^TOTAL DIFERENCA/.test(up)) { section = 'operador'; cur = null; continue; }
    if (/^TOTAL PERIODO/.test(up)) {
      section = 'periodo'; cur = null;
      out.period = {};
      const n = up.match(/(\d+)\s+ABERTURA/);
      out.openings = n ? Number(n[1]) : null;
      continue;
    }
    const rm = up.match(/^(INFORMADO|REGISTRADO|DIFERENCA|CANCELADO)\s+(.+)$/);
    if (!rm) continue;
    const values = rm[2].split(/\s+/).map(cents);
    if (values.length !== CASH_COLS.length || values.some((v) => v === null)) { out.problems.push(`Linha de valores que não entendi: "${line}"`); continue; }
    const row = Object.fromEntries(CASH_COLS.map((c, i) => [c, values[i]]));
    if (section === 'periodo' && out.period) out.period[CASH_ROWS[rm[1]]] = row;
    else if (section === 'session' && cur) cur.rows[CASH_ROWS[rm[1]]] = row;
  }
  // Conferência da própria leitura: cada abertura completa, soma das aberturas = total do período.
  for (const ss of out.sessions) {
    for (const k of Object.values(CASH_ROWS)) if (!ss.rows[k]) out.problems.push(`Abertura ${ss.operator || ''} ${ss.opened_at || ''}: faltou a linha ${k}.`);
  }
  if (out.openings !== null && out.openings !== out.sessions.length) out.problems.push(`O PDF diz ${out.openings} abertura(s) e eu li ${out.sessions.length}.`);
  if (out.sessions.length && !out.period) out.problems.push('Não achei o TOTAL PERÍODO no PDF.');
  if (out.period) {
    for (const k of Object.values(CASH_ROWS)) {
      if (!out.period[k]) continue;
      for (const c of CASH_COLS) {
        const sum = out.sessions.reduce((a, ss) => a + ((ss.rows[k] || {})[c] || 0), 0);
        if (sum !== out.period[k][c]) out.problems.push(`Soma das aberturas (${k} ${c}) não bate com o total do período.`);
      }
    }
  }
  return out;
}

// Lê o "Movimento de Caixa" de um dia em todas as lojas (todos os operadores). Só consulta: abre o
// formulário do relatório, envia o dia e baixa o PDF. Nunca abre, fecha nem altera caixa.
async function fetchCash({ date, empresa, usuario, senha, base, fetchImpl, wait = sleep, gap = 3500, parse = pdfLines } = {}) {
  if (!empresa || !usuario || !senha) throw new CplugError('Faltam as variáveis CPLUG_EMPRESA, CPLUG_USUARIO e CPLUG_SENHA no servidor.');
  const s = createSession({ base, fetchImpl });
  const home = await signIn(s, { empresa, usuario, senha, keep: () => {}, pages: [] });
  let companies = parseCompanies(home.html);
  if (!companies.length) companies = [{ id: null, name: 'Empresa atual' }];
  const path = CASH_PATHS[0];
  const stores = [];
  for (const c of companies) {
    const store = { id: c.id, name: c.name, cash: null, errors: [] };
    try {
      if (c.id !== null) await s.request(`/sistema/empresa/escolhida/${c.id}/back`, { referer: '/sistema' });
      const page = await s.request(path, { referer: '/sistema' });
      if (page.status !== 200) throw new Error(`O relatório de caixa respondeu ${page.status}.`);
      const cnpj = text(page.html).match(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/);
      if (cnpj) store.cnpj = cnpj[0];
      // O formulário do RELATÓRIO (ação = movimento-caixa, com datas). A página tem antes outro formulário sem ação
      // (contato: nome/e-mail/telefone) que não pode ser usado.
      const actionPath = (f) => { try { return f.action ? new URL(f.action, new URL(page.url)).pathname : ''; } catch { return ''; } };
      const form = forms(page.html).find((f) => actionPath(f) === path && f.fields.some((x) => /^dt_|date|data/i.test(x.name)));
      let body = form ? fillDates(form, date, formToken(page.html)) : { _token: formToken(page.html) || '', dt_start: br(date), dt_end: br(date) };
      body.id_user = ''; // todos os operadores (a loja inteira)
      if (!body._token || !body.dt_start) body = { ...body, _token: body._token || formToken(page.html) || '', dt_start: br(date), dt_end: br(date) };
      await wait(gap);
      let r = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        r = await s.request(path, { method: 'POST', form: body, referer: path });
        const m = r.html.match(WAIT_RE);
        if (!m) break;
        await wait((Number(m[1]) + 1) * 1000);
        body = { ...body, _token: formToken(r.html) || body._token };
      }
      const pdfPath = [...r.html.matchAll(/<(?:embed|iframe|object)\b[^>]*(?:src|data)=["']([^"']+)["']/gi)].map((m) => decode(m[1]))
        .map((u) => { try { return new URL(u, new URL(r.url)).pathname; } catch { return ''; } })
        .find((u) => u.startsWith(`${path}/pdf/`) && !UNSAFE.test(u));
      if (!pdfPath) throw new Error(WAIT_RE.test(r.html) ? 'O CPlug pediu para aguardar e não gerou o relatório de caixa.' : 'O CPlug não devolveu o PDF do relatório de caixa.');
      await wait(gap);
      const f = await s.request(pdfPath, { referer: path, binary: true });
      if (f.buffer.subarray(0, 5).toString() !== '%PDF-') throw new Error('O arquivo do relatório de caixa não é um PDF.');
      store.cash = parseCashPdf(await parse(f.buffer));
      for (const ss of store.cash.sessions) if (ss.date !== date) store.cash.problems.push(`Abertura de outro dia no PDF (${ss.date}).`);
      await wait(gap);
    } catch (e) {
      store.errors.push(e.message);
    }
    stores.push(store);
  }
  return { date, fetched_at: new Date().toISOString(), stores };
}

module.exports = { readProductCosts, summarizeCosts, productPrices, moneyCents, listProductIds, planProductFiscal, applyProductFiscal, formPairs, fiscalChange, diffPairs, applyPairs, auditFiscal, parseNfeRows, productFiscal, exploreFiscal, summarizeFiscal, parseNfeXml, fieldValues, parseExtratoMoves, extratoUrl, summarizeSearch, searchCash, keywordHits, ajaxUrls, fetchCash, parseCashPdf, pdfLines, CASH_COLS, exploreCash, cashLinks, forms, fetchDay, parseProducts, parsePayments, dataArrays, parseCompanies, tables, cents, qty, formToken, redactHtml, CplugError };
