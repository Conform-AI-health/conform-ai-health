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

1. **Coleta multipágina autenticada** do portal ou site da clínica (login automático, termos de ciência e registros de tabelas) via Puppeteer, Cheerio ou Firecrawl sobre proxy anti-SSRF, convertendo cada tela em Markdown limpo com auto-tagging regulatório individual.
2. **Busca as normas aplicáveis por página** no catálogo normativo com RAG híbrido (Atlas `$vectorSearch` + fallback local), descartando incondicionalmente normas revogadas.
3. **Audita com IA** (Gemini, Ollama local ou motor heurístico), com guardrails que rejeitam qualquer infração sem citação de norma e artigo (`normCode` + `normArticle`) e sem evidência textual literal.
4. **Gera o laudo estruturado** com veredito, severidade, evidências e Sumário Executivo de um parágrafo por página sem repetições. O auditor humano aprova, rejeita ou pede ajustes (HITL); só o laudo aprovado é enviado à clínica.
5. **Monitora a operação** em tempo real: telemetria por SSE, mapa de telas raspadas, custos e tokens economizados por laudo.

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

A plataforma é dividida em planos independentes de **apresentação**, **API síncrona de governança**, **processamento assíncrono em workers**, **busca vetorial normativa (RAG)** e **inferência multi-provider com guardrails**, conectados por **MongoDB Atlas** e **Redis 7 (`noeviction`)** com rastreabilidade ponta a ponta via **OpenTelemetry (W3C Trace Context)**.

### 1. Topologia de Componentes e Serviços

```mermaid
flowchart TD
    Users["Auditores / Admins / Clínicas"] --> Nginx

    subgraph Web["Camada Web (conformia-web · porta 3000)"]
        Nginx["Nginx Reverse Proxy (/api + SSE)"]
        SPA["SPA React 18 + Vite + Tailwind (RBAC)"]
        Nginx --> SPA
    end

    subgraph APILayer["API de Governança (conformia-api · porta 3333)"]
        REST["Express + Zod + JWT Rotativo + Multi-Tenant"]
        Review["Homologação HITL & Exportação de Laudos"]
        SSE["Servidor de Telemetria em Tempo Real (SSE)"]
        REST --> Review
        REST --> SSE
    end

    subgraph WorkerLayer["Workers Assíncronos (conformia-worker · porta 3001)"]
        Probes["Probes HTTP (/live, /ready, /health, /metrics)"]
        AuditW["Worker auditQueue (Serialização por Alvo + Scheduler Cron)"]
        CrawlW["Worker normCrawlQueue (Ingestão Oficial CFM/ANS/ANVISA/LGPD)"]
        Proxy["safeScrapingProxy (Anti-SSRF & Anti-DNS Rebinding)"]
        Scraper["Scraper Multipágina (Puppeteer Auth / Cheerio / Firecrawl)"]
        Tagger["Auto-Tagging Regulatório & Hash SHA-256 por Página"]
        RAG["NormsResolver (RAG por Página + Filtro de Revogações)"]
        Guard["AIGuardrails + Contrato Estruturado + Sumário por Página"]

        AuditW --> Scraper
        Scraper --> Proxy
        Scraper --> Tagger --> RAG --> Guard
    end

    subgraph AIProviders[" Abstração de IA Multi-Provider (Strategy + Circuit Breaker + Bulkhead)"]
        Gemini["1. Google Gemini (Primário)"]
        Ollama["2. Ollama Local (Secundário)"]
        Heuristic["3. Motor Heurístico Offline (Contingência)"]
        Gemini -. "fallback" .-> Ollama -. "fallback" .-> Heuristic
    end

    subgraph DataLayer["Persistência & Mensageria"]
        Mongo[("MongoDB Atlas (Prisma ORM + $vectorSearch 768d)")]
        Redis[("Redis 7 noeviction (BullMQ, Cache IA, Locks, Rate Limit, Pub/Sub)")]
    end

    Nginx -->|"/api/v1"| REST
    REST --> Mongo
    REST --> Redis
    Review -->|"Apenas se APPROVED"| Email["Resend API (E-mail Oficial)"]
    AuditW <--> Redis
    CrawlW <--> Redis
    CrawlW --> Mongo
    RAG <--> Mongo
    Guard --> Gemini
    Guard --> Mongo
    AuditW -. "PUBLISH telemetry:events" .-> Redis
    CrawlW -. "PUBLISH telemetry:events" .-> Redis
    Redis -. "SUBSCRIBE" .-> SSE
```

Diagrama vetorial detalhado: [`docs/conformia-application-flow.svg`](docs/conformia-application-flow.svg).

---

### 2. Pipeline Ponta a Ponta de Auditoria Multipágina & Revisão Humana (HITL)

```mermaid
sequenceDiagram
    autonumber
    actor Auditor as Auditor / Cron
    participant API as conformia-api
    participant Redis as Redis 7 (BullMQ)
    participant Worker as conformia-worker
    participant Proxy as safeScrapingProxy + Scraper
    participant RAG as NormsResolver (MongoDB RAG)
    participant AI as AIProvider + AIGuardrails
    actor Clinica as Clínica (Portal / E-mail)

    Auditor->>API: Dispara auditoria (manual ou agendamento cron)
    API->>Redis: Enfileira job com traceparent W3C (auditQueue)
    Redis->>Worker: Consome job (lockDuration + serialização por módulo)
    Worker->>Proxy: Login autorizado (AES-256-GCM), aceite de termos e clique em tabelas
    Proxy-->>Worker: Unidades por página (Markdown limpo + SHA-256 + Auto-Tagging individual)

    loop Para cada página única raspada
        Worker->>RAG: Busca híbrida ($vectorSearch + léxica) filtrando apenas normas VIGENTES
        RAG-->>Worker: Chunks atômicos aplicáveis às tags da página
        Worker->>AI: Reconcilia página (Cache SHA-256 -> Gemini/Ollama/Heurística)
        AI-->>Worker: Expurga alucinações sem evidência literal ou artigo válido (AIGuardrails)
    end

    Worker->>API: Persiste StructuredAuditContract + Sumário Executivo (1 parágrafo/página) em PENDING_REVIEW
    Auditor->>API: Revisa evidências no Cockpit (Aprovar / Solicitar Ajustes / Rejeitar)
    API->>Clinica: Libera laudo homologado no Portal Multi-Tenant e envia notificação oficial
```

---

### 3. Ingestão Contínua do Catálogo Normativo (`normCrawlQueue`)

O motor `LegalNormCrawlerService` mantém a base regulatória desacoplada do código-fonte e livre de contaminação por páginas de clientes:
1. **Coleta recursiva controlada** em domínios oficiais permitidos (`cfm.org.br`, `ans.gov.br`, `anvisa.gov.br`, `planalto.gov.br`, repositórios normativos oficiais), com descarte de assets estáticos e validação anti-SSRF.
2. **Extração multimodal** de HTML, Markdown, DOCX e PDFs (camada de texto nativo ou detecção de OCR com limpeza de cabeçalhos/rodapés repetidos) + higienização de codificação (`TextEncodingSanitizer`).
3. **Classificação em 2 camadas** (heurística jurídica + LLM para casos ambíguos) e **verificação estrita de vigência**, impedindo que normas revogadas (ex.: Resolução CFM nº 1.974/2011) entrem em decisões ativas.
4. **Chunking jurídico atômico** preservando a hierarquia normativa (`Capítulo > Seção > Artigo > Parágrafo > Inciso`), assinatura criptográfica `SHA-256` e indexação vetorial de `768` dimensões em `norms` e `norms_chunk`.

---

### 4. Pilares de Governança Arquitetural & Isolamento de Dados

| Pilar / Camada | Implementação e Garantias Arquiteturais |
| :--- | :--- |
| **1. Desacoplamento de IA** | Interface `IAIProvider` + `AIProviderFactory` com *hot-swapping* em runtime e cascata automática em 3 níveis (`Gemini` → `Ollama` → `HeuristicProvider` 100% offline). |
| **2. Resiliência Distribuída** | `CircuitBreaker` e `Bulkhead` coordenados via Redis (com fallback local), Redis configurado obrigatoriamente com `maxmemory-policy noeviction` e *graceful shutdown* (`SIGTERM`/`SIGINT`). |
| **3. Contratos & Sumário Executivo** | Validação estrita com Zod (`StructuredAuditContract`), deduplicação semântica de abas/disclaimers (`ExecutiveSummaryFormatter` com um parágrafo por página) e `requires_human_review`. |
| **4. RAG & Guardrails Anti-Alucinação** | Busca vetorial por página no MongoDB Atlas (`$vectorSearch` + fallback local), bloqueio de normas revogadas e `AIGuardrails` que expurga achados sem citação válida (`normCode` + `normArticle`) ou sem evidência literal na página. |
| **5. Segurança & Multi-Tenancy** | Isolamento estrito por `clientId` (`Role.CLIENT` nunca acessa outros inquilinos), credenciais de scraping cifradas com `AES-256-GCM`, refresh tokens com hash, proteção anti-SSRF/DNS Rebinding (`safeScrapingProxy`) e containers sem privilégios root (`no-new-privileges:true`). |
| **6. Observabilidade Ponta a Ponta** | Logs JSON estruturados com `pino` e mascaramento LGPD, propagação OpenTelemetry W3C (`HTTP → BullMQ → Worker`), probes dedicadas (`/live`, `/ready`, `/health`, `/metrics`) e streaming SSE de navegação/auditoria em tempo real. |
| **7. Segregação de Coleções** | Repositório normativo público (`norms`, `norms_chunk`) fisicamente isolado dos ativos raspados de clientes (`client_scraped_data`, `module_scrape_data`) e dos laudos auditáveis (`audit_reports`, `violations`, `system_logs`). |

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
