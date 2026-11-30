# 🏥 Conform.ai — Inteligência & Governança Regulatória em Saúde

> **Plataforma de auditoria contínua de conformidade ética e regulatória para clínicas, hospitais, operadoras e healthtechs (desenvolvida para o Hack Brasil 2026).**

[![CI/CD](https://github.com/Conform-AI-health/conform-ai-health/actions/workflows/ci-deploy.yml/badge.svg?branch=main)](https://github.com/Conform-AI-health/conform-ai-health/actions/workflows/ci-deploy.yml)
[![Node.js](https://img.shields.io/badge/Node.js-20.18-green?logo=node.js)](dashboard/Dockerfile)
[![React](https://img.shields.io/badge/React-18-cyan?logo=react)](dashboard-web/package.json)
[![MongoDB Atlas](https://img.shields.io/badge/MongoDB-Atlas_Vector_Search-47A248?logo=mongodb)](dashboard/prisma/schema.prisma)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## 💡 O Problema

Publicidade médica, telemedicina e tratamento de dados de pacientes no Brasil seguem regras estritas do **CFM**, da **ANVISA**, da **ANS** e da **LGPD**. Falhas comuns geram processo ético-profissional, interdição e multas:
- falta de **CRM/RQE** no site ou nas redes;
- preço promocional, cupom ou sorteio (mercantilização);
- promessa de resultado e "antes e depois" sem caráter educativo;
- exposição de dados sensíveis de pacientes.

Hoje essa checagem é manual, cara e pontual. O **Conform.ai** faz a auditoria de forma contínua e automática, e o laudo final sempre passa por revisão humana.

## ✅ O que a plataforma faz

1. **Coleta o conteúdo** do site da clínica (inclusive áreas com login) via Cheerio, Puppeteer ou Firecrawl, e converte em Markdown limpo.
2. **Busca as normas aplicáveis** no catálogo normativo com RAG (Atlas `$vectorSearch`, com fallback local), descartando normas revogadas.
3. **Audita com IA** (Gemini, Ollama local ou motor heurístico), com guardrails que rejeitam qualquer infração sem citação de norma e artigo (`normCode` + `normArticle`) e sem evidência textual.
4. **Gera o laudo** com veredito, severidade e evidências. O auditor aprova, rejeita ou pede ajustes; só o laudo aprovado é enviado à clínica.
5. **Monitora a operação** em tempo real: telemetria por SSE, custos e tokens economizados por laudo.

## 🖥️ Demonstração

Exemplo real em homologação: o Conform.ai audita o portal da startup **AuditIA**, inclusive a área com login.

**Site auditado (AuditIA)**

| Página inicial | Login (área autenticada) |
| :---: | :---: |
| ![Página inicial da AuditIA](docs/screenshots/01-landing.png) | ![Tela de login da AuditIA](docs/screenshots/02-login.png) |

**1. Configuração e disparo:** módulo de auditoria com URL alvo, credenciais da área logada, clínica vinculada, modo de extração e motor de IA.

![Cockpit de auditoria](docs/screenshots/03-cockpit-auditoria.png)

**2. Histórico de laudos:** veredito, pontuação e tokens economizados por varredura.

![Lista de laudos](docs/screenshots/06-laudos-lista.png)

**3. Laudo:** análise por página com as normas citadas (Pareceres CFM, Resolução CFM nº 2.336/2023, DUT ANS) e exportação em Markdown.

![Detalhe do laudo](docs/screenshots/04-laudo-detalhe.png)

**4. Logs e telemetria:** eventos estruturados com `traceId` e versão da aplicação, grounding, tokens, latência e custo por auditoria. O laudo fica em `PENDING_REVIEW` até a revisão humana.

![Logs e telemetria](docs/screenshots/05-logs-telemetria.png)

---

## 🏛️ Normas Cobertas

| Marco Regulatório | Âmbito | Regras Auditadas | Severidade |
| :--- | :--- | :--- | :--- |
| **Resolução CFM nº 2.336/2023** | Publicidade Médica | Identificação obrigatória de CRM e UF em todos os canais | `CRÍTICA` |
| **Resolução CFM nº 2.336/2023** | Qualificação Profissional | Proibição de anunciar especialidade sem RQE | `GRAVE` |
| **Resolução CFM nº 2.336/2023** | Sensacionalismo | Proibição de promessa de cura, garantia de resultado ou superlativos | `CRÍTICA` |
| **Resolução CFM nº 2.336/2023** | Não-Mercantilização | Vedação a preço promocional, cupom, Black Friday ou sorteio | `GRAVE` |
| **Resolução CFM nº 2.336/2023** | Imagens Clínicas | Critérios para "Antes e Depois" (caráter educativo e ressalva) | `MÉDIA` |
| **Resolução CFM nº 2.454/2026** | IA na Medicina | Supervisão e intervenção humana em laudos automatizados | `CRÍTICA` |
| **Resolução CFM nº 2.217/2018** | Código de Ética Médica | Sigilo profissional, dignidade da profissão e vedação ao aliciamento | `GRAVE` |
| **Lei nº 13.709/2018 (LGPD)** | Dados Sensíveis de Saúde | Proteção de dados de saúde (Art. 11) e consentimento específico | `CRÍTICA` |

---

## 🏗️ Arquitetura

```mermaid
flowchart TD
    User["Auditor / Admin / Clínica"] --> Nginx

    subgraph Frontend["Frontend (porta 3000)"]
        Nginx["Nginx (proxy /api + SSE)"]
        UI["React 18 + Vite + Tailwind"]
        Nginx --> UI
    end

    subgraph API["API REST (porta 3333)"]
        Express["Express + Zod + JWT/RBAC"]
        SSE["Telemetria em tempo real (SSE)"]
        Express --> SSE
    end

    subgraph Worker["Worker BullMQ (porta 3001)"]
        Scraper["Scraper (Cheerio / Puppeteer / Firecrawl)"]
        RAG["RAG normativo"]
        Guardrails["Guardrails anti-alucinação"]
        Scraper --> RAG --> Guardrails
    end

    subgraph Data["Dados"]
        Mongo[("MongoDB Atlas<br/>Prisma + $vectorSearch")]
        Redis[("Redis 7<br/>filas, locks, rate limit,<br/>circuit breaker, Pub/Sub")]
    end

    subgraph AI["IA multi-provider"]
        Gemini["Google Gemini"]
        Ollama["Ollama (local)"]
        Heuristic["Motor heurístico"]
    end

    Nginx -->|/api/v1| Express
    Express --> Mongo
    Express --> Redis
    Worker --> Redis
    Worker --> Mongo
    Guardrails --> AI
    Worker -. "PUBLISH telemetry:events" .-> Redis
    Redis -. SUBSCRIBE .-> SSE
```

Fluxo completo da aplicação: [`docs/conformia-application-flow.svg`](docs/conformia-application-flow.svg).

| Camada | Tecnologias e decisões |
| :--- | :--- |
| **Backend** | Node.js 20, Express, TypeScript, Zod, Prisma, camada de repositórios e services |
| **Filas** | BullMQ + Redis 7 (`noeviction`), agendador único, crawl com estado persistido |
| **IA** | Gemini, Ollama e heurística, com troca dinâmica; contrato de saída estruturado e guardrails de citação |
| **RAG** | Chunking semântico, embeddings, Atlas `$vectorSearch` com fallback local, filtro de normas revogadas |
| **Resiliência** | Circuit breaker, bulkhead e rate limit compartilhados via Redis, com fallback em memória |
| **Segurança** | Isolamento multi-tenant, anti-SSRF (DNS rebinding, IPv6), refresh token com hash, segredos criptografados |
| **Observabilidade** | Logs estruturados com `pino` (dados sensíveis mascarados), tracing OpenTelemetry (HTTP → fila → worker), telemetria por SSE |
| **Frontend** | React 18, Vite, Tailwind, RBAC na interface |
| **Entrega** | Docker Compose, GitHub Actions, imagens no GHCR com tag imutável `sha-<commit>`, deploy em AWS EC2 |

---

## ⚡ Economia de Tokens (benchmark reproduzível)

Antes de chamar a IA, o HTML é convertido em Markdown limpo: saem scripts, estilos, SVG, iframes e navegação. Em 9 páginas públicas de hospitais, laboratórios e portais regulatórios, a economia medida foi:

| Amostra | Tokens brutos | Tokens limpos | Economia |
| :--- | ---: | ---: | ---: |
| Sites institucionais de saúde (8 páginas) | 626.519 | 15.126 | **97,6%** |
| Texto de norma (LGPD no Planalto) | 77.563 | 27.513 | **64,5%** |
| **Total ponderado (9 páginas)** | **704.082** | **42.639** | **93,9%** |

Para reproduzir: `npm --prefix dashboard run benchmark:tokens`. Metodologia e tabela completa em [`docs/benchmarks/token-reduction-methodology.md`](docs/benchmarks/token-reduction-methodology.md).

Além disso, cada página coletada recebe um hash SHA-256: se o conteúdo não mudou, a auditoria reaproveita o contexto já processado.

---

## 🚀 Como Executar

### Pré-requisitos
- [Docker](https://docs.docker.com/get-docker/) e Docker Compose v2;
- `.env` criado a partir do `.env.example` (no mínimo `DATABASE_URL` do MongoDB, `JWT_SECRET` e `JWT_REFRESH_SECRET`).

### Docker Compose (recomendado)

```bash
git clone https://github.com/Conform-AI-health/conform-ai-health.git
cd conform-ai-health
cp .env.example .env   # preencha DATABASE_URL e os segredos
docker compose up -d
```

| Serviço | Endereço |
| :--- | :--- |
| Painel web | http://localhost:3000 |
| API REST | http://localhost:3333/api/v1 |
| Healthcheck da API | http://localhost:3333/health |
| Health e métricas do worker | http://localhost:3001/health · http://localhost:3001/metrics |

### Desenvolvimento local (sem containers)

```bash
npm install                 # instala os workspaces dashboard e dashboard-web
npm run prisma:generate
npm run dev                 # API + frontend
npm --prefix dashboard run dev:worker   # worker em outro terminal
```

---

## 🧪 Qualidade

A pipeline do GitHub Actions roda os mesmos gates que devem passar localmente antes de cada PR:

```bash
npm run typecheck   # tsc no backend e no frontend
npm run lint        # ESLint (backend + frontend), sem aumentar o número de avisos
npm test            # Vitest: mais de 440 testes (backend + frontend)
npm run build
```

Áreas cobertas pelos testes:
- 🛡️ **Segurança e multi-tenant:** isolamento entre clínicas, anti-SSRF, rate limiting, tokens e criptografia.
- 🔬 **Qualidade do RAG:** golden set rotulado contra a Resolução CFM nº 2.336/2023 e a LGPD.
- 🤖 **Guardrails de IA:** evidências forjadas, normas inexistentes e contrato estruturado.
- ⚡ **Resiliência:** circuit breaker, bulkhead, locks distribuídos e graceful shutdown.
- 🐳 **Infraestrutura:** integridade do Docker Compose e do script de release.

---

## 🔁 Entrega e Operação

- Cada push na `main` gera imagens com tag imutável `sha-<commit>` no GHCR, e só essa tag vai para a EC2.
- O deploy valida o health da API e do worker antes de concluir.
- Rollback manual para qualquer versão anterior em **Actions → ConformIA Manual Version Rollback**.
- Durante a homologação, o job de staging e o auto-rollback estão desativados (veja [issue #99](https://github.com/Conform-AI-health/conform-ai-health/issues/99)).

Detalhes em [`docs/INFRASTRUCTURE_HA_AND_OBSERVABILITY.md`](docs/INFRASTRUCTURE_HA_AND_OBSERVABILITY.md).

---

## 📂 Estrutura do Repositório

| Caminho | Conteúdo |
| :--- | :--- |
| `dashboard/` | API, worker, Prisma e testes do backend |
| `dashboard-web/` | Frontend React e configuração do Nginx |
| `docs/` | Arquitetura, benchmark, segurança e infraestrutura |
| `scripts/` | Scripts operacionais de deploy e limpeza da EC2 |
| `tools/github/` | Automações de board e issues usadas no desenvolvimento |
| `.github/workflows/` | CI/CD e rollback |

---

## 📄 Licença e Aviso Legal

Distribuído sob a **Licença MIT** (veja [LICENSE](LICENSE)).

> **Aviso deontológico e regulatório:** o Conform.ai apoia a conformidade preventiva. Ele **não substitui** o julgamento clínico, a responsabilidade ético-profissional do médico responsável técnico (CRM), a revisão humana obrigatória (Resoluções CFM nº 2.454/2026 e 2.336/2023) nem a assessoria jurídica em Direito Médico.

Para reportar vulnerabilidades, consulte a [Política de Segurança](SECURITY.md).
