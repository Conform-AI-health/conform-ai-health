import crypto from 'crypto';
import axios from 'axios';
import { prisma } from '../config/prisma.js';
import { env } from '../config/env.js';
import {
  ScraperService,
  NavigatedPageInfo,
  ScrapedPageUnit,
  ConfirmationActionInfo,
  ScrapeTelemetryEvent,
} from './scraperService.js';
import { SystemLogRepository } from '../repositories/systemLogRepository.js';
import { publishTelemetryEvent } from '../shared/telemetryEvents.js';
import { CircuitBreaker } from '../shared/circuitBreaker.js';
import { Bulkhead } from '../shared/bulkhead.js';
import { validateSafeUrlAsync } from '../shared/security.js';
import { TextEncodingSanitizer } from '../shared/textEncodingSanitizer.js';
import { decryptSecret, isMaskedSecret } from '../shared/encryption.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('client-scraper');


export interface ClientScrapeOptions {
  url: string;
  clientId?: string;
  moduleId?: string;
  correlationId?: string;
  tags?: string[];
  title?: string;
  auth?: {
    hasAuth?: boolean;
    username?: string;
    password?: string;
  };
}

export interface ClientScrapeResult {
  status: 'EXTRACTION_SUCCESS' | 'EXTRACTION_PERSISTED' | 'FAILED' | 'EXTRACTION_INCOMPLETE' | 'SUCCESS';
  markdown: string;
  rawContent: string;
  contentHash: string;
  url: string;
  clientId?: string;
  moduleId?: string;
  source: 'FIRECRAWL_API' | 'FIRECRAWL_FALLBACK_ENGINE';
  createdAt: Date;
  extractedAt: string;
  savedRecordId?: string;
  clientScrapedDataId?: string;
  tokensCount: number;
  tags: string[];
  error?: string;
  authSuccess?: boolean;
  loginDetected?: boolean;
  authenticatedUrl?: string;
  navigatedPages?: NavigatedPageInfo[];
  scrapedPages?: ScrapedPageUnit[];
  confirmationsClicked?: ConfirmationActionInfo[];
  telemetryLogged?: boolean;
}

/**
 * ClientScraperService
 * 
 * Serviço especializado e isolado para raspagem de ativos, websites e sistemas de clientes
 * para subsidiar auditorias de conformidade deontológica e proteção de dados em saúde.
 * 
 * Garantias arquiteturais:
 * - Validação Anti-SSRF mandatória (RFC 1918, Loopback, Cloud Metadata).
 * - Circuit Breaker e Bulkhead independentes para proteção contra DoS.
 * - Isolamento estrito de dados: NUNCA interage ou polui o repositório de normas públicas ('norms').
 * - Higienização com TextEncodingSanitizer antes da persistência.
 */
export class ClientScraperService {
  // Padrão de Resiliência: Circuit Breaker dedicado para portais de clientes
  public static clientCircuitBreaker = new CircuitBreaker({
    name: 'ClientScraping',
    failureThreshold: 3,
    resetTimeoutMs: 20000,
    successThreshold: 2,
  });

  // Padrão de Resiliência: Bulkhead dedicado para concorrência de clientes
  public static clientBulkhead = new Bulkhead({
    name: 'ClientScrapingPool',
    maxConcurrent: 8,
    maxQueue: 30,
    timeoutMs: 30000,
  });

  /**
   * Executa a extração exclusiva de URL de cliente com validação anti-SSRF,
   * conversão para Markdown limpo e integridade SHA-256.
   */
  public static async scrapeClientAsset(options: ClientScrapeOptions): Promise<ClientScrapeResult> {
    const { url, clientId, moduleId, correlationId, tags = [], title, auth } = options;
    const effectiveCorrelationId = correlationId || moduleId || clientId || 'scraper-client';

    // 1. Proteção anti-SSRF mandatória antes de qualquer tráfego externo
    const ssrfCheck = await validateSafeUrlAsync(url);
    if (!ssrfCheck.safe) {
      const errorMsg = `[SSRF Bloqueado] Destino de extração de cliente rejeitado por segurança: ${ssrfCheck.reason}`;
      log.error(`🛡️ [ClientScraperService] ${errorMsg}`);
      throw new Error(errorMsg);
    }

    // Carrega e normaliza credenciais de autenticação (garantindo hasAuth: true e filtrando máscaras '••••••••')
    let authConfig = auth
      ? {
          hasAuth: Boolean(auth.hasAuth || auth.username || auth.password),
          username: auth.username || undefined,
          password: auth.password && !isMaskedSecret(auth.password) ? auth.password : undefined,
        }
      : undefined;

    if ((!authConfig || (authConfig.hasAuth && !authConfig.password)) && moduleId && process.env.NODE_ENV !== 'test') {
      try {
        const mod = await prisma.agentModule.findFirst({
          where: { OR: [{ id: moduleId }, { code: moduleId }] },
          select: { hasAuth: true, authUsername: true, authPassword: true },
        }).catch(() => null);
        if (mod && mod.hasAuth) {
          const decryptedPwd = mod.authPassword ? decryptSecret(mod.authPassword) || undefined : undefined;
          authConfig = {
            hasAuth: true,
            username: authConfig?.username || mod.authUsername || undefined,
            password:
              authConfig?.password ||
              (decryptedPwd && !isMaskedSecret(decryptedPwd) ? decryptedPwd : undefined),
          };
        }
      } catch (err: any) {
        log.warn(`⚠️ [ClientScraperService] Falha ao recuperar credenciais do módulo ${moduleId}: ${err.message}`);
      }
    }

    const firecrawlApiKey = process.env.FIRECRAWL_API_KEY || (env as any).FIRECRAWL_API_KEY;
    let markdown = '';
    let source: 'FIRECRAWL_API' | 'FIRECRAWL_FALLBACK_ENGINE' = 'FIRECRAWL_FALLBACK_ENGINE';
    let lastError: string | null = null;
    let authSuccess = false;
    let loginDetected = false;
    let authenticatedUrl: string | undefined;
    let navigatedPages: NavigatedPageInfo[] = [];
    let scrapedPages: ScrapedPageUnit[] = [];
    let confirmationsClicked: ConfirmationActionInfo[] = [];
    let authTelemetryEmitted = false;
    let navigationTelemetryEmitted = false;
    const hasInteractiveAuth = Boolean(authConfig?.hasAuth);
    const shouldEmitAuditTelemetry = Boolean(correlationId || moduleId || clientId || hasInteractiveAuth);

    // Bloqueio imediato quando o módulo exige autenticação, mas a senha válida não está disponível (evita auditar a tela de login!)
    if (hasInteractiveAuth && (!authConfig?.username || !authConfig?.password)) {
      const missingMsg = `[AUTH_CREDENTIALS_MISSING] Autenticação obrigatória ativa para ${url}, porém a senha válida do usuário "${authConfig?.username || 'não informado'}" não está cadastrada no banco. Acesse o Cockpit de Agentes, digite a senha real de acesso e salve/execute novamente (auditoria da tela de login bloqueada).`;
      await SystemLogRepository.create({
        level: 'ERROR',
        module: 'SCRAPER',
        correlationId: effectiveCorrelationId,
        message: `🔒 [SCRAPER] ${missingMsg}`,
        details: JSON.stringify({
          event: 'AUTH_CREDENTIALS_MISSING',
          url,
          username: authConfig?.username || null,
          moduleId,
          clientId,
          timestamp: new Date().toISOString(),
        }),
      });
      throw new Error(missingMsg);
    }

    const handleLiveTelemetryEvent = async (event: ScrapeTelemetryEvent): Promise<void> => {
      if (!shouldEmitAuditTelemetry) return;

      if (event.type === 'AUTH_SUCCESS') {
        authTelemetryEmitted = true;
        authenticatedUrl = event.authenticatedUrl;
        await SystemLogRepository.create({
          level: 'INFO',
          module: 'SCRAPER',
          correlationId: effectiveCorrelationId,
          message: `🔐 [SCRAPER] [AUTH_SUCCESS] Login na página efetuado com sucesso em ${event.loginUrl} -> ${event.authenticatedUrl} (Usuário: ${event.username || authConfig?.username || 'autenticado'}) | Iniciando varredura das páginas internas`,
          details: JSON.stringify({
            event: 'AUTH_SUCCESS',
            url: event.loginUrl,
            authenticatedUrl: event.authenticatedUrl,
            username: event.username || authConfig?.username,
            moduleId,
            clientId,
            loginDetected: event.loginDetected,
            engine: event.engine,
            timestamp: event.timestamp,
          }),
        });
        publishTelemetryEvent('CRAWL_PROGRESS');
      } else if (event.type === 'AUTH_FAILED') {
        authTelemetryEmitted = true;
        await SystemLogRepository.create({
          level: 'WARN',
          module: 'SCRAPER',
          correlationId: effectiveCorrelationId,
          message: `⚠️ [SCRAPER] [AUTH_FAILED] Falha ao autenticar em ${event.loginUrl} para o usuário "${event.username || authConfig?.username || 'informado'}": ${event.reason}`,
          details: JSON.stringify({
            event: 'AUTH_FAILED',
            url: event.loginUrl,
            username: event.username || authConfig?.username,
            reason: event.reason,
            engine: event.engine,
            moduleId,
            clientId,
            timestamp: event.timestamp,
          }),
        });
      } else if (event.type === 'CONFIRMATION_CLICK') {
        await SystemLogRepository.create({
          level: 'INFO',
          module: 'SCRAPER',
          correlationId: effectiveCorrelationId,
          message: `✅ [SCRAPER] [CONFIRMATION_CLICK] Botão de confirmação acionado: "${event.buttonText}"${event.checkboxesChecked.length > 0 ? ` (Aceite marcado: ${event.checkboxesChecked.join(', ')})` : ''} | ${event.fromUrl} -> ${event.toUrl}`,
          details: JSON.stringify({
            event: 'CONFIRMATION_CLICK',
            buttonText: event.buttonText,
            checkboxesChecked: event.checkboxesChecked,
            fromUrl: event.fromUrl,
            toUrl: event.toUrl,
            moduleId,
            clientId,
            timestamp: event.timestamp,
          }),
        });
        publishTelemetryEvent('CRAWL_PROGRESS');
      } else if (event.type === 'TABLE_LINKS_DISCOVERED') {
        await SystemLogRepository.create({
          level: 'INFO',
          module: 'SCRAPER',
          correlationId: effectiveCorrelationId,
          message: `📋 [SCRAPER] [TABLE_LINKS] Tabela encontrada em "${event.pageTitle}" (${event.pageUrl}): ${event.tableLinks.length} link(s) de registros enfileirados para scrap (${event.tableLinks.slice(0, 5).map((l) => `${l.label} -> ${l.url}`).join(' | ')})`,
          details: JSON.stringify({
            event: 'TABLE_LINKS_DISCOVERED',
            pageUrl: event.pageUrl,
            pageTitle: event.pageTitle,
            tableLinksCount: event.tableLinks.length,
            tableLinks: event.tableLinks,
            moduleId,
            clientId,
            timestamp: event.timestamp,
          }),
        });
        publishTelemetryEvent('CRAWL_PROGRESS');
      } else if (event.type === 'PAGE_NAVIGATION') {
        navigationTelemetryEmitted = true;
        const originTag =
          event.origin === 'TABLE_LINK'
            ? ' [LINK DE TABELA]'
            : event.origin === 'CONFIRMATION_BUTTON'
            ? ' [PÓS-CONFIRMAÇÃO]'
            : event.origin === 'POST_LOGIN'
            ? ' [PÓS-LOGIN]'
            : event.authenticated
            ? ' [AUTENTICADO]'
            : '';
        await SystemLogRepository.create({
          level: 'INFO',
          module: 'SCRAPER',
          correlationId: effectiveCorrelationId,
          message: `🧭 [SCRAPER] [NAVIGATION] Tela [${event.step}/${event.totalQueued}]${originTag} raspada: ${event.url} — "${event.title}" (${event.charsExtracted} chars${event.detectedTags && event.detectedTags.length > 0 ? ` | 🏷️ Tags: [${event.detectedTags.join(', ')}]` : ''}${event.tableLinksCount ? ` | 📋 ${event.tableLinksCount} links de tabela` : event.linksDiscovered > 0 ? ` | +${event.linksDiscovered} rotas` : ''} | ${event.durationMs}ms)`,
          details: JSON.stringify({
            event: 'PAGE_NAVIGATION',
            step: event.step,
            totalQueued: event.totalQueued,
            url: event.url,
            title: event.title,
            origin: event.origin,
            linkLabel: event.linkLabel,
            detectedTags: event.detectedTags || [],
            statusCode: event.statusCode,
            charsExtracted: event.charsExtracted,
            linksDiscovered: event.linksDiscovered,
            tableLinksCount: event.tableLinksCount || 0,
            durationMs: event.durationMs,
            authenticated: event.authenticated,
            engine: event.engine,
            moduleId,
            clientId,
            timestamp: event.timestamp,
          }),
        });
        publishTelemetryEvent('CRAWL_PROGRESS');
      } else if (event.type === 'NAVIGATION_WARN') {
        await SystemLogRepository.create({
          level: 'WARN',
          module: 'SCRAPER',
          correlationId: effectiveCorrelationId,
          message: `⚠️ [SCRAPER] [NAVIGATION_WARN] Rota ignorada durante varredura (${event.url}): ${event.reason}`,
          details: JSON.stringify({
            event: 'NAVIGATION_WARN',
            url: event.url,
            reason: event.reason,
            moduleId,
            clientId,
            timestamp: event.timestamp,
          }),
        });
      } else if (event.type === 'CRAWL_SUMMARY') {
        navigationTelemetryEmitted = true;
        const screensList = event.navigatedPages
          .map((p) => `#${p.step} ${p.title} (${p.url})`)
          .join(' | ');
        await SystemLogRepository.create({
          level: 'INFO',
          module: 'SCRAPER',
          correlationId: effectiveCorrelationId,
          message: `🗺️ [SCRAPER] [NAVIGATION_COMPLETE] Scrap finalizado em ${event.totalPagesVisited} tela(s) (${event.totalChars} chars): ${screensList}`,
          details: JSON.stringify({
            event: 'CRAWL_SUMMARY',
            targetUrl: event.targetUrl,
            authenticated: event.authenticated,
            totalPagesVisited: event.totalPagesVisited,
            navigatedPages: event.navigatedPages,
            confirmationsClicked: event.confirmationsClicked || [],
            totalChars: event.totalChars,
            engine: event.engine,
            moduleId,
            clientId,
            timestamp: event.timestamp,
          }),
        });
        publishTelemetryEvent('CRAWL_FINISHED');
      }
    };

    // 2. Scraping via Firecrawl API apenas para páginas públicas (Firecrawl API não submete formulários web/CSRF de login)
    if (
      !hasInteractiveAuth &&
      firecrawlApiKey &&
      firecrawlApiKey !== 'mock-key' &&
      !firecrawlApiKey.startsWith('mock')
    ) {
      const fcStart = Date.now();
      try {
        log.info(`🔥 [ClientScraperService] Raspando ativo do cliente via Firecrawl API: ${url} (Autenticado: ${!!authConfig?.hasAuth})`);
        
        const firecrawlPayload: any = {
          url,
          formats: ['markdown'],
        };

        if (authConfig?.hasAuth && (authConfig.username || authConfig.password)) {
          const basicAuth = Buffer.from(`${authConfig.username || ''}:${authConfig.password || ''}`).toString('base64');
          firecrawlPayload.headers = {
            Authorization: `Basic ${basicAuth}`,
          };
        }

        const response = await this.clientBulkhead.execute(() =>
          this.clientCircuitBreaker.execute(() =>
            axios.post(
              'https://api.firecrawl.dev/v1/scrape',
              firecrawlPayload,
              {
                headers: {
                  Authorization: `Bearer ${firecrawlApiKey}`,
                  'Content-Type': 'application/json',
                },
                timeout: 30000,
              }
            )
          )
        );

        if (response.data?.success && (response.data?.data?.markdown || response.data?.markdown)) {
          markdown = (response.data?.data?.markdown || response.data?.markdown).trim();
          source = 'FIRECRAWL_API';
          if (authConfig?.hasAuth) {
            authSuccess = true;
          }
          navigatedPages = [
            {
              step: 1,
              url,
              title: title || 'Página Auditada (Firecrawl)',
              statusCode: response.status || 200,
              charsExtracted: markdown.length,
              linksDiscovered: 0,
              durationMs: Date.now() - fcStart,
            },
          ];
          log.info(`✅ [ClientScraperService] Conteúdo do cliente extraído com sucesso (${markdown.length} chars)`);
        }
      } catch (err: any) {
        lastError = `Firecrawl API: ${err.message}`;
        log.warn(`⚠️ [ClientScraperService] Falha na Firecrawl API (${err.message}). Ativando fallback de motor nativo.`);
      }
    }

    // 3. Fallback resiliente para motor nativo (Cheerio / Puppeteer com autenticação e varredura multipágina pós-login)
    if (!markdown || markdown.trim().length === 0) {
      log.info(`ℹ️ [ClientScraperService] Processando extração limpa via motor nativo para cliente: ${url}`);
      const fallbackStart = Date.now();
      try {
        // Se possui autenticação configurada, preferir PUPPETEER para cobrir tanto login HTTP Basic quanto formulários web + navegação interna
        const preferredMode = (authConfig?.hasAuth && (authConfig.username || authConfig.password)) ? 'PUPPETEER' : 'CHEERIO';
        const scrapeResult = await ScraperService.runWithTelemetryObserver(
          handleLiveTelemetryEvent,
          () =>
            ScraperService.scrape(
              url,
              preferredMode,
              undefined,
              authConfig?.hasAuth ? { username: authConfig.username, password: authConfig.password } : undefined
            )
        );
        if (scrapeResult && scrapeResult.cleanMarkdown && scrapeResult.cleanMarkdown.trim().length > 0) {
          if (hasInteractiveAuth && scrapeResult.loginDetected && !scrapeResult.authSuccess) {
            const rejectedMsg = `[AUTH_LOGIN_FAILED] Autenticação recusada em ${url} para o usuário "${authConfig?.username}": ${scrapeResult.authErrorReason || 'credenciais inválidas ou sessão não estabelecida'}. Verifique usuário e senha no Cockpit (auditoria da tela de login bloqueada).`;
            throw new Error(rejectedMsg);
          }
          markdown = scrapeResult.cleanMarkdown.trim();
          authSuccess = !!scrapeResult.authSuccess;
          loginDetected = !!scrapeResult.loginDetected;
          authenticatedUrl = scrapeResult.authenticatedUrl;
          confirmationsClicked = scrapeResult.confirmationsClicked || [];
          scrapedPages = scrapeResult.scrapedPages || [];
          navigatedPages =
            scrapeResult.navigatedPages && scrapeResult.navigatedPages.length > 0
              ? scrapeResult.navigatedPages
              : [
                  {
                    step: 1,
                    url: scrapeResult.authenticatedUrl || scrapeResult.url || url,
                    title: scrapeResult.title || title || 'Página Auditada',
                    statusCode: 200,
                    charsExtracted: markdown.length,
                    linksDiscovered: 0,
                    durationMs: Date.now() - fallbackStart,
                  },
                ];
        } else {
          lastError = lastError ? `${lastError} | ${preferredMode}: Conteúdo vazio` : `${preferredMode}: Conteúdo vazio`;
        }
      } catch (fallbackErr: any) {
        if (
          typeof fallbackErr?.message === 'string' &&
          (fallbackErr.message.includes('[AUTH_LOGIN_FAILED]') ||
            fallbackErr.message.includes('[AUTH_CREDENTIALS_MISSING]'))
        ) {
          throw fallbackErr;
        }
        lastError = lastError ? `${lastError} | Fallback: ${fallbackErr.message}` : `Fallback: ${fallbackErr.message}`;
        // Se Puppeteer falhar e tiver auth, tentar Cheerio como último recurso com Basic Auth
        if (authConfig?.hasAuth) {
          try {
            log.info(`ℹ️ [ClientScraperService] Tentando fallback secundário Cheerio com Basic Auth...`);
            const cheerioResult = await ScraperService.runWithTelemetryObserver(
              handleLiveTelemetryEvent,
              () =>
                ScraperService.scrape(
                  url,
                  'CHEERIO',
                  undefined,
                  { username: authConfig.username, password: authConfig.password }
                )
            );
            if (cheerioResult && cheerioResult.cleanMarkdown && cheerioResult.cleanMarkdown.trim().length > 0) {
              markdown = cheerioResult.cleanMarkdown.trim();
              authSuccess = !!cheerioResult.authSuccess;
              authenticatedUrl = cheerioResult.authenticatedUrl;
              navigatedPages = cheerioResult.navigatedPages || [];
            }
          } catch (cErr: any) {
            lastError = `${lastError} | CheerioSecundario: ${cErr.message}`;
          }
        }
      }
    }

    // 4. Bloqueio de Conteúdo Fictício: se a extração falhar, nunca inventar dados
    if (!markdown || markdown.trim().length === 0) {
      const errorMsg = `[EXTRACTION_FAILED] Falha irrecuperável na extração de conteúdo do cliente (${url}). Motivo: ${lastError || 'Nenhum conteúdo fático obtido'}. É expressamente proibido gerar laudo sobre conteúdo sintético.`;
      log.error(`❌ [ClientScraperService] ${errorMsg}`);
      throw new Error(errorMsg);
    }

    // 5. Higienização universal contra mojibake
    const cleanMarkdown = TextEncodingSanitizer.sanitizeAndRepairText(markdown);
    const contentHash = crypto.createHash('sha256').update(cleanMarkdown, 'utf8').digest('hex');
    const now = new Date();
    const extractedAt = now.toISOString();
    const tokensCount = Math.ceil(cleanMarkdown.length / 4);

    let savedRecordId: string | undefined;
    let clientScrapedDataId: string | undefined;
    let extractionStatus: 'EXTRACTION_SUCCESS' | 'EXTRACTION_PERSISTED' = 'EXTRACTION_SUCCESS';

    // 6. Persistência Isolada em ModuleScrapeData (se vinculado a módulo)
    if (moduleId) {
      try {
        const savedData = await prisma.moduleScrapeData.create({
          data: {
            moduleId,
            url,
            contentHash,
            rawContent: cleanMarkdown,
            createdAt: now,
          },
        });
        savedRecordId = savedData.id;
        extractionStatus = 'EXTRACTION_PERSISTED';
        log.info(`💾 [ClientScraperService] Dados gravados em 'module_scrape_data' [ID: ${savedData.id}]`);
      } catch (dbErr: any) {
        const errorMsg = `[PERSISTENCE_FAILED] Falha ao persistir dados brutos do cliente no módulo (${moduleId}): ${dbErr.message}`;
        log.error(`❌ [ClientScraperService] ${errorMsg}`);
        throw new Error(errorMsg);
      }
    }

    // 7. Persistência Isolada em ClientScrapedData (se vinculado a cliente)
    const detectedContentTags = ScraperService.detectRegulatoryTags(cleanMarkdown, '');
    const combinedTags = Array.from(new Set(['CLIENT_SCRAPE', 'AUDIT_ASSET', ...tags, ...detectedContentTags]));

    if (clientId) {
      try {
        const clientRecord = await prisma.clientScrapedData.create({
          data: {
            clientId,
            moduleId: moduleId || null,
            url,
            contentHash,
            rawContent: cleanMarkdown,
            title: title || `Extração de Ativo do Cliente (${new Date().toLocaleDateString('pt-BR')})`,
            cleanMarkdown,
            rawLength: cleanMarkdown.length,
            tokensCount,
            extractionMode: 'FIRECRAWL' as any,
            detectedTags: combinedTags,
            status: 'COMPLETED',
            createdAt: now,
          },
        });
        clientScrapedDataId = clientRecord.id;
        log.info(`💾 [ClientScraperService] Dados gravados em 'client_scraped_data' [ID: ${clientRecord.id}]`);
      } catch (clientErr: any) {
        log.warn(`⚠️ [ClientScraperService] Erro ao gravar em 'client_scraped_data': ${clientErr.message}`);
      }
    }

    // 8. Telemetria Forense (fallback quando o motor foi mockado ou via Firecrawl API sem eventos granulares em tempo real)
    if (shouldEmitAuditTelemetry) {
      if (authConfig?.hasAuth && authSuccess && !authTelemetryEmitted) {
        authTelemetryEmitted = true;
        await SystemLogRepository.create({
          level: 'INFO',
          module: 'SCRAPER',
          correlationId: effectiveCorrelationId,
          message: `🔐 [SCRAPER] [AUTH_SUCCESS] Login na página efetuado com sucesso para: ${authenticatedUrl || url} (Usuário: ${authConfig.username || 'autenticado'})`,
          details: JSON.stringify({
            event: 'AUTH_SUCCESS',
            url,
            authenticatedUrl: authenticatedUrl || url,
            username: authConfig.username,
            moduleId,
            clientId,
            loginDetected,
            engine: source,
            charsExtracted: cleanMarkdown.length,
            tokensCount,
            timestamp: extractedAt,
          }),
        });
      }

      if (!navigationTelemetryEmitted && navigatedPages.length > 0) {
        for (const navPage of navigatedPages) {
          await SystemLogRepository.create({
            level: 'INFO',
            module: 'SCRAPER',
            correlationId: effectiveCorrelationId,
            message: `🧭 [SCRAPER] [NAVIGATION] Navegando página [${navPage.step}/${navigatedPages.length}]${authSuccess ? ' [AUTENTICADO]' : ''}: ${navPage.url} — "${navPage.title}" (${navPage.charsExtracted} chars | ${navPage.durationMs}ms)`,
            details: JSON.stringify({
              event: 'PAGE_NAVIGATION',
              step: navPage.step,
              totalQueued: navigatedPages.length,
              url: navPage.url,
              title: navPage.title,
              statusCode: navPage.statusCode,
              charsExtracted: navPage.charsExtracted,
              linksDiscovered: navPage.linksDiscovered,
              durationMs: navPage.durationMs,
              authenticated: authSuccess,
              engine: source,
              moduleId,
              clientId,
              timestamp: extractedAt,
            }),
          });
        }

        if (authSuccess || navigatedPages.length > 1) {
          await SystemLogRepository.create({
            level: 'INFO',
            module: 'SCRAPER',
            correlationId: effectiveCorrelationId,
            message: `🗺️ [SCRAPER] [NAVIGATION_COMPLETE] Varredura de páginas concluída para ${url}: ${navigatedPages.length} página(s) navegada(s) (${cleanMarkdown.length} caracteres consolidados)`,
            details: JSON.stringify({
              event: 'CRAWL_SUMMARY',
              targetUrl: url,
              authenticated: authSuccess,
              totalPagesVisited: navigatedPages.length,
              navigatedPages,
              totalChars: cleanMarkdown.length,
              engine: source,
              moduleId,
              clientId,
              timestamp: extractedAt,
            }),
          });
        }
        navigationTelemetryEmitted = true;
      }
    }

    return {
      status: extractionStatus,
      markdown: cleanMarkdown,
      rawContent: cleanMarkdown,
      contentHash,
      url,
      clientId,
      moduleId,
      source,
      createdAt: now,
      extractedAt,
      savedRecordId,
      clientScrapedDataId,
      tokensCount,
      tags: combinedTags,
      authSuccess,
      loginDetected,
      authenticatedUrl,
      navigatedPages,
      scrapedPages,
      confirmationsClicked,
      telemetryLogged: authTelemetryEmitted || navigationTelemetryEmitted,
    };
  }
}
