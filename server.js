'use strict';

const { openDatabase } = require('./src/db');
const { createApp } = require('./src/app');
const { hashPassword } = require('./src/auth');

const PORT = Number(process.env.PORT) || 3000;
const db = openDatabase();

// ADMIN_EMAIL + ADMIN_PASSWORD (variáveis da hospedagem): cria esse administrador ou,
// se ele já existir, redefine a senha dele. Serve para o primeiro acesso e para
// recuperar a senha esquecida. Depois de entrar, apague as variáveis.
const { ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_NAME } = process.env;
if (ADMIN_EMAIL && ADMIN_PASSWORD) {
  const email = ADMIN_EMAIL.trim();
  const existing = db.prepare('SELECT id FROM admins WHERE email = ?').get(email);
  if (existing) {
    db.prepare("UPDATE admins SET password_hash = ?, role = 'master', active = 1 WHERE id = ?").run(hashPassword(ADMIN_PASSWORD), existing.id);
    db.prepare("DELETE FROM sessions WHERE user_type = 'admin' AND user_id = ?").run(existing.id);
    console.log(`Senha do administrador ${email} redefinida.`);
  } else {
    db.prepare("INSERT INTO admins (name, email, password_hash, role) VALUES (?, ?, ?, 'master')")
      .run(ADMIN_NAME || 'Administrador', email, hashPassword(ADMIN_PASSWORD));
    console.log(`Administrador ${email} criado.`);
  }
}

// Permissão de excluir pedidos para o dono (master), mesmo que o usuário tenha sido criado depois.
db.prepare("UPDATE admins SET can_delete_orders = 1 WHERE lower(email) = ? AND role = 'master'")
  .run(require('./src/migrations').ORDER_DELETER_EMAIL);

// Banco sem nenhum produto: carrega o Catálogo Oggi 2026 (sem estoque, sem clientes, sem lançamentos).
if (db.prepare('SELECT COUNT(*) n FROM products').get().n === 0) {
  const r = require('./src/catalog').loadOggiCatalog(db);
  console.log(`Catálogo Oggi 2026 carregado: ${r.created} produto(s).`);
}

// Contas recorrentes: lança as parcelas que faltam (também roda ao abrir o Financeiro).
require('./src/recurring').createRecurring(db).generate();

// Inventário pendente (contagem de 13/11/2026): entra depois que o catálogo existe.
require('./src/migrations').applyPendingInventory(db);
// Transferência pendente para a Loja 2 (14/11/2026).
require('./src/migrations').applyPendingTransfer(db);
// Custo do estoque da câmara pela NF-e 567336 da Oggi (20/12/2026).
require('./src/migrations').applyPendingCost(db);

// MODO_TESTE=sim: só mostra a faixa "Ambiente de teste". Não lança mais dados de exemplo
// online; para isso use o "Testar no Windows/Mac" no próprio computador.
const testMode = String(process.env.MODO_TESTE || '').toLowerCase() === 'sim';

const app = createApp(db, { testMode });

// Rotina automática do CPlug (vendas das lojas): de hora em hora e o fechamento de madrugada.
app.locals.sync.start();
app.locals.itauSync.start();
app.locals.redeSync.start();
app.locals.santanderSync.start();
app.locals.getnetSync.start();
// WhatsApp dos sócios: reconecta se já estiver pareado e liga o envio do relatório.
app.locals.whatsapp.start();
app.locals.waRotina.start();

const server = app.listen(PORT, () => {
  console.log(`Oggi Pedidos B2B rodando em http://localhost:${PORT}`);
  console.log(`  Portal do cliente: http://localhost:${PORT}/`);
  console.log(`  Painel da loja:    http://localhost:${PORT}/admin`);
});
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nA porta ${PORT} já está em uso. O sistema provavelmente já está aberto em outra janela.`);
    process.exit(1);
  }
  throw err;
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    db.close();
    process.exit(0);
  });
}
