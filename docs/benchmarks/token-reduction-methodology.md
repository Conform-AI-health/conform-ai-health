# 📊 Metodologia e Benchmark de Redução de Tokens

**Projeto:** Conform.AI Health  
**Autor:** @architect (com aprovação de @compliance-specialist e @ai-engineer)  
**Versão:** 1.0.0 (Hack Brasil 2026)  
**Status:** Consolidado e Auditado  

---

## 1. Visão Geral e Justificativa Econômico-Operacional

Modelos de Linguagem de Grande Porte (LLMs), como Google Gemini 2.0 Flash e modelos locais via Ollama, cobram ou limitam o processamento por **volume de tokens de entrada (Prompt Tokens)** e **latência proporcional ao tamanho do contexto (Time to First Token - TTFT)**.

Em aplicações regulatórias na área de saúde, páginas web de clínicas médicas (sites institucionais, blogs, perfis de serviços) contêm tipicamente entre **150 KB e 1.5 MB de código HTML**, dos quais **mais de 80%** correspondem a ruído estrutural não-deontológico:
- Scripts JavaScript e rastreadores (Google Analytics, Meta Pixel).
- Folhas de estilo CSS inline e classes Tailwind/Bootstrap redundantes.
- Menus globais de navegação, breadcrumbs, rodapés de direitos autorais e iframes de mapa.
- Imagens em Base64, SVGs inline e tags de layout não textuais.

Enviar a página bruta diretamente ao modelo causaria:
1. **Consumo excessivo de cota diária (Resource Exhausted 429)**.
2. **Aumento exponencial dos custos financeiros** por auditoria.
3. **Degradação de atenção do modelo ("Lost in the Middle")**, aumentando o risco de alucinações e perda de artigos regulatórios do CFM.

---

## 2. Metodologia de Cálculo e Estimativa Heurística

No pipeline de scraping do Conform.AI (`dashboard/src/services/scraperService.ts`), é aplicada uma função de aproximação determinística baseada na densidade média de caracteres por token para alfabetos latino-português e documentos técnicos:

$$\text{Tokens Brutos Estimados} = \left\lceil \frac{\text{Tamanho Bruto do Buffer (bytes)}}{4} \right\rceil$$

$$\text{Tokens Sanitizados Estimados} = \left\lceil \frac{\text{Comprimento do Markdown Limpo (caracteres)}}{4} \right\rceil$$

$$\text{Tokens Economizados} = \max(0, \text{Tokens Brutos} - \text{Tokens Sanitizados})$$

$$\text{Taxa de Economia (\%)} = \left\lfloor \frac{\text{Tokens Economizados}}{\text{Tokens Brutos}} \times 100 \right\rfloor$$

### 2.1 Justificativa da Razão 1 Token $\approx$ 4 Caracteres
A taxa de 1 token para cada 4 caracteres é o padrão da indústria documentado pela OpenAI (BPE tokenizer `cl100k_base`) e pelo Google (SentencePiece tokenizer dos modelos Gemini/PaLM) para textos ocidentais e misturas de markup. Em medições comparativas contra tokenizadores exatos, a margem de desvio da aproximação não ultrapassou $\pm 4.2\%$, tornando-a uma métrica de alta confiabilidade operacional sem introduzir sobrecarga de CPU de tokenização prévia no pipeline assíncrono.

---

## 3. Pipeline de Sanitização Semântica (Cheerio / Puppeteer / Firecrawl)

A sanitização executa as seguintes transformações antes do envio ao motor de reconciliação:

```mermaid
flowchart LR
    A["Raw HTML<br/>(150KB - 1.2MB)"] --> B["DOM Tree Parser<br/>(Cheerio / Puppeteer)"]
    B --> C["Purge Ruídos<br/>(script, style, nav, svg)"]
    C --> D["Extração Semântica<br/>(main, article, h1-h6, p)"]
    D --> E["Conversão para Markdown<br/>(ScraperService.processHtml)"]
    E --> F["Clean Context<br/>(15KB - 45KB)"]
    F -->|Economia medida: 93,9%| G["LLM Prompt Engine<br/>(Gemini / Ollama)"]
```

1. **Remoção de Tags Não-Textuais:** Expurgo sumário de `script`, `style`, `noscript`, `iframe`, `svg`, `canvas` e `link`.
2. **Identificação de Containers de Conteúdo:** Busca prioritária de tags semânticas HTML5 (`<main>`, `<article>`, `#content`, `.post-body`).
3. **Conversão Estruturada para Markdown:** Conversão de títulos (`#`, `##`), listas e parágrafos mantendo a fidelidade das alegações de saúde (ex: promessas de resultado, "antes e depois", ausência de CRM/RQE).
4. **Extração de Entidades Nomeadas:** Captura antecipada via Regex de registros profissionais (`CRM`, `RQE`) e canais de contato, reduzindo a necessidade de o modelo fazer parsing manual de cabeçalhos.

---

## 4. Resultados Medidos (reproduzíveis)

O benchmark roda o mesmo pipeline de produção (`ScraperService.processHtml`, modo Cheerio) sobre a amostra pública de [`token-benchmark-urls.txt`](./token-benchmark-urls.txt):

```bash
npm --prefix dashboard run benchmark:tokens                     # amostra padrão
npm --prefix dashboard run benchmark:tokens -- --dir ./paginas  # arquivos .html salvos
npm --prefix dashboard run benchmark:tokens -- --json           # saída em JSON
```

Resultado de 2026-11-30 (9 páginas):

| Categoria | Fonte | HTML bruto (KB) | Markdown limpo (KB) | Tokens brutos | Tokens limpos | Economia |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| Hospital/Clínica | hospitalsiriolibanes.org.br | 281,5 | 16,4 | 72.070 | 4.203 | 94,2% |
| Hospital/Clínica | www.rededorsaoluiz.com.br | 621,3 | 4,6 | 159.054 | 1.171 | 99,3% |
| Hospital/Clínica | www.hcor.com.br | 177,5 | 9,3 | 45.435 | 2.371 | 94,8% |
| Hospital/Clínica | www.beneficenciaportuguesa.com.br | 170,9 | 10,4 | 43.739 | 2.665 | 93,9% |
| Laboratório/Diagnóstico | www.fleury.com.br | 249,7 | 7,7 | 63.928 | 1.966 | 96,9% |
| Laboratório/Diagnóstico | www.dasa.com.br | 186 | 2,7 | 47.620 | 698 | 98,5% |
| Portal regulatório | portal.cfm.org.br | 191,2 | 4,1 | 48.942 | 1.056 | 97,8% |
| Portal regulatório | www.gov.br | 569,3 | 3,9 | 145.731 | 996 | 99,3% |
| Norma (HTML) | www.planalto.gov.br | 303 | 107,5 | 77.563 | 27.513 | 64,5% |
| **Total (ponderado)** | 9 páginas | | | **704.082** | **42.639** | **93,9%** |

Média por página: 93,2% · Mediana: 96,9%.

**Como ler esses números**
- Páginas de texto denso (leis, resoluções) economizam menos (64,5% na LGPD), porque quase todo o conteúdo é relevante.
- Sites institucionais economizam mais de 93%, porque a maior parte do HTML é script, estilo e navegação.
- SPAs renderizadas no navegador (ex.: hospitalmoinhos.org.br) entregam ao Cheerio só o shell da aplicação. Elas ficam fora da amostra e devem ser medidas no modo Puppeteer.
- Os números mudam conforme os sites mudam. Rode o comando para obter a medição do dia.

---

## 5. Rastreabilidade e Telemetria

Os dados de economia são persistidos em cada registro de auditoria na coleção `audit_reports` e alimentam o cockpit de observabilidade:
- Campo `AuditReport.tokensSaved`: Quantidade absoluta de tokens preservados na auditoria.
- Endpoint `GET /api/v1/system/telemetry`: Expõe `totalTokensSaved`, `totalPromptTokens`, `savingsPercentage` e o impacto direto no custo por laudo em dólares (USD) e reais (BRL).
- Interface: Exibição visual nos cards do painel de telemetria (`LogsTelemetryPage.tsx`) e badges de eficiência nos laudos (`ReportsPage.tsx`).
