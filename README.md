# Bokken Estudos

> Plataforma pessoal de estudos com quizzes e flashcards por repetição espaçada. O app pode ser instalado e reaberto offline após o primeiro acesso online.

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

As Etapas 1, 2, 3, 3.1 e 4 estão concluídas. A Etapa 3 oferece CRUD de focos, matérias e perguntas, isolamento por usuário e preservação de snapshots históricos. A Etapa 4 oferece quiz online com manifesto e snapshots por sessão; testes automatizados, integração PostgreSQL e fluxos manuais foram validados pelo proprietário. O catálogo sincronizado, as sessões de quiz preparadas e os flashcards funcionam offline. Em Flashcards, prepare os cartões online, selecione o foco, a matéria e a situação desejada e inicie a revisão. A sessão pode ser retomada no mesmo dispositivo. A reconexão envia as avaliações para confirmação pelo servidor.

No painel **Estatísticas**, consulte quizzes e flashcards por período, foco e matéria. O calendário mensal ou anual permite abrir o detalhe de cada dia. As consultas offline usam a última sincronização e identificam as atividades locais posteriores.

Consulte o [roadmap](docs/ROADMAP.md) para os critérios e escopo das próximas etapas.
