# Bokken Estudos

> Plataforma pessoal de estudos com quizzes. O app pode ser instalado e reaberto offline após o primeiro acesso online.

---

## 📚 Visão do Produto

O **Bokken Estudos** foi concebido para proporcionar sessões de estudo confortáveis, focadas e ininterruptas, permitindo que estudantes organizem seus conteúdos na hierarquia **Usuário → Focos → Matérias → Perguntas**, respondam quizzes personalizados e acompanhem sua evolução sem depender de conectividade contínua com a internet.

---

## 🛠️ Stack Tecnológica

### Frontend
- **Framework:** React + Vite + TypeScript
- **Estilização:** Tailwind CSS (tema focado em concentração: azul-marinho, verde-escuro e toques sutis)
- **Roteamento:** React Router
- **PWA:** Manifest, ícones e app shell estático em cache; o Service Worker não armazena respostas da API
- **Armazenamento offline** com Dexie v6 para catálogo, sessões preparadas, pacotes privados e filas por conta.

### Backend
- **Runtime & Servidor:** Node.js + Express + TypeScript
- **ORM & Banco de Dados:** Prisma ORM + PostgreSQL
- **Segurança & Autenticação:** JWT (JSON Web Tokens) + bcrypt

### Pacote Compartilhado (`shared`)
- Interfaces de domínio e DTOs TypeScript compartilhados de ponta a ponta
- Schemas de validação Zod reutilizados no cliente e servidor

---

## 📁 Documentação Arquitetural e Planejamento

Consulte os documentos detalhados na pasta `docs/`:

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): Proposta arquitetural completa, separação de camadas e estrutura do monorepo.
- [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md): Modelo relacional PostgreSQL, diagrama ERD e esquema Prisma ORM.
- [docs/SYNC_STRATEGY.md](docs/SYNC_STRATEGY.md): Contratos de sincronização Dexie.js ↔ PostgreSQL.
- [docs/ROADMAP.md](docs/ROADMAP.md): Plano de implementação em etapas incrementais com critérios de aceite.

---

## 🚀 Estado do Desenvolvimento

As Etapas 1, 2, 3, 3.1 e 4 estão concluídas. A Etapa 3 oferece CRUD de focos, matérias e perguntas, isolamento por usuário e preservação de snapshots históricos. A Etapa 4 oferece quiz online com manifesto e snapshots por sessão; testes automatizados, integração PostgreSQL e fluxos manuais foram validados pelo proprietário. O catálogo sincronizado e as sessões de quiz preparadas funcionam offline. Acesse **Iniciar quiz** no painel para estudar.

No painel **Estatísticas**, consulte quizzes e flashcards por período, foco e matéria. O calendário mensal ou anual permite abrir o detalhe de cada dia. As consultas offline usam a última sincronização e identificam as atividades locais posteriores.

Para instalar e executar o projeto, siga o [guia de configuração](docs/SETUP.md). A API exige banco e segredo JWT explícitos. O Compose local publica PostgreSQL em 127.0.0.1:5433.

A auditoria da Etapa 8 identificou um arquivo compactado versionado com arquivos de ambiente e avisos na cadeia do Prisma. A liberação depende do tratamento desses itens pelo responsável. [Roadmap](docs/ROADMAP.md)

A Etapa 8.2 validou o Prisma 7.10.1, as nove migrações e a recuperação do banco de testes em destino separado. O aviso residual do Effect está no [relatório de dependências](docs/DEPENDENCY_SECURITY.md). O [guia operacional](docs/SETUP.md) descreve a geração do Client, o backup e a conferência da restauração.
