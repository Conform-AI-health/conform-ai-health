import { describe, it, expect } from 'vitest';
import {
  buildMultiPageExecutiveSummary,
  deduplicateSinglePageSummary,
  formatExecutiveSummaryText,
  splitExecutiveSummaryParagraphs,
} from '../shared/executiveSummaryFormatter.js';
import { ReportService } from '../services/reportService.js';

describe('📋 ExecutiveSummaryFormatter — Sumário Executivo sem repetições e 1 parágrafo por página', () => {
  it('deve estruturar um parágrafo por página única, eliminar filtros de query redundantes e remover disclaimers repetidos entre páginas', () => {
    const targetUrl = 'http://portal-auditia.med.br:5000/login';
    const summary = buildMultiPageExecutiveSummary(
      [
        {
          step: 1,
          url: 'http://portal-auditia.med.br:5000/termo',
          title: 'Termo de Ciência e Uso da Plataforma · AuditIA',
          verdict: 'CONFORME',
          score: 100,
          summary:
            'O Termo de Ciência e Uso atende integralmente às disposições da Resolução CFM nº 2.454/2026, preservando a autonomia médica.',
          violationsCount: 0,
        },
        {
          step: 2,
          url: 'http://portal-auditia.med.br:5000/',
          title: 'Painel de auditoria médica · AuditIA',
          verdict: 'CONFORME',
          score: 100,
          summary:
            'O conteúdo auditado consiste em uma interface interna de acompanhamento de guias e prazos regulatórios (SLA). Não foram identificadas violações ou infrações ético-profissionais em relação às normas vigentes (Pareceres CFM nº 25/2026, 21/2026 e 1/2026).',
          violationsCount: 0,
        },
        {
          step: 3,
          url: 'http://portal-auditia.med.br:5000/caso/22',
          title: 'Caso 22 · AuditIA',
          verdict: 'NAO_CONFORME',
          score: 65,
          summary:
            'O conteúdo auditado refere-se a um parecer de cobertura de PET-CT oncológico com divulgação de desconto promocional indevido.',
          violationsCount: 1,
          violationSignatures: ['CFM-RES-2336-2023::Art. 9º::GRAVE'],
        },
        {
          step: 4,
          url: 'http://portal-auditia.med.br:5000/caso/20',
          title: 'Caso 20 · AuditIA',
          verdict: 'CONFORME',
          score: 100,
          summary:
            'O conteúdo auditado refere-se a um relatório de acompanhamento de solicitação de PET-CT e TC. Não foram identificadas violações ou infrações ético-profissionais em relação às normas vigentes (Pareceres CFM nº 25/2026, 21/2026 e 1/2026).',
          violationsCount: 0,
        },
        {
          step: 12,
          url: 'http://portal-auditia.med.br:5000/?card=em_analise&periodo=hoje',
          title: 'Painel de auditoria médica · AuditIA',
          verdict: 'CONFORME',
          score: 100,
          summary:
            'O conteúdo auditado consiste em uma interface interna destinada ao acompanhamento de prazos e solicitações. Não foram identificadas violações às normas vigentes do CFM.',
          violationsCount: 0,
        },
      ],
      targetUrl
    );

    expect(summary).not.toContain(' || ');
    expect(summary).not.toContain('?card=em_analise');

    const paragraphs = summary.split('\n\n');
    expect(paragraphs).toHaveLength(4);
    expect(paragraphs[0]).toMatch(/^Página 1 — Termo de Ciência e Uso da Plataforma \(\/termo\):/);
    expect(paragraphs[1]).toMatch(/^Página 2 — Painel de auditoria médica \(\/\):/);
    expect(paragraphs[2]).toMatch(/^Página 3 — Caso 22 \(\/caso\/22\) \[NÃO CONFORME — 65\/100\]:/);
    expect(paragraphs[3]).toMatch(/^Página 4 — Caso 20 \(\/caso\/20\):/);

    // Garante que o disclaimer idêntico de "Pareceres CFM nº 25/2026, 21/2026 e 1/2026" não foi repetido na Página 4
    const matchesBoilerplate = summary.match(/Pareceres CFM nº 25\/2026/g) || [];
    expect(matchesBoilerplate.length).toBeLessThanOrEqual(1);
  });

  it('deve preservar aba de filtro por query quando ela apresentar violação inédita em relação à rota base', () => {
    const summary = buildMultiPageExecutiveSummary(
      [
        {
          step: 1,
          url: 'https://clinica.med.br/servicos',
          title: 'Serviços Médicos',
          verdict: 'CONFORME',
          score: 100,
          summary: 'Listagem institucional de especialidades com CRM e RQE visíveis.',
          violationsCount: 0,
        },
        {
          step: 2,
          url: 'https://clinica.med.br/servicos?aba=promocao',
          title: 'Serviços Médicos',
          verdict: 'NAO_CONFORME',
          score: 60,
          summary: 'Aba promocional exibe cupom de Black Friday vedado pela Resolução CFM nº 2.336/2023.',
          violationsCount: 1,
          violationSignatures: ['CFM-2336::Art. 9º::GRAVE'],
        },
      ],
      'https://clinica.med.br/servicos'
    );

    const paragraphs = summary.split('\n\n');
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[1]).toContain('/servicos?aba=promocao');
    expect(paragraphs[1]).toContain('NÃO CONFORME');
  });

  it('deve converter laudos legados concatenados com " || " em parágrafos separados e sem repetição via ReportService.enrichReportViolations', () => {
    const legacySummary =
      'Auditoria deontológica multipágina concluída em 3 tela(s) única(s) (5 rota(s) navegada(s)): ' +
      '[Página #1 — Termo de Ciência · AuditIA (http://ec2.example.com:5000/termo) | Tags: CFM, LGPD | CONFORME (100/100)]: Termo em conformidade com a Resolução CFM nº 2.454/2026. || ' +
      '[Página #2 — Painel Médico · AuditIA (http://ec2.example.com:5000/) | Tags: CFM | CONFORME (100/100)]: Painel operacional de acompanhamento de guias. || ' +
      '[Página #5 — Painel Médico · AuditIA (http://ec2.example.com:5000/?card=concluidas) | Tags: CFM | CONFORME (100/100)]: Painel operacional sem violações.';

    const enriched = ReportService.enrichReportViolations({
      id: 'rep-legacy-1',
      targetUrl: 'http://ec2.example.com:5000/login',
      summary: legacySummary,
      violations: [],
    });

    expect(enriched.summary).not.toContain(' || ');
    const paras = splitExecutiveSummaryParagraphs(enriched.summary, 'http://ec2.example.com:5000/login');
    expect(paras).toHaveLength(2);
    expect(paras[0]).toMatch(/^Página 1 — Termo de Ciência \(\/termo\):/);
    expect(paras[1]).toMatch(/^Página 2 — Painel Médico \(\/\):/);
  });

  it('deve remover sentenças duplicadas e tags repetidas de guardrails em laudos de página única preservando marcadores críticos', () => {
    const duplicatedSingle =
      'INCONCLUSIVO / REVISÃO HUMANA MANDATÓRIA: Evidência insuficiente na página. Evidência insuficiente na página. ' +
      '[Guardrails Anti-Alucinação: 1 alucinação(ões) expurgada(s)]. [Guardrails Anti-Alucinação: 1 alucinação(ões) expurgada(s)].';

    const cleaned = deduplicateSinglePageSummary(duplicatedSingle);
    expect(cleaned).toContain('INCONCLUSIVO / REVISÃO HUMANA MANDATÓRIA');
    expect((cleaned.match(/Evidência insuficiente na página/g) || []).length).toBe(1);
    expect((cleaned.match(/Guardrails Anti-Alucinação/g) || []).length).toBe(1);
    expect(formatExecutiveSummaryText(cleaned)).toBe(cleaned);
  });
});
