import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ScraperService } from '../services/scraperService.js';
import { ClientScraperService } from '../services/clientScraperService.js';
import { FirecrawlService } from '../services/firecrawlService.js';
import { AuditExecutionService } from '../services/auditExecutionService.js';
import { ReconciliationEngine } from '../services/reconciliationEngine.js';
import { NormsResolver } from '../services/normsResolver.js';
import { SemanticEmbeddingService } from '../services/semanticEmbeddingService.js';
import { AgentService } from '../services/agentService.js';
import { AgentRepository } from '../repositories/agentRepository.js';
import { ReportRepository } from '../repositories/reportRepository.js';
import { AuditSchedulerService } from '../services/auditSchedulerService.js';
import { auditQueue } from '../config/redis.js';
import { encryptSecret, isMaskedSecret } from '../shared/encryption.js';
import axios from 'axios';
import { prisma } from '../config/prisma.js';

describe('🧪 Suíte de Testes: Autenticação de Scraping, Telemetria e Auto-Tagging de Chunks (T36 a T39)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  describe('T36 & T38: Detecção Heurística de Tags Regulatórias & Publicidade', () => {
    it('deve detectar tags de CFM, PUBLICIDADE e TELEMEDICINA a partir do conteúdo raspado', () => {
      const pageMarkdown = `
        # Clínica Médica Dra. Juliana
        CRM-SP 123456 | RQE 7890
        Oferecemos atendimento presencial e teleconsulta online com receita digital.
        Confira nossos resultados de antes e depois e aproveite 20% de desconto promocional!
      `;

      const tags = ScraperService.detectRegulatoryTags(pageMarkdown, '');
      expect(tags).toContain('CFM');
      expect(tags).toContain('PUBLICIDADE');
      expect(tags).toContain('TELEMEDICINA');
    });

    it('deve detectar tags de LGPD em formulários e páginas de agendamento online', () => {
      const pageMarkdown = `
        ## Agendamento Online
        Preencha seus dados pessoais para contato. Ao prosseguir, você concorda com nossa Política de Privacidade e Tratamento de Dados (LGPD).
      `;

      const tags = ScraperService.detectRegulatoryTags(pageMarkdown, '');
      expect(tags).toContain('LGPD');
    });

    it('deve detectar tag de ANVISA quando houver referência a medicamentos e substâncias reguladas', () => {
      const pageMarkdown = `
        Aplicação de toxina botulínica e ácido hialurônico com aprovação da Anvisa.
      `;

      const tags = ScraperService.detectRegulatoryTags(pageMarkdown, '');
      expect(tags).toContain('ANVISA');
    });
  });

  describe('T36 & T37: Scraping Autenticado e Telemetria de Login Autorizado', () => {
    it('processHtml deve propagar os metadados authSuccess e loginDetected no resultado de extração', () => {
      const html = '<html><body><h1>Área Restrita do Médico</h1><p>Prontuário auditado</p></body></html>';
      const result = ScraperService.processHtml('https://clinica-privada.med.br/area-restrita', html, 'CHEERIO', undefined, {
        authSuccess: true,
        loginDetected: true,
      });

      expect(result.authSuccess).toBe(true);
      expect(result.loginDetected).toBe(true);
      expect(result.cleanMarkdown).toContain('Área Restrita do Médico');
    });

    it('ClientScraperService deve registrar log operacional de [AUTH_SUCCESS] quando o login for bem-sucedido', async () => {
      vi.spyOn(ScraperService, 'scrape').mockResolvedValueOnce({
        url: 'https://clinica-privada.med.br/dashboard',
        mode: 'PUPPETEER',
        title: 'Área do Médico',
        rawHtmlLength: 300,
        cleanMarkdown: '# Área Restrita\nConteúdo autenticado com sucesso.',
        tokensEstimatedRaw: 75,
        tokensEstimatedClean: 25,
        tokensSavedPercentage: 66,
        detectedTags: ['CFM'],
        extractedEntities: { crms: [], rqes: [], states: [], hasBeforeAfterMention: false, hasPromotionalPricing: false, hasGuaranteedResultMention: false },
        authSuccess: true,
        loginDetected: true,
      } as any);

      const systemLogSpy = vi.spyOn(prisma.systemLog, 'create').mockResolvedValue({} as any);
      vi.spyOn(prisma.moduleScrapeData, 'create').mockResolvedValue({ id: 'scrape-auth-1' } as any);

      const result = await ClientScraperService.scrapeClientAsset({
        url: 'https://clinica-privada.med.br/dashboard',
        moduleId: 'mod-auth-1',
        auth: {
          hasAuth: true,
          username: 'auditor@clinica.com.br',
          password: 'segredo-autorizado',
        },
      });

      expect(result.authSuccess).toBe(true);
      expect(result.loginDetected).toBe(true);

      // Verifica se o SystemLog de AUTH_SUCCESS foi acionado com o usuário
      expect(systemLogSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            level: 'INFO',
            module: 'SCRAPER',
            message: expect.stringContaining('[SCRAPER] [AUTH_SUCCESS]'),
          }),
        })
      );
    });

    it('ClientScraperService deve pular Firecrawl API e usar PUPPETEER diretamente quando hasAuth=true', async () => {
      const prevKey = process.env.FIRECRAWL_API_KEY;
      process.env.FIRECRAWL_API_KEY = 'fc-real-test-key-12345';
      const axiosPostSpy = vi.spyOn(axios, 'post');
      const scraperSpy = vi.spyOn(ScraperService, 'scrape').mockResolvedValueOnce({
        url: 'https://portal-auditia.med.br/login',
        mode: 'PUPPETEER',
        title: 'Painel AuditIA',
        rawHtmlLength: 500,
        cleanMarkdown: '# Painel AuditIA\nSessão autenticada do auditor.',
        tokensEstimatedRaw: 125,
        tokensEstimatedClean: 40,
        tokensSavedPercentage: 68,
        detectedTags: ['CFM'],
        extractedEntities: {
          crms: [],
          rqes: [],
          states: [],
          hasBeforeAfterMention: false,
          hasPromotionalPricing: false,
          hasGuaranteedResultMention: false,
        },
        authSuccess: true,
        loginDetected: true,
      } as any);
      vi.spyOn(prisma.systemLog, 'create').mockResolvedValue({} as any);

      try {
        const res = await ClientScraperService.scrapeClientAsset({
          url: 'https://portal-auditia.med.br/login',
          auth: {
            hasAuth: true,
            username: 'auditor-aurora',
            password: 'SenhaRealForte!2026',
          },
        });

        expect(axiosPostSpy).not.toHaveBeenCalled();
        expect(scraperSpy).toHaveBeenCalledWith(
          'https://portal-auditia.med.br/login',
          'PUPPETEER',
          undefined,
          { username: 'auditor-aurora', password: 'SenhaRealForte!2026' }
        );
        expect(res.authSuccess).toBe(true);
      } finally {
        if (prevKey === undefined) delete process.env.FIRECRAWL_API_KEY;
        else process.env.FIRECRAWL_API_KEY = prevKey;
      }
    });

    it('AgentService.updateAgent nunca deve sobrescrever a senha cifrada com a máscara •••••••• e runAudit deve propagar hasAuth=true', async () => {
      expect(isMaskedSecret('••••••••')).toBe(true);
      expect(isMaskedSecret('****')).toBe(true);
      expect(isMaskedSecret('SenhaReal123')).toBe(false);

      const encryptedReal = encryptSecret('SenhaRealDoAuditor#99')!;
      vi.spyOn(prisma.client, 'findMany').mockResolvedValue([] as any);
      vi.spyOn(AgentRepository, 'findById').mockResolvedValue({
        id: '6b0a182e55ade23441b9b554',
        name: 'AuditAI',
        code: 'auditai-mwzn1hyd',
        targetUrl: 'https://portal-auditia.med.br/login',
        extractionMode: 'FIRECRAWL',
        hasAuth: true,
        authUsername: 'auditor-aurora',
        authPassword: encryptedReal,
        tags: ['cfm'],
      } as any);
      const updateSpy = vi.spyOn(AgentRepository, 'update').mockImplementation(async (_id, data: any) => ({
        id: '6b0a182e55ade23441b9b554',
        name: 'AuditAI',
        code: 'auditai-mwzn1hyd',
        ...data,
        authPassword: data.authPassword ?? encryptedReal,
      }) as any);
      vi.spyOn(AuditSchedulerService, 'syncAgentSchedule').mockResolvedValue(undefined);

      await AgentService.updateAgent('6b0a182e55ade23441b9b554', {
        name: 'AuditAI',
        hasAuth: true,
        authUsername: 'auditor-aurora',
        authPassword: '••••••••',
      });

      const passedUpdatePayload = updateSpy.mock.calls[0][1] as any;
      expect(passedUpdatePayload.authPassword).toBeUndefined();

      vi.spyOn(ReportRepository, 'create').mockResolvedValue({ id: 'rep-auth-run-1' } as any);
      const queueSpy = vi.spyOn(auditQueue, 'add').mockResolvedValue({ id: 'job-auth-1' } as any);

      await AgentService.runAudit('6b0a182e55ade23441b9b554', {
        targetUrl: 'https://portal-auditia.med.br/login',
        hasAuth: true,
        authUsername: 'auditor-aurora',
        authPassword: '••••••••',
      }, { role: 'ADMIN' });

      expect(queueSpy).toHaveBeenCalledWith(
        'auditJob',
        expect.objectContaining({
          auth: {
            hasAuth: true,
            username: 'auditor-aurora',
            password: 'SenhaRealDoAuditor#99',
          },
        }),
        expect.anything()
      );
    });

    it('discoverSameOriginInternalLinks deve listar rotas internas da URL alvo e bloquear /logout, /sair, /login e domínios externos', () => {
      const baseUrl = 'https://portal-auditia.med.br/dashboard';
      const html = `
        <html>
          <body>
            <nav>
              <a href="/dashboard#topo">Painel</a>
              <a href="/pacientes">Pacientes</a>
              <a href="/prontuarios/">Prontuários</a>
              <a href="/campanhas-publicitarias">Campanhas</a>
              <a href="/logout">Sair do Sistema</a>
              <a href="/auth/sair">Desconectar</a>
              <a href="/login">Voltar ao Login</a>
              <a href="/usuarios?action=delete&id=1">Excluir</a>
              <a href="/api/v1/pacientes">API JSON</a>
              <a href="/assets/logo.png">Logo</a>
              <a href="https://externo.com.br/pagina">Site Externo</a>
            </nav>
          </body>
        </html>
      `;

      const links = ScraperService.discoverSameOriginInternalLinks(baseUrl, html);
      expect(links).toEqual([
        'https://portal-auditia.med.br/dashboard',
        'https://portal-auditia.med.br/pacientes',
        'https://portal-auditia.med.br/prontuarios',
        'https://portal-auditia.med.br/campanhas-publicitarias',
      ]);
    });

    it('consolidateMultiPageResults e ClientScraperService devem consolidar múltiplas páginas pós-login e logar AUTH_SUCCESS + NAVIGATION na telemetria', async () => {
      const p1 = ScraperService.processHtml(
        'https://portal-auditia.med.br/dashboard',
        '<html><head><title>Painel Clínico</title></head><body><h1>Painel Clínico</h1><p>Responsável técnico CRM-SP 123456 RQE 4321.</p></body></html>',
        'PUPPETEER'
      );
      const p2 = ScraperService.processHtml(
        'https://portal-auditia.med.br/campanhas',
        '<html><head><title>Campanhas Ativas</title></head><body><h2>Promoção Especial</h2><p>Fotos de antes e depois com 50% de desconto garantido!</p></body></html>',
        'PUPPETEER'
      );

      const consolidated = ScraperService.consolidateMultiPageResults(
        'https://portal-auditia.med.br/login',
        [
          {
            result: p1,
            info: {
              step: 1,
              url: 'https://portal-auditia.med.br/dashboard',
              title: p1.title,
              statusCode: 200,
              charsExtracted: p1.cleanMarkdown.length,
              linksDiscovered: 1,
              durationMs: 120,
            },
          },
          {
            result: p2,
            info: {
              step: 2,
              url: 'https://portal-auditia.med.br/campanhas',
              title: p2.title,
              statusCode: 200,
              charsExtracted: p2.cleanMarkdown.length,
              linksDiscovered: 0,
              durationMs: 95,
            },
          },
        ],
        'PUPPETEER',
        {
          authSuccess: true,
          loginDetected: true,
          authenticatedUrl: 'https://portal-auditia.med.br/dashboard',
        }
      );

      expect(consolidated.navigatedPages).toHaveLength(2);
      expect(consolidated.cleanMarkdown).toContain('[Página Auditada 1/2] Painel Clínico');
      expect(consolidated.cleanMarkdown).toContain('[Página Auditada 2/2] Campanhas Ativas');
      expect(consolidated.extractedEntities.crms.some((c) => c.includes('123456'))).toBe(true);
      expect(consolidated.extractedEntities.hasBeforeAfterMention).toBe(true);
      expect(consolidated.detectedTags).toEqual(expect.arrayContaining(['CFM', 'PUBLICIDADE']));

      vi.spyOn(ScraperService, 'scrape').mockImplementationOnce(async () => {
        // Simula o fluxo em tempo real do ScraperService disparando eventos ao observer
        const runObs = (ScraperService as any).emitTelemetryEvent?.bind(ScraperService);
        if (runObs) {
          await runObs({
            type: 'AUTH_SUCCESS',
            loginUrl: 'https://portal-auditia.med.br/login',
            authenticatedUrl: 'https://portal-auditia.med.br/dashboard',
            username: 'auditor-aurora',
            loginDetected: true,
            engine: 'PUPPETEER',
            timestamp: new Date().toISOString(),
          });
          for (const nav of consolidated.navigatedPages!) {
            await runObs({
              type: 'PAGE_NAVIGATION',
              step: nav.step,
              totalQueued: 2,
              url: nav.url,
              title: nav.title,
              statusCode: nav.statusCode,
              charsExtracted: nav.charsExtracted,
              linksDiscovered: nav.linksDiscovered,
              durationMs: nav.durationMs,
              authenticated: true,
              engine: 'PUPPETEER',
              timestamp: new Date().toISOString(),
            });
          }
          await runObs({
            type: 'CRAWL_SUMMARY',
            targetUrl: 'https://portal-auditia.med.br/login',
            authenticated: true,
            totalPagesVisited: 2,
            navigatedPages: consolidated.navigatedPages!,
            totalChars: consolidated.cleanMarkdown.length,
            engine: 'PUPPETEER',
            timestamp: new Date().toISOString(),
          });
        }
        return consolidated;
      });

      const systemLogSpy = vi.spyOn(prisma.systemLog, 'create').mockResolvedValue({ id: 'log-1' } as any);
      vi.spyOn(prisma.moduleScrapeData, 'create').mockResolvedValue({ id: 'mod-scrape-multi' } as any);

      const scrapeRes = await ClientScraperService.scrapeClientAsset({
        url: 'https://portal-auditia.med.br/login',
        moduleId: 'mod-auditia',
        correlationId: 'audit-report-999',
        auth: {
          hasAuth: true,
          username: 'auditor-aurora',
          password: 'SenhaRealForte!2026',
        },
      });

      expect(scrapeRes.authSuccess).toBe(true);
      expect(scrapeRes.navigatedPages).toHaveLength(2);
      expect(scrapeRes.telemetryLogged).toBe(true);

      const loggedMessages = systemLogSpy.mock.calls.map((c: any) => c[0]?.data?.message || '');
      expect(loggedMessages.some((m: string) => m.includes('[SCRAPER] [AUTH_SUCCESS]'))).toBe(true);
      expect(
        loggedMessages.filter((m: string) => m.includes('[SCRAPER] [NAVIGATION]')).length
      ).toBe(2);
      expect(
        loggedMessages.some((m: string) => m.includes('[SCRAPER] [NAVIGATION_COMPLETE]'))
      ).toBe(true);
    });

    it('sanitizeModule deve retornar authPassword=null se o valor salvo no banco for uma máscara corrompida e ClientScraperService deve bloquear auditoria da tela de login sem senha ou com login recusado', async () => {
      const corruptedEncrypted = encryptSecret('••••••••')!;
      const sanitizedCorrupted = AgentService.sanitizeModule({
        id: '6b0a182e55ade23441b9b554',
        name: 'AuditAI',
        code: 'auditai-mwzn1hyd',
        hasAuth: true,
        authUsername: 'auditor-aurora',
        authPassword: corruptedEncrypted,
      });
      expect(sanitizedCorrupted.authPassword).toBeNull();
      expect((sanitizedCorrupted as any).hasValidAuthPassword).toBe(false);

      const validEncrypted = encryptSecret('SenhaRealDoAuditor#99')!;
      const sanitizedValid = AgentService.sanitizeModule({
        id: '6b0a182e55ade23441b9b554',
        name: 'AuditAI',
        code: 'auditai-mwzn1hyd',
        hasAuth: true,
        authUsername: 'auditor-aurora',
        authPassword: validEncrypted,
      });
      expect(sanitizedValid.authPassword).toBe('••••••••');
      expect((sanitizedValid as any).hasValidAuthPassword).toBe(true);

      vi.spyOn(prisma.systemLog, 'create').mockResolvedValue({ id: 'log-err' } as any);

      // 1. Sem senha válida -> bloqueia imediatamente com [AUTH_CREDENTIALS_MISSING]
      await expect(
        ClientScraperService.scrapeClientAsset({
          url: 'https://portal-auditia.med.br/login',
          auth: {
            hasAuth: true,
            username: 'auditor-aurora',
            password: '••••••••',
          },
        })
      ).rejects.toThrow(/\[AUTH_CREDENTIALS_MISSING\]/);

      // 2. Login recusado (401 Acesso recusado) -> bloqueia com [AUTH_LOGIN_FAILED] sem auditar /login
      vi.spyOn(ScraperService, 'scrape').mockResolvedValueOnce({
        url: 'https://portal-auditia.med.br/login',
        mode: 'PUPPETEER',
        title: 'Acesso à Plataforma · AuditIA',
        rawHtmlLength: 2700,
        cleanMarkdown: '# Entrar no AuditIA',
        tokensEstimatedRaw: 600,
        tokensEstimatedClean: 50,
        tokensSavedPercentage: 90,
        detectedTags: ['CFM'],
        extractedEntities: {
          crms: [],
          rqes: [],
          states: [],
          hasBeforeAfterMention: false,
          hasPromotionalPricing: false,
          hasGuaranteedResultMention: false,
        },
        loginDetected: true,
        authSuccess: false,
        authErrorReason: 'Acesso recusado · AuditIA',
      } as any);

      await expect(
        ClientScraperService.scrapeClientAsset({
          url: 'https://portal-auditia.med.br/login',
          auth: {
            hasAuth: true,
            username: 'auditor-aurora',
            password: 'senha-incorreta',
          },
        })
      ).rejects.toThrow(/\[AUTH_LOGIN_FAILED\].*Acesso recusado/);
    });

    it('discoverPrioritizedInternalLinks deve priorizar links de linhas de tabelas (TABLE_LINK) sobre filtros e emitir CONFIRMATION_CLICK + TABLE_LINKS na telemetria', async () => {
      const htmlComTabela = `
        <html>
          <body>
            <header><a href="/?card=aguardando">Aguardando</a></header>
            <table>
              <thead>
                <tr><th><a href="/?ordem_sla=sla_asc">SITUAÇÃO SLA</a></th></tr>
              </thead>
              <tbody>
                <tr>
                  <td><a href="/caso/22">SIGO-B08-AURORA</a></td>
                  <td><a href="/caso/22">Revisar</a></td>
                </tr>
                <tr>
                  <td><a href="/caso/20">SIGO-B02-AURORA</a></td>
                </tr>
              </tbody>
            </table>
            <form action="/sair"><button type="submit">Sair</button></form>
          </body>
        </html>
      `;

      const prioritized = ScraperService.discoverPrioritizedInternalLinks(
        'https://portal-auditia.med.br/',
        htmlComTabela
      );

      expect(prioritized[0]).toMatchObject({
        url: 'https://portal-auditia.med.br/caso/22',
        origin: 'TABLE_LINK',
      });
      expect(prioritized[1]).toMatchObject({
        url: 'https://portal-auditia.med.br/caso/20',
        origin: 'TABLE_LINK',
      });
      // Link de ordenação no <thead> deve ser ignorado
      expect(prioritized.some((p) => p.url.includes('ordem_sla'))).toBe(false);

      vi.spyOn(ScraperService, 'scrape').mockImplementationOnce(async () => {
        const emit = (ScraperService as any).emitTelemetryEvent?.bind(ScraperService);
        const navPages = [
          {
            step: 1,
            url: 'https://portal-auditia.med.br/termo',
            title: 'Termo de Ciência · AuditIA',
            statusCode: 200,
            charsExtracted: 420,
            linksDiscovered: 0,
            origin: 'POST_LOGIN' as const,
            confirmationClicked: 'Aceitar e continuar',
            durationMs: 110,
          },
          {
            step: 2,
            url: 'https://portal-auditia.med.br/',
            title: 'Painel de auditoria médica · AuditIA',
            statusCode: 200,
            charsExtracted: 950,
            linksDiscovered: 2,
            tableLinksCount: 2,
            origin: 'CONFIRMATION_BUTTON' as const,
            linkLabel: 'Aceitar e continuar',
            durationMs: 140,
          },
          {
            step: 3,
            url: 'https://portal-auditia.med.br/caso/22',
            title: 'Caso 22 · AuditIA',
            statusCode: 200,
            charsExtracted: 1850,
            linksDiscovered: 1,
            origin: 'TABLE_LINK' as const,
            linkLabel: 'SIGO-B08-AURORA',
            durationMs: 130,
          },
        ];
        if (emit) {
          await emit({
            type: 'AUTH_SUCCESS',
            loginUrl: 'https://portal-auditia.med.br/login',
            authenticatedUrl: 'https://portal-auditia.med.br/termo',
            username: 'auditor-aurora',
            loginDetected: true,
            engine: 'PUPPETEER',
            timestamp: new Date().toISOString(),
          });
          await emit({
            type: 'CONFIRMATION_CLICK',
            fromUrl: 'https://portal-auditia.med.br/termo',
            toUrl: 'https://portal-auditia.med.br/',
            buttonText: 'Aceitar e continuar',
            checkboxesChecked: ['Li e aceito as condições de uso responsável.'],
            timestamp: new Date().toISOString(),
          });
          await emit({
            type: 'TABLE_LINKS_DISCOVERED',
            pageUrl: 'https://portal-auditia.med.br/',
            pageTitle: 'Painel de auditoria médica · AuditIA',
            tableLinks: [
              { url: 'https://portal-auditia.med.br/caso/22', label: 'SIGO-B08-AURORA' },
              { url: 'https://portal-auditia.med.br/caso/20', label: 'SIGO-B02-AURORA' },
            ],
            timestamp: new Date().toISOString(),
          });
          for (const np of navPages) {
            await emit({
              type: 'PAGE_NAVIGATION',
              step: np.step,
              totalQueued: 3,
              url: np.url,
              title: np.title,
              statusCode: 200,
              charsExtracted: np.charsExtracted,
              linksDiscovered: np.linksDiscovered,
              tableLinksCount: np.tableLinksCount,
              origin: np.origin,
              linkLabel: np.linkLabel,
              authenticated: true,
              engine: 'PUPPETEER',
              timestamp: new Date().toISOString(),
            });
          }
          await emit({
            type: 'CRAWL_SUMMARY',
            targetUrl: 'https://portal-auditia.med.br/login',
            authenticated: true,
            totalPagesVisited: 3,
            navigatedPages: navPages,
            confirmationsClicked: [
              {
                fromUrl: 'https://portal-auditia.med.br/termo',
                toUrl: 'https://portal-auditia.med.br/',
                buttonText: 'Aceitar e continuar',
                checkboxesChecked: ['Li e aceito as condições de uso responsável.'],
                timestamp: new Date().toISOString(),
              },
            ],
            totalChars: 3220,
            engine: 'PUPPETEER',
            timestamp: new Date().toISOString(),
          });
        }
        return {
          url: 'https://portal-auditia.med.br/login',
          mode: 'PUPPETEER',
          title: 'Painel de auditoria médica · AuditIA',
          rawHtmlLength: 6000,
          cleanMarkdown: '# Painel AuditIA\n## Caso 22\nPET-CT oncológico',
          tokensEstimatedRaw: 1500,
          tokensEstimatedClean: 800,
          tokensSavedPercentage: 46,
          detectedTags: ['CFM', 'ANS'],
          extractedEntities: {
            crms: [],
            rqes: [],
            states: [],
            hasBeforeAfterMention: false,
            hasPromotionalPricing: false,
            hasGuaranteedResultMention: false,
          },
          authSuccess: true,
          loginDetected: true,
          navigatedPages: navPages,
        } as any;
      });

      const systemLogSpy = vi.spyOn(prisma.systemLog, 'create').mockResolvedValue({ id: 'l1' } as any);

      const res = await ClientScraperService.scrapeClientAsset({
        url: 'https://portal-auditia.med.br/login',
        correlationId: 'rep-full-crawl',
        auth: {
          hasAuth: true,
          username: 'auditor-aurora',
          password: 'SenhaRealForte!2026',
        },
      });

      expect(res.navigatedPages).toHaveLength(3);
      const msgs = systemLogSpy.mock.calls.map((c: any) => c[0]?.data?.message || '');
      expect(msgs.some((m: string) => m.includes('[SCRAPER] [CONFIRMATION_CLICK]'))).toBe(true);
      expect(msgs.some((m: string) => m.includes('[SCRAPER] [TABLE_LINKS]'))).toBe(true);
      expect(msgs.some((m: string) => m.includes('[LINK DE TABELA]'))).toBe(true);
      expect(msgs.some((m: string) => m.includes('[SCRAPER] [NAVIGATION_COMPLETE]'))).toBe(true);
    });

    it('AuditExecutionService deve realizar tageamento individual por página e auditar cada página única com suas próprias normas RAG', async () => {
      const page1 = ScraperService.processHtml(
        'https://portal-auditia.med.br/termo',
        '<html><head><title>Termo de Ciência LGPD</title></head><body><h1>Termo de Privacidade</h1><p>Consentimento para tratamento de dados pessoais conforme LGPD.</p></body></html>',
        'PUPPETEER'
      );
      const page2 = ScraperService.processHtml(
        'https://portal-auditia.med.br/caso/22',
        '<html><head><title>Caso 22 — Botox Promocional</title></head><body><h1>Caso 22</h1><p>Aplicação de toxina botulínica Anvisa com 50% de desconto na black friday e antes e depois!</p></body></html>',
        'PUPPETEER'
      );

      const consolidated = ScraperService.consolidateMultiPageResults(
        'https://portal-auditia.med.br/login',
        [
          {
            result: page1,
            info: {
              step: 1,
              url: 'https://portal-auditia.med.br/termo',
              title: page1.title,
              statusCode: 200,
              charsExtracted: page1.cleanMarkdown.length,
              linksDiscovered: 1,
              origin: 'POST_LOGIN',
              durationMs: 100,
            },
          },
          {
            result: page2,
            info: {
              step: 2,
              url: 'https://portal-auditia.med.br/caso/22',
              title: page2.title,
              statusCode: 200,
              charsExtracted: page2.cleanMarkdown.length,
              linksDiscovered: 0,
              origin: 'TABLE_LINK',
              linkLabel: 'SIGO-B08',
              durationMs: 120,
            },
          },
        ],
        'PUPPETEER',
        { authSuccess: true, loginDetected: true, authenticatedUrl: 'https://portal-auditia.med.br/termo' }
      );

      expect(consolidated.scrapedPages).toHaveLength(2);
      expect(consolidated.scrapedPages![0].detectedTags).toContain('LGPD');
      expect(consolidated.scrapedPages![1].detectedTags).toEqual(
        expect.arrayContaining(['ANVISA', 'PUBLICIDADE'])
      );

      vi.spyOn(prisma.auditReport, 'update').mockResolvedValue({
        id: 'rep-multi-1',
        clientId: 'cli-1',
        targetUrl: 'https://portal-auditia.med.br/login',
      } as any);
      vi.spyOn(prisma.agentModule, 'findFirst').mockResolvedValue({
        id: 'mod-multi-1',
        name: 'AuditAI',
        code: 'auditai-1',
        clientId: 'cli-1',
        tags: ['cfm'],
        hasAuth: true,
        authUsername: 'auditor-aurora',
        authPassword: encryptSecret('SenhaForte#123'),
      } as any);
      vi.spyOn(prisma.agentModule, 'update').mockResolvedValue({} as any);
      vi.spyOn(prisma.client, 'findUnique').mockResolvedValue({
        id: 'cli-1',
        name: 'AuditAI',
        tradeName: 'AuditAI',
        users: [],
      } as any);
      vi.spyOn(prisma.client, 'findMany').mockResolvedValue([] as any);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) =>
        cb({
          auditReport: { update: vi.fn().mockResolvedValue({}) },
          violation: { deleteMany: vi.fn().mockResolvedValue({}), createMany: vi.fn().mockResolvedValue({}) },
        })
      );
      const sysLogSpy = vi.spyOn(prisma.systemLog, 'create').mockResolvedValue({ id: 'sl-1' } as any);

      vi.spyOn(FirecrawlService, 'scrape').mockResolvedValueOnce({
        status: 'EXTRACTION_PERSISTED',
        markdown: consolidated.cleanMarkdown,
        rawContent: consolidated.cleanMarkdown,
        contentHash: 'hash-consolidated-123',
        url: 'https://portal-auditia.med.br/login',
        clientId: 'cli-1',
        moduleId: 'mod-multi-1',
        source: 'FIRECRAWL_FALLBACK_ENGINE',
        createdAt: new Date(),
        extractedAt: new Date().toISOString(),
        tokensCount: 250,
        tags: consolidated.detectedTags,
        authSuccess: true,
        loginDetected: true,
        authenticatedUrl: 'https://portal-auditia.med.br/termo',
        navigatedPages: consolidated.navigatedPages,
        scrapedPages: consolidated.scrapedPages,
        telemetryLogged: true,
      });

      const resolveCtxSpy = vi
        .spyOn(ReconciliationEngine, 'resolveAgentContext')
        .mockImplementation(async (_modId, _query, extraTags) => ({
          id: 'mod-multi-1',
          name: 'AuditAI',
          systemPrompt: 'Prompt deontológico',
          tags: extraTags || ['cfm'],
          activeNorms: [
            {
              id: `norm-${(extraTags || []).join('-')}`,
              normCode: extraTags?.includes('lgpd') ? 'LEI-13709-LGPD' : 'CFM-RES-2336-2023',
              source: 'CFM',
              title: 'Norma Aplicável da Página',
              article: 'Art. 9º',
              severityDefault: 'GRAVE' as any,
              keywords: extraTags || ['cfm'],
              content: 'Vedação de desconto promocional e proteção de dados.',
              correctiveGuidance: 'Corrigir.',
              validity: {
                publishedAt: '2023-01-01',
                effectiveDate: '2023-01-01',
                revokedAt: null,
                isRevoked: false,
                officialGazette: 'DOU',
              },
            },
          ],
          resolvedDbNorms: [],
          retrievalStatus: 'READY',
          retrievalSource: 'MongoDB (norms/norms_chunk)',
          retrievalCandidatesCount: 1,
        }));

      const reconcileSpy = vi
        .spyOn(ReconciliationEngine, 'reconcileWithCacheMeta')
        .mockImplementation(async (pageScrape) => {
          const isCaso22 = pageScrape.url.includes('/caso/22');
          return {
            output: {
              verdict: isCaso22 ? 'NAO_CONFORME' : 'CONFORME',
              score: isCaso22 ? 65 : 100,
              summary: isCaso22 ? 'Infração promocional no Caso 22.' : 'Termo LGPD conforme.',
              violations: isCaso22
                ? [
                    {
                      normCode: 'CFM-RES-2336-2023',
                      normArticle: 'Art. 9º',
                      severity: 'GRAVE',
                      detectedText: '50% de desconto na black friday',
                      correctiveAdvice: 'Remover promoção.',
                    },
                  ]
                : [],
              promptTokens: 300,
              completionTokens: 80,
              totalTokens: 380,
              sourcesUsed: [isCaso22 ? 'CFM-RES-2336-2023 (Art. 9º)' : 'LEI-13709-LGPD (Art. 9º)'],
              aiModelUsed: 'gemini:gemini-2.0-flash',
              groundingScore: 100,
              hallucinationRisk: 'NONE',
              guardrailsApplied: true,
              hallucinationsInterceptedCount: 0,
            },
            cacheHit: false,
            tokensSavedByCache: 0,
          };
        });

      const execResult = await AuditExecutionService.execute({
        auditReportId: 'rep-multi-1',
        clientId: 'cli-1',
        targetUrl: 'https://portal-auditia.med.br/login',
        agentModuleId: 'mod-multi-1',
        auth: {
          hasAuth: true,
          username: 'auditor-aurora',
          password: 'SenhaForte#123',
        },
      });

      // 1. Garante que resolveAgentContext (RAG) rodou INDIVIDUALMENTE para cada página com as tags da própria página!
      expect(resolveCtxSpy).toHaveBeenCalledTimes(2);
      expect(resolveCtxSpy.mock.calls[0][2]).toEqual(expect.arrayContaining(['cfm', 'lgpd']));
      expect(resolveCtxSpy.mock.calls[1][2]).toEqual(
        expect.arrayContaining(['cfm', 'anvisa', 'publicidade'])
      );

      // 2. Garante que reconcileWithCacheMeta (IA + Guardrails) auditou TODAS as páginas individualmente!
      expect(reconcileSpy).toHaveBeenCalledTimes(2);
      expect(reconcileSpy.mock.calls[0][0].url).toBe('https://portal-auditia.med.br/termo');
      expect(reconcileSpy.mock.calls[1][0].url).toBe('https://portal-auditia.med.br/caso/22');

      // 3. Veredito consolidado reflete a violação encontrada na Página #2 (Caso 22)
      expect(execResult.verdict).toBe('NAO_CONFORME');
      expect(execResult.violationsCount).toBe(1);

      // 4. Verifica nos logs da Telemetria o pageTagBreakdown e o perPageAudits
      const logPayloads = sysLogSpy.mock.calls.map((c: any) => c[0]?.data);
      const taggingLog = logPayloads.find((l: any) =>
        String(l?.message || '').includes('[AUTO_TAGGING]')
      );
      expect(taggingLog).toBeDefined();
      const taggingDetails = JSON.parse(taggingLog.details);
      expect(taggingDetails.pageTagBreakdown).toHaveLength(2);
      expect(taggingDetails.pageTagBreakdown[0].detectedTags).toContain('LGPD');
      expect(taggingDetails.pageTagBreakdown[1].detectedTags).toContain('ANVISA');

      const multiAuditLog = logPayloads.find((l: any) =>
        String(l?.message || '').includes('[MULTI_PAGE_AUDIT]')
      );
      expect(multiAuditLog).toBeDefined();
      const multiAuditDetails = JSON.parse(multiAuditLog.details);
      expect(multiAuditDetails.perPageAudits).toHaveLength(2);
      expect(multiAuditDetails.perPageAudits[0].verdict).toBe('CONFORME');
      expect(multiAuditDetails.perPageAudits[1].verdict).toBe('NAO_CONFORME');
    });
  });

  describe('T38: Otimização de Busca dos Chunks RAG com Tags Dinâmicas', () => {
    it('ReconciliationEngine.resolveAgentContext deve incorporar as extraTags detectadas na busca dos chunks', async () => {
      vi.spyOn(prisma.agentModule, 'findFirst').mockResolvedValueOnce({
        id: 'mod-dynamic-1',
        name: 'Auditor Geral',
        code: 'MOD-GEN',
        tags: ['cfm'],
        targetNorms: [],
        enabled: true,
      } as any);

      const retrieveSpy = vi.spyOn(NormsResolver, 'retrieveRelevantByTags').mockResolvedValueOnce({
        norms: [
          {
            id: 'chunk-pub-1',
            normCode: 'CFM-RES-2336-2023',
            source: 'CFM',
            title: 'Resolução CFM 2.336/23 — Publicidade Médica',
            article: 'Artigo 1º',
            content: 'Regras sobre anúncios de preços e antes e depois.',
            tags: ['CFM', 'PUBLICIDADE'],
            relevanceScore: 0.95,
          },
        ],
        status: 'READY',
        candidatesCount: 1,
        source: 'MongoDB (norms/norms_chunk)',
      });

      const context = await ReconciliationEngine.resolveAgentContext(
        'mod-dynamic-1',
        'Oferecemos desconto e fotos de antes e depois.',
        ['publicidade', 'telemedicina']
      );

      // Verifica se as tags dinâmicas foram fundidas no escopo da busca
      expect(retrieveSpy).toHaveBeenCalledWith(
        expect.arrayContaining(['cfm', 'publicidade', 'telemedicina']),
        'Oferecemos desconto e fotos de antes e depois.'
      );
      expect(context.tags).toContain('publicidade');
      expect(context.tags).toContain('telemedicina');
      expect(context.resolvedDbNorms?.length).toBe(1);
    });

    it('NormsResolver.rankCandidates deve atribuir bônus de relevância a chunks cujas tags coincidem com a página', async () => {
      // Mock de candidatos para rankeamento semântico
      const candidates = [
        {
          norm: {
            id: 'c1',
            normCode: 'CFM-GERAL',
            source: 'CFM',
            title: 'Norma Geral',
            content: 'Texto geral sobre atendimento médico ambulatorial.',
            tags: ['CFM'],
          },
          embedding: new Array(768).fill(0.1),
        },
        {
          norm: {
            id: 'c2',
            normCode: 'CFM-PUB',
            source: 'CFM',
            title: 'Publicidade Médica',
            content: 'Texto sobre vedação de antes e depois e descontos promocionais.',
            tags: ['CFM', 'PUBLICIDADE'],
          },
          embedding: new Array(768).fill(0.1),
        },
      ];

      // Consulta semântica com tag PUBLICIDADE presente nas tags da página auditada
      vi.spyOn(SemanticEmbeddingService, 'embedQuery').mockResolvedValueOnce(new Array(768).fill(0.1));

      vi.spyOn(prisma.norm, 'findMany').mockResolvedValueOnce([
        { id: 'n1', normId: 'CFM-GERAL', orgao: 'CFM', status: 'VIGENTE', ementaHigienizada: '', tags: ['CFM'] },
        { id: 'n2', normId: 'CFM-PUB', orgao: 'CFM', status: 'VIGENTE', ementaHigienizada: '', tags: ['CFM', 'PUBLICIDADE'] },
      ] as any);

      vi.spyOn(prisma.normChunk, 'findMany').mockResolvedValueOnce([
        { id: 'c1', normId: 'n1', normCode: 'CFM-GERAL', chunkIndex: 1, conteudoChunk: 'Texto geral sobre consultas.', contextoSemantico: JSON.stringify({ embedding_model: SemanticEmbeddingService.embeddingModelId }), embedding: new Array(768).fill(0.1), tags: ['CFM'] },
        { id: 'c2', normId: 'n2', normCode: 'CFM-PUB', chunkIndex: 1, conteudoChunk: 'Texto sobre anúncios e publicidade.', contextoSemantico: JSON.stringify({ embedding_model: SemanticEmbeddingService.embeddingModelId }), embedding: new Array(768).fill(0.1), tags: ['CFM', 'PUBLICIDADE'] },
      ] as any);

      const result = await NormsResolver.retrieveRelevantByTags(['cfm', 'publicidade'], 'anúncio de desconto e antes e depois');
      
      expect(result.status).toBe('READY');
      expect(result.norms.length).toBeGreaterThanOrEqual(1);
      const pubNorm = result.norms.find((n) => n.normCode === 'CFM-PUB');
      expect(pubNorm).toBeDefined();
      expect(pubNorm?.relevanceScore).toBeGreaterThan(0);
    });

    it('discoverPrioritizedInternalLinks deve ignorar streams binários (/documento/37, /documento/37/visualizar, labels PDF) preservando rotas HTML (/caso/22, /regulatoria/guia/10, /documentos)', () => {
      const base = 'http://portal-clinico.med.br:5000/caso/22';
      const links = ScraperService.discoverPrioritizedInternalLinks(base, [
        { href: '/regulatoria/guia/10', text: 'Conferir evidências e critérios' },
        { href: '/documento/37', text: 'Laudo anexado' },
        { href: '/documento/37/visualizar', text: 'Visualizar documento' },
        { href: '/anexo/12', text: 'Pedido médico' },
        { href: '/relatorio/99', text: 'Baixar PDF' },
        { href: '/documentos', text: 'Central de Documentos' },
        { href: '/caso/20', text: 'SIGO-B02-AURORA', inTableRow: true },
      ]);

      const urls = links.map((l) => l.url);
      expect(urls).toContain('http://portal-clinico.med.br:5000/caso/20');
      expect(urls).toContain('http://portal-clinico.med.br:5000/regulatoria/guia/10');
      expect(urls).toContain('http://portal-clinico.med.br:5000/documentos');

      expect(urls).not.toContain('http://portal-clinico.med.br:5000/documento/37');
      expect(urls).not.toContain('http://portal-clinico.med.br:5000/documento/37/visualizar');
      expect(urls).not.toContain('http://portal-clinico.med.br:5000/anexo/12');
      expect(urls).not.toContain('http://portal-clinico.med.br:5000/relatorio/99');
    });
  });
});
