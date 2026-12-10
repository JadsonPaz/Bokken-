# Instalação e operação

## Desenvolvimento

Use Node.js 22.12+ na série 22, npm 10+ e PostgreSQL 16. Antes de gerar o Client, forneça DATABASE_URL explicitamente. Em desenvolvimento, NODE_ENV=development permite ao CLI ler apps/backend/.env respeitando o processo pai. Na raiz do monorepo, execute:

```sh
npm ci
npm run build:shared
npm run prisma:generate --workspace=@bokken/backend
```

Use `.env.example` como referência. Crie somente os arquivos privados que faltam.

| Processo | Origem e destino da configuração |
|---|---|
| Compose local | Recebe `POSTGRES_PASSWORD` do ambiente ou de `.env` na raiz. A porta do host é `127.0.0.1:5433`, encaminhada para `5432` no contêiner. O Compose declara o banco de desenvolvimento. |
| API em desenvolvimento | `npm run dev:backend` define o modo development quando ausente. O módulo carrega `apps/backend/.env` por caminho relativo ao próprio módulo. Variáveis herdadas têm prioridade. |
| API em teste ou produção | Forneça as variáveis diretamente ao processo. São obrigatórios `NODE_ENV`, `DATABASE_URL` PostgreSQL com nome do banco e `JWT_SECRET`. Em produção, use segredo aleatório de pelo menos 32 caracteres e origem HTTPS explícita em `CORS_ORIGIN`. |
| Frontend | Vite lê `apps/frontend/.env.local` em desenvolvimento ou variáveis do build. `VITE_API_URL` é **pública**. O padrão de desenvolvimento é `http://localhost:3001/api`, o do build é `/api`. |

A API usa porta 3001, origem de desenvolvimento `http://localhost:5173` e validade padrão do JWT de 7 dias. Em volumes existentes, a senha do Compose deve corresponder à já provisionada. Alterar a variável de inicialização não troca a senha do papel existente.

Para um ambiente local de desenvolvimento provisionado pelo responsável, `docker compose up -d` inicia o banco e `docker compose ps` mostra o estado. Confirme a identidade do destino antes de usar o Prisma CLI, que também pode carregar arquivos dotenv. Um P2021 exige investigar o banco e a versão do schema identificados. Preserve os dados e o volume existentes.

Em terminais separados, rode `npm run dev:backend` e `npm run dev:frontend`. O Vite abre na porta 5173. O endpoint `GET /api/health` indica que o processo HTTP responde. A saúde do banco requer monitoramento separado.

## Testes

Forneça ao processo `DATABASE_URL` e `QUIZ_TEST_DATABASE_URL` para **bokken_quiz_test em 127.0.0.1:5433**, já provisionado com as migrações. Use `NODE_ENV=test` e segredo JWT exclusivo de teste. Confira o encaminhamento Docker e consulte `current_database()`, `host(inet_server_addr())` e `inet_server_port()` na primeira consulta. O servidor dentro do contêiner escuta em 5432. A suíte cria dados de teste e testa migrações históricas em schema isolado. O runner recusa destino diferente.

```sh
npm run typecheck
npm test --workspace=@bokken/shared
npm test
npx prisma validate --schema apps/backend/prisma/schema.prisma
npx prisma migrate status --schema apps/backend/prisma/schema.prisma
npm run build
npm run verify:pwa --workspace=@bokken/frontend
npm run test:srs:browser --workspace=@bokken/frontend
git diff --check
```

Para o teste instalado, use Chrome ou configure `BOKKEN_BROWSER_CHANNEL` com um Chromium compatível. Deixe 3001 e 4173 livres e gere o frontend com `VITE_API_URL=/api`. O teste inicia sua própria API e um preview que encaminha `/api`. O worker só é registrado no build.

## Implantação futura

1. Resolva a exposição do arquivo versionado e revise os avisos do Prisma descritos no [roadmap](ROADMAP.md). Provisione PostgreSQL, credenciais separadas para migrações e aplicação, cópias de segurança, TLS e monitoramento.
2. Em ambiente de build confiável, execute `npm ci`, gere o Prisma Client e rode `npm run build`. Distribua a API compilada, o pacote shared, o client gerado e suas dependências de execução para plataforma compatível. Injete os segredos no processo em produção.
3. Verifique a identidade do banco autorizado para a implantação, o histórico de migrações e um backup restaurável. Aplique `prisma migrate deploy` com o schema de `apps/backend/prisma` na janela aprovada. O processo da API inicia com `npm start --workspace=@bokken/backend`.
4. Sirva `apps/frontend/dist` em HTTPS. Encaminhe `/api` para Express antes do fallback da SPA. Sirva arquivos estáticos ausentes com 404 e navegação interna com `index.html`. Use revalidação para HTML e `sw.js`, cache longo para assets com hash e publique os assets antes do HTML e do worker.
5. Configure HSTS no domínio HTTPS e CSP compatível com os recursos do frontend. Teste a política em modo de relatório. O proxy deve preservar `private, no-store` da API e ocultar tokens e corpos privados nos logs. O limite de autenticação é por IP e processo. Configure limites na borda para múltiplas réplicas e valide os IPs atrás do proxy.
6. Verifique login, acesso privado, leitura real do banco, navegação offline, atualização do worker e reconciliação de uma operação pendente antes de liberar tráfego.

## Backup e restauração

Preserve toda a base, incluindo revisões, recibos idempotentes, snapshots, feed, sequências e histórico de migração. Faça `pg_dump --format=custom` com destino e credenciais definidos pelo operador, além da configuração de papéis e privilégios. Guarde os segredos no cofre da infraestrutura. Proteja os dumps por criptografia, controle de acesso e cópia fora do host. Registre versão do PostgreSQL, commit, migração, data, tamanho e checksum. Defina frequência e retenção conforme a perda e o tempo de indisponibilidade admissíveis.

Valide checksum e catálogo com `pg_restore --list`. Um ensaio completo requer uma base nova e isolada de destino confirmado, restauração com `pg_restore --exit-on-error`, comparação de contagens, constraints, migrações, propriedade e leitura de snapshots via aplicação. Promova a cópia somente após revisão do operador, mantendo a base anterior disponível para recuperação. Eventos ainda pendentes no Dexie só passam a integrar o backup do servidor após confirmação do push.

### Procedimento exercitado no PostgreSQL 16.15

1. Forneça a conexão ao processo e confirme current_database(), host(inet_server_addr()), inet_server_port() e version(). Confira migrate status. Neste ensaio o host publicou a porta 5433 e o PostgreSQL no contêiner usou 5432.
2. Abra uma transação REPEATABLE READ READ ONLY na origem e use SELECT pg_export_snapshot(). Mantenha a transação aberta enquanto registra o inventário e executa o dump. Conte linhas e compare seus conteúdos por tabela, migrações, objetos e sequências.
3. Com as ferramentas do servidor, execute os comandos abaixo com host, porta e papel explícitos. Escolha um arquivo novo fora do repositório. O snapshot pertence à transação do passo anterior.

```sh
pg_dump -d "$ORIGEM" --format=custom --snapshot="$SNAPSHOT" --file "$ARQUIVO"
pg_restore --list "$ARQUIVO"
```

4. Após o dump, encerre a transação. Verifique tamanho, catálogo, presença dos itens TABLE DATA e SHA-256. No Windows, use Get-FileHash -Algorithm SHA256 e compare o valor com o da cópia que o pg_restore lerá.
5. Pela conexão autorizada, verifique a ausência do nome em pg_database e crie um banco exclusivo com TEMPLATE template0. Confirme a identidade do destino e a ausência de tabelas da aplicação. Execute `pg_restore -d "$DESTINO" --exit-on-error --single-transaction --no-owner --no-acl "$ARQUIVO"`.
6. Compare o destino com o inventário do snapshot e abra o Client compilado no destino para consultar entidades e relações. Preserve dump, checksum, catálogo, inventários e banco até a revisão. Ownership e ACL foram omitidos na restauração local e exigem política própria na implantação.
