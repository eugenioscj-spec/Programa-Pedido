'use strict';

// Conector do CPlug contra um "CPlug de mentira" local, que imita o caminho do site real
// (login com _token e cookie, troca de empresa, relatório de vendas em página HTML).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { fetchDay, parseProducts, parsePayments, cents } = require('../src/cplug');

const PRODUCTS = {
  1: [['---', 'Outras despesas, Descontos e Frete', '', '0', 'R$ -3,99'], ['543', 'SENSA BRIGADEIRO', '13/11/2026', '8.0000', 'R$ 47,92'],
    ['493', 'FESTA MELANCIA 60G', '13/11/2026', '46.0000', 'R$ 69,00']],
  2: [['102', '2 LITROS NAPOLITANO', '13/11/2026', '5.0000', 'R$ 119,95'], ['1205', 'AÇAI COM GUARANA 200G', '13/11/2026', '1.0000', 'R$ 1.012,25']],
};
const PAYMENTS = {
  1: [['Dinheiro', '3', 'R$ 40,00'], ['Cartão de Crédito', '2', 'R$ 52,93'], ['PIX', '1', 'R$ 20,00']],
  2: [['Cartão de Débito', '4', 'R$ 1.132,20']],
};

function fakeCplug({ password = 'certa', captchaScript = false, enforceCaptcha = false } = {}) {
  const sessions = new Map();
  let waitOnce = true;
  // como o CPlug real: tabela vazia e os dados numa lista que a DataTable usa para desenhar
  const dataTable = (rows) => `<div class="row title-report"><div>Vendas - Período</div></div><script>$tableList = $('.table').DataTable({
    "language": language, "data": ${JSON.stringify(rows.map(([code, name, date, amount, total]) => ({ unit: 'Un', code_product: code, name_product: name, sale_date: date, amount_product: amount, total_value: total })))},
    "columns": [{ "data": "code_product" }] });</script><table class="table"><thead><tr><th>Código</th><th>Produto</th><th>Data</th><th>Quantidade</th><th>Valor</th></tr></thead>
    <tfoot><tr><th>Total:</th><th></th><th></th><th></th><th></th></tr></tfoot></table>`;
  const table = (head, rows) => `<table class="table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td> ${c} </td>`).join('')}</tr>`).join('')}</tbody></table>`;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const sid = (req.headers.cookie || '').match(/laravel_session=(\w+)/)?.[1];
      const sess = sid && sessions.get(sid);
      const form = Object.fromEntries(new URLSearchParams(body));
      const send = (status, html, headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
      if (req.url === '/login' && req.method === 'GET') {
        const id = Math.random().toString(36).slice(2);
        sessions.set(id, { token: `tok${id}`, logged: false, company: 1 });
        return send(200, `${captchaScript ? '<script src="https://www.google.com/recaptcha/api.js?render=x"></script>' : ''}<form method="POST"><input type="hidden" name="_token" value="tok${id}"><input name="login_code"><input name="username"><input type="password" name="password"></form>`,
          { 'Set-Cookie': `laravel_session=${id}; path=/; httponly` });
      }
      if (req.url === '/login' && req.method === 'POST') {
        if (!sess || form._token !== sess.token) return send(419, 'Page Expired');
        if (enforceCaptcha) return send(200, '<p>Confirme que você não é um robô.</p><form><input type="password" name="password"></form>');
        if (form.login_code !== '1234' || form.username !== 'robo' || form.password !== password) return send(302, '', { Location: '/login' });
        sess.logged = true;
        return send(302, '', { Location: '/sistema' });
      }
      if (!sess || !sess.logged) return send(302, '', { Location: '/login' });
      if (req.url === '/sistema') {
        return send(200, `<ul class="empresas"><li><a href="https://x/sistema/empresa/escolhida/1/back">MT SINOP CENTRO</a></li>
          <li><a href="/sistema/empresa/escolhida/2/back">MT SINOP RESIDENCIAL BURITIS</a></li></ul>`);
      }
      const m = req.url.match(/^\/sistema\/empresa\/escolhida\/(\d+)\/back$/);
      if (m) { sess.company = Number(m[1]); return send(302, '', { Location: '/sistema/relatorios/vendas' }); }
      if (req.url === '/sistema/relatorios/vendas') {
        const header = `<h4>${sess.company === 2 ? 'MT SINOP RESIDENCIAL BURITIS - 63.532.954/0002-46' : 'MT SINOP CENTRO - 11.222.333/0001-81'}</h4>`;
        const tokenInput = `<input type="hidden" name="_token" value="${sess.token}">`;
        if (req.method === 'GET') return send(200, `${header}<form>${tokenInput}</form>`);
        if (form._token !== sess.token) return send(419, 'Page Expired');
        if (form.tab_actived === 'sale' && form.groupProductsByDay === '1' && form.date_start === '13/11/2026') {
          if (sess.company === 1) return send(200, `${header}${tokenInput}${dataTable(PRODUCTS[1])}`);
          return send(200, `${header}${tokenInput}<div class="title-report">Vendas</div>${table(['Código', 'Produto', 'Data', 'Quantidade', 'Valor'], PRODUCTS[sess.company])}`);
        }
        if (form.tab_actived === 'day' && form.show === 'method' && form.dt_start === '13/11/2026') {
          if (sess.company === 2 && waitOnce) { waitOnce = false; return send(200, `${tokenInput}<div class="modal">Relatório Vendas Aguarde 1 segundo(s) para gerar esse relatório.</div>`); }
          return send(200, `${header}${tokenInput}<div class="title-report">Vendas</div>${table(['Forma de pagamento', 'Quantidade', 'Valor total'], [...PAYMENTS[sess.company], ['Total', '', 'R$ 0,00']])}`);
        }
        return send(200, `${header}<p>Nenhum resultado</p>`);
      }
      return send(404, 'não achei');
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

test('leitura de valores e tabelas do CPlug', () => {
  assert.equal(cents('R$ 1.234,56'), 123456);
  assert.equal(cents('R$ -3,99'), -399);
  const p = parseProducts('<table><tr><th>Código</th><th>Produto</th><th>Data</th><th>Quantidade</th><th>Valor</th></tr><tr><td>546</td><td>SENSA CLASSICO</td><td>07/11/2026</td><td>8.0000</td><td>R$ 47,92</td></tr></table>');
  assert.deepEqual(p.items, [{ code: '546', name: 'SENSA CLASSICO', date: '07/11/2026', quantity: 8, value_cents: 4792 }]);
  assert.equal(parsePayments('<table><tr><th>Produto</th><th>Valor</th></tr></table>'), null);
});

test('busca do dia: login, as duas lojas, produtos e formas de pagamento', async (t) => {
  const server = await fakeCplug();
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const waits = [];
  const r = await fetchDay({ date: '2026-11-13', empresa: '1234', usuario: 'robo', senha: 'certa', base, wait: async (ms) => { waits.push(ms); } });
  assert.equal(r.stores.length, 2);
  const [centro, buritis] = r.stores;
  assert.equal(centro.name, 'MT SINOP CENTRO');
  assert.equal(buritis.cnpj, '63.532.954/0002-46');
  assert.deepEqual(centro.errors, []);
  assert.equal(centro.products.items.length, 2);
  assert.equal(centro.products.other_cents, -399);
  assert.equal(centro.products.total_cents, 4792 + 6900 - 399);
  assert.deepEqual(centro.payments.methods.map((m) => [m.method, m.count, m.value_cents]),
    [['Dinheiro', 3, 4000], ['Cartão de Crédito', 2, 5293], ['PIX', 1, 2000]]);
  assert.equal(centro.payments.total_cents, centro.products.total_cents, 'produtos e pagamentos batem');
  assert.equal(buritis.products.items[1].value_cents, 101225);
  assert.equal(buritis.payments.total_cents, 113220, 'esperou o "Aguarde" e pediu de novo');
  assert.equal(centro.products.source, 'data', 'leu a lista de dados da página');
  assert.ok(waits.includes(2000), 'esperou o tempo pedido pelo CPlug (+1 s)');
  // diagnóstico sem a senha e sem o código de segurança do formulário
  const dump = JSON.stringify(r.pages);
  assert.ok(r.pages.length >= 4);
  assert.ok(!dump.includes('certa') && !/value=\\?"tok/.test(dump));
});

test('login recusado e variáveis faltando dão mensagem clara', async (t) => {
  const server = await fakeCplug({ password: 'outra' });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(fetchDay({ date: '2026-11-13', empresa: '1234', usuario: 'robo', senha: 'certa', base, wait: async () => {} }), /recusou o login/);
  await assert.rejects(fetchDay({ date: '2026-11-13', empresa: '', usuario: 'robo', senha: 'x', base }), /CPLUG_EMPRESA/);
});

test('captcha: página que só carrega a ferramenta não bloqueia; exigido de verdade para a busca', async (t) => {
  const soScript = await fakeCplug({ captchaScript: true });
  const exigido = await fakeCplug({ captchaScript: true, enforceCaptcha: true });
  t.after(() => { soScript.close(); exigido.close(); });
  const args = { date: '2026-11-13', empresa: '1234', usuario: 'robo', senha: 'certa', wait: async () => {} };
  const ok = await fetchDay({ ...args, base: `http://127.0.0.1:${soScript.address().port}` });
  assert.equal(ok.stores.length, 2);
  await assert.rejects(fetchDay({ ...args, base: `http://127.0.0.1:${exigido.address().port}` }), /não sou um robô.*não vai contornar/);
});

test('página real do CPlug (diagnóstico de 13/11): produtos lidos da lista de dados', () => {
  const html = `<script>$tableList = $tableEle.DataTable({ "language": language, "data": [{"unit":"Un","code_product":"543","name_product":"SENSA BRIGADEIRO","sale_date":"13\\/11\\/2026","amount_product":"2.0000","total_value":"R$ 11,98"},{"unit":"Un","code_product":"---","name_product":"Outras despesas, Descontos e Frete","sale_date":"","amount_product":"0","total_value":"R$ -1,00"}], "footerCallback": function () {} });</script>`;
  const r = parseProducts(html);
  assert.deepEqual(r.items, [{ code: '543', name: 'SENSA BRIGADEIRO', date: '13/11/2026', quantity: 2, value_cents: 1198 }]);
  assert.equal(r.other_cents, -100);
  assert.equal(r.total_cents, 1098);
});

test('página real do CPlug (diagnóstico de 13/11): formas de pagamento pelo valor da venda, não o das devoluções', () => {
  const rows = [
    ['Dinheiro', 'R$ 98,75', '98.7500', 98.75], ['Cartão de Crédito', 'R$ 130,20', '130.2000', 228.95],
    ['Cartão de Débito', 'R$ 216,10', '216.1000', 445.05], ['PIX', 'R$ 114,16', '114.1600', 559.21],
  ].map(([method, mask, raw, acc]) => ({ group_selected: '13/11/2026', devolution_total_mask: 'R$ 0,00', devolution_total: 0, method, total_value_mask: mask, total_value: raw, group_value: acc }));
  const r = parsePayments(`<script>$('.table').DataTable({ "data": ${JSON.stringify(rows)} });</script>`);
  assert.deepEqual(r.methods.map((m) => [m.method, m.value_cents]), [['Dinheiro', 9875], ['Cartão de Crédito', 13020], ['Cartão de Débito', 21610], ['PIX', 11416]]);
  assert.equal(r.total_cents, 55921, 'igual ao total dos produtos da loja nesse dia');
  assert.equal(r.returns_cents, 0);
});

test('diagnóstico do caixa: acha o relatório no menu, gera com o dia e não abre links de alterar caixa', async (t) => {
  const seen = [];
  const sessions = new Map();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      const sid = (req.headers.cookie || '').match(/laravel_session=(\w+)/)?.[1];
      const sess = sid && sessions.get(sid);
      const form = Object.fromEntries(new URLSearchParams(body));
      const send = (status, html, headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
      if (req.url === '/login' && req.method === 'GET') {
        const id = Math.random().toString(36).slice(2);
        sessions.set(id, { token: `tok${id}`, logged: false });
        return send(200, `<form method="POST"><input type="hidden" name="_token" value="tok${id}"><input type="password" name="password"></form>`, { 'Set-Cookie': `laravel_session=${id}; path=/` });
      }
      if (req.url === '/login') { sess.logged = form.password === 'certa'; return send(302, '', { Location: '/sistema' }); }
      if (!sess?.logged) return send(302, '', { Location: '/login' });
      if (req.url === '/sistema') {
        return send(200, `<a href="/sistema/empresa/escolhida/2/back">MT SINOP BURITIS</a>
          <a href="/sistema/relatorios/fechamento-caixa">Fechamento de Caixa</a><a href="/sistema/caixa/abrir">Abrir caixa</a>`);
      }
      if (/escolhida\/2\/back/.test(req.url)) return send(302, '', { Location: '/sistema' });
      if (req.url === '/sistema/relatorios/fechamento-caixa' && req.method === 'GET') {
        return send(200, `<h4>Fechamento de Caixa</h4><form method="POST" action="/sistema/relatorios/fechamento-caixa"><input type="hidden" name="_token" value="${sess.token}">
          <input name="dt_start"><input name="dt_end"><select name="user"><option value="">Todos</option><option value="7">ANA</option></select></form>`);
      }
      if (req.url === '/sistema/relatorios/fechamento-caixa' && req.method === 'POST') {
        assert.equal(form._token, sess.token);
        assert.equal(form.dt_start, '14/12/2026');
        return send(200, `<script>var t = $('.t').DataTable({ "data": [{"operador":"ANA","abertura":"R$ 200,00","sangrias":"R$ 300,00","fechamento":"R$ 812,50"}] });</script>
          <a href="/sistema/relatorios/fechamento-caixa/55">Ver caixa</a><a href="/sistema/caixa/55/fechar">Fechar</a>
          <embed src="/sistema/relatorios/fechamento-caixa/pdf/2026-12-14/2026-12-14/0" alt="pdf">`);
      }
      if (req.url === '/sistema/relatorios/fechamento-caixa/pdf/2026-12-14/2026-12-14/0') {
        res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end(Buffer.from('%PDF-1.4 teste'));
      }
      if (req.url === '/sistema/relatorios/fechamento-caixa/55') return send(200, '<table><tr><th>Hora</th><th>Tipo</th><th>Valor</th></tr><tr><td>15:02</td><td>Sangria</td><td>R$ 300,00</td></tr></table>');
      return send(404, 'não achei');
    });
  });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const { exploreCash } = require('../src/cplug');
  const r = await exploreCash({ date: '2026-12-14', empresa: '1', usuario: 'robo', senha: 'certa', base: `http://127.0.0.1:${server.address().port}`, wait: async () => {} });
  assert.deepEqual(r.menu.map((l) => l.path), ['/sistema/relatorios/fechamento-caixa']);
  const probe = r.stores[0].probes.find((p) => p.path === '/sistema/relatorios/fechamento-caixa');
  assert.equal(probe.result.data[0].items[0].fechamento, 'R$ 812,50');
  assert.equal(probe.detail.page.tables[0].rows[0][1], 'Sangria');
  assert.equal(Buffer.from(probe.pdf.base64, 'base64').toString(), '%PDF-1.4 teste', 'baixou o PDF do relatório');
  assert.ok(!seen.some((x) => /abrir|fechar/.test(x)), 'não abriu links que alteram o caixa');
  assert.ok(!JSON.stringify(r).includes('certa') && !/tok[a-z0-9]{4}/.test(JSON.stringify(r.stores)), 'sem senha nem código de segurança');
});

test('procura do reforço: abre telas candidatas, segue a lista da página e acha "suprimento", sem abrir links de alterar', async (t) => {
  const seen = [];
  const sessions = new Map();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      const sid = (req.headers.cookie || '').match(/laravel_session=(\w+)/)?.[1];
      const sess = sid && sessions.get(sid);
      const form = Object.fromEntries(new URLSearchParams(body));
      const send = (status, html, headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
      if (req.url === '/login' && req.method === 'GET') {
        const id = Math.random().toString(36).slice(2);
        sessions.set(id, { token: `tok${id}`, logged: false });
        return send(200, `<form method="POST"><input type="hidden" name="_token" value="tok${id}"><input type="password" name="password"></form>`, { 'Set-Cookie': `laravel_session=${id}; path=/` });
      }
      if (req.url === '/login') { sess.logged = form.password === 'certa'; return send(302, '', { Location: '/sistema' }); }
      if (!sess?.logged) return send(302, '', { Location: '/login' });
      if (req.url === '/sistema') return send(200, '<a href="/sistema/empresa/escolhida/2/back">MT SINOP BURITIS</a>');
      if (/escolhida\/2\/back/.test(req.url)) return send(302, '', { Location: '/sistema' });
      if (req.url === '/sistema/pdv/gerenciamento') {
        return send(200, `<h4>Gerência do PDV</h4><a href="/sistema/pdv/caixas/9">Caixas do PDV</a><a href="/sistema/pdv/caixa/9/fechar">Fechar caixa</a>
          <script>$('#t').DataTable({ ajax: { url: "/sistema/pdv/gerenciamento/lista" } });</script>`);
      }
      if (req.url.startsWith('/sistema/pdv/gerenciamento/lista')) {
        assert.equal(req.headers['x-requested-with'], 'XMLHttpRequest');
        return send(200, JSON.stringify({ data: [{ operador: 'Operador 1', tipo: 'Suprimento', valor: '200,00', hora: '11:13' }] }));
      }
      if (req.url.startsWith('/sistema/extratos?')) {
        const q = new URL(req.url, 'http://x').searchParams;
        assert.equal(q.get('date1'), '2026-12-16'); assert.equal(q.get('date2'), '2026-12-16');
        const tr = (id, t, conta, desc, cat, valor) => `<tr><td><input type="checkbox" value="${id}" class="check_element"></td><td>16/12/26</td><td>16/12/26</td><td>${cat}</td><td>${conta}</td><td>${desc}</td><td>Dinheiro</td><td>${valor}</td><td>${valor}</td><td></td></tr>`;
        if (q.get('page') === '1') {
          return send(200, `<table>${tr(1, 'I', 'PDV 1 (MT SINOP BURITIS)', 'Reforço do PDV - Recebimento', 'Ajuste de Caixa', '150,00')}
            ${tr(2, 'I', 'Conta Padrão', 'Venda 25244 (1/1)', 'Faturamento', '20,00')}</table>
            <ul class="pagination"><li><a href="/sistema/extratos?results_per_page=500&page=2&date1=2026-12-16">2</a></li></ul>`);
        }
        return send(200, `<table>${tr(3, 'E', 'PDV 2 (MT SINOP BURITIS)', 'Sangria do PDV - Pagamento', 'Compras Supermercado', '1.065,40')}</table>`);
      }
      if (req.url === '/sistema/pdv/caixas/9') return send(200, '<table><tr><th>Abertura</th><th>Valor inicial</th></tr><tr><td>11:13</td><td>R$ 200,00</td></tr></table>');
      return send(404, 'não achei');
    });
  });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const { searchCash } = require('../src/cplug');
  const r = await searchCash({ date: '2026-12-16', empresa: '1', usuario: 'robo', senha: 'certa', base: `http://127.0.0.1:${server.address().port}`, wait: async () => {} });
  const paths = r.found.map((f) => f.path);
  assert.ok(paths.includes('/sistema/pdv/gerenciamento/lista'), JSON.stringify(r.found));
  assert.ok(paths.includes('/sistema/pdv/caixas/9'));
  assert.match(r.found.find((f) => f.path === '/sistema/pdv/gerenciamento/lista').hits[0], /Suprimento/);
  assert.ok(!seen.some((x) => /fechar|abrir/.test(x)), 'não abriu links que alteram o caixa');
  assert.ok(!JSON.stringify(r).includes('certa'), 'sem senha');
  const { summarizeSearch } = require('../src/cplug');
  const sum = summarizeSearch(r);
  assert.deepEqual(r.stores[0].moves.map((x) => [x.tipo, x.pdv, x.valor_cents]), [['reforco', 'PDV 1', 15000], ['sangria', 'PDV 2', 106540]]);
  assert.match(sum.verdict, /MT SINOP BURITIS: reforço R\$ 150,00, sangria R\$ 1\.065,40/);
  assert.deepEqual(sum.rows[0], { loja: 'MT SINOP BURITIS', tela: '/sistema/extratos', operador: 'PDV 1', quando: '16/12/2026', tipo: 'Reforço', valor: '150,00' });
  assert.equal(sum.rows[1].tipo, 'Sangria (Compras Supermercado)');
  assert.ok(sum.rows.some((x) => x.tela === '/sistema/pdv/gerenciamento/lista' && x.tipo === 'Suprimento'));
  assert.ok(!seen.some((x) => /excluir|delete/.test(x)), 'só abriu o Extrato, sem excluir nada');
  assert.match(summarizeSearch({ found: [], stores: [] }).verdict, /continua calculando/);
});

test('configuração fiscal: só abre telas (GET), lê campos fiscais, ficha do produto e o XML da nota, sem links de alterar', async (t) => {
  const seen = [];
  const sessions = new Map();
  const xml = `<?xml version="1.0"?><nfeProc versao="4.00"><NFe><infNFe versao="4.00"><ide><mod>55</mod><serie>1</serie><nNF>11</nNF><natOp>Venda</natOp></ide>
    <emit><xNome>GELARE LOJA MT01 LTDA</xNome><CRT>1</CRT></emit>
    <det nItem="1"><prod><cProd>544</cProd><xProd>SENSA CHOCOLATE BRANCO</xProd><NCM>21050010</NCM><CFOP>5102</CFOP><vProd>119.80</vProd></prod>
    <imposto><ICMS><ICMSSN102><orig>0</orig><CSOSN>102</CSOSN></ICMSSN102></ICMS></imposto></det></infNFe></NFe></nfeProc>`;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      const sid = (req.headers.cookie || '').match(/laravel_session=(\w+)/)?.[1];
      const sess = sid && sessions.get(sid);
      const form = Object.fromEntries(new URLSearchParams(body));
      const send = (status, html, headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
      if (req.url === '/login' && req.method === 'GET') {
        const id = Math.random().toString(36).slice(2);
        sessions.set(id, { logged: false });
        return send(200, `<form method="POST"><input type="hidden" name="_token" value="tok${id}"><input type="password" name="password"></form>`, { 'Set-Cookie': `laravel_session=${id}; path=/` });
      }
      if (req.url === '/login') { sess.logged = form.password === 'certa'; return send(302, '', { Location: '/sistema' }); }
      if (!sess?.logged) return send(302, '', { Location: '/login' });
      if (req.url === '/sistema') return send(200, '<a href="/sistema/empresa/escolhida/1/back">MT SINOP SETOR COMERCIAL</a>');
      if (/escolhida\/1\/back/.test(req.url)) return send(302, '', { Location: '/sistema' });
      if (req.url === '/sistema/configuracoes-fiscais') {
        return send(200, `<h3>Configurações Fiscais</h3><form method="POST" action="/sistema/configuracoes-fiscais/salvar">
          <label for="crt">Regime tributário (CRT)</label><select id="crt" name="crt"><option value="1" selected>Simples Nacional</option><option value="3">Normal</option></select>
          <label for="csosn">CSOSN padrão</label><select id="csosn" name="csosn_padrao"><option value="102" selected>102 - Tributada sem crédito</option><option value="500">500 - ICMS ST</option></select>
          <label for="cfop_st">CFOP venda com ST</label><input id="cfop_st" name="cfop_st" value="">
          <input type="checkbox" name="usar_st" value="1"></form>
          <a href="/sistema/naturezas-de-operacao">Naturezas de operação</a><a href="/sistema/naturezas-de-operacao/excluir/3">Excluir</a>`);
      }
      if (req.url === '/sistema/naturezas-de-operacao') return send(200, '<label for="c">CFOP</label><input id="c" name="cfop" value="5102">');
      if (req.url === '/sistema/produtos') return send(200, '<script>$("#t").DataTable({ ajax: { url: "/sistema/produtos/lista" } });</script>');
      if (req.url.startsWith('/sistema/produtos/lista')) return send(200, JSON.stringify({ data: [{ nome: 'SENSA CHOCOLATE BRANCO', acoes: '<a href=\\"/sistema/produtos/544/editar\\">e</a><a href=\\"/sistema/produtos/544/excluir\\">x</a>' }] }));
      if (req.url === '/sistema/produtos/544/editar') return send(200, '<label for="n">NCM</label><input id="n" name="ncm" value="21050010"><label for="ce">CEST</label><input id="ce" name="cest" value=""><label for="s">CSOSN</label><select id="s" name="csosn"><option value="102" selected>102</option><option value="500">500</option></select>');
      if (req.url === '/sistema/nfe') return send(200, '<table><tr><td>000.000.011</td><td><a href="/sistema/nfe/download-xml/77">XML</a> <a href="/sistema/nfe/cancelar/77">Cancelar</a></td></tr></table>');
      if (req.url === '/sistema/nfe/download-xml/77') { res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end(xml); }
      return send(404, 'não achei');
    });
  });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const { exploreFiscal, summarizeFiscal } = require('../src/cplug');
  const r = await exploreFiscal({ empresa: '1', usuario: 'robo', senha: 'certa', base: `http://127.0.0.1:${server.address().port}`, wait: async () => {} });
  assert.deepEqual(r.stores[0].errors, []);
  assert.deepEqual(seen.filter((x) => x.startsWith('POST')), ['POST /login'], 'só o login é POST');
  assert.ok(!seen.some((x) => /excluir|cancelar|salvar/.test(x)), JSON.stringify(seen));
  const cfg = r.stores[0].config[0].fiscal;
  assert.ok(cfg.some((f) => f.name === 'csosn_padrao' && /102 = 102 - Tributada/.test(f.value)), JSON.stringify(cfg));
  assert.ok(cfg.some((f) => f.name === 'cfop_st' && f.value === ''));
  assert.ok(r.stores[0].config.some((c) => c.path === '/sistema/naturezas-de-operacao' && c.fiscal.some((f) => f.value === '5102')));
  assert.ok(r.stores[0].produtos[0].fiscal.some((f) => f.name === 'cest' && f.value === ''));
  const x = r.stores[0].nfe.xml;
  assert.equal(x.numero, '11'); assert.equal(x.crt, '1');
  assert.deepEqual([x.items[0].cfop, x.items[0].csosn, x.items[0].cest, x.items[0].grupo_icms], ['5102', '102', null, 'ICMSSN102']);
  assert.ok(!JSON.stringify(r).includes('certa'));
  assert.equal(summarizeFiscal(r).lojas[0].nfe.xml.items.length, 1);
});

test('leitura fiscal completa: linha da lista de notas e ficha do produto por loja', () => {
  const { parseNfeRows, productFiscal } = require('../src/cplug');
  const rows = parseNfeRows(`<table><tr><td>11255</td><td>26882</td><td>NFCe</td><td>1</td><td>Consumidor Final - Padrão</td><td>18/12/2026 - 20:07</td><td>R$ 4,00</td><td>Transmitida</td>
    <td><a href="/sistema/nfe/editar/26812">e</a><a title="XML da Nota" href="https://connectplug.com.br/file/abc/download" download>x</a></td></tr></table>`, 'https://connectplug.com.br/sistema/nfe');
  assert.deepEqual([rows[0].numero, rows[0].modelo, rows[0].situacao, rows[0].xml], ['11255', 'NFCe', 'Transmitida', '/file/abc/download']);
  const p = productFiscal(`<input name="name" value="SENSA CLASSICO"><select name="id_ncm"><option value="1" selected>21050010 - Sorvetes</option></select>
    <select name="tax_groups[1][id_icms_grupo]"><option value="6" selected>(SN) Tributado Integralmente</option></select>
    <select name="tax_groups[1][cfop]"><option value="5102" selected>5102 - Venda</option></select>`);
  assert.deepEqual(p, { nome: 'SENSA CLASSICO', ncm: '21050010', cest: '', origem: '', abas: { 1: { icms: '(SN) Tributado Integralmente', pis_cofins: null, cfop: '5102 - Venda' } } });
});

test('correção fiscal: simula sem enviar nada, aplica só os campos fiscais, confere e desfaz', async (t) => {
  const seen = [];
  const sessions = new Map();
  const prod = { name: 'SENSA CLASSICO', value: '5,99', icms: '6', pis: '5', cfop: '5102', icms2: '1' };
  const page = () => `<form method="POST" action="/sistema/produto/salvar/546" id="product-form"><input type="hidden" name="_token" value="tokX">
    <input name="name" value="${prod.name}"><input name="value" value="${prod.value}"><input type="checkbox" name="flg_x" value="1">
    <select name="id_ncm"><option value="1497" selected>21050010 - Sorvetes</option></select>
    <select name="tax_groups[1][id_icms_grupo]"><option value="">Selecione...</option><option value="5"${prod.icms === '5' ? ' selected' : ''}>(SN) Substituição Tributaria 22011000, 21050010 CST 060, 08119000</option><option value="6"${prod.icms === '6' ? ' selected' : ''}>(SN) Tributado Integralmente 39231090; 39249000</option></select>
    <select name="tax_groups[1][id_pis_cofins_grupo]"><option value="5"${prod.pis === '5' ? ' selected' : ''}>(SN) Tributado Integralmente 39231090; 39249000</option><option value="8"${prod.pis === '8' ? ' selected' : ''}>(SN) Substituição Tributaria 22011000, CST 060, 08119000</option></select>
    <select name="tax_groups[1][cfop]"><option value="">Selecione...</option><option value="5102"${prod.cfop === '5102' ? ' selected' : ''}>5102 - Venda</option>${prod.cfop === '5405' ? '<option value="5405" selected>5405 - Venda ST</option>' : ''}</select>
    <select name="tax_groups[2][id_icms_grupo]"><option value="1" selected>(LP-00) Tributado Integralmente Alíq. 17%</option></select>
    <textarea name="obs">linha</textarea><button type="submit">s</button></form>`;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      const sid = (req.headers.cookie || '').match(/laravel_session=(\w+)/)?.[1];
      const sess = sid && sessions.get(sid);
      const form = Object.fromEntries(new URLSearchParams(body));
      const send = (status, html, headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
      if (req.url === '/login' && req.method === 'GET') {
        const id = Math.random().toString(36).slice(2); sessions.set(id, { logged: false });
        return send(200, `<form method="POST"><input type="hidden" name="_token" value="tok${id}"><input type="password" name="password"></form>`, { 'Set-Cookie': `laravel_session=${id}; path=/` });
      }
      if (req.url === '/login') { sess.logged = form.password === 'certa'; return send(302, '', { Location: '/sistema' }); }
      if (!sess?.logged) return send(302, '', { Location: '/login' });
      if (req.url === '/sistema') return send(200, '<a href="/sistema/empresa/escolhida/1/back">MT SINOP SETOR COMERCIAL</a>');
      if (/escolhida\/1\/back/.test(req.url)) return send(302, '', { Location: '/sistema' });
      if (req.url === '/sistema/produto/editar/546') return send(200, page());
      if (req.url === '/sistema/produto/salvar/546' && req.method === 'POST') {
        assert.equal(form._token, 'tokX'); assert.equal(form.name, 'SENSA CLASSICO'); assert.equal(form.obs, 'linha'); assert.ok(!('flg_x' in form));
        Object.assign(prod, { name: form.name, value: form.value, icms: form['tax_groups[1][id_icms_grupo]'], pis: form['tax_groups[1][id_pis_cofins_grupo]'], cfop: form['tax_groups[1][cfop]'] });
        return send(302, '', { Location: '/sistema/produto/editar/546' });
      }
      return send(404, 'não achei');
    });
  });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const { planProductFiscal, applyProductFiscal } = require('../src/cplug');
  const cred = { empresa: '1', usuario: 'robo', senha: 'certa', base: `http://127.0.0.1:${server.address().port}`, wait: async () => {} };
  const alvo = { abas: [1], icms: '(SN) Substituição Tributaria 22011000, 21050010 CST 060, 08119000', pis: '(SN) Substituição Tributaria 22011000, CST 060, 08119000', cfop: '5405' };
  const plan = await planProductFiscal({ alvo, ids: ['546'], ...cred });
  assert.equal(plan.a_mudar, 1);
  assert.deepEqual(plan.produtos[0].mudancas.map((m) => [m.tipo, m.para_txt.slice(0, 4), m.muda]), [['icms', '(SN)', true], ['pis', '(SN)', true], ['cfop', '5405', true]]);
  assert.ok(!seen.some((x) => x.startsWith('POST /sistema')), 'simular não envia nada');
  const r = await applyProductFiscal({ id: '546', alvo, ...cred });
  assert.equal(r.conferido, true, JSON.stringify(r.diferencas_inesperadas));
  assert.deepEqual([prod.icms, prod.pis, prod.cfop, prod.value, prod.icms2], ['5', '8', '5405', '5,99', '1']);
  const again = await applyProductFiscal({ id: '546', alvo, ...cred });
  assert.equal(again.nada_a_fazer, true);
  const undo = await applyProductFiscal({ id: '546', restorePairs: r.antes, ...cred });
  assert.deepEqual(undo.diferencas_inesperadas, []);
  assert.deepEqual([prod.icms, prod.pis, prod.cfop], ['6', '5', '5102']);
});

test('custo dos produtos: lê as fichas só com GET, acha o campo de custo e de venda e calcula o CMV', async (t) => {
  const seen = [];
  const sessions = new Map();
  const ficha = (id, name, code, cost, price) => `<form method="POST" action="/sistema/produto/salvar/${id}" id="product-form"><input type="hidden" name="_token" value="t">
    <input name="name" value="${name}"><input name="code" value="${code}"><input name="cost_price" value="${cost}"><input name="value" value="${price}">
    <input name="value_promotional" value="1,00"><select name="tax_groups[1][cfop]"><option value="5102" selected>5102</option></select></form>`;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      const sid = (req.headers.cookie || '').match(/laravel_session=(\w+)/)?.[1];
      const sess = sid && sessions.get(sid);
      const send = (status, html, headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
      if (req.url === '/login' && req.method === 'GET') {
        const id = Math.random().toString(36).slice(2); sessions.set(id, { logged: false });
        return send(200, `<form method="POST"><input type="hidden" name="_token" value="tok${id}"><input type="password" name="password"></form>`, { 'Set-Cookie': `laravel_session=${id}; path=/` });
      }
      if (req.url === '/login') { sess.logged = new URLSearchParams(body).get('password') === 'certa'; return send(302, '', { Location: '/sistema' }); }
      if (!sess?.logged) return send(302, '', { Location: '/login' });
      if (req.url === '/sistema') return send(200, '<a href="/sistema/empresa/escolhida/1/back">MT SINOP SETOR COMERCIAL</a>');
      if (/escolhida\/1\/back/.test(req.url)) return send(302, '', { Location: '/sistema' });
      if (req.url.startsWith('/sistema/produtos?')) return send(200, /page=1\b/.test(req.url) ? '<a href="/sistema/produto/editar/1">a</a><a href="/sistema/produto/editar/2">b</a>' : '');
      if (req.url === '/sistema/produto/editar/1') return send(200, ficha(1, 'SENSA CLASSICO', '21', '2,40', '5,99'));
      if (req.url === '/sistema/produto/editar/2') return send(200, ficha(2, 'COPO 300ML', '90', '', '12,00'));
      return send(404, 'não achei');
    });
  });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const { readProductCosts, summarizeCosts, moneyCents } = require('../src/cplug');
  assert.deepEqual([moneyCents('1.234,56'), moneyCents('12.5'), moneyCents(''), moneyCents('R$ 2,40')], [123456, 1250, null, 240]);
  const r = await readProductCosts({ empresa: '1', usuario: 'robo', senha: 'certa', base: `http://127.0.0.1:${server.address().port}`, wait: async () => {} });
  assert.ok(seen.every((x) => x.startsWith('GET ') || x === 'POST /login'), seen.join(', '));
  assert.equal(r.produtos.length, 2);
  const s = summarizeCosts(r);
  assert.equal(s.campo_custo, 'cost_price');
  assert.equal(s.campo_venda, 'value');
  assert.deepEqual(s.produtos.map((p) => [p.codigo, p.custo_cents, p.venda_cents, p.cmv_pct]), [['21', 240, 599, 40.1], ['90', null, 1200, null]]);
  assert.equal(s.com_custo, 1);
});
