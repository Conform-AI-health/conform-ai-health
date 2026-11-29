import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ScraperService } from '../services/scraperService.js';
import { ClientScraperService } from '../services/clientScraperService.js';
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
      });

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
  });
});
