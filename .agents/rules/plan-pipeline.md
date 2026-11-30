---
description: "Pipeline obrigatório e incondicional com ciclo de vida no GitHub Projects e Git executado sequencialmente sempre que o comando /plan for acionado."
---

# 🚀 Pipeline de Execução Obrigatória: `/plan` & Ciclo de Vida do Board

> **REGRA IMPERATIVA:** Toda vez que o comando `/plan` for acionado pelo usuário, o assistente **DEVE OBRIGATORIAMENTE** seguir este pipeline sequencial de agentes e transições no GitHub Projects. **NENHUM estágio pode ser ignorado ou executado fora de ordem.**

```mermaid
flowchart TD
    UserReq["Comando /plan Acionado"] --> S1["1. @compliance-specialist (P.O.)\nCria Issue & Registra no Backlog"]
    S1 --> B1[("📌 Board: Backlog")]
    
    S1 --> S2["2. Engenharia Full-Stack\n@architect (Arquitetura & Resiliência)\n@backend-specialist (APIs/Workers)\n@frontend-specialist (UI/Telemetria/React)\n@ai-engineer (RAG/LLM/Structured Outputs)"]
    S2 --> B2[("🔨 Board: In Progress")]
    
    S2 --> S3["3. @security-reviewer (DevSecOps & LGPD)\nQuality Gate de Vulnerabilidades"]
    S3 -- 🔴 Reprovado --> S2
    
    S3 -- 🟢 Aprovado --> S4["4. @qa-engineer (QA & BDD)\nTestes Unitários & Integração 100% Verde"]
    S4 --> B3[("👀 Board: In Review")]
    
    S4 --> S5["5. Rastreabilidade Git & Branch\nBranch dedicada (refs #Issue), Commit & PR"]
    S5 --> Done["🚀 Conclusão & Pronto para Merge"]
```

---

## 📋 Estágio 1: Product Owner Regulatória & Backlog (@compliance-specialist)
- **Agente Responsável:** `@compliance-specialist` (Skill: `compliance-specialist`)
- **Ações:**
  1. Analisar a demanda do usuário sob a ótica do Catálogo Normativo Ativo e das Resoluções e Leis vigentes aplicáveis ao escopo selecionado (incluindo marcos de proteção de dados, conselhos profissionais de saúde, ANVISA, ANS e diretrizes deontológicas pertinentes).
  2. Decompor o escopo em **Épicos** claros e **Histórias de Usuário** (*Como... quero... para...*).
  3. Definir critérios de aceitação funcionais e deontológicos objetivos e mensuráveis.
  4. **GitHub Issue:** Criar formalmente a Issue/Draft no GitHub (`Conform-AI-health/conform-ai-health`).
- **Ação no GitHub Projects Board:**
  - Adicionar o item ao board [Conform.AI - Backlog & Roadmap](https://github.com/orgs/Conform-AI-health/projects/3/views/1) e posicionar na coluna **`Backlog`**.

---

## ⚙️ Estágio 2: Arquitetura & Codificação Full-Stack
> **Governança Mandatória:** Toda implementação técnica deve respeitar incondicionalmente as **[Regras Arquiteturais Corporativas](./architecture-rules.md)** (Regras 1 a 6: Desacoplamento de IA, Resiliência, Contratos Estruturados, RAG Deontológico, Observabilidade e DevSecOps).

- **Agentes Participantes:**
  - `@architect` (`.agents/agents/architect.md` | Skill: `architecture-review`): Desenho de arquitetura, contratos de saída estruturados (`StructuredAuditContract`), padrões de resiliência (**Circuit Breaker** e **Bulkhead**), e modelos de dados Prisma/MongoDB.
  - `@backend-specialist` (`.agents/agents/backend-specialist.md` | Skill: `backend-engineer`): Endpoints REST Express, paginação (`skip`/`take`), validação Zod, autenticação robusta (Access Token de 1h e Refresh Token rotativo de 7d), e workers BullMQ.
  - `@frontend-specialist` (`.agents/agents/frontend-specialist.md` | Skill: `frontend-engineer`): Telas React 18, Vite, componentes Tailwind CSS, dashboards de telemetria analítica (latência P95, custos USD/BRL, taxas de falhas), estados reativos e RBAC na UI.
  - `@ai-engineer` (`.agents/agents/ai-engineer.md` | Skills: `rag-engineering` e `prompt-engineering`): Integração com LLMs (Gemini, Ollama), **Guardrails Anti-Alucinação** (normativo e fático), contratos estruturados, chunking semântico e filtragem de resoluções revogadas.
- **Ações:**
  1. O `@architect` desenha os contratos e especificações técnicas a partir das issues criadas.
  2. O `@backend-specialist` e `@ai-engineer` implementam os serviços, endpoints, guardrails e regras de dados.
  3. O `@frontend-specialist` implementa a interface, tabelas de observabilidade e fluxos de navegação.
- **Ação no GitHub Projects Board:**
  - Ao iniciar a especificação e codificação, mover a tarefa no board para **`In Progress`** (Em Andamento).

---

## 🛡️ Estágio 3: Auditoria de Segurança & DevSecOps (@security-reviewer)
- **Agente Responsável:** `@security-reviewer` (`.agents/agents/security-reviewer.md` | Skill: `security-engineer`)
- **Ações:**
  1. Análise estática (SAST) e auditoria OWASP Top 10:
     - Blindagem de infraestrutura e contêineres Docker (eliminação de segredos em texto plano, isolamento de portas do Redis, restrição `no-new-privileges:true` e limites de CPU/RAM).
     - Sanitização de inputs para evitar NoSQL Injection e injeções de prompt.
     - Validação de limites máximos de paginação (`limit <= 100`) para mitigar Denial of Service (DoS) por sobrecarga de memória.
     - Validação estrita de RBAC e isolamento multi-tenant (`enforceTenantIsolation`).
  2. **Quality Gate:** Se houver apontamentos, a tarefa permanece em **`In Progress`** e retorna para ajustes no Estágio 2. Se aprovada, avança para QA.

---

## 🧪 Estágio 4: Engenharia de Testes, QA & Review (@qa-engineer)
- **Agente Responsável:** `@qa-engineer` (`.agents/agents/qa-engineer.md` | Skill: `testing`)
- **Ações:**
  1. Criação de cenários BDD/Gherkin baseados nos critérios de aceitação.
  2. Construção de testes automatizados:
     - **Backend:** Testes unitários e de integração de endpoints, guardrails anti-alucinação, resiliência (Circuit Breaker e Bulkhead) e serviços com mocks via Vitest.
     - **Frontend:** Testes de renderização de componentes, paginação e fluxos no React via Vitest + Testing Library.
  3. **Gate Obrigatório de Pipeline CI Pré-PR (Espelhamento `.github/workflows/ci-deploy.yml`):** Executar na raiz do repositório e validar aprovação integral (`exit code 0`) **antes** de avançar para o Estágio 5 (Push/PR):
     - `npm run typecheck` (`tsc --noEmit` em `dashboard` e `dashboard-web`)
     - `npm run lint` (ESLint na raiz; falha com erro ou se o número de avisos aumentar)
     - `npm test` (`vitest` em `dashboard` e `dashboard-web`)
     - `npm run build` (`tsc` em `dashboard` e `tsc && vite build` em `dashboard-web`)
- **Ação no GitHub Projects Board:**
  - Após o gate completo da pipeline (`typecheck`, `test` e `build`) ser aprovado, **mover obrigatoriamente a issue para a coluna `In review`**.

---

## 🌿 Estágio 5: Branch Git & Rastreabilidade (@architect + Time)
- **Agentes Participantes:** `@architect` e Time de Engenharia
- **Pré-condição Bloqueante:** `npm run typecheck`, `npm run lint`, `npm test` e `npm run build` executados localmente sem erros na árvore final que será commitada.
- **Ações:**
  1. Criar branch dedicada no Git referenciando a issue: `git checkout -b feat/issue-<ID>-<slug>` (ou `fix/...`).
  2. Realizar commits claros com rastreabilidade: `git commit -m "... (refs #<ID>)"`.
  3. Enviar para o repositório remoto (`git push origin <branch>`).
  4. Sincronizar o item no GitHub Projects Board #3 com o commit e link do Pull Request.
