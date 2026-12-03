# Dico

## Contas e avaliações

Em **Minha conta**, crie um perfil de cliente ou profissional. Para testar o fluxo completo, use dois perfis de navegador e crie uma conta em cada um. No perfil de cliente, crie uma obra e use **Vincular profissional** para enviar o convite. No painel profissional, aceite. Quando o serviço terminar, finalize o projeto no painel do cliente. Cada participante poderá enviar uma avaliação de 1 a 5 estrelas.

O planejamento da obra e os gastos ficam no navegador. Quando `DATABASE_URL` está configurada, o servidor salva contas, perfis profissionais, vínculos, avaliações e sessões nas tabelas `dico_accounts`, `dico_professional_profiles`, `dico_projects`, `dico_reviews` e `dico_sessions`. Sem `DATABASE_URL`, o servidor usa `.dico/dados.json` ou o arquivo indicado por `DICO_DATA_FILE` e requer uma única instância.

Para atualizar um banco que ainda usa `dico_account_state`, coordene a migração com a publicação da versão nova. Execute `npm run db:migrate` com as URLs do banco de destino configuradas. O comando copia os registros em uma transação e deixa a tabela antiga disponível para consulta. Após a migração, a versão anterior perde acesso de escrita à tabela antiga. Publique a versão nova na mesma janela de manutenção. Em um banco novo, `npm start` cria as tabelas automaticamente.

Para transferir os registros de um arquivo local, defina `DICO_IMPORT_LOCAL_DATA=true` no ambiente do processo durante uma única execução de `npm start`. A importação requer um banco ainda sem registros. Em seguida, remova a variável e reinicie o servidor.

Para atualizar a configuração do Neon, execute `neon deploy` com Node.js 20.19 ou mais recente. O comando grava a URL de consultas em `DATABASE_URL` e a conexão direta, usada para preparar o esquema, em `DATABASE_URL_UNPOOLED`.

O VLibras é carregado do serviço oficial e requer acesso à internet.

### Recuperação de senha

Enquanto o envio estiver sem configuração, **Esqueci minha senha** abre a demonstração para clientes e profissionais. Use um e-mail fictício, simule a abertura do link e confirme uma senha de teste. A demonstração roda no navegador, sem enviar e-mail ou alterar a conta.

Com o envio ativado, o link vence em 30 minutos. Uma nova solicitação pode ser enviada após dois minutos e substitui o link anterior. Depois da troca de senha, as sessões anteriores daquela conta são encerradas.

Para ativar o envio, verifique o domínio remetente no [Resend](https://resend.com/docs/dashboard/domains/introduction). Mantenha o rastreamento de cliques desativado para os links de recuperação. Defina as variáveis abaixo no ambiente do servidor ou no `.env` local e reinicie o Dico.

| Variável | Valor |
| --- | --- |
| `RESEND_API_KEY` | Chave de envio do Resend. |
| `DICO_EMAIL_FROM` | Remetente do domínio verificado, por exemplo `Dico <contato@seudominio.com.br>`. |
| `DICO_PUBLIC_URL` | Endereço do Dico que será usado no link, por exemplo `https://dico.seudominio.com.br`. Para testes no mesmo computador, use `http://localhost:3000`. |

O servidor aplica a migração de recuperação ao iniciar com Postgres. `npm test` verifica o fluxo com envio simulado. Para conferir a entrega real, solicite a recuperação de uma conta de teste cujo e-mail você possa acessar.

### Destaque na rede de profissionais

No painel profissional, selecione **Assinar destaque** e confirme. Durante 30 dias, o perfil aparece na seção **Em destaque** da rede de profissionais quando atende aos filtros da busca. Use **Cancelar assinatura** no painel para retirar o destaque e manter o perfil na busca normal. A assinatura demonstrativa é salva na conta e funciona sem cobrança ou renovação automática.

Para destaques gerenciados pelo Dico, `DICO_DESTAQUES` aceita um objeto JSON que mapeia e-mails em minúsculas para datas de expiração ISO 8601, por exemplo `{"profissional@example.com":"2030-01-01T00:00:00Z"}`. Reinicie o servidor após alterar a configuração. Enquanto a entrada estiver ativa, o painel exibe o destaque como gerenciado pelo Dico.

## Pesquisa de preços

O menu **Pesquisar preços** e os links na tela de resultado abrem `precos.html`.
O backend usa a [SerpApi / Google Shopping](https://serpapi.com/shopping-results), um serviço externo que exige conta e chave para consultas reais. Confira as condições e a cota do seu plano.

### Executar

1. Instale Node.js (mínimo compatível: 18.18; recomendado: versão LTS atual). O servidor carrega `.env.local` e `.env`, nessa ordem, e preserva as variáveis que já estão no ambiente.
2. No terminal da pasta do projeto, execute `npm ci` e depois `npm start`.
3. Abra `http://localhost:3000` e clique em **Pesquisar preços**.

Sem chave, a pesquisa retorna três ofertas **fictícias**, identificadas como demonstração. Para ativar a consulta real:

1. Crie um arquivo `.env` na raiz do projeto.
2. Adicione `SERPAPI_API_KEY=sua_chave`. Não coloque a chave nos arquivos HTML ou JavaScript do navegador.
3. Reinicie `npm start`.

`.env` está ignorado pelo Git e fica fora da pasta pública.

### Render

Use `npm ci && npm run build` como comando de build e `npm start` como comando de inicialização. Configure `DATABASE_URL` e `DATABASE_URL_UNPOOLED` com as URLs fornecidas por `neon deploy` e adicione `SERPAPI_API_KEY` às variáveis de ambiente do serviço. O Express usa a porta fornecida em `PORT` e serve o site e a API no mesmo domínio. Se a chave estiver ausente no Render ou com `NODE_ENV=production`, a busca retorna HTTP 503.

### Como funciona a pesquisa

- Busca de anúncios no Brasil por categoria obrigatória dos materiais do Dico. Marca, tipo, medida e embalagem são opcionais. O servidor valida a categoria e filtra os títulos dos anúncios pelo material escolhido e por termos de ferramentas, acessórios e produtos fora do escopo.
- Cache em memória por 30 minutos, limite de 100 pesquisas armazenadas e intervalo mínimo de 3 segundos entre novas consultas. Reiniciar o servidor limpa o cache.
- Ordenação pelo preço anunciado e destaque do menor, do maior e da oferta central da amostra. Em amostras pares, destaca a oferta central inferior. Isso não classifica a qualidade dos produtos.
- Quantidade inteira de embalagens informada pelo usuário para calcular o subtotal sem frete.
- Não há confirmação automática de equivalência, estoque, entrega por CEP, unidade do preço ou rendimento. Confira o anúncio antes de usar o valor: há lojas que anunciam por m², unidade ou caixa.
- A pesquisa não modifica o orçamento salvo. Os cálculos existentes continuam com o catálogo ilustrativo; a integração automática depende de validar a correspondência entre material, embalagem e anúncio.
- Falhas da API são exibidas como erro; não são substituídas por preços fictícios.

### Verificação

Execute `npm test` para verificar normalização de ofertas, proteção de arquivos, demonstração, cache e integração com fornecedor simulado. Para conferir a interface, teste uma pesquisa, altere a quantidade e abra um anúncio. Uma consulta real exige a chave configurada.

Os testes podem ser executados com `npm.cmd test` no PowerShell.

Aplicação de TCC para planejar pequenas reformas, estimar materiais e acompanhar gastos.

## Como abrir

Execute `npm ci` e `npm start` na raiz do projeto e abra `http://localhost:3000`.

## Arquivos

| Arquivo | Responsabilidade |
| --- | --- |
| `index.html` | Telas, formulários, navegação e ilustrações do protótipo. |
| `style.css` | Cores, componentes e adaptação para celular. |
| `dados.js` | Catálogo ilustrativo de produtos, cômodos, serviços e parâmetros dos cálculos. |
| `script.js` | Navegação, cálculos, armazenamento, gastos e cadastro de profissionais. |
| `calculadora.html` | Calculadora rápida original de pintura, piso e contrapiso. |
| `calculadora.css` | Estilos da calculadora rápida. |
| `calculadora.js` | Cálculos, validação e orientações da calculadora rápida. |

## Fluxo principal

1. Crie uma obra e informe um orçamento, se desejar.
2. Adicione um cômodo e selecione os serviços.
3. Preencha as medidas e os detalhes dos produtos.
4. Confira os materiais e a memória dos cálculos.
5. Compare as opções ilustrativas e salve a lista no orçamento.
6. Registre compras e valores pagos na aba Meus gastos.

A aba Profissionais permite cadastrar contatos, filtrar por serviço e acessar o WhatsApp. Os contatos fictícios vêm identificados como exemplos e não possuem links de contato ativos.

## Dados e estimativas

- Obras, compras e contatos ficam no `localStorage` deste navegador, na chave `obrinha:v2`. Esses dados ficam no dispositivo em que foram registrados.
- A primeira abertura cria uma obra de demonstração. Depois de excluída, ela não é recriada automaticamente.
- Limpar os dados do navegador pode apagar os registros. Use **Exportar resumo**, em Meus gastos, para baixar um resumo em texto; esse arquivo não é um backup importável.
- O orçamento usa o catálogo ilustrativo. A tela Pesquisar preços consulta as ofertas anunciadas no Google Shopping.
- Consumos, perdas e rendimentos são hipóteses do protótipo. Confira a embalagem, as condições da superfície e a adequação do produto antes da compra.
- O cômodo é tratado como retangular. Para áreas irregulares, divida em partes e cadastre separadamente.
- As fontes do Google precisam de internet; fontes alternativas são usadas quando indisponíveis.

## Verificação realizada

O JavaScript passou por verificação de sintaxe e execução com DOM simulado: inicialização, navegação, cálculos de áreas, desconto de aberturas, caixas inteiras, comparação de embalagens, recuperação de medidas na edição e persistência local. A aparência e o fluxo completo ainda precisam de conferência em um navegador real.
