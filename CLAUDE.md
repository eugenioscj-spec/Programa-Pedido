# Oggi Sorvetes (Sinop-MT) — contexto para o Claude

Sistema próprio de gestão das lojas Oggi Sorvetes (franquia) do Eugenio e sócios: pedidos B2B pela câmara fria,
estoque com custo médio, financeiro (DRE/DFC, bancos, fluxo futuro), análises, CRM e integrações (CPlug, Rede).
Conversar sempre em português, com linguagem simples (o usuário não é programador). Fuso: America/Cuiaba (UTC−4).

## Onde está e como publica
- Render (plano pago, com disco `/data`, `DB_PATH=/data/oggi.db`). Publica sozinho a cada push na branch
  **`claude/oggi-sorvetes-b2b-ordering-lbo3ri`** (é nela que se trabalha; não há PR).
- Node 22, Express 5, better-sqlite3, front-end em JS puro (`public/`). Testes: `npm test` (node:test) — rodar antes de enviar.
- Migrações versionadas em `src/migrations.js` (cópia de segurança automática antes de migrar). Hoje: versão 26.
- Datas sempre por `src/time.js`. Kardex imutável (correção = estorno). Dinheiro em centavos.
- Variáveis no Render (o usuário cadastra; nunca pedir no chat): `CPLUG_EMPRESA/USUARIO/SENHA`,
  `REDE_CLIENT_ID/SECRET`, `REDE_USUARIO/SENHA` (produção), `ITAU_CLIENT_ID/SECRET`, `ITAU_CONTAS`
  (agência/conta-dígito) + Secret Files `itau.crt`/`itau.key`, `SANTANDER_CLIENT_ID/SECRET/AMBIENTE/CERT_PFX/CERT_SENHA/CONTAS`
  (mesmos nomes da consultoria), `REDE_AMBIENTE` (sandbox|producao), `REDE_PVS`, `ADMIN_EMAIL/PASSWORD` (apagar depois de usar), `CLAUDE_API_KEY` (acesso do Claude, só leitura + ações combinadas),
  `GETNET_SFTP_HOST/PORTA/USUARIO/SENHA/PASTA` (ou `GETNET_SFTP_CHAVE` + `GETNET_SFTP_FRASE`): diretório do Extrato Eletrônico;
  2º login da Getnet: `GETNET_2_SFTP_USUARIO/SENHA` (HOST/PORTA/PASTA herdam da 1ª se não informados).

## Organização em frentes (29/12/2026, pedido do dono)
Esta conversa (session_01L84cYC9GxC4UXo1rwQfrBQ) é a CENTRAL. Subseções (sessões na nuvem, ambiente env_01E3uSqQESJE1mrexNjdu8kn,
branch desta mesma): 1 Fiscal e Contabilidade (session_01K7CQiZ2Z4c6KdEomgd7TLg) · 2 Resultado e Orçamento
(session_01K7CQiWGjGrvewrNPPaYR1Y) · 3 Bancos, Cartões e Caixa (session_01K7CQiYrmhZFEyGB4T3p6hi) · 4 Estoque e Compras
(session_01K7CQiVXpr6rYmu3bCaHqoY) · 5 Comercial — B2B, vendedor, CRM (session_01K7CQiX8yU2NfqSbYAkPKcv) · 6 Pessoas
(session_01K7CQiUwWqvE1U1VjzqNVx3) · 7 Sócios e Expansão (session_01K7CQiYtZ6wARXyEdDVJN3k) · 8 Marketing — Instagram, criativos,
vídeos, tráfego pago, promoções (session_01K7CQiYZSfXDosR4HFk9hRC; separada da 5 em 29/12 a pedido do dono).
· 9 Empreender Clima — estudar o programa do governo e escrever projeto para captar recursos (terreno + usina solar)
(session_01K7CQiVZp9e8YT2RgXPoEaL; criada em 29/12).
Regras: as subseções NÃO alteram código nem este arquivo; mandam à Central "DECISÃO – [frente] – [data]" (o que, motivo, valores,
muda número contábil/sistema?, frentes afetadas, próximo passo, substitui qual). A Central registra aqui, em "Decisões das frentes",
com data e frente, sem dados pessoais. Se mudar número contábil, o sistema ou o CPlug, ou contrariar decisão registrada: anotar
"aguardando OK" e perguntar ao dono antes de agir. Decisão que afeta outra frente: avisar a subseção dela. "Resumo das frentes" =
por frente: decidido, pendente, prazo e o que depende do dono.

## Decisões das frentes (registradas pela Central)
- 30/12/2026 · 8 Marketing: as duas lojas funcionam só até as 16h em 31/12/2026 (véspera de Ano Novo); aviso A4 impresso
  aprovado pelo dono para as portas. Horário de 01/01/2027 não informado. Não muda número nem sistema (caixa do CPlug de 31/12
  fecha mais cedo = vendas menores, não é alerta). Avisadas as frentes 3 e 6. Plano de marketing (R$ 200/mês, 3 h/semana) só PROPOSTO.

## Decisões já tomadas (não mudar sem perguntar)
- Regra do dono: não decidir sozinho nada que mude números contábeis; planejar e esperar o OK.
- Lojas: Loja 1 - Centro = CPlug "MT SINOP SETOR COMERCIAL" (CNPJ 63.532.954/0001-65, PV Rede 107468247, matriz);
  Loja 2 = "MT SINOP RESIDENCIAL BURITIS" (CNPJ 63.532.954/0002-46, PV 107531038, filial). Loja 2 também é cliente B2B
  (sem conta a receber; no futuro o pedido dela vira transferência). Confirmar a correspondência com o dono se surgir dúvida.
- Estoque da câmara: inventário físico de 13/11/2026 (880 caixas) sem custo — custo a informar. Top Hit 33/cx, Açaí 200g 12/cx.
  Transferência câmara → Loja 2 de 14/11/2026 (lista à mão, 109 caixas) lançada pela migração 15.
- B2B: pedido entregue vira conta a receber em entrega + 30 dias + 1 dia útil (prazo por cliente).
- Excluir pedido (inclusive entregue): só quem tem `can_delete_orders` (o dono). Desfaz estoque por estorno, apaga a conta a receber.
- CPlug: robô pelo login (o CPlug respeita "Aguarde N segundos"; dados vêm em listas `"data": [...]` das DataTables).
  Rotina: de hora em hora 8h–23h (hoje) e a partir das 3h (fechamento de ontem/anteontem); só GUARDA (cplug_daily_*).
  De-para dos produtos confirmado pelo dono (14/11/2026).
- Rede: API oficial Gestão de Vendas; sandbox funcionando; produção pedida por e-mail (ecommerce@userede.com.br) em 14/11/2026.
  Chamado da Rede RITM8284863 aberto em 16/11/2026 (prazo de até 3 dias úteis; Suporte E-Commerce Rede 3003 0603 / 0800 723 0603).
  18/11/2026: a Rede gerou as credenciais de PRODUÇÃO (Gestão de Acessos + Gestão de Vendas; enviadas ao e-mail do dono).
  Login de produção OK (grant password; escopo "feature_merchant_statement merchant-statement"); vendas davam 403
  "Partner not allowed for this company number" = falta o Opt-in. Opt-in em `src/rede-optin.js` (Integrações → Rede):
  POST /partner/v1/organizations/requests/features/merchant-statement (corpo montado lendo o swagger.yaml oficial na hora;
  campo obrigatório desconhecido = não envia), GET .../requests/{requestId}/features/merchant-statement (situação).
  Corpo real: {requestCompanyNumber, requestType: T|P|I, permissions: "R" (só leitura), companyNumbers só no P}.
  Pedido TOTAL feito em 17/11/2026 20:58 (nº be86c0b3-c9bd-4d39-b429-ab28639f5e85); APROVADO pelo dono no portal em 18/11/2026. Depois o dono aprova no portal (Minha Rede → PV → Conciliação → "Compartilhar").
  developer.userede.com.br é bloqueado NESTE ambiente (o Render acessa).
  Bandeira (brandCode): 1 = Mastercard, 2 = Visa (conferido: vendas de 16/11 da Loja 2 = depósitos de 17/11 no Itaú
  "RECEBIMENTO REDE VISA DB"/"MAST DB"/"MAST AT", centavo a centavo); 14 = provavelmente Elo (falta confirmar).
  No extrato Itaú: DB = débito (D+1), AT = crédito antecipado (D+1, ~2% a mais), CD = crédito sem antecipação (~30 dias).
  Loja 2 (PV 107531038) funciona; Loja 1 sem vendas (mudando de ponto). Rede só traz até o dia ANTERIOR (D-1).
  Algumas vendas de crédito têm desconto ~2% além do MDR (bruto − líquido − mdrAmount; antecipação?) = other_cents: confirmar.
- Itaú (18/11/2026): API oficial "Account Statement" (`src/itau.js`, `src/itau-sync.js`; Integrações → Itaú). mTLS com
  certificado dinâmico (autosserviço no Itaú for Developers: criar aplicação com Extrato → credencial Produção → pedir
  aprovação → Owner aprova no Bankline em até 7 dias → emitir em até 72 h e baixar .crt/.key; vale 365 dias, renova 30 dias
  antes). Token STS client_credentials (~5 min). Extrato grava em bank_transactions (mesma conciliação do OFX); `insertNew`
  no bank.js evita duplicar OFX × API por dia+valor. Rotina: a cada 3 h, 6h–22h, últimos 7 dias (setting itau_auto).
  Contas Itaú: MATRIZ (Loja 1) ag. 1364 c/c 97535-7; FILIAL (Loja 2) ag. 4776 c/c 99822-3 → ITAU_CONTAS="1364/0097535-7,4776/0099822-3". O dono gerou as chaves no programa do ZIP (caminho do analista) e vai
  mandar a chave pública ao gerente pedindo Extrato + Pix cobrança + Boletos + DDA (sem pagamentos).
  26/11/2026: Itaú abriu "Implantação Técnica do produto Conciliação Bancária" em análise — protocolos IT-000271752
  (1364/97535-7) e IT-000271757 (1364/97535-7 e 4776/99822-3); razão social GELARE LOJA MT01 LTDA. Aguardando o e-mail
  com os 3 valores criptografados (etapa 2 do programa) ou outra instrução do gerente.
  28/11/2026: o Itaú mandou (fluxo "varejo") uma PLANILHA com Client ID de produção + TOKEN TEMPORÁRIO por CNPJ (vale 7 dias;
  escopos liberados em até 2 dias úteis; NÃO criar credencial nova no portal). O sistema gera o certificado sozinho
  (`src/itau-cert.js`: chave RSA 2048 + CSR igual ao programa oficial, POST sts.itau.com.br/seguranca/v1/certificado/solicitacao
  com Bearer token temporário; a resposta traz o .crt e "Secret: <uuid>" = Client Secret). Guarda em itau_credentials
  (migração 18; chave e secret com seal(), cifrados se ITAU_CRYPT_KEY existir; contas por credencial). Tela: Integrações →
  Itaú → "Gerar certificado com a planilha do Itaú". A rotina usa as credenciais do banco (senão, as variáveis do servidor).
  28/11/2026: certificado GERADO pelo dono no sistema (credencial da matriz, contas 1364/97535-7 e 4776/99822-3), vale até
  27/11/2027; token OAuth testado OK. Falta: escopos (até 2 dias úteis) → "Buscar extrato agora"; ver se a filial é coberta.
  Se o STS recusar o TLS, ITAU_TLS_INSECURE=1 (o programa oficial do Itaú não verifica o certificado do servidor). OFX do Itaú: o parser
  ignora linhas "SALDO ..." e aceita UTF-8 declarado como 1252.
- Santander (28/11/2026): `src/santander.js` + `src/santander-sync.js` (Integrações → Santander), porte do que funcionou em
  produção na consultoria com a GELARE (17/11): mTLS com o e-CNPJ A1 (.pfx em base64 + senha), token trust-open
  .../auth/oauth/v2/token, extrato GET .../bank_account_information/v1/transactions/{agência.conta 4+12 dígitos}
  ?initialDate&finalDate&_limit=50&_offset=N (datas dd/mm/aaaa, amount positivo + creditDebitType); saldo dá 422 em
  produção (ignorado). Grava em bank_transactions (bank_code 033), a cada 3 h 6h–22h, setting santander_auto.
  Plano do dono: tirar a GELARE da consultoria (copiar as variáveis de lá para cá + as 2 contas Santander das lojas) e,
  na consultoria, trocar pelos dados da cliente (Armazém) na reunião.
  30/11/2026: 2ª conexão pronta (variáveis SANTANDER_2_CLIENT_ID/SECRET/CERT_PFX/CERT_SENHA/CONTAS; ambiente herda da 1ª)
  para a conta da FILIAL (CNPJ 0002-46), com aplicação própria no portal ("Loja-02").
  30/11/2026: AS DUAS CONTAS FUNCIONANDO. A matriz usa a API exclusiva "Saldo e Extrato v1" (contratada); a filial só tem a
  "Saldo e Extrato" comum = API v2 (coleção Postman OPEN API V2): GET .../bank_account_information/v2/banks/90400888000142/
  statements?dateInitial&dateFinal&_offset&_limit&account_number=<conta+dígito em 12 dígitos>&branch_code=<agência>; saldo v2
  funciona (v1 dá 422). O sistema tenta a v1 e, no 401/403, passa sozinho para a v2 (SANTANDER_VERSAO/SANTANDER_2_VERSAO força).
  A aplicação da matriz NÃO lê a conta da filial (422 "conta não pertence ao documento"). transactionId da v2 é sequencial
  por consulta (0,1,2…): não é identificador estável (a deduplicação por dia+valor do bank.js resolve).
- Getnet (12/12/2026): o dono está trocando as maquininhas da Rede pela Getnet (Santander). Estabelecimentos: EC 16977841 =
  GELARE LOJA MT01 (CNPJ 0001-65, Loja 1 - Centro); EC 17260954 = GELARE HUB MT02 (CNPJ 0002-46, Loja 2 - Buritis).
  A Getnet não tem API de vendas para maquininha: o caminho é o EXTRATO ELETRÔNICO (arquivo diário em layout fixo, todos os
  ECs do CNPJ matriz; 1º arquivo traz os últimos 10 dias). Pedido de habilitação feito em 12/12/2026, protocolo
  1-101622791308 + um 2º pedido 1-101622895168 (e-mail diz cadastro em até 2 dias úteis; status por e-mail; suporte gtrtef@getnet.com.br com o protocolo no assunto).
  12/12/2026: leitura PRONTA (`src/getnet.js`, migração 20: getnet_files/rv/cv/adjust/ops; int_stores source 'getnet' com os
  2 ECs), pelo manual/layout V10 de 2022 que o dono achou ("CEADM100", 400 posições; 0 header, 1 RV, 2 CV por parcela,
  3 ajuste, 4 antecipação, 5 operação PG/CS/GV, 6 UR, 9 trailer; valores 12N em centavos — CONFERIR no 1º arquivo real).
  Débito = produtos SR/SE/ED (+ carnê PV/PM/PE); o resto é crédito. Arquivo enviado em Integrações → Getnet (sem duplicar,
  pelo hash). A Conferência compara o cartão do CPlug com Rede + Getnet (out.cards).
  12/12/2026: Getnet HABILITOU os 2 ECs (protocolos concluídos; envio em até 5 dias úteis "para o diretório informado").
  Manual V10.3 (08/2026) conferido: mesmas posições nos campos usados; tipo de pagamento PF/LQ/PD/CI; reg. 5 bruto em 67-78;
  novos produtos pré-pago (PT/PN/PO = débito) e VOUCHER VM/VV/VE (VA/VR, modality 'voucher', fora de crédito/débito).
  Busca automática por SFTP (`src/getnet-sync.js`, pacote ssh2): lista a pasta, baixa só arquivos ainda não importados
  (pelo nome), nunca apaga; guarda a impressão do servidor (settings getnet_sftp_hostkey) e PARA se mudar; a cada 3 h
  6h–22h (setting getnet_auto). Testado contra servidor SFTP local. Olha também as subpastas (1 nível) e mostra os nomes delas.
  12/12/2026: o dono cadastrou o acesso (porta 5022): CONECTOU, servidor reconhecido, 0 arquivos ainda (prazo de até 5 dias úteis). Falta: 1º arquivo real (conferir valores), depósito da
  Getnet no Santander na conferência (ver o texto da linha no extrato), domicílio e taxas.
- Conferência (18/11/2026, menu "Conferência"; `src/conciliacao.js` + `src/rede-sync.js`, migração 16): VALOR EXATO
  (decisão do dono: diferença zero; se as inconsistências forem muitas, rever). Por loja e dia: crédito/débito CPlug × Rede
  (bruto aprovado); Pix CPlug × "PIX QR CODE RECEBIDO" no Itaú da loja; depósito: líquido do débito + crédito antecipado
  (other_cents > 0) × "RECEBIMENTO REDE <BANDEIRA> DB|AT<PV>" no dia útil seguinte (CD = crédito de ~30 dias, à parte).
  Rotina Rede: guarda rede_sales/rede_days, refaz os 3 últimos dias, a partir das 6h de 8 em 8 h (setting rede_auto).
  Lojas ligadas: int_stores source 'rede' (107468247 → Loja 1, 107531038 → Loja 2); contas Itaú em settings conc_itau_contas.
  Validado com dados reais de 16/11 (Loja 2): tudo bate, depósito 17/11 = R$ 272,01. Só compara, não lança nada.
- Organização (19/11/2026): menu por áreas (GROUPS em admin.js: Visão geral, Lojas, Distribuição, Financeiro, Relatórios,
  Configurações; submenu na 2ª linha). Painel executivo (`src/executive.js`, rota /executivo): vendas das lojas (CPlug) mês ×
  mesmo período do mês anterior, 12 meses, B2B, caixa, contas, conferência 7 dias, estoque, integrações e alertas; EBITDA
  por loja ainda NÃO (depende das decisões contábeis). Cadastro das lojas (`src/stores.js`, migração 17: cnpj, status,
  opened_at, area_m2, rent_cents, capex_cents, royalty_bp, marketing_bp, itau_account; liga CPlug/PV Rede; nova loja cria o
  caixa). Feriados (`src/holidays.js`: nacionais + Carnaval/Sexta Santa/Corpus Christi + extras em settings feriados_extras)
  usados por nextBusinessDay. Registro de alterações (`src/audit.js`, tabela audit_log): todo POST/PUT/PATCH/DELETE do
  painel, sem senhas/chaves; tela em Configurações.
- Plano de contas (aprovado pelo dono em 03/12/2026, migração 19): contas com código 1.x receitas, 2.x deduções (2.1 Simples/DAS),
  3.x custo (3.2 insumos/embalagens, 3.3 frete de compras; grupo DRE "custos"), 4.x pessoal, 5.x ocupação, 6.x franquia e vendas,
  7.x administrativas, 8.x financeiras, 9.x fora da DRE (9.1 notas de mercadoria, 9.2 equipamentos, 9.3/9.4 empréstimos, 9.5 lucros).
  UMA conta por natureza; a loja vai no campo Loja do lançamento/recorrência (Loja 1 = Centro, Loja 2 = Buritis, Câmara;
  vazio = "Empresa", para o que é das duas lojas: contador, DAS, sistema — decisão do dono: NÃO ratear). Vendas das lojas = conta
  1.1 com a loja. Recebimento B2B = "1.2 Vendas B2B (câmara) – recebimentos" (receivables.js; fora da DRE). Os juros do empréstimo
  de R$ 50 mil dos sócios NÃO entram no financeiro da empresa. Próximo: cadastrar as contas recorrentes que o dono mandar.
- Recebimentos das vendas das lojas (decisão 14/11/2026, para quando os lançamentos forem ligados): dinheiro no mesmo dia
  (caixa da loja); débito e crédito no dia útil seguinte no **Itaú** (vendem antecipado); Pix no mesmo dia (banco a confirmar).

## Pendências (lembrar o dono; apagar daqui quando resolver)
1. Receita das lojas na DRE: o dono quer separar venda loja × B2B e conferir com o CPlug antes de ligar o lançamento automático.
2. Pix das lojas: o OFX do Itaú da filial mostra "PIX QR CODE RECEBIDO" no mesmo dia (Loja 2 → Itaú 4776/99822-3); confirmar com o dono e a Loja 1.
3. Taxas de cartão: a Rede de produção JÁ funciona (18/11). Falta o dono decidir como lançar: MDR (taxa) e antecipação (~2%) como despesas separadas?
4. CMV das lojas pelo produto vendido (hoje: mercadoria enviada às lojas a custo) — pendência futura.
5. Estoque de cada loja: o dono vai fazer inventário das lojas; depois criar estoque por loja (transferência entra, venda do CPlug sai).
6. Custo do estoque da câmara: 20/12/2026 o dono confirmou que a NF-e 567336 da Oggi (06/06/2026, R$ 13.963,14, boleto 21 dias)
   tem o PREÇO ATUAL. Custo da caixa = produtos + ICMS-ST + IPI (Simples não aproveita crédito; ST+IPI = +24,6%); migração 24 +
   `applyPendingCost` (server.js) lança abertura_custo no saldo SEM custo de 53 produtos (CUSTO_CAIXA_NF567336). Saídas antes
   disso (transferência 14/11, pedidos) ficaram sem valor. 2ª nota: NF-e 567411 (13/06/2026, REMESSA EM BONIFICAÇÃO CFOP 6910
   à Loja 2, R$ 43.473,73, mesmos preços da caixa) → migração 25 dá custo a mais 14 (CUSTO_CAIXA_NF567411). Ainda sem custo: Disney
   Mickey/Ariel/Jessie/Spider-Gwen, Zero Açaí/Chocolate/Coco → dono: "usar o custo do tipo" (migração 26, CUSTO_CAIXA_POR_TIPO:
   Disney = Homem-Aranha R$ 42,75/cx 24; Zero = Zero Limão R$ 74,57/cx 39). Com isso TODO o saldo da câmara tem custo.
7. Decisões contábeis antigas ainda não confirmadas: transferência às lojas como CMV das lojas; perdas no CMV; brindes como despesa.
8. Bancos: cadastrar Itaú/Santander/Cofre com saldo inicial; depois conexão automática (Open Finance).
9. O dono disse ter "outras alterações" a pedir (ex.: preços) — perguntar.
11. Itaú: certificado gerado (28/11). Saldo/extrato dão 401 "ClientID not enable" (falta o Itaú habilitar o Client ID na API de Extrato).
    28/12/2026: ainda 401; o dono reenviou o pedido (e-mail) à gerente e ao e-mail do Itaú que mandou a planilha. Aguardando resposta.
12. Estratégia (19/11/2026): meta de 20 lojas e venda por R$ 10 mi+ → proposta de menus por área, painel executivo, DRE por loja
    (EBITDA de loja), orçamento × realizado, fechamento mensal com trava, auditoria, cadastro de lojas (CAPEX, m², aluguel),
    pacote de valuation (LTM, SSS, cohort). FEITO em 19/11: menus, cadastro de lojas, feriados, registro, painel executivo.
    Falta: o dono preencher a ficha das lojas (inauguração, m², aluguel, investimento, royalties/marketing) e ligar o CPlug da Loja 1.
13. Getnet: habilitado e o acesso SFTP funciona (12/12). Aguardar o 1º arquivo (até 5 dias úteis, ~19/12) e conferir os valores
    com o CPlug. Um acesso só (os 2 e-mails traziam o mesmo login). A conexão GETNET_2_SFTP_* existe no código, sem uso.
14. Vale-alimentação e refeição (12/12/2026): o dono quer aceitar VA/VR nas maquininhas Getnet → lembrá-lo de AVISAR A GERENTE
    do Santander/Getnet. Cada bandeira (Alelo, Pluxee/Sodexo, Ticket, VR etc.) costuma exigir credenciamento próprio, com taxa
    e prazo de recebimento diferentes do cartão: pedir as taxas e prazos para a conferência.
15. Marketing / Instagram (12/12/2026, PARADO: o sócio está fazendo num repositório próprio; talvez conectar no futuro): "equipe de marketing" automática
    no sistema — estrategista, redator (IA), designer (modelos da marca + fotos reais), editor de vídeo, social media (API
    oficial do Instagram: publicação e métricas), comunidade (comentários/DM) e analista (Instagram × vendas CPlug).
    UMA conta de Instagram para as 2 lojas de Sinop; conta profissional já ligada ao Meta. Vídeos gravados pela equipe da loja
    = fase avançada. O dono vai mandar o manual de marca da franquia e talvez o acesso à plataforma de criativos
    (senha só no Render, nunca no chat; confirmar se a franquia permite acesso automático).
16. Caixa em dinheiro (13/12/2026, PROPOSTA, não iniciar sem OK): doc "Controle de Caixa em Dinheiro" (claude.ai/artifact/
    HDSXsK8JugVfj2L6451bKq). Contagem cega por cédula no celular (usuário de loja), fundo fixo, sangria em envelope numerado
    com foto, 3 conferências (fechamento × CPlug dinheiro − sangrias; envelopes × cofre; depósito × extrato do banco),
    alertas por exceção. Fase 0: robô lê /sistema/relatorios/movimento-caixa ("Fechamento de Caixa") do CPlug (só leitura).
    Manual/API do CPlug (manual.cplug.com.br, cplug.redocly.app) bloqueados neste ambiente.
    15/12/2026 (respostas do dono): a equipe JÁ abre/fecha o caixa no PDV do CPlug; em geral um funcionário por caixa por dia
    (às vezes folguista); tolerância de diferença R$ 1,00; hoje o próprio dono reconta e deposita (quer facilitar: propor).
    Fase 0 PRONTA: Integrações → CPlug → "Ler o caixa do CPlug" (`cplug.exploreCash`, POST /integracoes/cplug/caixa,
    download /integracoes/cplug/caixa/diagnostico): acha links de caixa no menu, abre só páginas de consulta (nada com
    abrir/fechar/criar/alterar), envia só formulários de /relatorios/ com o dia, guarda tabelas/listas. 1º JSON (14/12): "Fechamento de Caixa" = POST /sistema/relatorios/movimento-caixa
    (dt_start, dt_end dd/mm/aaaa, id_user = operador ou vazio = empresa) e o resultado vem como PDF embutido em
    /sistema/relatorios/movimento-caixa/pdf/AAAA-MM-DD/AAAA-MM-DD/<id_user ou 0>; o robô agora baixa o PDF. 2º JSON (14/12) LIDO: PDF "Movimento de Caixa" (TCPDF) por sessão = operador,
    data, horário abertura–fechamento e linhas INFORMADO / REGISTRADO / DIFERENÇA / CANCELADO por DINHEIRO, DÉBITO, CRÉDITO,
    VOUCHER, OUTROS (= Pix), TOTAL; no fim "TOTAL PERÍODO - N ABERTURA(S)". Cartão e Pix REGISTRADO = vendas do CPlug por forma
    (bate centavo a centavo); DINHEIRO registrado = vendas em dinheiro + fundo de troco ± sangrias (o PDF não separa).
    14/12: Loja 1 com 2 caixas ao mesmo tempo (Operador 1 12:27–20:04 sobra R$ 0,01; Operador 2 09:23–18:02 sobra R$ 8,71);
    Loja 2 com 3 sessões (11:13–20:15 sobra R$ 2,03; uma aberta 13:12 sem fechamento; 20:22–20:35 só Pix R$ 40,49).
    15/12: o funcionário fecha às cegas (não vê o esperado); as 2 lojas têm 2 caixas (Loja 2 quase sempre usa 1); sessão curta
    depois do fechamento = venda avulsa (normal). Fase 1 PRONTA (só leitura): `cplug.fetchCash` (POST movimento-caixa com id_user
    vazio → PDF) + `parseCashPdf` (pacote unpdf; confere soma das aberturas × TOTAL PERÍODO) → migração 21 cplug_cash_days/
    cplug_cash_sessions; roda junto da busca do CPlug só para dias já encerrados (fechamento das 3h e "Buscar" de um dia passado);
    Conferência: coluna "Caixa (fechamento)" com alertas (dinheiro acima de R$ 1,00 = setting caixa_tolerancia_cents; caixa não
    fechado; diferença em cartão/Pix/voucher; problema na leitura) e quadro por operador. Dois caixas ao mesmo tempo NÃO é alerta. HISTÓRICO (15/12, pedido do dono): tela Lojas → Caixas
    (GET /lojas/caixas: por loja, operador e dia a dia, período desde setting caixa_desde = 2026-12-13); dias que faltam são
    buscados sozinhos de madrugada (sync.runCash, só o caixa, até 5 dias por vez, sync_runs source 'cplug_caixa') ou pelo botão
    "Buscar os dias que faltam" (POST /lojas/caixas/buscar, em segundo plano). 13/12 (PDFs reais) lido sem
    problema: Loja 1 3 aberturas, diferença 0 (sem venda em dinheiro no CPlug, mas R$ 518,30 de dinheiro registrado = fundos
    237,50 + 280,80, não fixos); Loja 2 3 aberturas, falta R$ 0,87 (Operador 2 fechou 15:06:28 e reabriu 15:06:40). Ainda faltam do dono:
    fundo de troco, limite para sangria, horários limite, envelopes/cofre, política de diferenças, quem recebe os alertas.
    16/12: CAIXA E COFRE POR LOJA (pedido do dono): `src/cash-control.js`, migração 22 (cash_places: Caixa 1 = Operador 1,
    Caixa 2 = Operador 2, Cofre, por loja; cash_moves: saldo_inicial/contagem, reforco cofre→caixa, sangria e recolhimento
    caixa→cofre, deposito/pagamento/retirada/entrada no cofre; apagar = riscado, só master). Tela Lojas → "Caixa e cofre" (master)
    e "Caixa e cofre" no menu do usuário da loja (só a loja dele). Dia a dia: saldo inicial, reforço, vendas em dinheiro
    (= esperado CPlug − inicial − reforços + sangrias), sangrias, esperado/contado/diferença (CPlug), recolhido, saldo final
    (= contado − recolhido; sem CPlug = conta dos movimentos). Alerta: soma das vendas calculadas ≠ dinheiro do CPlug (sangria/
    reforço não lançado ou não feito no CPlug), operador sem caixa ligado (folguista), saldo negativo, contagem do cofre diferente.
    SEPARADO do financeiro (não mexe nas contas "Cofre"/"Caixa" de bank_accounts nem na tela antiga "Enviar ao cofre"; pagamento
    do cofre ainda precisa ser lançado no financeiro). Perguntar ao dono: aposentar o "Enviar ao cofre" antigo? Folguista: ligar
    o usuário dele a um caixa (hoje só pelo banco: cash_places.operator).
    16/12 (pedido do dono: visual simples e direto): a tela virou DEMONSTRATIVO do dia (linhas = saldo inicial, + reforço,
    + vendas em dinheiro, − sangrias, = esperado, contado, diferença, − recolhido, cofre: entradas/saídas, = saldo final;
    colunas = Caixa 1, Caixa 2, Cofre; ◀ ▶ entre os dias) + Histórico de 1 linha por dia (vendas em dinheiro = CPlug, fato)
    + botão "+ Lançar movimento" (janela). Venda calculada negativa aparece como "não confere" (saldo/reforço/sangria errado).
17. WhatsApp dos sócios (17/12/2026, decisão do dono: CONEXÃO PRÓPRIA, mesmo número da consultoria como mais um aparelho
    conectado): `src/whatsapp.js` (biblioteca Baileys, versão fixa; sessão em /data/whatsapp-auth, ao lado do banco; reconecta
    sozinho na partida; só ENVIA e só para o grupo escolhido em settings whatsapp_grupo, ou ao próprio número no teste; não lê
    mensagens), `src/relatorio-socios.js` (diário: vendas por loja do CPlug × mesmo dia da semana anterior, formas de pagamento,
    mês × mesmo período do mês anterior, B2B, caixa, conferência; semanal às segundas) e `src/whatsapp-rotina.js` (settings
    whatsapp_diario/whatsapp_semanal/whatsapp_hora, padrão 8h; espera o CPlug até 11h; não repete; erro tenta de novo em 30 min,
    até 3x), migração 23 (wa_sends). Tela: Integrações → WhatsApp dos sócios (QR Code, grupo, envio automático, prévia, teste).
    Falta: o dono pôr o número no grupo dos sócios, ler o QR, escolher o grupo, testar e ligar o diário.
    17/12: relatório CURTO de caixa por loja e dia (`relatorioSocios.cashText`: vendas do dia e em dinheiro, por operador esperado ×
    contado e sobra/falta, caixa sem fechamento, sessão sem dinheiro numa linha, resultado) — tela "Relatório de caixa de uma loja"
    (busca o fechamento no CPlug se faltar; POST /integracoes/whatsapp/caixa/enviar). Contatos autorizados (settings
    whatsapp_contatos, números SÓ no banco): o sistema só manda a eles, ao grupo ou ao próprio número. 1º pedido do dono:
    caixa de 16/12 da Loja 2 para o celular dele (ele cadastra o número na tela). QR Code conectado pelo dono em 17/12.
    HOJE = prévia (`sync.peekCash`: lê o caixa ao vivo sem guardar + atualiza as vendas do dia); caixa aberto mostra o dinheiro
    registrado até agora; a conferência sai depois do fechamento (o definitivo é gravado na madrugada).
    17/12 (pedido do dono: o texto ficava torto): o relatório de caixa vai como IMAGEM com tabela (`src/relatorio-imagem.js`,
    pacote @napi-rs/canvas, fontes Inter em assets/fonts; `relatorioSocios.cashSpec/cashImage`: Operador | Horário | Esperado |
    Contado | Diferença, total, faixa de resultado verde/laranja, nota da tolerância) com legenda curta; prévia na tela é a imagem.
    `formato: 'texto'` no envio ainda manda o texto. A leitura ao vivo de hoje vale 5 min (prévia e envio usam a mesma).
    17/12 (pedido do dono: entender aberturas/fechamentos, saldo final, sangrias, venda em dinheiro e se tudo bate): a imagem
    virou ANÁLISE em blocos (`relatorio-imagem.renderReport`: destaques + tabelas + lista com bolinhas coloridas, sem emoji):
    destaques (vendas do dia, em dinheiro, dinheiro contado, diferença); "Linha do tempo" (operador, abriu, fechou, tempo,
    situação: fechado / ficou aberto / reabriu N s após fechar (≤ 5 min, mesmo operador) / venda avulsa sem dinheiro <1 h /
    aberto agora; nota de dois caixas ao mesmo tempo = normal); "Dinheiro" com o Caixa e cofre lançado (inicial+reforço,
    + vendas, − sangrias, = esperado, contado, diferença, saldo final; linha do cofre) ou, sem lançamentos, esperado × contado
    por sessão; "Está tudo batendo?" (problemas primeiro): dinheiro × tolerância, cartão/Pix informado × registrado, cartão/Pix
    dos caixas × vendas do dia por forma (venda fora de caixa), vendas em dinheiro do controle × CPlug, sangrias do dia,
    caixa sem fechamento, reabertura, cancelamentos, problemas de leitura. Legenda: "N ponto(s) de atenção" ou "tudo batendo".
    17/12 (pedido do dono: reforço, vendas em dinheiro, soma, informado; REABERTURA SEM REFORÇO): `src/caixa-gaveta.js`
    (drawerChain): a gaveta de cada operador é uma só no dia. Reabriu com esperado < o que ficou na gaveta (− tolerância) = SEM
    reforço (operador informa só o novo; na gaveta = fechamento anterior + novo); senão = COM reforço (novo fechamento já é o
    total). Bloco "Dinheiro na gaveta" por sessão: Reforço | + Vendas dinheiro | = Soma | Informado | Diferença | Na gaveta, e
    linha "Na gaveta no fim do dia"; bloco "Saldo final" (com Caixa e cofre lançado: na gaveta − recolhido = reforço de amanhã;
    cofre). Reforço da 1ª sessão: controle lançado; senão, com um só operador com dinheiro, CALCULADO = soma do CPlug − vendas
    em dinheiro do dia (marcado *). Checagens: reabriu sem reforço (info, mostra a soma), reforço de hoje × gaveta de ontem.
    cash-control.report usa a corrente (contado = fim da gaveta; vendas = entradas das sessões − inicial − reforços + sangrias).
    17/12: o CPlug NÃO guarda o reforço digitado na abertura (o PDF só traz o esperado). Sem o Caixa e cofre lançado: reforço
    do DIA = entradas das sessões (inclusive caixa aberto) − vendas em dinheiro do CPlug; por operador = gaveta dele ontem
    "(ontem)" e o que sobrar sem valor recebe a diferença "*"; tudo de ontem e ≠ calculado → aviso (saiu/entrou dinheiro).
    17/12: PROCURA do reforço no CPlug (`cplug.searchCash`, Integrações → CPlug → "Procurar o reforço no CPlug", POST
    /integracoes/cplug/caixa/procurar + download): abre só para leitura /sistema/pdv/gerenciamento, /pdv, logs-de-usuarios,
    fluxo-de-caixa, extratos, self-service, relatorios/vendas; envia formulário de /relatorios/ com o dia; segue listas ajax
    (DataTables) e links de caixa/abertura/log (1 nível); procura abertura/suprimento/reforço/troco/sangria. Roda em SEGUNDO PLANO
    (GET mostra o andamento) e a tela mostra o RESUMO pronto (`cplug.summarizeSearch`: conclusão + lançamentos achados + trechos),
    sem baixar arquivo (pedido do dono: "você busca tudo e gera o resumo"). Acesso do Claude ao sistema (AUTORIZADO pelo dono em 17/12): cabeçalho X-API-Key = variável CLAUDE_API_KEY do Render (≥ 32 caracteres; a mesma chave fica como segredo de rede do ambiente do Claude, que nunca a vê). Lê tudo (GET) e só roda os POST de CLAUDE_ACOES em app.js (ler caixa do CPlug, procurar o reforço, testar CPlug, buscar dias de caixa, relatório de caixa no WhatsApp — nunca ao grupo); não grava, não apaga, não mexe em números contábeis; registro de alterações com o nome "Claude". 17/12 (1ª procura, 16/12): o reforço FICA no CPlug em Financeiro → Extrato: "Reforço do PDV - Recebimento" (Ajuste
    de Caixa) e "Sangria do PDV - Pagamento" (categoria = destino, ex. Compras Supermercado), em dinheiro, conta "PDV 1 (LOJA)" /
    "PDV 2 (LOJA)", só a data (sem hora). A tela filtra por GET (/sistema/extratos?results_per_page&page&date1&date2 aaaa-mm-dd…):
    a procura agora lê o Extrato do dia de cada loja PRIMEIRO (`cplug.extratoMoves`/`parseExtratoMoves`, todas as páginas) e o
    resumo traz reforço/sangria por loja e PDV. Próximo: usar esse reforço real no relatório de caixa (com o OK do dono).
    17/12: PDF "Rotina do caixa - Oggi Sorvetes" (5 etapas + folha do mês + livro do cofre + contagem por cédula; troco fixo e
    limite de sangria em branco, falta o dono dizer). Manual do CPlug (só pelos resumos da busca; o site é bloqueado aqui):
    Configurações do PDV → Fechamento tem modelo VALOR FIXO (fecha transferindo o excedente e a próxima abertura já começa
    com o fundo; dispensa sangria manual antes de fechar) ou variável; Configurações do PDV → Geral → "Sangria/Reforço de
    Caixa" precisa estar ligado; opção "Exigir aprovação do fechamento" (gerente aprova em ERP → Ponto de Venda → Gerência);
    o relatório de fechamento detalhado mostra valor de abertura, reforços e sangrias separados. Recomendado ao dono: valor fixo.
18. NF-e com ICMS-ST (19/12/2026, fase de CONSULTA): o contador avisou que o XML sai "tudo como tributado" (nota 11 de 16/11,
    GELARE MT01 → SUPREMA FARMA, R$ 1.496,88: 17 itens CFOP 5102 / CSOSN 102, sem ST), mesmo selecionando certo na tela; a
    partir de jan/2027 (reforma) ele não consegue mais ajustar na apuração e o DAS pode subir (~3 mil → ~7 mil). Sorvete tem
    ICMS-ST: revenda deveria sair CFOP 5405 + CSOSN 500 + CEST (transferência à Loja 2 com ST = 5409). Leitura SÓ GET:
    `cplug.exploreFiscal` (Configurações Fiscais + links fiscais, ficha de 3 produtos, lista de NF-e e XML da nota; FISCAL_BLOCK
    recusa qualquer endereço de alterar/emitir/cancelar) → POST/GET /integracoes/cplug/fiscal (+ /diagnostico). Nada é corrigido
    no CPlug sem o OK do dono.
    1ª leitura (19/12): CAUSA na ficha do produto (/sistema/produto/editar/{id}, abas por empresa tax_groups[1] = SETOR
    COMERCIAL, [2] = BURITIS). NCM 21050010 e CEST 2300100 certos, mas Loja 1: Grupo de ICMS "(SN) Tributado Integralmente
    39231090; 39249000" (grupo feito p/ NCM de embalagem plástica) + CFOP padrão 5102; Loja 2: "(LP-00) Tributado
    Integralmente Alíq. 17%" + PIS/COFINS "(LP)" (grupos de LUCRO PRESUMIDO). Já existe o grupo certo "(SN) Substituição
    Tributaria 22011000, 21050010 CST 060, 08119000"; o CFOP 5405 NÃO aparece na lista do produto (só 5102). Lidos só 2
    produtos (42 DELICIA ABACAXI, 21 FAZENDA AMENDOIM). CPlug mostra alerta de 16 NF-e com erro (03/11–18/12). XML não baixado
    (lista de NF-e é por ajax; /sistema/nfe/lista/saidas). Falta ler: regime (CRT) das 2 empresas, Naturezas de Operações,
    grupo de todos os produtos, detalhe do grupo ST (CSOSN 500?).
    2ª leitura (19/12, `cplug.auditFiscal`, POST /integracoes/cplug/fiscal {modo:'completa'}): Loja 2 (0002-46) está com
    CRT 3 = REGIME NORMAL no CPlug (Loja 1 = 1 Simples) → NF-e/NFC-e da Loja 2 saem CRT 3, CST 00, grupos LP. 201 produtos:
    196 na Loja 1 com "(SN) Tributado Integralmente 39231090; 39249000" + 5102; 199 na Loja 2 com "(LP-00) Trib. 17%" + 5102;
    só 5 (coberturas/granulado, NCM 1905/1806) estão com o grupo ST + 5405 — NENHUM dos 126 sorvetes (2105.00.10, CEST
    2300100 certo). XML confirmados: NF-e 11 e 12 (Loja 1) 5102/CSOSN 102; NF-e 52–57 (Loja 2) 5102/CST 00; NFC-e das 2 lojas
    igual. Naturezas de Operações: nenhuma regra cadastrada. NFC-e PENDENTES (não transmitidas) desde 01/11: 23 Loja 1, 12
    Loja 2. Suprema Farma tem NF-e 11 (Loja 1, 11:35) E NF-e 54 (Loja 2, 12:25), mesmo valor R$ 1.496,88 no mesmo dia (2 notas
    para 1 venda?). Lista dos produtos: scratchpad produtos-fiscal-cplug.csv (não vai ao repo).
    CORREÇÃO preparada (19/12, pedido do dono): Integrações → "Correção fiscal dos produtos (ICMS-ST)". `cplug.formPairs` monta o
    corpo do #product-form igual ao navegador (POST /sistema/produto/salvar/{id}); `planProductFiscal` = SIMULAR (só lê; o
    Claude pode rodar: POST /integracoes/cplug/fiscal/produtos/simular); `applyProductFiscal` = troca SÓ tax_groups[aba]
    [id_icms_grupo|id_pis_cofins_grupo|cfop], salva, relê e confere (diferencas_inesperadas); desfazer = reenvia o corpo de
    antes. APLICAR/DESFAZER só o dono logado (via_api → 403; texto "ALTERAR NO CPLUG"; exige "contador confirmou" marcado no
    alvo, settings cplug_fiscal_alvo; histórico + corpo anterior em settings cplug_fiscal_backups). Alvo padrão: aba 1 (Loja 1),
    ICMS "(SN) Substituição Tributaria 22011000, 21050010 CST 060, 08119000", PIS "(SN) Substituição Tributaria 22011000, CST 060,
    08119000", CFOP 5405 (o CPlug só lista o 5405 depois de trocar o grupo; vai pelo código). Loja 2 só depois do CRT.
19. Orçamento 2027 (20/12/2026, pedido do dono: despesas de 2027 + fluxo de caixa + ponto de equilíbrio). Proposta: tela
    "Orçamento 2027" (fixas = recorrentes; variáveis em % da venda por loja: CMV, Simples, cartão, royalties, propaganda, apps;
    meta de vendas por loja e mês; DRE e fluxo mês a mês; PE = fixas ÷ (1 − % variáveis), por mês e por dia). Dono quis
    organizar CONTA POR CONTA antes (grupo a grupo). Lista até agora (mensais): Loja 1 aluguel R$ 3.500 dia 1; internet
    R$ 153,90 dia 18 e CPlug (7.2) R$ 766,66 dia 20, UMA COBRANÇA POR LOJA (cada loja paga o seu; confirmado 20/12).
    Loja 1: energia R$ 3.500 dia 16; segurança R$ 100 dia 10. Loja 2: aluguel R$ 7.000 dia 5; energia R$ 4.500 dia 25; pessoal R$ 6.000/mês (R$ 4.000 dia 5 + R$ 2.000 de folguistas pagos às segundas; custo TOTAL fechado, já inclui tudo). Água R$ 125 por loja, dia 15. Taxas de cartão (tabela MDR enviada 20/12): débito Master/Visa 0,69%, Elo 1,24%; crédito à vista 1,05% / Elo 1,60% / Amex 2,55%;
    parcelado 2–6 2,50% / Elo 3,10% / Amex 4,00%; 7–12 3,00% / 3,60% / 4,50%; sem antecipação. Média estimada ~1,0% (mistura a confirmar). Planilha de trabalho "Orçamento 2027 - Oggi.xlsx" (fora do repo: contas
    fixas, variáveis % por loja, ponto de equilíbrio por mês e dia). 20/12 parcial: Loja 1 fixas R$ 8.020,56 → PE R$ 20.051/mês;
    Loja 2 R$ 920,56 → PE R$ 2.301 (só CMV 60% nos variáveis). Simples (DAS) = 7,2% do faturamento, vence dia 20, nas duas lojas. Contabilidade (7.1) R$ 405,25 por loja, dia 15, e em dezembro 2 parcelas (13 no ano). Cadastrar como recorrentes no sistema depois de fechar a lista.
    CMV: leitura do custo na ficha do produto do CPlug (`cplug.readProductCosts/summarizeCosts`, só GET; escolhe o campo de
    custo/venda mais comum) + CMV por loja = Σ qtd vendida × custo ÷ vendas desses produtos (GET/POST /integracoes/cplug/custos;
    Integrações → "Custo dos produtos e CMV"; o Claude pode rodar). Aguardando a 1ª leitura real.
    20/12: royalty da franquia = +25% sobre o custo nos produtos NÃO licenciados; licenciados (Disney, Hello Kitty, Netflix)
    também pagam, taxa a definir (por ora = CMV médio dos não licenciados, 59,7%). Planilha "CMV dos produtos Oggi.xlsx" (fora do
    repo). DECISÃO DO DONO: CMV de 60% no planejamento até ter todos os valores. O custo do estoque no sistema segue SEM royalty
    (incluir só com OK).
20. Pedido de reposição das lojas (24/12/2026): `GET /lojas/vendas/produtos?from&to&location_id` (vendas por produto do CPlug,
    só leitura). Loja 1: contagem do dono (caixa fechada + "UN" contado ou caixa aberta = meia caixa) × venda/dia (maior média
    4,5 sem × 42 dias, +10% temporada); pede se dura < 14 dias, repõe ~21 dias. Regras do dono: sem picolé Zero na Loja 1; picolés
    de 2 em 2 cx; potes de 4 em 4 cx POR SABOR; açaí 200g cx avulsa; açaí 1,5L de 4 em 4. Sugestão 81 cx; PEDIDO REAL nº 397307
    (portal oggi.gestao.me, 24/12): 102 cx, R$ 4.360,10 + royalties R$ 1.119,76 (25,7%) = R$ 5.479,86 — o dono pôs a mais Minnie,
    Mickey, açaí 1,5L e 200g Banana, +2 Torta, +2 Sensa Choc. Branco e os Duetto Leitinho/Frutas Vermelhas/Mousse (vitrine de potes
    completa?) e tirou Queijo c/ Goiabada, Giratto Leite Trufado e Sensa Bombom.
    24/12: HISTÓRICO do CPlug buscado de 01/06 a 11/11 (botão Integrações → CPlug → "Buscar o histórico de vendas"; POST/GET
    /integracoes/cplug/historico, sem o caixa): vendas de 01/06 a hoje no sistema. Loja 2 abriu 18/06; pico ago/set ~27 mil un/mês,
    nov 15 mil, dez ~12 mil (cai com as chuvas); Loja 1 jun 9,6 mil → nov 4,7 mil. Pedido sugerido Loja 2 + câmara (estoque das
    duas juntas, venda = máx(4,5 sem; nov+dez) + B2B externo, sem acréscimo de temporada): 135 cx, ~R$ 6.512 + royalties ~R$ 1.438.
    Disney contada como zero (perda na câmara aberta). Sobra: picolés Netflix na Loja 2/câmara ~700 un (7–10 meses de venda).
    Kardex: pedidos B2B registrados para a Loja 2 = 8.373 un em 6 semanas × ~17 mil vendidas: parte da reposição não é lançada.
10. Escala para ~20 lojas: avaliar API paga do CPlug (custo por acesso ou por loja — ele perguntou ao suporte), perfis de acesso
    para os sócios (contador = financeiro; sócio de Sinop = operacional; investidores = leitura), DRE semanal por loja com metas e
    alertas, relatório automático de segunda-feira, cópia de segurança fora do Render, feriados no "dia útil".
