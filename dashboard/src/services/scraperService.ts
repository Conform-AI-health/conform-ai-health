import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { ExtractionMode } from '@prisma/client';
import { env } from '../config/env.js';
import { DEFAULT_BROWSER_HEADERS, safeHttpGet, validateSafeUrl, validateSafeUrlAsync } from '../shared/security.js';
import { startSafeScrapingProxy } from '../shared/safeScrapingProxy.js';
import { TextEncodingSanitizer } from '../shared/textEncodingSanitizer.js';
import {
  validateContentHasTagAndLawData as validateContentTagAndLaw,
  isExplicitlyRevokedNorm as isExplicitlyRevokedNormShared,
} from '../shared/normTopics.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('scraper');


export type NavigationOrigin =
  | 'INITIAL'
  | 'POST_LOGIN'
  | 'CONFIRMATION_BUTTON'
  | 'TABLE_LINK'
  | 'INTERNAL_LINK';

export interface NavigatedPageInfo {
  step: number;
  url: string;
  title: string;
  statusCode: number;
  charsExtracted: number;
  linksDiscovered: number;
  tableLinksCount?: number;
  origin?: NavigationOrigin;
  linkLabel?: string;
  confirmationClicked?: string;
  detectedTags?: string[];
  contentHash?: string;
  durationMs: number;
}

export interface ScrapedPageUnit {
  step: number;
  url: string;
  title: string;
  origin?: NavigationOrigin;
  linkLabel?: string;
  contentHash: string;
  rawHtmlLength: number;
  cleanMarkdown: string;
  detectedTags: string[];
  extractedEntities: {
    extractionCompleted?: boolean;
    crms: string[];
    rqes: string[];
    states: string[];
    hasBeforeAfterMention: boolean;
    hasPromotionalPricing: boolean;
    hasGuaranteedResultMention: boolean;
  };
}

export interface ConfirmationActionInfo {
  fromUrl: string;
  toUrl: string;
  buttonText: string;
  checkboxesChecked: string[];
  timestamp: string;
}

export type ScrapeTelemetryEvent =
  | {
      type: 'AUTH_SUCCESS';
      loginUrl: string;
      authenticatedUrl: string;
      username?: string;
      loginDetected: boolean;
      engine: 'PUPPETEER' | 'CHEERIO' | 'FIRECRAWL_API';
      timestamp: string;
    }
  | {
      type: 'AUTH_FAILED';
      loginUrl: string;
      username?: string;
      reason: string;
      engine: 'PUPPETEER' | 'CHEERIO';
      timestamp: string;
    }
  | {
      type: 'CONFIRMATION_CLICK';
      fromUrl: string;
      toUrl: string;
      buttonText: string;
      checkboxesChecked: string[];
      timestamp: string;
    }
  | {
      type: 'TABLE_LINKS_DISCOVERED';
      pageUrl: string;
      pageTitle: string;
      tableLinks: Array<{ url: string; label: string }>;
      timestamp: string;
    }
  | {
      type: 'PAGE_NAVIGATION';
      step: number;
      totalQueued: number;
      url: string;
      title: string;
      statusCode: number;
      charsExtracted: number;
      linksDiscovered: number;
      tableLinksCount?: number;
      origin?: NavigationOrigin;
      linkLabel?: string;
      detectedTags?: string[];
      durationMs: number;
      authenticated: boolean;
      engine: 'PUPPETEER' | 'CHEERIO' | 'FIRECRAWL_API';
      timestamp: string;
    }
  | {
      type: 'NAVIGATION_WARN';
      url: string;
      reason: string;
      timestamp: string;
    }
  | {
      type: 'CRAWL_SUMMARY';
      targetUrl: string;
      authenticated: boolean;
      totalPagesVisited: number;
      navigatedPages: NavigatedPageInfo[];
      confirmationsClicked?: ConfirmationActionInfo[];
      totalChars: number;
      engine: 'PUPPETEER' | 'CHEERIO' | 'FIRECRAWL_API';
      timestamp: string;
    };

export type ScrapeTelemetryObserver = (event: ScrapeTelemetryEvent) => void | Promise<void>;

const scrapeTelemetryStorage = new AsyncLocalStorage<ScrapeTelemetryObserver>();
const MAX_AUTHENTICATED_CRAWL_PAGES = 15;

export interface ScrapeResult {
  url: string;
  mode: ExtractionMode;
  title: string;
  rawHtmlLength: number;
  cleanMarkdown: string;
  tokensEstimatedRaw: number;
  tokensEstimatedClean: number;
  tokensSavedPercentage: number;
  detectedTags: string[];
  extractedEntities: {
    extractionCompleted?: boolean;
    crms: string[];
    rqes: string[];
    states: string[];
    hasBeforeAfterMention: boolean;
    hasPromotionalPricing: boolean;
    hasGuaranteedResultMention: boolean;
  };
  authSuccess?: boolean;
  loginDetected?: boolean;
  authErrorReason?: string;
  authenticatedUrl?: string;
  navigatedPages?: NavigatedPageInfo[];
  scrapedPages?: ScrapedPageUnit[];
  confirmationsClicked?: ConfirmationActionInfo[];
}

export class ScraperService {
  /**
   * Valida se o conteúdo possui estrutura de lei/norma e dados dos temas (LGPD/CFM/ANVISA/ANS) solicitados.
   * Implementação compartilhada em `shared/normTopics.ts`.
   */
  public static validateContentHasTagAndLawData(
    title: string,
    content: string,
    targetTags?: string[],
    url: string = ''
  ): { isValid: boolean; hasLawData: boolean; hasTagData: boolean; matchedTags: string[] } {
    return validateContentTagAndLaw(title, content, targetTags, url);
  }

  /**
   * Revogação estrita (Regra 4.3): só aviso expresso sobre a própria norma.
   */
  public static isExplicitlyRevokedNorm(title: string, cleanMarkdown: string): boolean {
    return isExplicitlyRevokedNormShared(title, cleanMarkdown);
  }

  /**
   * Verifica se a URL informada aponta para uma árvore de diretório do GitHub
   */
  public static isGitHubTreeUrl(url: string): {
    isTree: boolean;
    owner?: string;
    repo?: string;
    branch?: string;
    path?: string;
  } {
    const match = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/tree\/([^/]+)\/?(.*)$/i);
    if (match) {
      return {
        isTree: true,
        owner: match[1],
        repo: match[2],
        branch: match[3],
        path: match[4] || '',
      };
    }
    return { isTree: false };
  }

  /**
   * Verifica se a URL informada pertence ao portal da Imprensa Nacional / Diário Oficial da União (DOU)
   */
  public static isDouUrl(url: string): boolean {
    return /in\.gov\.br\/(leiturajornal|consulta|web\/dou)/i.test(url);
  }

  /**
   * Verifica se a URL informada aponta para um arquivo PDF
   */
  public static isPdfUrl(url: string): boolean {
    return /\.pdf($|\?|#)/i.test(url);
  }

  /**
   * Resolve espelho oficial aberto para normas quando o portal de origem estiver protegido por WAF/desafios
   */
  public static resolveCanonicalMirror(url: string): {
    hasMirror: boolean;
    mirrorUrl?: string;
    canonicalTitle?: string;
    tags?: string[];
  } {
    const lower = url.toLowerCase();

    // LGPD - Lei nº 13.709/2018 (Senado Federal, Câmara ou BDSF)
    if (
      (lower.includes('senado.leg.br') || lower.includes('camara.leg.br')) &&
      (lower.includes('lei_geral_protecao_dados') || lower.includes('lgpd') || lower.includes('658231') || lower.includes('13709'))
    ) {
      return {
        hasMirror: true,
        mirrorUrl: 'https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709.htm',
        canonicalTitle: 'Lei Geral de Proteção de Dados Pessoais (LGPD - Lei nº 13.709/2018)',
        tags: ['LGPD'],
      };
    }

    // Código de Ética Médica / CFM Resolução 2.336/2023
    if (lower.includes('2336') && (lower.includes('cfm') || lower.includes('resolucao'))) {
      return {
        hasMirror: true,
        mirrorUrl: 'https://sistemas.cfm.org.br/normas/visualizar/resolucoes/BR/2023/2336',
        canonicalTitle: 'Resolução CFM nº 2.336/2023 (Publicidade Médica)',
        tags: ['CFM'],
      };
    }

    return { hasMirror: false };
  }

  /**
   * Extração de entidades deontológicas, números de registro e heurísticas de infração
   */
  public static extractEntities(cleanMarkdown: string, rawHtml: string) {
    const fullText = (cleanMarkdown + ' ' + rawHtml).toLowerCase();

    // CRM Regex: busca CRM/UF 12345 ou CRM 12345-SP ou CRM-SP: 12345
    const crmRegex = /crm[-/\s]?([a-z]{2})?[:\s]*(\d{4,8})([-/\s]?([a-z]{2}))?/gi;
    const crms: string[] = [];
    let match;
    while ((match = crmRegex.exec(cleanMarkdown)) !== null) {
      crms.push(match[0].trim());
    }

    // RQE Regex: busca RQE 12345 ou RQE: 1234
    const rqeRegex = /rqe[:\s]*(\d{3,6})/gi;
    const rqes: string[] = [];
    while ((match = rqeRegex.exec(cleanMarkdown)) !== null) {
      rqes.push(match[0].trim());
    }

    // Estados médicos mencionados
    const ufs = ['SP', 'RJ', 'MG', 'RS', 'PR', 'SC', 'BA', 'PE', 'CE', 'GO', 'DF', 'ES'];
    const detectedStates = ufs.filter((uf) =>
      new RegExp(`\\b${uf}\\b`, 'i').test(cleanMarkdown)
    );

    // Heurísticas de infrações frequentes
    const hasBeforeAfterMention =
      fullText.includes('antes e depois') ||
      fullText.includes('antes/depois') ||
      fullText.includes('before and after') ||
      fullText.includes('transformação');

    const hasPromotionalPricing =
      fullText.includes('promoção') ||
      fullText.includes('desconto') ||
      fullText.includes('black friday') ||
      fullText.includes('sorteio') ||
      fullText.includes('consórcio') ||
      fullText.includes('cupom');

    const hasGuaranteedResultMention =
      fullText.includes('100% garantido') ||
      fullText.includes('resultado garantido') ||
      fullText.includes('cura definitiva') ||
      fullText.includes('o melhor médico') ||
      fullText.includes('a melhor clínica') ||
      fullText.includes('infalível');

    return {
      extractionCompleted: true,
      crms: Array.from(new Set(crms)),
      rqes: Array.from(new Set(rqes)),
      states: detectedStates,
      hasBeforeAfterMention,
      hasPromotionalPricing,
      hasGuaranteedResultMention,
    };
  }

  /**
   * Converte bloco HTML em Markdown limpo estruturado
   */
  public static htmlToMarkdown(html: string): string {
    if (!html) return '';
    const $ = cheerio.load(`<div>${html}</div>`);
    $('script, style, svg, iframe, noscript, header nav, footer').remove();

    const parts: string[] = [];
    $('h1, h2, h3, h4, p, li, div.dou-paragraph, span.dou-paragraph').each((_, el) => {
      const tag = (el as any).name;
      const text = $(el).text().trim().replace(/\s+/g, ' ');
      if (text.length > 0) {
        if (tag === 'h1') parts.push(`\n# ${text}\n`);
        else if (tag === 'h2') parts.push(`\n## ${text}\n`);
        else if (tag === 'h3') parts.push(`\n### ${text}\n`);
        else if (tag === 'h4') parts.push(`\n#### ${text}\n`);
        else parts.push(`${text}\n`);
      }
    });

    return parts.join('\n').trim();
  }

  /**
   * Baixa e extrai texto de documentos regulatórios em formato PDF (ex: Leis do Senado, Resoluções CFM, ANVISA)
   */
  public static async scrapePdf(url: string, customTags?: string[]): Promise<ScrapeResult> {
    log.info(`📑 [Scraper PDF] Baixando e extraindo documento PDF oficial: ${url}`);

    const headers: Record<string, string> = {
      'User-Agent': DEFAULT_BROWSER_HEADERS['User-Agent'],
      Accept: 'application/pdf,application/octet-stream,*/*',
    };

    const resp = await safeHttpGet(url, {
      responseType: 'arraybuffer',
      headers,
      timeout: 35000,
      maxContentLength: 50 * 1024 * 1024, // Limite de 50MB
    });

    const buffer = Buffer.from(resp.data);

    // Validação da assinatura binária de arquivos PDF (%PDF-)
    const isRealPdf = buffer.subarray(0, 5).toString('ascii').startsWith('%PDF');
    if (!isRealPdf) {
      const textSnippet = buffer.subarray(0, 2500).toString('utf-8');
      
      // Detecção de Desafio de Segurança / WAF Anti-Bot (ex: Senado Federal, Cloudflare)
      if (
        textSnippet.includes('Verificação de segurança') ||
        textSnippet.includes('challenge') ||
        textSnippet.includes('captcha') ||
        textSnippet.includes('cloudflare') ||
        textSnippet.includes('cf-browser-verification')
      ) {
        // Tenta resolução automática via espelho canônico aberto oficial (ex: Planalto para LGPD)
        const mirror = this.resolveCanonicalMirror(url);
        if (mirror.hasMirror && mirror.mirrorUrl) {
          log.info(`🔄 [Scraper PDF] Portal com WAF/desafio. Redirecionando transparentemente para o repositório oficial aberto: ${mirror.mirrorUrl}`);
          const mirrorRes = await this.scrape(mirror.mirrorUrl, 'CHEERIO');
          if (mirror.canonicalTitle) {
            mirrorRes.title = mirror.canonicalTitle;
          }
          if (mirror.tags) {
            mirrorRes.detectedTags = Array.from(new Set([...mirrorRes.detectedTags, ...mirror.tags]));
          }
          if (customTags && customTags.length > 0) {
            mirrorRes.detectedTags = Array.from(new Set([...customTags, ...mirrorRes.detectedTags]));
          }
          mirrorRes.url = url; // Mantém a URL de referência do usuário
          return mirrorRes;
        }

        let domain = url;
        try {
          domain = new URL(url).hostname;
        } catch (e) {}

        throw new Error(
          `O portal (${domain}) bloqueou a requisição automatizada com um desafio anti-bot/WAF ('Verificação de segurança'). Por políticas estritas de deontologia e segurança, desafios interativos de verificação humana não podem ser contornados programaticamente. Sugestão: faça o upload direto do arquivo PDF ou utilize o repositório oficial aberto da norma (ex: Planalto.gov.br para a LGPD).`
        );
      }

      // Se a URL com .pdf na verdade retornou uma página HTML válida (ex: landing page de download)
      if (textSnippet.includes('<html') || textSnippet.includes('<!DOCTYPE')) {
        log.info(`[Scraper PDF] URL retornou página HTML em vez de binário PDF puro. Processando via Cheerio...`);
        return this.processHtml(url, buffer.toString('utf-8'), 'CHEERIO');
      }

      throw new Error('O arquivo retornado pelo servidor não possui assinatura binária válida de documento PDF.');
    }

    let extractedText = '';
    let pdfTitle = '';
    let totalPages = 1;

    try {
      const { PDFParse } = await import('pdf-parse');
      const parser = new PDFParse({ data: buffer });
      const textResult = await parser.getText();
      extractedText = textResult.text || '';
      totalPages = textResult.total || 1;

      try {
        const infoResult = await parser.getInfo();
        if (infoResult?.info?.Title && typeof infoResult.info.Title === 'string' && infoResult.info.Title.trim().length > 3) {
          pdfTitle = infoResult.info.Title.trim();
        }
      } catch (e) {}

      await parser.destroy();
    } catch (err: any) {
      log.warn(`[Scraper PDF] Falha na extração de texto via PDFParse: ${err.message}`);
      throw new Error(`Falha ao ler conteúdo textual do PDF: ${err.message}`);
    }

    // Se o título não veio nos metadados do PDF, extrai a partir do nome do arquivo na URL
    if (!pdfTitle) {
      try {
        const urlObj = new URL(url);
        const pathname = urlObj.pathname;
        const filename = pathname.split('/').pop()?.replace(/\.pdf$/i, '') || '';
        if (filename) {
          pdfTitle = decodeURIComponent(filename)
            .replace(/[_-]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          pdfTitle = pdfTitle
            .split(' ')
            .map((w) => (w.length > 2 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
            .join(' ');
        }
      } catch (e) {}
    }

    // Se ainda não tiver título, usa a primeira linha textual
    if (!pdfTitle || pdfTitle.length < 3) {
      const firstLines = extractedText.split('\n').map((l) => l.trim()).filter((l) => l.length > 5);
      pdfTitle = firstLines[0] ? firstLines[0].substring(0, 120) : 'Documento Regulatório Oficial (PDF)';
    }

    // Formatação de parágrafos do texto extraído
    const cleanLines = extractedText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const formattedBody = cleanLines.join('\n\n');

    const cleanMarkdown = [
      `# ${pdfTitle}`,
      '',
      `- **Fonte Oficial:** [${url}](${url})`,
      `- **Formato:** Arquivo PDF Oficial (${totalPages} página${totalPages > 1 ? 's' : ''})`,
      `- **Tamanho do Arquivo:** ${Math.round(buffer.length / 1024)} KB`,
      '',
      '---',
      '',
      '## Conteúdo Integral do Documento Regulatório',
      formattedBody,
    ].join('\n').trim();

    const detectedTags = this.detectRegulatoryTags(cleanMarkdown, extractedText);
    const effectiveTags = Array.from(new Set([...(customTags || []), ...detectedTags]));
    const extractedEntities = this.extractEntities(cleanMarkdown, extractedText);

    const tokensEstimatedRaw = Math.ceil(buffer.length / 4);
    const tokensEstimatedClean = Math.ceil(cleanMarkdown.length / 4);
    const tokensSaved = Math.max(0, tokensEstimatedRaw - tokensEstimatedClean);
    const tokensSavedPercentage =
      tokensEstimatedRaw > 0 ? Math.round((tokensSaved / tokensEstimatedRaw) * 100) : 0;

    const sanitizedTitle = TextEncodingSanitizer.sanitizeAndRepairText(pdfTitle);
    const sanitizedCleanMarkdown = TextEncodingSanitizer.sanitizeAndRepairText(cleanMarkdown);

    return {
      url,
      mode: 'CHEERIO' as ExtractionMode,
      title: sanitizedTitle,
      rawHtmlLength: buffer.length,
      cleanMarkdown: sanitizedCleanMarkdown,
      tokensEstimatedRaw,
      tokensEstimatedClean,
      tokensSavedPercentage,
      detectedTags: effectiveTags,
      extractedEntities,
    };
  }

  /**
   * Verifica se a URL informada é um arquivo individual (blob) no GitHub
   */
  public static isGitHubBlobUrl(url: string): {
    isBlob: boolean;
    owner?: string;
    repo?: string;
    branch?: string;
    path?: string;
  } {
    const match = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i);
    if (match) {
      return {
        isBlob: true,
        owner: match[1],
        repo: match[2],
        branch: match[3],
        path: match[4],
      };
    }
    return { isBlob: false };
  }

  /**
   * Executa varredura em lote de um diretório do GitHub, baixando todos os arquivos da pasta
   */
  public static async scrapeGitHubTree(treeUrl: string, customTags?: string[]): Promise<ScrapeResult[]> {
    const treeInfo = this.isGitHubTreeUrl(treeUrl);
    if (!treeInfo.isTree || !treeInfo.owner || !treeInfo.repo) {
      throw new Error('A URL fornecida não é uma árvore de diretório válida do GitHub.');
    }

    const { owner, repo, branch = 'main', path = '' } = treeInfo;
    const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${branch}`;

    log.info(`📂 [Scraper] Varrendo diretório GitHub via API: ${apiUrl}`);

    const ghHeaders: Record<string, string> = {
      'User-Agent': 'ConformIA-Regulatory-Auditor (Health Deontology)',
      Accept: 'application/vnd.github.v3+json',
    };

    if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) {
      ghHeaders['Authorization'] = `token ${process.env.GITHUB_TOKEN || process.env.GH_TOKEN}`;
    }

    const contentsResponse = await safeHttpGet(apiUrl, {
      headers: ghHeaders,
      timeout: 20000,
    });

    if (!Array.isArray(contentsResponse.data)) {
      throw new Error('O caminho fornecido no GitHub não aponta para um diretório com múltiplos arquivos.');
    }

    // Filtra apenas arquivos suportados (.md, .txt, .json, .html)
    const files = contentsResponse.data
      .filter((item: any) => item.type === 'file')
      .slice(0, 50); // Trava de segurança: máximo 50 arquivos por lote

    if (files.length === 0) {
      throw new Error('Nenhum arquivo de documento elegível foi encontrado neste diretório.');
    }

    log.info(`📄 [Scraper] Encontrados ${files.length} arquivos no diretório GitHub. Baixando e processando...`);

    const results: ScrapeResult[] = [];

    // Processamento com concorrência controlada (lotes de 5)
    const chunkSize = 5;
    for (let i = 0; i < files.length; i += chunkSize) {
      const chunk = files.slice(i, i + chunkSize);
      const chunkPromises = chunk.map(async (fileItem: any) => {
        try {
          const rawUrl =
            fileItem.download_url ||
            `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${fileItem.path}`;

          const fileResp = await safeHttpGet(rawUrl, {
            timeout: 15000,
            headers: {
              'User-Agent': 'ConformIA-Regulatory-Auditor',
            },
          });

          const rawContent = typeof fileResp.data === 'string' ? fileResp.data : JSON.stringify(fileResp.data, null, 2);

          // Extrai título amigável (tenta pegar o primeiro # H1 do markdown ou usa o nome do arquivo)
          let title = fileItem.name.replace(/\.[^/.]+$/, '');
          const h1Match = rawContent.match(/^#\s+(.+)$/m);
          if (h1Match && h1Match[1].trim()) {
            title = h1Match[1].trim();
          }

          const cleanMarkdown = rawContent.trim();
          const tokensEstimatedRaw = Math.ceil(rawContent.length / 4);
          const tokensEstimatedClean = Math.ceil(cleanMarkdown.length / 4);

          // Detecção de tags e entidades
          const detectedTags = this.detectRegulatoryTags(cleanMarkdown, rawContent);
          const effectiveTags = Array.from(new Set([...(customTags || []), ...detectedTags]));
          const extractedEntities = this.extractEntities(cleanMarkdown, rawContent);

          return {
            url: fileItem.html_url || fileItem.url || rawUrl,
            mode: 'CHEERIO' as ExtractionMode,
            title,
            rawHtmlLength: rawContent.length,
            cleanMarkdown,
            tokensEstimatedRaw,
            tokensEstimatedClean,
            tokensSavedPercentage: 0,
            detectedTags: effectiveTags,
            extractedEntities,
          } as ScrapeResult;
        } catch (err: any) {
          log.warn(`[Scraper] Erro ao baixar arquivo ${fileItem.name}: ${err.message}`);
          return null;
        }
      });

      const chunkResults = await Promise.all(chunkPromises);
      for (const res of chunkResults) {
        if (res) results.push(res);
      }
    }

    return results;
  }

  /**
   * Varredura especializada do Diário Oficial da União (in.gov.br):
   * Navega por submenus, paginação e payload jsonArray para indexar cada ato/resolução como um documento independente
   */
  public static async scrapeDouLeituraJornal(
    targetUrl: string,
    customTags?: string[],
    mode?: ExtractionMode
  ): Promise<ScrapeResult[]> {
    log.info(`📰 [Scraper DOU] Varrendo Diário Oficial da União: ${targetUrl}`);

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(targetUrl);
    } catch (e) {
      parsedUrl = new URL(`https://www.in.gov.br${targetUrl.startsWith('/') ? '' : '/'}${targetUrl}`);
    }

    const secao = parsedUrl.searchParams.get('secao') || 'dou1';
    const dataParam = parsedUrl.searchParams.get('data') || '';
    const orgParam = parsedUrl.searchParams.get('org') || '';
    const atoParam = parsedUrl.searchParams.get('ato') || '';

    const headers: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 (ConformIA Regulatory Auditor)',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
    };

    let rawHtml = '';
    try {
      const resp = await safeHttpGet(targetUrl, { headers, timeout: 25000 });
      rawHtml = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data);
    } catch (err: any) {
      log.warn(`[Scraper DOU] Falha na requisição HTTP direta (${err.message}).`);
      throw new Error(`Falha ao acessar edição do Diário Oficial da União: ${err.message}`);
    }

    const $ = cheerio.load(rawHtml);
    let items: any[] = [];

    // 1. Extração estruturada do JSON oficial injetado pela Imprensa Nacional
    const paramsTag = $('script#params').html();
    if (paramsTag) {
      try {
        const parsed = JSON.parse(paramsTag.trim());
        if (Array.isArray(parsed.jsonArray)) items = parsed.jsonArray;
        else if (Array.isArray(parsed)) items = parsed;
      } catch (e) {}
    }

    if (items.length === 0) {
      $('script').each((_, el) => {
        const scriptText = $(el).html() || '';
        if (scriptText.includes('jsonArray')) {
          const match =
            scriptText.match(/["']?jsonArray["']?\s*:\s*(\[[\s\S]*?\])\s*[,}\n]/) ||
            scriptText.match(/var\s+jsonArray\s*=\s*(\[[\s\S]*?\]);/) ||
            scriptText.match(/(\{"jsonArray":\s*\[[\s\S]*?\]\})/);
          if (match && match[1]) {
            try {
              const raw = match[1].trim();
              const parsed = JSON.parse(raw.startsWith('{') ? raw : `{"arr":${raw}}`);
              const arr = Array.isArray(parsed) ? parsed : (parsed.arr || parsed.jsonArray);
              if (Array.isArray(arr) && arr.length > 0) {
                items = arr;
              }
            } catch (e) {}
          }
        }
      });
    }

    // 2. Se jsonArray foi localizado, processa cada ato como um documento individual
    if (items.length > 0) {
      log.info(`📄 [Scraper DOU] ${items.length} matérias identificadas no payload jsonArray.`);

      let filtered = items;
      if (orgParam) {
        const lowerOrg = orgParam.toLowerCase();
        const sub = items.filter((it: any) => {
          const o = (it.orgao || it.orgaoSiorgName || (Array.isArray(it.hierarchyList) ? it.hierarchyList.join(' ') : '')).toLowerCase();
          return o.includes(lowerOrg);
        });
        if (sub.length > 0) filtered = sub;
      }

      if (atoParam) {
        const lowerAto = atoParam.toLowerCase();
        const sub = filtered.filter((it: any) => {
          const a = (it.artType || it.art_category || it.title || it.identifica || '').toLowerCase();
          return a.includes(lowerAto);
        });
        if (sub.length > 0) filtered = sub;
      }

      log.info(`🎯 [Scraper DOU] ${filtered.length} matérias selecionadas após filtros de órgão e ato.`);

      const results: ScrapeResult[] = [];
      const toProcess = filtered.slice(0, 50); // Limite de até 50 atos por varredura

      for (const item of toProcess) {
        const title = item.identifica || item.title || item.desTitle || 'Ato Normativo Oficial - DOU';
        const urlTitle = item.urlTitle || '';
        const docUrl = urlTitle.startsWith('http')
          ? urlTitle
          : (urlTitle ? `https://www.in.gov.br/web/dou/-/${urlTitle}` : `${targetUrl}#${item.id || Math.random().toString(36).substring(2, 7)}`);

        const org = item.orgao || item.orgaoSiorgName || (Array.isArray(item.hierarchyList) ? item.hierarchyList.join(' / ') : orgParam || 'Ministério da Saúde');
        const pubDate = item.pubDate || item.publicacao || dataParam || 'DOU';
        const edicao = item.edicao || 'N/A';
        const numberPage = item.numberPage || item.pagina || 'N/A';
        const artType = item.artType || item.art_category || atoParam || 'Resolução';

        let contentHtml = item.texto || item.content || item.corpo || item.desSummary || item.resumo || '';

        // Se o texto vier resumido no JSON e houver urlTitle, busca o artigo completo
        if (contentHtml.length < 150 && urlTitle && !urlTitle.startsWith('javascript:')) {
          try {
            const indResp = await safeHttpGet(docUrl, { headers, timeout: 8000 });
            const ind$ = cheerio.load(indResp.data);
            const fullArticle = ind$('.texto-dou, .dou-paragraph, article, .materia-conteudo').html();
            if (fullArticle && fullArticle.length > 100) {
              contentHtml = fullArticle;
            }
          } catch (e) {}
        }

        const bodyMarkdown = this.htmlToMarkdown(contentHtml || item.desSummary || title);

        const cleanMarkdown = [
          `# ${title}`,
          '',
          `- **Órgão Emissor:** ${org}`,
          `- **Publicação:** Diário Oficial da União (${secao.toUpperCase()}) | Data: ${pubDate} | Edição: ${edicao} | Página: ${numberPage}`,
          `- **Classificação Legal:** ${artType}`,
          '',
          '---',
          '',
          '## Ementa & Identificação',
          item.desSummary || item.resumo || title,
          '',
          '## Texto Integral do Ato',
          bodyMarkdown,
        ].join('\n').trim();

        const detectedTags = this.detectRegulatoryTags(cleanMarkdown, contentHtml);
        const effectiveTags = Array.from(new Set([...(customTags || []), ...detectedTags]));
        const extractedEntities = this.extractEntities(cleanMarkdown, contentHtml);

        const tokensEstimatedRaw = Math.ceil((contentHtml.length || cleanMarkdown.length) / 4);
        const tokensEstimatedClean = Math.ceil(cleanMarkdown.length / 4);

        results.push({
          url: docUrl,
          mode: 'CHEERIO' as ExtractionMode,
          title,
          rawHtmlLength: contentHtml.length,
          cleanMarkdown,
          tokensEstimatedRaw,
          tokensEstimatedClean,
          tokensSavedPercentage: 0,
          detectedTags: effectiveTags,
          extractedEntities,
        });
      }

      if (results.length > 0) return results;
    }

    // 3. Fallback no DOM: Se jsonArray não estiver presente, varre links de matérias no HTML e paginação
    log.info('[Scraper DOU] Varrendo links de matérias no HTML e paginação...');
    const discoveredLinks: { url: string; title: string }[] = [];

    $('a[href*="/web/dou/-/"], a[href*="/en/web/dou/-/"]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const text = $(el).text().trim();
      if (
        href &&
        text &&
        !href.includes('#') &&
        !href.startsWith('javascript:') &&
        !/\.(?:css|scss|sass|less|js|mjs|cjs|jsx|ts|tsx|map)($|\?|#)/i.test(href)
      ) {
        const full = href.startsWith('http') ? href : `https://www.in.gov.br${href.startsWith('/') ? '' : '/'}${href}`;
        if (!discoveredLinks.some((d) => d.url === full)) {
          discoveredLinks.push({ url: full, title: text });
        }
      }
    });

    // Detectar páginas adicionais / paginação
    const paginationHrefs: string[] = [];
    $('a[href*="pagina="], a[href*="page="], ul.pagination a, .pagination a').each((_, el) => {
      const h = $(el).attr('href') || '';
      if (
        h &&
        !h.startsWith('#') &&
        !h.startsWith('javascript:') &&
        !/\.(?:css|scss|sass|less|js|mjs|cjs|jsx|ts|tsx|map)($|\?|#)/i.test(h)
      ) {
        const full = h.startsWith('http') ? h : `https://www.in.gov.br${h.startsWith('/') ? '' : '/'}${h}`;
        if (full !== targetUrl && !paginationHrefs.includes(full)) {
          paginationHrefs.push(full);
        }
      }
    });

    // Se encontrou links de matérias, baixa individualmente cada uma
    if (discoveredLinks.length > 0) {
      log.info(`🔗 [Scraper DOU] Encontrados ${discoveredLinks.length} links de matérias individuais.`);
      const results: ScrapeResult[] = [];
      const toFetch = discoveredLinks.slice(0, 30);

      for (const linkItem of toFetch) {
        try {
          const actResp = await safeHttpGet(linkItem.url, { headers, timeout: 10000 });
          const processed = this.processHtml(linkItem.url, actResp.data, 'CHEERIO');
          if (customTags && customTags.length > 0) {
            processed.detectedTags = Array.from(new Set([...customTags, ...processed.detectedTags]));
          }
          if (linkItem.title && (!processed.title || processed.title === 'Página sem título')) {
            processed.title = linkItem.title;
          }
          results.push(processed);
        } catch (e: any) {
          log.warn(`[Scraper DOU] Falha ao baixar matéria ${linkItem.url}: ${e.message}`);
        }
      }

      if (results.length > 0) return results;
    }

    // 4. Se nenhum ato específico foi localizado, processa a página como documento único
    log.info('[Scraper DOU] Nenhuma matéria individual identificada separadamente. Retornando página integral.');
    return [this.processHtml(targetUrl, rawHtml, 'CHEERIO')];
  }

  /**
   * Varredura genérica de portais regulatórios com suporte a paginação e submenus
   */
  public static async scrapeMultiDocListing(
    targetUrl: string,
    customTags?: string[],
    mode?: ExtractionMode
  ): Promise<ScrapeResult[]> {
    log.info(`🌐 [MultiDoc Scraper] Analisando listagem, submenus e paginação: ${targetUrl}`);

    const headers: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 (ConformIA Regulatory Auditor)',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    };

    let rawHtml = '';
    try {
      const resp = await safeHttpGet(targetUrl, { headers, timeout: 20000 });
      rawHtml = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data);
    } catch (err: any) {
      throw new Error(`Falha ao acessar portal regulatório: ${err.message}`);
    }

    const $ = cheerio.load(rawHtml);

    // 1. Procurar links para normas, resoluções, portarias, matérias ou atos individuais
    const docLinkRegex = /(\.pdf($|\?|#)|\/(normas?|resolucao|resolucoes|portarias?|materia|visualizar|atos?|legislacao|leis?|decretos?|bitstream)\/)/i;
    const discoveredLinks: { url: string; title: string }[] = [];

    let origin = '';
    try {
      const urlObj = new URL(targetUrl);
      origin = urlObj.origin;
    } catch (e) {}

    $('a').each((_, el) => {
      const href = $(el).attr('href') || '';
      const text = $(el).text().trim();
      if (
        href &&
        !href.startsWith('#') &&
        !href.startsWith('javascript:') &&
        !/\.(?:css|scss|sass|less|js|mjs|cjs|jsx|ts|tsx|map)($|\?|#)/i.test(href)
      ) {
        const absoluteUrl = href.startsWith('http') ? href : `${origin}${href.startsWith('/') ? '' : '/'}${href}`;
        if (
          docLinkRegex.test(absoluteUrl) &&
          absoluteUrl !== targetUrl &&
          !discoveredLinks.some((d) => d.url === absoluteUrl) &&
          text.length > 2
        ) {
          discoveredLinks.push({ url: absoluteUrl, title: text });
        }
      }
    });

    // 2. Procurar links de paginação e submenus
    const paginationLinks: string[] = [];
    $('a[href*="page="], a[href*="pagina="], a[href*="p="], ul.pagination a, .pagination a, nav.submenu a, .sub-menu a').each((_, el) => {
      const href = $(el).attr('href') || '';
      if (
        href &&
        !href.startsWith('#') &&
        !href.startsWith('javascript:') &&
        !/\.(?:css|scss|sass|less|js|mjs|cjs|jsx|ts|tsx|map)($|\?|#)/i.test(href)
      ) {
        const absoluteUrl = href.startsWith('http') ? href : `${origin}${href.startsWith('/') ? '' : '/'}${href}`;
        if (absoluteUrl !== targetUrl && !paginationLinks.includes(absoluteUrl)) {
          paginationLinks.push(absoluteUrl);
        }
      }
    });

    // Se encontrou múltiplos links de documentos ou paginação
    if (discoveredLinks.length >= 2 || (discoveredLinks.length >= 1 && paginationLinks.length > 0)) {
      // Se houver páginas de paginação, varre até 2 páginas adicionais para capturar mais documentos
      for (const nextPg of paginationLinks.slice(0, 2)) {
        if (discoveredLinks.length >= 40) break;
        try {
          const pgResp = await safeHttpGet(nextPg, { headers, timeout: 10000 });
          const pg$ = cheerio.load(pgResp.data);
          pg$('a').each((_, el) => {
            const h = pg$(el).attr('href') || '';
            const t = pg$(el).text().trim();
            if (
              h &&
              !h.startsWith('#') &&
              !h.startsWith('javascript:') &&
              !/\.(?:css|scss|sass|less|js|mjs|cjs|jsx|ts|tsx|map)($|\?|#)/i.test(h)
            ) {
              const abs = h.startsWith('http') ? h : `${origin}${h.startsWith('/') ? '' : '/'}${h}`;
              if (
                docLinkRegex.test(abs) &&
                abs !== targetUrl &&
                !discoveredLinks.some((d) => d.url === abs) &&
                t.length > 2
              ) {
                discoveredLinks.push({ url: abs, title: t });
              }
            }
          });
        } catch (e) {}
      }

      log.info(`📚 [MultiDoc Scraper] Total de ${discoveredLinks.length} documentos individuais identificados na listagem.`);

      const results: ScrapeResult[] = [];
      const toFetch = discoveredLinks.slice(0, 40);

      for (const item of toFetch) {
        try {
          if (this.isPdfUrl(item.url)) {
            const pdfRes = await this.scrapePdf(item.url, customTags);
            if (item.title && (!pdfRes.title || pdfRes.title.includes('PDF'))) {
              pdfRes.title = item.title;
            }
            results.push(pdfRes);
          } else {
            const docResp = await safeHttpGet(item.url, { headers, timeout: 10000 });
            const docRes = this.processHtml(item.url, docResp.data, 'CHEERIO');
            if (item.title && (!docRes.title || docRes.title === 'Página sem título')) {
              docRes.title = item.title;
            }
            if (customTags && customTags.length > 0) {
              docRes.detectedTags = Array.from(new Set([...customTags, ...docRes.detectedTags]));
            }
            results.push(docRes);
          }
        } catch (err: any) {
          log.warn(`[MultiDoc Scraper] Falha ao extrair documento ${item.url}: ${err.message}`);
        }
      }

      if (results.length > 0) return results;
    }

    // Se não encontrou múltiplos documentos, trata como página única
    return [this.processHtml(targetUrl, rawHtml, 'CHEERIO')];
  }

  /**
   * Ponto de entrada unificado para varredura inteligente:
   * Detecta se a URL é arquivo PDF, árvore do GitHub, Diário Oficial (DOU in.gov.br), portal com paginação/submenus ou página avulsa
   */
  public static async scrapeMultiDocOrSingle(
    url: string,
    customTags?: string[],
    mode?: ExtractionMode
  ): Promise<ScrapeResult[]> {
    // 1. Arquivo PDF direto (ex: Senado, CFM, ANVISA, Diário Oficial em PDF)
    if (this.isPdfUrl(url)) {
      const pdfDoc = await this.scrapePdf(url, customTags);
      return [pdfDoc];
    }

    // 2. Árvore de Diretório do GitHub (arquivos individuais na pasta)
    const treeCheck = this.isGitHubTreeUrl(url);
    if (treeCheck.isTree) {
      return await this.scrapeGitHubTree(url, customTags);
    }

    // 3. Diário Oficial da União (in.gov.br) com leitura de jornal, submenus e atos múltiplos
    if (this.isDouUrl(url)) {
      return await this.scrapeDouLeituraJornal(url, customTags, mode);
    }

    // 4. Portais Regulatórios Gerais (CFM, ANS, ANVISA com paginação e submenus)
    try {
      const multiResults = await this.scrapeMultiDocListing(url, customTags, mode);
      if (multiResults.length > 0) {
        return multiResults;
      }
    } catch (err: any) {
      log.warn(`[Scraper] Falha na análise multi-documento (${err.message}), fallback para scrape simples.`);
    }

    // 5. Página Única Tradicional
    const single = await this.scrape(url, mode);
    return [single];
  }

  /**
   * Executa extração polimórfica com base no modo solicitado ou configurado
   */
  public static async scrape(
    url: string,
    mode?: ExtractionMode,
    customTags?: string[],
    auth?: { username?: string; password?: string }
  ): Promise<ScrapeResult> {
    // Se for um link de PDF direto
    if (this.isPdfUrl(url)) {
      return await this.scrapePdf(url);
    }

    // Se for um arquivo blob único do GitHub, baixa o raw diretamente
    const blobInfo = this.isGitHubBlobUrl(url);
    if (blobInfo.isBlob && blobInfo.owner && blobInfo.repo && blobInfo.branch && blobInfo.path) {
      const rawUrl = `https://raw.githubusercontent.com/${blobInfo.owner}/${blobInfo.repo}/${blobInfo.branch}/${blobInfo.path}`;
      const resp = await safeHttpGet(rawUrl, { timeout: 15000 });
      const rawText = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data);
      return this.processHtml(url, `<html><head><title>${blobInfo.path}</title></head><body><pre>${rawText}</pre></body></html>`, 'CHEERIO');
    }
    const selectedMode = mode || (env.EXTRACTION_MODE as ExtractionMode) || 'CHEERIO';

    try {
      switch (selectedMode) {
        case 'PUPPETEER':
          return await this.scrapeWithPuppeteer(url, auth);
        case 'FIRECRAWL':
          return await this.scrapeWithFirecrawl(url);
        case 'MCP':
          return await this.scrapeWithMcp(url);
        case 'CHEERIO':
        default:
          return await this.scrapeWithCheerio(url, auth);
      }
    } catch (error: any) {
      log.warn(`[Scraper] Falha no modo ${selectedMode} (${error.message}). Tentando fallback para Cheerio/HTTP...`);
      return await this.scrapeWithCheerio(url, auth);
    }
  }

  /**
   * Executa um bloco de scraping propagando um observador assíncrono de telemetria em tempo real
   * (autenticação, navegação por página e resumo da varredura) sem alterar assinaturas públicas.
   */
  public static async runWithTelemetryObserver<T>(
    observer: ScrapeTelemetryObserver,
    fn: () => Promise<T>
  ): Promise<T> {
    return await scrapeTelemetryStorage.run(observer, fn);
  }

  private static async emitTelemetryEvent(event: ScrapeTelemetryEvent): Promise<void> {
    const observer = scrapeTelemetryStorage.getStore();
    if (!observer) return;
    try {
      await observer(event);
    } catch {
      // Telemetria nunca interrompe a extração
    }
  }

  /**
   * Normaliza URL removendo fragmentos (#hash) e barras finais redundantes para controle de páginas já visitadas.
   */
  public static normalizeCrawlUrl(rawUrl: string): string {
    try {
      const parsed = new URL(rawUrl);
      parsed.hash = '';
      if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
        parsed.pathname = parsed.pathname.replace(/\/+$/, '');
      }
      return parsed.toString();
    } catch {
      return rawUrl.trim();
    }
  }

  /**
   * Descobre e prioriza rotas internas da mesma origem (same-origin), destacando links oriundos de linhas de tabelas
   * (TABLE_LINK) sobre rotas internas comuns (INTERNAL_LINK) e filtros de query string, bloqueando ações destrutivas/logout.
   */
  public static discoverPrioritizedInternalLinks(
    baseUrl: string,
    htmlOrHrefs:
      | string
      | Array<{
          href: string;
          text?: string;
          inTableRow?: boolean;
          inTableHeader?: boolean;
        }>
  ): Array<{ url: string; label: string; origin: 'TABLE_LINK' | 'INTERNAL_LINK'; isQueryVariant: boolean }> {
    let baseParsed: URL;
    try {
      baseParsed = new URL(baseUrl);
    } catch {
      return [];
    }
    const baseOrigin = baseParsed.origin;

    const rawCandidates: Array<{
      href: string;
      text?: string;
      inTableRow?: boolean;
      inTableHeader?: boolean;
    }> = [];

    if (typeof htmlOrHrefs === 'string') {
      const $ = cheerio.load(htmlOrHrefs);
      $('a[href], [data-href], [data-url]').each((_, el) => {
        const href =
          $(el).attr('href') || $(el).attr('data-href') || $(el).attr('data-url') || '';
        const text = $(el).text().trim().replace(/\s+/g, ' ');
        const inTableHeader = $(el).closest('thead, th').length > 0;
        const inTableRow = !inTableHeader && $(el).closest('table tbody, table tr td').length > 0;
        if (href) rawCandidates.push({ href, text, inTableRow, inTableHeader });
      });
    } else if (Array.isArray(htmlOrHrefs)) {
      rawCandidates.push(...htmlOrHrefs);
    }

    const blockedPathPattern =
      /(?:^|\/)(logout|logoff|signout|sign-out|sair|desconectar|encerrar|login|signin|sign-in|entrar|forgot-password|reset-password)(?:$|\/|\?)/i;
    const blockedBinaryViewerPattern =
      /\/(?:download|exportar|imprimir)(?:$|\/|\?)|\/(?:documento|anexo|arquivo)s?\/\d+(?:\/(?:visualizar|download|stream|raw))?(?:$|\/|\?)/i;
    const blockedBinaryLabelPattern = /\b(?:baixar\s+pdf|download\s+pdf|abrir\s+pdf)\b|\(\s*pdf\s*\)\s*$/i;
    const blockedQueryPattern = /(?:\?|&)(action|do|cmd)=(logout|logoff|sair|delete|remove|excluir)/i;
    const sortOnlyQueryPattern = /(?:\?|&)ordem_sla=/i;
    const blockedTextPattern =
      /^\s*(sair|logout|log\s*off|sign\s*out|desconectar|encerrar\s+sess[aã]o|excluir|deletar)\s*$/i;
    const assetExtPattern =
      /\.(?:png|jpe?g|gif|webp|svg|ico|css|js|mjs|map|woff2?|ttf|eot|otf|pdf|zip|rar|7z|tar|gz|mp4|mp3|wav|avi|mov|xml|json)(?:$|\?)/i;

    const byUrl = new Map<
      string,
      { url: string; label: string; origin: 'TABLE_LINK' | 'INTERNAL_LINK'; isQueryVariant: boolean }
    >();

    for (const item of rawCandidates) {
      const rawHref = String(item.href || '').trim();
      if (
        !rawHref ||
        rawHref.startsWith('#') ||
        /^(?:javascript|mailto|tel|data|blob|whatsapp):/i.test(rawHref)
      ) {
        continue;
      }
      if (item.inTableHeader) continue;
      const cleanLabel = String(item.text || '').trim().replace(/\s+/g, ' ');
      if (cleanLabel && (blockedTextPattern.test(cleanLabel) || blockedBinaryLabelPattern.test(cleanLabel))) {
        continue;
      }

      let resolved: URL;
      try {
        resolved = new URL(rawHref, baseUrl);
      } catch {
        continue;
      }

      if (!['http:', 'https:'].includes(resolved.protocol)) continue;
      if (resolved.origin !== baseOrigin) continue;
      if (assetExtPattern.test(resolved.pathname)) continue;
      if (/^\/api(?:\/|$)/i.test(resolved.pathname)) continue;
      if (blockedPathPattern.test(resolved.pathname)) continue;
      if (blockedBinaryViewerPattern.test(resolved.pathname)) continue;
      if (blockedQueryPattern.test(resolved.search)) continue;
      if (sortOnlyQueryPattern.test(resolved.search)) continue;

      const normalized = this.normalizeCrawlUrl(resolved.toString());
      const isQueryVariant =
        resolved.pathname === baseParsed.pathname && Boolean(resolved.search);
      const linkOrigin: 'TABLE_LINK' | 'INTERNAL_LINK' = item.inTableRow
        ? 'TABLE_LINK'
        : 'INTERNAL_LINK';

      const existing = byUrl.get(normalized);
      if (!existing) {
        byUrl.set(normalized, {
          url: normalized,
          label: cleanLabel || resolved.pathname,
          origin: linkOrigin,
          isQueryVariant,
        });
      } else if (linkOrigin === 'TABLE_LINK' && existing.origin !== 'TABLE_LINK') {
        existing.origin = 'TABLE_LINK';
        if (cleanLabel) existing.label = cleanLabel;
      }
    }

    const items = Array.from(byUrl.values());
    // Ordena: 1º Links de linhas de tabela (TABLE_LINK), 2º Rotas de path distinto, 3º Variantes de filtro por query string
    items.sort((a, b) => {
      const score = (x: typeof a) =>
        x.origin === 'TABLE_LINK' ? 0 : !x.isQueryVariant ? 1 : 2;
      return score(a) - score(b);
    });
    return items;
  }

  /**
   * Descobre rotas internas da mesma origem (same-origin) para varredura pós-login,
   * filtrando rotas destrutivas/encerramento de sessão (/logout, /sair, /delete), telas de login e assets binários.
   */
  public static discoverSameOriginInternalLinks(
    baseUrl: string,
    htmlOrHrefs:
      | string
      | Array<{ href: string; text?: string; inTableRow?: boolean; inTableHeader?: boolean }>
  ): string[] {
    return this.discoverPrioritizedInternalLinks(baseUrl, htmlOrHrefs).map((item) => item.url);
  }

  /**
   * Consolida os resultados de múltiplas páginas navegadas na mesma sessão autenticada em um único ScrapeResult,
   * preservando rastreabilidade por URL/título para ancoragem fática (AIGuardrails) e unificando entidades/tags.
   */
  public static consolidateMultiPageResults(
    targetUrl: string,
    pages: Array<{ result: ScrapeResult; info: NavigatedPageInfo }>,
    mode: ExtractionMode,
    authMeta?: {
      authSuccess?: boolean;
      loginDetected?: boolean;
      authenticatedUrl?: string;
      confirmationsClicked?: ConfirmationActionInfo[];
    }
  ): ScrapeResult {
    if (pages.length === 0) {
      return this.processHtml(targetUrl, '', mode, undefined, authMeta);
    }

    const scrapedPages: ScrapedPageUnit[] = pages.map(({ result, info }, idx) => {
      const cleanMd = result.cleanMarkdown.trim();
      const pageHash = crypto.createHash('sha256').update(cleanMd, 'utf8').digest('hex');
      const pageTags =
        result.detectedTags && result.detectedTags.length > 0
          ? result.detectedTags
          : this.detectRegulatoryTags(cleanMd, '');
      info.detectedTags = pageTags;
      info.contentHash = pageHash;
      return {
        step: info.step || idx + 1,
        url: info.url,
        title: info.title || result.title,
        origin: info.origin,
        linkLabel: info.linkLabel,
        contentHash: pageHash,
        rawHtmlLength: result.rawHtmlLength,
        cleanMarkdown: cleanMd,
        detectedTags: pageTags,
        extractedEntities: result.extractedEntities,
      };
    });

    const navigatedPages = pages.map((p) => p.info);
    if (pages.length === 1) {
      const single = pages[0].result;
      return {
        ...single,
        url: targetUrl,
        authSuccess: authMeta?.authSuccess ?? single.authSuccess,
        loginDetected: authMeta?.loginDetected ?? single.loginDetected,
        authenticatedUrl: authMeta?.authenticatedUrl || pages[0].info.url,
        navigatedPages,
        scrapedPages,
        confirmationsClicked: authMeta?.confirmationsClicked,
      };
    }

    const primaryTitle = pages[0].result.title || 'Portal Auditado';
    const sections = pages.map(({ result, info }, idx) => {
      const originLabel =
        info.origin === 'TABLE_LINK'
          ? 'Link de Tabela'
          : info.origin === 'CONFIRMATION_BUTTON'
          ? 'Pós-Botão de Confirmação'
          : info.origin === 'POST_LOGIN'
          ? 'Entrada Pós-Login'
          : 'Rota Interna';
      return [
        `## [Página Auditada ${idx + 1}/${pages.length}] ${info.title}`,
        `URL Navegada: ${info.url} | Origem: ${originLabel}${info.linkLabel ? ` (${info.linkLabel})` : ''} | Tags da Página: [${(info.detectedTags || result.detectedTags || []).join(', ')}]`,
        '',
        result.cleanMarkdown.trim(),
      ].join('\n');
    });

    const combinedMarkdown = TextEncodingSanitizer.sanitizeAndRepairText(
      [
        `# ${primaryTitle} — Varredura Multi-Página (${pages.length} páginas auditadas)`,
        '',
        sections.join('\n\n---\n\n'),
      ].join('\n')
    );

    const totalRawHtmlLength = pages.reduce((acc, p) => acc + p.result.rawHtmlLength, 0);
    const tokensEstimatedRaw = Math.ceil(totalRawHtmlLength / 4);
    const tokensEstimatedClean = Math.ceil(combinedMarkdown.length / 4);
    const tokensSaved = Math.max(0, tokensEstimatedRaw - tokensEstimatedClean);
    const tokensSavedPercentage =
      tokensEstimatedRaw > 0 ? Math.round((tokensSaved / tokensEstimatedRaw) * 100) : 0;

    const mergedTags = Array.from(
      new Set(pages.flatMap((p) => p.result.detectedTags))
    );
    const mergedCrms = Array.from(
      new Set(pages.flatMap((p) => p.result.extractedEntities.crms))
    );
    const mergedRqes = Array.from(
      new Set(pages.flatMap((p) => p.result.extractedEntities.rqes))
    );
    const mergedStates = Array.from(
      new Set(pages.flatMap((p) => p.result.extractedEntities.states))
    );

    return {
      url: targetUrl,
      mode,
      title: primaryTitle,
      rawHtmlLength: totalRawHtmlLength,
      cleanMarkdown: combinedMarkdown,
      tokensEstimatedRaw,
      tokensEstimatedClean,
      tokensSavedPercentage,
      detectedTags: mergedTags,
      extractedEntities: {
        extractionCompleted: true,
        crms: mergedCrms,
        rqes: mergedRqes,
        states: mergedStates,
        hasBeforeAfterMention: pages.some((p) => p.result.extractedEntities.hasBeforeAfterMention),
        hasPromotionalPricing: pages.some((p) => p.result.extractedEntities.hasPromotionalPricing),
        hasGuaranteedResultMention: pages.some(
          (p) => p.result.extractedEntities.hasGuaranteedResultMention
        ),
      },
      authSuccess: authMeta?.authSuccess,
      loginDetected: authMeta?.loginDetected,
      authenticatedUrl: authMeta?.authenticatedUrl || pages[0].info.url,
      navigatedPages,
      scrapedPages,
      confirmationsClicked: authMeta?.confirmationsClicked,
    };
  }

  /**
   * Extração com Cheerio (Ultra-rápido, páginas estáticas ou PDFs dinâmicos) com suporte a autenticação autorizada
   * e varredura multipágina das rotas internas quando autenticado.
   */
  private static async scrapeWithCheerio(url: string, auth?: { username?: string; password?: string }): Promise<ScrapeResult> {
    const stepStart = Date.now();
    const headers: Record<string, string> = {
      'User-Agent': DEFAULT_BROWSER_HEADERS['User-Agent'],
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
    };

    if (auth?.username && auth?.password) {
      headers.Authorization = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
    }

    const response = await safeHttpGet(url, {
      responseType: 'arraybuffer',
      timeout: 25000,
      headers,
    });

    const contentType = String(response.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('application/pdf')) {
      return await this.scrapePdf(url);
    }

    const buf = Buffer.from(response.data);
    const rawHtml = TextEncodingSanitizer.decodeBufferWithAutoEncoding(buf, contentType);

    const authSuccess = !!(auth?.username && auth?.password && response.status >= 200 && response.status < 400);
    if (authSuccess) {
      log.info(`✅ [Cheerio] [AUTH_SUCCESS] HTTP Basic Auth autorizada concluída com sucesso para: ${url} (Status: ${response.status})`);
      await this.emitTelemetryEvent({
        type: 'AUTH_SUCCESS',
        loginUrl: url,
        authenticatedUrl: url,
        username: auth?.username,
        loginDetected: false,
        engine: 'CHEERIO',
        timestamp: new Date().toISOString(),
      });
    }

    const firstResult = this.processHtml(url, rawHtml, 'CHEERIO', undefined, { authSuccess });

    if (!authSuccess) {
      const singleNavInfo: NavigatedPageInfo = {
        step: 1,
        url,
        title: firstResult.title,
        statusCode: response.status || 200,
        charsExtracted: firstResult.cleanMarkdown.length,
        linksDiscovered: 0,
        durationMs: Date.now() - stepStart,
      };
      await this.emitTelemetryEvent({
        type: 'PAGE_NAVIGATION',
        step: 1,
        totalQueued: 1,
        url,
        title: firstResult.title,
        statusCode: singleNavInfo.statusCode,
        charsExtracted: singleNavInfo.charsExtracted,
        linksDiscovered: 0,
        durationMs: singleNavInfo.durationMs,
        authenticated: false,
        engine: 'CHEERIO',
        timestamp: new Date().toISOString(),
      });
      return {
        ...firstResult,
        navigatedPages: [singleNavInfo],
      };
    }

    // Varredura multipágina pós-autenticação HTTP Basic em rotas internas da mesma origem
    const visited = new Set<string>([this.normalizeCrawlUrl(url)]);
    const initialLinks = this.discoverSameOriginInternalLinks(url, rawHtml).filter(
      (link) => !visited.has(link)
    );
    const queue = initialLinks.slice(0, MAX_AUTHENTICATED_CRAWL_PAGES - 1);
    queue.forEach((link) => visited.add(link));

    const firstInfo: NavigatedPageInfo = {
      step: 1,
      url,
      title: firstResult.title,
      statusCode: response.status || 200,
      charsExtracted: firstResult.cleanMarkdown.length,
      linksDiscovered: queue.length,
      durationMs: Date.now() - stepStart,
    };

    const collectedPages: Array<{ result: ScrapeResult; info: NavigatedPageInfo }> = [
      { result: firstResult, info: firstInfo },
    ];

    await this.emitTelemetryEvent({
      type: 'PAGE_NAVIGATION',
      step: 1,
      totalQueued: 1 + queue.length,
      url,
      title: firstResult.title,
      statusCode: firstInfo.statusCode,
      charsExtracted: firstInfo.charsExtracted,
      linksDiscovered: firstInfo.linksDiscovered,
      durationMs: firstInfo.durationMs,
      authenticated: true,
      engine: 'CHEERIO',
      timestamp: new Date().toISOString(),
    });

    while (queue.length > 0 && collectedPages.length < MAX_AUTHENTICATED_CRAWL_PAGES) {
      const nextUrl = queue.shift()!;
      const navStart = Date.now();
      const safeCheck = await validateSafeUrlAsync(nextUrl);
      if (!safeCheck.safe) {
        await this.emitTelemetryEvent({
          type: 'NAVIGATION_WARN',
          url: nextUrl,
          reason: `Bloqueio anti-SSRF: ${safeCheck.reason}`,
          timestamp: new Date().toISOString(),
        });
        continue;
      }

      try {
        const subResp = await safeHttpGet(nextUrl, {
          responseType: 'arraybuffer',
          timeout: 18000,
          headers,
        });
        const subCt = String(subResp.headers['content-type'] || '').toLowerCase();
        if (subCt.includes('application/pdf')) continue;
        const subHtml = TextEncodingSanitizer.decodeBufferWithAutoEncoding(
          Buffer.from(subResp.data),
          subCt
        );
        const subResult = this.processHtml(nextUrl, subHtml, 'CHEERIO', undefined, { authSuccess: true });
        if (!subResult.cleanMarkdown.trim()) continue;

        const subLinks = this.discoverSameOriginInternalLinks(nextUrl, subHtml);
        let addedLinks = 0;
        for (const candidate of subLinks) {
          if (
            !visited.has(candidate) &&
            collectedPages.length + queue.length < MAX_AUTHENTICATED_CRAWL_PAGES
          ) {
            visited.add(candidate);
            queue.push(candidate);
            addedLinks++;
          }
        }

        const stepNum = collectedPages.length + 1;
        const subInfo: NavigatedPageInfo = {
          step: stepNum,
          url: nextUrl,
          title: subResult.title,
          statusCode: subResp.status || 200,
          charsExtracted: subResult.cleanMarkdown.length,
          linksDiscovered: addedLinks,
          durationMs: Date.now() - navStart,
        };
        collectedPages.push({ result: subResult, info: subInfo });

        await this.emitTelemetryEvent({
          type: 'PAGE_NAVIGATION',
          step: stepNum,
          totalQueued: collectedPages.length + queue.length,
          url: nextUrl,
          title: subResult.title,
          statusCode: subInfo.statusCode,
          charsExtracted: subInfo.charsExtracted,
          linksDiscovered: addedLinks,
          durationMs: subInfo.durationMs,
          authenticated: true,
          engine: 'CHEERIO',
          timestamp: new Date().toISOString(),
        });
      } catch (navErr: any) {
        await this.emitTelemetryEvent({
          type: 'NAVIGATION_WARN',
          url: nextUrl,
          reason: navErr.message || 'Falha ao navegar na subpágina',
          timestamp: new Date().toISOString(),
        });
      }
    }

    const consolidated = this.consolidateMultiPageResults(url, collectedPages, 'CHEERIO', {
      authSuccess: true,
      authenticatedUrl: url,
    });

    await this.emitTelemetryEvent({
      type: 'CRAWL_SUMMARY',
      targetUrl: url,
      authenticated: true,
      totalPagesVisited: collectedPages.length,
      navigatedPages: consolidated.navigatedPages || [],
      totalChars: consolidated.cleanMarkdown.length,
      engine: 'CHEERIO',
      timestamp: new Date().toISOString(),
    });

    return consolidated;
  }

  /**
   * Extração com Puppeteer Headless (Páginas SPA, React/Vue/Angular) com blindagem anti-SSRF,
   * autenticação em formulário/Basic Auth e varredura multipágina automática das rotas internas pós-login.
   */
  private static async scrapeWithPuppeteer(url: string, auth?: { username?: string; password?: string }): Promise<ScrapeResult> {
    // 1. Verificação SSRF assíncrona pré-navegação com proteção DNS Rebinding
    const targetCheck = await validateSafeUrlAsync(url);
    if (!targetCheck.safe) {
      throw new Error(`SSRF bloqueado: ${targetCheck.reason}`);
    }

    // Importação dinâmica para evitar travar se puppeteer não estiver em ambiente headless restrito
    let browser: any = null;
    let safeProxy: Awaited<ReturnType<typeof startSafeScrapingProxy>> | null = null;
    const closeBrowserAndProxy = async (): Promise<void> => {
      if (browser) {
        const b = browser;
        browser = null;
        try {
          await Promise.race([
            Promise.resolve(b.close()),
            new Promise<void>((resolve) => {
              const t = setTimeout(() => {
                try {
                  b.process?.()?.kill?.('SIGKILL');
                } catch {
                  // Ignora falha ao forçar kill do Chromium
                }
                resolve();
              }, 5000);
              t.unref?.();
            }),
          ]);
        } catch {
          try {
            b.process?.()?.kill?.('SIGKILL');
          } catch {
            // Ignora falha ao forçar kill do Chromium
          }
        }
      }
      if (safeProxy) {
        const sp = safeProxy;
        safeProxy = null;
        await sp.close().catch(() => {});
      }
    };
    try {
      const puppeteerModule = await import('puppeteer');
      const puppeteer = puppeteerModule.default || puppeteerModule;
      safeProxy = await startSafeScrapingProxy();

      const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || undefined;

      browser = await puppeteer.launch({
        headless: true,
        executablePath,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--disable-extensions',
          `--proxy-server=http://127.0.0.1:${safeProxy.port}`,
          '--proxy-bypass-list=<-loopback>',
          '--disable-quic',
        ],
      });

      const page = await browser.newPage();
      await page.setUserAgent(DEFAULT_BROWSER_HEADERS['User-Agent']);
      await page.setViewport({ width: 1280, height: 800 });

      // NOTA ARQUITETURAL: todo o tráfego de rede passa obrigatoriamente pelo safeScrapingProxy
      // (--proxy-server=http://127.0.0.1:${safeProxy.port}, --proxy-bypass-list=<-loopback>), que já valida
      // anti-SSRF + DNS Rebinding em nível de socket. Evitamos habilitar page.setRequestInterception + page.authenticate
      // simultaneamente antes do 1º goto para não travar o pipeline CDP Fetch sobre proxy HTTP (causador de 502).
      const initialStepStart = Date.now();
      let initialGotoResp = await page.goto(url, { waitUntil: 'networkidle2', timeout: 25000 });
      let currentStatusCode = initialGotoResp?.status?.() || 200;

      // Suporte sob demanda à autenticação HTTP Basic/Digest (somente se o servidor responder HTTP 401)
      if (currentStatusCode === 401 && auth?.username && auth?.password) {
        await page.authenticate({ username: auth.username, password: auth.password });
        initialGotoResp = await page.goto(url, { waitUntil: 'networkidle2', timeout: 25000 });
        currentStatusCode = initialGotoResp?.status?.() || 200;
      }

      // Se houver credenciais e formulário web de login for detectado, realiza login e aguarda
      let authSuccess = false;
      let loginDetected = false;
      let authErrorReason: string | undefined;
      let authenticatedEntryUrl = page.url();

      if (auth?.username && auth?.password) {
        if (currentStatusCode >= 400) {
          authErrorReason = `Servidor retornou HTTP ${currentStatusCode} ao carregar ${url}`;
          await this.emitTelemetryEvent({
            type: 'AUTH_FAILED',
            loginUrl: url,
            username: auth.username,
            reason: authErrorReason,
            engine: 'PUPPETEER',
            timestamp: new Date().toISOString(),
          });
        } else {
        try {
          const passwordInput = await page.$('input[type="password"]');
          if (passwordInput) {
            loginDetected = true;
            const initialUrl = page.url();
            log.info(`🔐 [Puppeteer] Formulário de login detectado para ${url}. Submetendo credenciais autorizadas...`);

            // Monitora respostas de APIs de autenticação AJAX (ex.: POST /api/entrar com { ok, redirect, message })
            let apiAuthJson: { status: number; ok?: boolean; redirect?: string; message?: string } | null = null;
            const onAuthResponse = async (res: any) => {
              try {
                const reqMethod = res.request?.()?.method?.() || 'GET';
                const resUrl = String(res.url?.() || '');
                if (
                  reqMethod === 'POST' ||
                  /\/(api\/)?(entrar|login|signin|auth|session)/i.test(resUrl)
                ) {
                  const ct = String(res.headers?.()?.['content-type'] || '').toLowerCase();
                  if (ct.includes('application/json')) {
                    const data = await res.json().catch(() => null);
                    if (data && typeof data === 'object') {
                      apiAuthJson = {
                        status: res.status?.() || 200,
                        ok: data.ok,
                        redirect: typeof data.redirect === 'string' ? data.redirect : undefined,
                        message: typeof data.message === 'string' ? data.message : undefined,
                      };
                    }
                  } else if ((res.status?.() || 200) >= 400) {
                    apiAuthJson = {
                      status: res.status?.() || 401,
                      ok: false,
                      message: `HTTP ${res.status?.()}`,
                    };
                  }
                }
              } catch {
                // Ignora parse de respostas paralelas
              }
            };
            page.on('response', onAuthResponse);

            // Localiza campo de usuário dentro do mesmo <form> primeiro (cobrindo <input name="username"> sem atributo type)
            const userInput = await page.evaluateHandle((pwdEl: any) => {
              const g = globalThis as any;
              const doc = g.document;
              const win = g.window;
              const scope = pwdEl.closest('form') || doc;
              const candidates = Array.from(scope.querySelectorAll('input')) as any[];
              return (
                candidates.find((el) => {
                  if (el === pwdEl) return false;
                  const type = String(el.getAttribute('type') || 'text').toLowerCase();
                  if (['hidden', 'password', 'submit', 'button', 'checkbox', 'radio', 'file', 'reset'].includes(type)) {
                    return false;
                  }
                  const style = win.getComputedStyle(el);
                  return style.display !== 'none' && style.visibility !== 'hidden';
                }) || null
              );
            }, passwordInput);

            const userElement = userInput.asElement ? userInput.asElement() : null;
            const fallbackUserEl =
              userElement ||
              (await page.$(
                'input:not([type]), input[type="text"], input[type="email"], input[name*="user" i], input[name*="login" i], input[name*="email" i], input[name*="cpf" i], input[id*="user" i], input[id*="login" i]'
              ));

            if (fallbackUserEl) {
              await fallbackUserEl.click({ clickCount: 3 }).catch(() => {});
              await fallbackUserEl.press('Backspace').catch(() => {});
              await fallbackUserEl.type(auth.username, { delay: 20 });
              await page.evaluate((el: any) => {
                const Ev = (globalThis as any).Event;
                el.dispatchEvent(new Ev('input', { bubbles: true }));
                el.dispatchEvent(new Ev('change', { bubbles: true }));
              }, fallbackUserEl).catch(() => {});
            }

            await passwordInput.click({ clickCount: 3 }).catch(() => {});
            await passwordInput.press('Backspace').catch(() => {});
            await passwordInput.type(auth.password, { delay: 20 });
            await page.evaluate((el: any) => {
              const Ev = (globalThis as any).Event;
              el.dispatchEvent(new Ev('input', { bubbles: true }));
              el.dispatchEvent(new Ev('change', { bubbles: true }));
            }, passwordInput).catch(() => {});

            // Busca botão de submissão usando seletores CSS válidos + inspeção de texto (sem pseudo-seletor Playwright inválido)
            const submitHandle = await page.evaluateHandle((pwdEl: any) => {
              const doc = (globalThis as any).document;
              const form = pwdEl.closest('form');
              if (form) {
                const direct = form.querySelector('button[type="submit"], input[type="submit"], button:not([type="button"])');
                if (direct) return direct;
              }
              const buttons = Array.from(
                doc.querySelectorAll('button, input[type="submit"], a[role="button"]')
              ) as any[];
              return (
                buttons.find((btn) => {
                  const text = String(btn.innerText || btn.value || btn.textContent || '').trim();
                  return /entrar|login|acessar|sign\s*in|autenticar|continuar/i.test(text);
                }) || null
              );
            }, passwordInput);
            const submitBtn = submitHandle.asElement ? submitHandle.asElement() : null;

            const waitAfterSubmit = Promise.race([
              page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => null),
              page
                .waitForFunction(
                  (prevUrl: string) => {
                    const g = globalThis as any;
                    const errAlert = g.document.querySelector(
                      '.alert-danger, [role="alert"].alert-danger, .login-error, .error-message'
                    );
                    return (
                      g.window.location.href !== prevUrl ||
                      !g.document.querySelector('input[type="password"]') ||
                      Boolean(errAlert && String(errAlert.textContent || '').trim().length > 0)
                    );
                  },
                  { timeout: 15000 },
                  initialUrl
                )
                .catch(() => null),
            ]);

            if (submitBtn) {
              await Promise.all([waitAfterSubmit, submitBtn.click()]);
            } else {
              await Promise.all([waitAfterSubmit, passwordInput.press('Enter')]);
            }

            // Aguarda chamadas AJAX/SPA pós-login e eventual window.location.assign(data.redirect) estabilizarem
            if (typeof page.waitForNetworkIdle === 'function') {
              await page.waitForNetworkIdle({ idleTime: 700, timeout: 10000 }).catch(() => {});
            } else {
              await new Promise((resolve) => setTimeout(resolve, 1200));
            }
            page.off?.('response', onAuthResponse);

            const capturedAuth = apiAuthJson as {
              status: number;
              ok?: boolean;
              redirect?: string;
              message?: string;
            } | null;

            // Se a API de autenticação respondeu { ok: true, redirect: '/...' } mas o navegador ainda não navegou, segue o redirect explicitamente
            if (
              capturedAuth &&
              capturedAuth.ok === true &&
              capturedAuth.redirect &&
              page.url() === initialUrl
            ) {
              try {
                const targetRedirect = new URL(capturedAuth.redirect, url).toString();
                const redirectSafe = await validateSafeUrlAsync(targetRedirect);
                if (redirectSafe.safe) {
                  const redirResp = await page
                    .goto(targetRedirect, { waitUntil: 'networkidle2', timeout: 20000 })
                    .catch(() => null);
                  currentStatusCode = redirResp?.status?.() || 200;
                }
              } catch {
                // Segue com a URL atual
              }
            }

            const postLoginUrl = page.url();
            const remainingPasswordInput = await page.$('input[type="password"]');
            const domAlertError = await page
              .evaluate(() => {
                const doc = (globalThis as any).document;
                const alertEl = doc?.querySelector(
                  '#alertas .alert-danger, .alert-danger, [role="alert"].alert-danger, .error-message'
                );
                return alertEl ? String(alertEl.textContent || '').trim().replace(/\s+/g, ' ') : '';
              })
              .catch(() => '');

            const explicitApiRejected = Boolean(
              capturedAuth && (capturedAuth.status >= 400 || capturedAuth.ok === false)
            );

            if (!explicitApiRejected && (!remainingPasswordInput || postLoginUrl !== initialUrl)) {
              authSuccess = true;
              authenticatedEntryUrl = postLoginUrl;
              log.info(
                `✅ [Puppeteer] [AUTH_SUCCESS] Login efetuado com sucesso na página autorizada: ${postLoginUrl} (Usuário: ${auth.username})`
              );
              await this.emitTelemetryEvent({
                type: 'AUTH_SUCCESS',
                loginUrl: initialUrl,
                authenticatedUrl: postLoginUrl,
                username: auth.username,
                loginDetected: true,
                engine: 'PUPPETEER',
                timestamp: new Date().toISOString(),
              });
            } else {
              const failureReason =
                capturedAuth?.message ||
                domAlertError ||
                'Credenciais recusadas ou formulário de login permaneceu ativo';
              authErrorReason = failureReason;
              log.warn(
                `⚠️ [Puppeteer] Login recusado/incompleto em ${url}: ${failureReason}`
              );
              await this.emitTelemetryEvent({
                type: 'AUTH_FAILED',
                loginUrl: initialUrl,
                username: auth.username,
                reason: failureReason,
                engine: 'PUPPETEER',
                timestamp: new Date().toISOString(),
              });
            }
          } else {
            // Autenticação HTTP Basic ou página autorizada sem formulário de senha inicial
            authSuccess = true;
            authenticatedEntryUrl = page.url();
            await this.emitTelemetryEvent({
              type: 'AUTH_SUCCESS',
              loginUrl: url,
              authenticatedUrl: authenticatedEntryUrl,
              username: auth.username,
              loginDetected: false,
              engine: 'PUPPETEER',
              timestamp: new Date().toISOString(),
            });
          }
        } catch (formAuthErr: any) {
          log.warn(`[Puppeteer] Tentativa de submissão de formulário de login: ${formAuthErr.message}`);
          await this.emitTelemetryEvent({
            type: 'AUTH_FAILED',
            loginUrl: url,
            username: auth.username,
            reason: formAuthErr.message || 'Exceção durante submissão do formulário',
            engine: 'PUPPETEER',
            timestamp: new Date().toISOString(),
          });
        }
        }
      }

      // Expande elementos <details> recolhidos para expor conteúdo técnico de leitura sem submeter formulários
      const expandReadOnlyAccordions = async (): Promise<void> => {
        await page
          .evaluate(() => {
            const doc = (globalThis as any).document;
            if (!doc) return;
            Array.from(doc.querySelectorAll('details')).forEach((d: any) => {
              d.open = true;
            });
          })
          .catch(() => {});
      };

      // Extrai links renderizados no DOM classificando links de linhas de tabelas (TABLE_LINK) vs menus/rotas comuns
      const extractDomLinks = async (): Promise<
        Array<{ href: string; text?: string; inTableRow?: boolean; inTableHeader?: boolean }>
      > => {
        return await page
          .evaluate(() => {
            const doc = (globalThis as any).document;
            if (!doc) return [];
            const elements = Array.from(
              doc.querySelectorAll('a[href], [data-href], [data-url], [role="menuitem"][href]')
            ) as any[];
            return elements.map((el) => {
              const inTableHeader = Boolean(el.closest('thead, th'));
              const inTableRow =
                !inTableHeader &&
                Boolean(el.closest('table tbody, table tr td, [role="row"] [role="cell"]'));
              return {
                href: String(
                  el.getAttribute('href') ||
                    el.getAttribute('data-href') ||
                    el.getAttribute('data-url') ||
                    el.href ||
                    ''
                ).trim(),
                text: String(el.innerText || el.textContent || '')
                  .trim()
                  .replace(/\s+/g, ' '),
                inTableRow,
                inTableHeader,
              };
            });
          })
          .catch(() => []);
      };

      // Detecta e clica em botões de confirmação / termos de ciência / modais de aceite (ex.: /termo "Aceitar e continuar"),
      // marcando checkboxes de aceite obrigatórios e bloqueando estritamente botões destrutivos ou de mutação de negócio.
      const confirmationsClicked: ConfirmationActionInfo[] = [];
      const clickConfirmationGateIfPresent = async (): Promise<{
        clicked: boolean;
        buttonText?: string;
        fromUrl?: string;
        toUrl?: string;
        navigatedOrChanged?: boolean;
      }> => {
        const fromUrl = page.url();
        const beforeHtmlSig = await page
          .evaluate(() => {
            const doc = (globalThis as any).document;
            return `${doc?.title || ''}|${(doc?.body?.innerText || '').length}`;
          })
          .catch(() => '');

        const gateMeta = await page
          .evaluate(() => {
            const g = globalThis as any;
            const doc = g.document;
            const win = g.window;
            if (!doc) return null;

            const allowBtnRegex =
              /(aceitar|concordo|confirmar\s+(acesso|ci[eê]ncia|leitura|termos|uso)|estou\s+ciente|li\s+e\s+aceito|entendi\s+e\s+continuar|prosseguir)/i;
            const denyBtnRegex =
              /(n[aã]o\s+aceit|recusar|negar|cancelar|voltar|fechar|sair|logout|excluir|deletar|remover|finalizar|salvar|alterar|corrigir|importar|sincronizar|assumir|revisar|conferir|protocolo|buscar|filtrar|pesquisar)/i;
            const denyActionRegex =
              /\/(sair|logout|logoff|finalizar|alterar|corrigir|sincronizar|assumir|revisar|conferir|protocolo|delete|excluir|remover)(?:$|\/|\?)/i;

            const buttons = Array.from(
              doc.querySelectorAll(
                'button, input[type="submit"], input[type="button"], a[role="button"], [role="button"]'
              )
            ) as any[];

            for (let idx = 0; idx < buttons.length; idx++) {
              const btn = buttons[idx];
              const style = win?.getComputedStyle ? win.getComputedStyle(btn) : null;
              if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;

              const label = String(btn.innerText || btn.value || btn.textContent || '')
                .trim()
                .replace(/\s+/g, ' ');
              if (!label || label.length > 80) continue;
              if (denyBtnRegex.test(label)) continue;

              const form = btn.closest('form');
              const formAction = String(
                btn.getAttribute('formaction') || (form ? form.getAttribute('action') : '') || ''
              );
              if (formAction && denyActionRegex.test(formAction)) continue;

              if (allowBtnRegex.test(label)) {
                const scope = form || btn.closest('.modal, .card, section, main') || doc;
                const checkboxes = Array.from(
                  scope.querySelectorAll('input[type="checkbox"]')
                ) as any[];
                const checkedLabels: string[] = [];
                for (let cIdx = 0; cIdx < checkboxes.length; cIdx++) {
                  const cb = checkboxes[cIdx];
                  const parentLabel = cb.closest('label');
                  const cbId = cb.getAttribute('id');
                  const forLabel = cbId ? doc.querySelector('label[for="' + cbId + '"]') : null;
                  const cbLabel = String(
                    (parentLabel ? parentLabel.innerText : '') ||
                      (forLabel ? forLabel.innerText : '') ||
                      cb.getAttribute('name') ||
                      'aceite-' + String(cIdx + 1)
                  )
                    .trim()
                    .replace(/\s+/g, ' ');
                  if (!cb.checked) {
                    cb.setAttribute('data-conformia-confirm-cb', String(cIdx));
                    checkedLabels.push(cbLabel);
                  }
                }
                btn.disabled = false;
                btn.setAttribute('data-conformia-confirm-target', String(idx));
                return { idx: String(idx), label, checkedLabels };
              }
            }
            return null;
          })
          .catch((evalErr: any) => {
            log.warn(`[Puppeteer] Erro ao inspecionar gate de confirmação: ${evalErr.message}`);
            return null;
          });

        if (!gateMeta) return { clicked: false };

        try {
          // 1. Marca checkboxes de ciência/aceite ANTES de clicar no botão de confirmação
          const cbs = await page.$$('[data-conformia-confirm-cb]');
          for (const cb of cbs) {
            await cb.click().catch(() => {});
            await page
              .evaluate((el: any) => {
                const Ev = (globalThis as any).Event;
                if (!el.checked) el.checked = true;
                el.dispatchEvent(new Ev('input', { bubbles: true }));
                el.dispatchEvent(new Ev('change', { bubbles: true }));
              }, cb)
              .catch(() => {});
          }

          const targetBtn = await page.$(
            `[data-conformia-confirm-target="${gateMeta.idx}"]`
          );
          if (!targetBtn) return { clicked: false };

          log.info(
            `✅ [Puppeteer] [CONFIRMATION_CLICK] Acionando botão de confirmação "${gateMeta.label}" em ${fromUrl}`
          );

          // Monitora eventual resposta JSON com redirect (ex.: POST /api/termo -> { ok: true, redirect: "/" })
          let confirmApiRedirect: string | undefined;
          const onConfirmResponse = async (res: any) => {
            try {
              if ((res.request?.()?.method?.() || 'GET') === 'POST') {
                const ct = String(res.headers?.()?.['content-type'] || '').toLowerCase();
                if (ct.includes('application/json')) {
                  const data = await res.json().catch(() => null);
                  if (data && data.ok && typeof data.redirect === 'string') {
                    confirmApiRedirect = data.redirect;
                  }
                }
              }
            } catch {
              // Ignora
            }
          };
          page.on('response', onConfirmResponse);

          const waitConfirm = Promise.race([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => null),
            page
              .waitForFunction(
                (prevUrl: string) => (globalThis as any).window.location.href !== prevUrl,
                { timeout: 10000 },
                fromUrl
              )
              .catch(() => null),
          ]);

          await Promise.all([waitConfirm, targetBtn.click()]);
          if (typeof page.waitForNetworkIdle === 'function') {
            await page.waitForNetworkIdle({ idleTime: 600, timeout: 8000 }).catch(() => {});
          } else {
            await new Promise((r) => setTimeout(r, 800));
          }
          page.off?.('response', onConfirmResponse);

          if (confirmApiRedirect && page.url() === fromUrl) {
            const nextDest = new URL(confirmApiRedirect, fromUrl).toString();
            const safeDest = await validateSafeUrlAsync(nextDest);
            if (safeDest.safe) {
              await page.goto(nextDest, { waitUntil: 'networkidle2', timeout: 15000 }).catch(() => null);
            }
          }

          const toUrl = page.url();
          const afterHtmlSig = await page
            .evaluate(() => {
              const doc = (globalThis as any).document;
              return `${doc?.title || ''}|${(doc?.body?.innerText || '').length}`;
            })
            .catch(() => '');

          const actionInfo: ConfirmationActionInfo = {
            fromUrl,
            toUrl,
            buttonText: gateMeta.label,
            checkboxesChecked: gateMeta.checkedLabels,
            timestamp: new Date().toISOString(),
          };
          confirmationsClicked.push(actionInfo);

          await this.emitTelemetryEvent({
            type: 'CONFIRMATION_CLICK',
            fromUrl,
            toUrl,
            buttonText: gateMeta.label,
            checkboxesChecked: gateMeta.checkedLabels,
            timestamp: actionInfo.timestamp,
          });

          return {
            clicked: true,
            buttonText: gateMeta.label,
            fromUrl,
            toUrl,
            navigatedOrChanged: toUrl !== fromUrl || afterHtmlSig !== beforeHtmlSig,
          };
        } catch (confirmErr: any) {
          log.warn(
            `⚠️ [Puppeteer] Falha ao clicar botão de confirmação "${gateMeta.label}": ${confirmErr.message}`
          );
          return { clicked: false };
        }
      };

      await expandReadOnlyAccordions();
      const landingUrl = page.url();
      const landingHtml = await page.content();
      const landingResult = this.processHtml(landingUrl, landingHtml, 'PUPPETEER', undefined, {
        authSuccess,
        loginDetected,
      });

      // Se não houve sessão autenticada ativa, retorna a extração simples registrando a navegação da página inicial
      if (!authSuccess) {
        const singleInfo: NavigatedPageInfo = {
          step: 1,
          url: landingUrl,
          title: landingResult.title,
          statusCode: currentStatusCode,
          charsExtracted: landingResult.cleanMarkdown.length,
          linksDiscovered: 0,
          origin: 'INITIAL',
          durationMs: Date.now() - initialStepStart,
        };
        await this.emitTelemetryEvent({
          type: 'PAGE_NAVIGATION',
          step: 1,
          totalQueued: 1,
          url: landingUrl,
          title: landingResult.title,
          statusCode: singleInfo.statusCode,
          charsExtracted: singleInfo.charsExtracted,
          linksDiscovered: 0,
          origin: 'INITIAL',
          durationMs: singleInfo.durationMs,
          authenticated: false,
          engine: 'PUPPETEER',
          timestamp: new Date().toISOString(),
        });

        await closeBrowserAndProxy();
        return {
          ...landingResult,
          url,
          authErrorReason,
          navigatedPages: [singleInfo],
        };
      }

      // 2. Varredura multipágina pós-login com suporte a:
      //    a) Clique automático em botões de confirmação/termos (ex.: /termo -> /)
      //    b) Clique prioritário em todos os links de linhas de tabelas (ex.: /caso/22, /caso/20, ...)
      //    c) Registro detalhado na Telemetria de cada tela varrida!
      type QueuedRoute = {
        url: string;
        label: string;
        origin: NavigationOrigin;
        isQueryVariant?: boolean;
      };

      const visited = new Set<string>([
        this.normalizeCrawlUrl(url),
        this.normalizeCrawlUrl(landingUrl),
      ]);
      const queue: QueuedRoute[] = [];
      const collectedPages: Array<{ result: ScrapeResult; info: NavigatedPageInfo }> = [];

      const enqueueLinksFromCurrentDom = async (currentPageUrl: string, currentTitle: string) => {
        const domLinks = await extractDomLinks();
        const prioritized = this.discoverPrioritizedInternalLinks(currentPageUrl, domLinks);
        const newTableLinks: Array<{ url: string; label: string }> = [];
        let newlyQueued = 0;

        for (const item of prioritized) {
          if (visited.has(item.url)) continue;
          if (collectedPages.length + 1 + queue.length >= MAX_AUTHENTICATED_CRAWL_PAGES) {
            // Se a fila atingiu o teto, permite que TABLE_LINK ou nova tela de path distinto substitua filtros de query (?card=...)
            if (item.origin === 'TABLE_LINK' || !item.isQueryVariant) {
              const queryIdx = queue.findIndex((q) => q.isQueryVariant);
              if (queryIdx !== -1) {
                queue.splice(queryIdx, 1);
              } else {
                continue;
              }
            } else {
              continue;
            }
          }
          visited.add(item.url);
          const entry: QueuedRoute = {
            url: item.url,
            label: item.label,
            origin: item.origin,
            isQueryVariant: item.isQueryVariant,
          };
          if (item.origin === 'TABLE_LINK') {
            const insertIdx = queue.findIndex(
              (q) => q.origin !== 'CONFIRMATION_BUTTON' && q.origin !== 'TABLE_LINK'
            );
            if (insertIdx === -1) queue.push(entry);
            else queue.splice(insertIdx, 0, entry);
            newTableLinks.push({ url: item.url, label: item.label });
          } else if (!item.isQueryVariant) {
            const insertIdx = queue.findIndex((q) => Boolean(q.isQueryVariant));
            if (insertIdx === -1) queue.push(entry);
            else queue.splice(insertIdx, 0, entry);
          } else {
            queue.push(entry);
          }
          newlyQueued++;
        }

        if (newTableLinks.length > 0) {
          await this.emitTelemetryEvent({
            type: 'TABLE_LINKS_DISCOVERED',
            pageUrl: currentPageUrl,
            pageTitle: currentTitle,
            tableLinks: newTableLinks,
            timestamp: new Date().toISOString(),
          });
        }

        return { newlyQueued, tableLinksCount: newTableLinks.length };
      };

      // Registra a Tela #1 (entrada pós-login, ex.: /termo ou /painel)
      const landingLinksMeta = await enqueueLinksFromCurrentDom(landingUrl, landingResult.title);
      const landingInfo: NavigatedPageInfo = {
        step: 1,
        url: landingUrl,
        title: landingResult.title,
        statusCode: currentStatusCode,
        charsExtracted: landingResult.cleanMarkdown.length,
        linksDiscovered: landingLinksMeta.newlyQueued,
        tableLinksCount: landingLinksMeta.tableLinksCount,
        origin: loginDetected ? 'POST_LOGIN' : 'INITIAL',
        detectedTags: landingResult.detectedTags,
        durationMs: Date.now() - initialStepStart,
      };
      collectedPages.push({ result: landingResult, info: landingInfo });

      await this.emitTelemetryEvent({
        type: 'PAGE_NAVIGATION',
        step: 1,
        totalQueued: 1 + queue.length,
        url: landingUrl,
        title: landingResult.title,
        statusCode: landingInfo.statusCode,
        charsExtracted: landingInfo.charsExtracted,
        linksDiscovered: landingInfo.linksDiscovered,
        tableLinksCount: landingInfo.tableLinksCount,
        origin: landingInfo.origin,
        detectedTags: landingResult.detectedTags,
        durationMs: landingInfo.durationMs,
        authenticated: true,
        engine: 'PUPPETEER',
        timestamp: new Date().toISOString(),
      });

      // Verifica na Tela #1 se há botão de confirmação/termo (ex.: "Aceitar e continuar" em /termo)
      const gateOnLanding = await clickConfirmationGateIfPresent();
      if (gateOnLanding.clicked && gateOnLanding.toUrl) {
        landingInfo.confirmationClicked = gateOnLanding.buttonText;
        const postConfirmStart = Date.now();
        await expandReadOnlyAccordions();
        const postConfirmUrl = page.url();
        const normPostConfirm = this.normalizeCrawlUrl(postConfirmUrl);
        visited.add(normPostConfirm);
        // Remove da fila se o link raiz '/' já havia sido enfileirado antes do aceite do termo
        const existingQueueIdx = queue.findIndex((q) => q.url === normPostConfirm);
        if (existingQueueIdx !== -1) {
          queue.splice(existingQueueIdx, 1);
        }
        authenticatedEntryUrl = postConfirmUrl;

        const postConfirmHtml = await page.content();
        const postConfirmResult = this.processHtml(
          postConfirmUrl,
          postConfirmHtml,
          'PUPPETEER',
          undefined,
          { authSuccess: true, loginDetected }
        );

        const postConfirmLinksMeta = await enqueueLinksFromCurrentDom(
          postConfirmUrl,
          postConfirmResult.title
        );
        const stepNum = collectedPages.length + 1;
        const postConfirmInfo: NavigatedPageInfo = {
          step: stepNum,
          url: postConfirmUrl,
          title: postConfirmResult.title,
          statusCode: 200,
          charsExtracted: postConfirmResult.cleanMarkdown.length,
          linksDiscovered: postConfirmLinksMeta.newlyQueued,
          tableLinksCount: postConfirmLinksMeta.tableLinksCount,
          origin: 'CONFIRMATION_BUTTON',
          linkLabel: gateOnLanding.buttonText,
          detectedTags: postConfirmResult.detectedTags,
          durationMs: Date.now() - postConfirmStart,
        };
        collectedPages.push({ result: postConfirmResult, info: postConfirmInfo });

        await this.emitTelemetryEvent({
          type: 'PAGE_NAVIGATION',
          step: stepNum,
          totalQueued: collectedPages.length + queue.length,
          url: postConfirmUrl,
          title: postConfirmResult.title,
          statusCode: 200,
          charsExtracted: postConfirmInfo.charsExtracted,
          linksDiscovered: postConfirmInfo.linksDiscovered,
          tableLinksCount: postConfirmInfo.tableLinksCount,
          origin: 'CONFIRMATION_BUTTON',
          linkLabel: gateOnLanding.buttonText,
          detectedTags: postConfirmResult.detectedTags,
          durationMs: postConfirmInfo.durationMs,
          authenticated: true,
          engine: 'PUPPETEER',
          timestamp: new Date().toISOString(),
        });
      }

      // 3. Percorre a fila priorizada (1º Links de Tabelas -> 2º Rotas Internas -> 3º Filtros)
      while (queue.length > 0 && collectedPages.length < MAX_AUTHENTICATED_CRAWL_PAGES) {
        const nextItem = queue.shift()!;
        const nextUrl = nextItem.url;
        const stepStart = Date.now();

        const safeCheck = await validateSafeUrlAsync(nextUrl);
        if (!safeCheck.safe) {
          await this.emitTelemetryEvent({
            type: 'NAVIGATION_WARN',
            url: nextUrl,
            reason: `Bloqueio anti-SSRF na subpágina: ${safeCheck.reason}`,
            timestamp: new Date().toISOString(),
          });
          continue;
        }

        try {
          log.info(
            `🧭 [Puppeteer] [NAVIGATION] Varrendo tela [${collectedPages.length + 1}/${collectedPages.length + 1 + queue.length}] (${nextItem.origin}): ${nextUrl}`
          );
          let subResp: any = null;
          try {
            subResp = await page.goto(nextUrl, {
              waitUntil: 'networkidle2',
              timeout: 20000,
            });
          } catch (gotoErr: any) {
            // Se o timeout de networkidle2 ocorreu mas o DOM da subpágina já carregou, aproveita a renderização obtida
            const landedOnTarget =
              this.normalizeCrawlUrl(page.url()) === this.normalizeCrawlUrl(nextUrl);
            if (!landedOnTarget) {
              throw gotoErr;
            }
          }
          if (typeof page.waitForNetworkIdle === 'function') {
            await page.waitForNetworkIdle({ idleTime: 400, timeout: 4000 }).catch(() => {});
          }

          const respContentType = String(
            subResp?.headers?.()?.['content-type'] || ''
          ).toLowerCase();
          if (respContentType.includes('application/pdf') || respContentType.includes('octet-stream')) {
            await this.emitTelemetryEvent({
              type: 'NAVIGATION_WARN',
              url: nextUrl,
              reason: `Stream binário (${respContentType}) ignorado na varredura HTML`,
              timestamp: new Date().toISOString(),
            });
            continue;
          }

          const finalSubUrl = page.url();
          const normalizedFinalSubUrl = this.normalizeCrawlUrl(finalSubUrl);
          visited.add(normalizedFinalSubUrl);

          const statusCode = subResp?.status?.() || 200;
          if (statusCode >= 400) {
            await this.emitTelemetryEvent({
              type: 'NAVIGATION_WARN',
              url: nextUrl,
              reason: `Resposta HTTP ${statusCode} ao navegar na rota interna`,
              timestamp: new Date().toISOString(),
            });
            continue;
          }

          // Verifica se a rota expirou a sessão ou redirecionou de volta para tela de login
          const pwdInputAgain = loginDetected ? await page.$('input[type="password"]') : null;
          if (pwdInputAgain && /(?:^|\/)(login|signin|sign-in|entrar)(?:$|\/|\?)/i.test(new URL(finalSubUrl).pathname)) {
            await this.emitTelemetryEvent({
              type: 'NAVIGATION_WARN',
              url: nextUrl,
              reason: `Rota redirecionou para formulário de login (${finalSubUrl}) — ignorada`,
              timestamp: new Date().toISOString(),
            });
            continue;
          }

          await expandReadOnlyAccordions();
          let subHtml = await page.content();
          let effectiveSubUrl = finalSubUrl;

          // Se a subpágina também apresentar um modal/termo de confirmação bloqueante, clica e captura o conteúdo liberado
          const subGate = await clickConfirmationGateIfPresent();
          if (subGate.clicked && subGate.navigatedOrChanged) {
            await expandReadOnlyAccordions();
            effectiveSubUrl = page.url();
            visited.add(this.normalizeCrawlUrl(effectiveSubUrl));
            subHtml = await page.content();
          }

          const subResult = this.processHtml(effectiveSubUrl, subHtml, 'PUPPETEER', undefined, {
            authSuccess: true,
            loginDetected,
          });

          const subLinksMeta = await enqueueLinksFromCurrentDom(
            effectiveSubUrl,
            subResult.title
          );

          const stepNum = collectedPages.length + 1;
          const subInfo: NavigatedPageInfo = {
            step: stepNum,
            url: effectiveSubUrl,
            title: subResult.title,
            statusCode,
            charsExtracted: subResult.cleanMarkdown.length,
            linksDiscovered: subLinksMeta.newlyQueued,
            tableLinksCount: subLinksMeta.tableLinksCount,
            origin: nextItem.origin,
            linkLabel: nextItem.label,
            detectedTags: subResult.detectedTags,
            ...(subGate.clicked ? { confirmationClicked: subGate.buttonText } : {}),
            durationMs: Date.now() - stepStart,
          };
          collectedPages.push({ result: subResult, info: subInfo });

          await this.emitTelemetryEvent({
            type: 'PAGE_NAVIGATION',
            step: stepNum,
            totalQueued: collectedPages.length + queue.length,
            url: effectiveSubUrl,
            title: subResult.title,
            statusCode,
            charsExtracted: subInfo.charsExtracted,
            linksDiscovered: subInfo.linksDiscovered,
            tableLinksCount: subInfo.tableLinksCount,
            origin: nextItem.origin,
            linkLabel: nextItem.label,
            detectedTags: subResult.detectedTags,
            durationMs: subInfo.durationMs,
            authenticated: true,
            engine: 'PUPPETEER',
            timestamp: new Date().toISOString(),
          });
        } catch (subErr: any) {
          log.warn(`⚠️ [Puppeteer] Falha ao varrer subpágina ${nextUrl}: ${subErr.message}`);
          await this.emitTelemetryEvent({
            type: 'NAVIGATION_WARN',
            url: nextUrl,
            reason: subErr.message || 'Erro de navegação na subpágina',
            timestamp: new Date().toISOString(),
          });
        }
      }

      await closeBrowserAndProxy();

      const consolidated = this.consolidateMultiPageResults(url, collectedPages, 'PUPPETEER', {
        authSuccess,
        loginDetected,
        authenticatedUrl: authenticatedEntryUrl,
        confirmationsClicked,
      });

      await this.emitTelemetryEvent({
        type: 'CRAWL_SUMMARY',
        targetUrl: url,
        authenticated: authSuccess,
        totalPagesVisited: collectedPages.length,
        navigatedPages: consolidated.navigatedPages || [],
        confirmationsClicked,
        totalChars: consolidated.cleanMarkdown.length,
        engine: 'PUPPETEER',
        timestamp: new Date().toISOString(),
      });

      return consolidated;
    } catch (err: any) {
      await closeBrowserAndProxy();
      if (err.message && err.message.includes('SSRF bloqueado')) {
        throw err;
      }
      log.warn({ error: err.message }, '[Puppeteer] Falha na execução headless, recorrendo ao Cheerio');
      return await this.scrapeWithCheerio(url, auth);
    }
  }

  /**
   * Extração via Firecrawl API (quando configurada chave) ou fallback (C07)
   */
  private static async scrapeWithFirecrawl(url: string): Promise<ScrapeResult> {
    const targetCheck = await validateSafeUrlAsync(url);
    if (!targetCheck.safe) {
      throw new Error(`SSRF bloqueado: ${targetCheck.reason}`);
    }

    if (!env.FIRECRAWL_API_KEY) {
      log.info('[Firecrawl] Chave não configurada, executando Cheerio otimizado.');
      return await this.scrapeWithCheerio(url);
    }

    try {
      const response = await axios.post(
        'https://api.firecrawl.dev/v1/scrape',
        { url, formats: ['markdown', 'html'] },
        {
          headers: {
            Authorization: `Bearer ${env.FIRECRAWL_API_KEY}`,
            'Content-Type': 'application/json',
          },
          timeout: 20000,
        }
      );

      const data = response.data?.data;
      const markdown = data?.markdown || '';
      const html = data?.html || '';

      return this.processHtml(url, html || markdown, 'FIRECRAWL', markdown);
    } catch (err: any) {
      log.warn({ error: err.message }, '[Firecrawl] Falha na chamada da API Firecrawl, fallback para Cheerio');
      return await this.scrapeWithCheerio(url);
    }
  }

  /**
   * Extração via Protocolo MCP (Model Context Protocol) com validação anti-SSRF (C07)
   */
  private static async scrapeWithMcp(url: string): Promise<ScrapeResult> {
    const targetCheck = await validateSafeUrlAsync(url);
    if (!targetCheck.safe) {
      throw new Error(`SSRF bloqueado: ${targetCheck.reason}`);
    }

    if (env.MCP_SERVER_URL) {
      const mcpCheck = validateSafeUrl(env.MCP_SERVER_URL);
      if (!mcpCheck.safe) {
        throw new Error(`SSRF bloqueado no servidor MCP: ${mcpCheck.reason}`);
      }
    }

    try {
      const response = await axios.post(
        `${env.MCP_SERVER_URL}/tools/fetch_page`,
        { url },
        { timeout: 15000 }
      );
      const content = response.data?.content || '';
      return this.processHtml(url, content, 'MCP');
    } catch (err: any) {
      log.warn({ error: err.message }, '[MCP] Falha na chamada MCP, fallback para Cheerio');
      return await this.scrapeWithCheerio(url);
    }
  }

  /**
   * Sanitização rigorosa de HTML e extração estruturada de entidades deontológicas
   */
  public static processHtml(
    url: string,
    rawHtml: string,
    mode: ExtractionMode,
    precomputedMarkdown?: string,
    authMeta?: { authSuccess?: boolean; loginDetected?: boolean }
  ): ScrapeResult {
    const $ = cheerio.load(rawHtml);

    // 1. Remover elementos indesejados e pesados
    $(
      'script, style, svg, iframe, noscript, header nav, footer ul.social-icons, link[rel="stylesheet"], .advertisement, #cookie-banner, .popup'
    ).remove();

    // 2. Extrair título
    const title = $('title').text().trim() || $('h1').first().text().trim() || 'Página sem título';

    // 3. Montar Markdown Limpo (caso não venha do Firecrawl)
    let cleanMarkdown = precomputedMarkdown || '';
    if (!cleanMarkdown) {
      const parts: string[] = [];

      parts.push(`# ${title}\n`);

      // Títulos e subtítulos
      $('h1, h2, h3, h4').each((_, el) => {
        const tag = (el as any).name;
        const text = $(el).text().trim();
        if (text) {
          const hashes = tag === 'h1' ? '#' : tag === 'h2' ? '##' : tag === 'h3' ? '###' : '####';
          parts.push(`\n${hashes} ${text}\n`);
        }
      });

      // Parágrafos e listas
      $('p, li').each((_, el) => {
        const text = $(el).text().trim().replace(/\s+/g, ' ');
        if (text.length > 10) {
          parts.push(`${text}\n`);
        }
      });

      // Tabelas e painéis internos (comuns em sistemas médicos autenticados pós-login)
      $('table tr').each((_, tr) => {
        const cells: string[] = [];
        $(tr)
          .find('th, td')
          .each((__, cell) => {
            const cellText = $(cell).text().trim().replace(/\s+/g, ' ');
            if (cellText) cells.push(cellText);
          });
        if (cells.length > 0) {
          parts.push(`| ${cells.join(' | ')} |\n`);
        }
      });

      // Definições, blocos de transcrição clínica e alertas regulatórios (<dt>/<dd>, <pre>, <blockquote>)
      $('dl').each((_, dl) => {
        $(dl)
          .find('dt')
          .each((__, dt) => {
            const k = $(dt).text().trim().replace(/\s+/g, ' ');
            const v = $(dt).next('dd').text().trim().replace(/\s+/g, ' ');
            if (k && v) parts.push(`- **${k}**: ${v}\n`);
          });
      });
      $('pre, blockquote').each((_, el) => {
        const text = $(el).text().trim().replace(/\s+/g, ' ');
        if (text.length > 15) {
          parts.push(`${text}\n`);
        }
      });

      // Fallback para painéis/cards baseados em div/section quando há poucos <p>/<li>
      if (parts.length <= 5) {
        $('main section, article, .card-body, .card, .alert, dd').each((_, el) => {
          const text = $(el).text().trim().replace(/\s+/g, ' ');
          if (text.length > 15) {
            parts.push(`${text}\n`);
          }
        });
      }

      // Atributos de imagens (relevante para auditoria de Antes e Depois)
      $('img').each((_, el) => {
        const alt = $(el).attr('alt') || '';
        const src = $(el).attr('src') || '';
        if (alt || src.toLowerCase().includes('antes') || src.toLowerCase().includes('depois')) {
          parts.push(`![Imagem Médica: ${alt}](${src})\n`);
        }
      });

      cleanMarkdown = parts.join('\n');
    }

    // 4. Detecção de Entidades Deontológicas via Regex
    const extractedEntities = this.extractEntities(cleanMarkdown, rawHtml);

    // 5. Métricas de economia de tokens
    const tokensEstimatedRaw = Math.ceil(rawHtml.length / 4);
    const tokensEstimatedClean = Math.ceil(cleanMarkdown.length / 4);
    const tokensSaved = Math.max(0, tokensEstimatedRaw - tokensEstimatedClean);
    const tokensSavedPercentage =
      tokensEstimatedRaw > 0 ? Math.round((tokensSaved / tokensEstimatedRaw) * 100) : 0;

    // 6. Detecção e Auto-Tagging Regulatória (CFM, LGPD, ANVISA, ANS)
    const detectedTags = this.detectRegulatoryTags(cleanMarkdown, rawHtml);

    // 7. Sanitização e Reparo Universal de Acentuação e Encoding (Anti-Mojibake)
    const sanitizedTitle = TextEncodingSanitizer.sanitizeAndRepairText(title);
    const sanitizedCleanMarkdown = TextEncodingSanitizer.sanitizeAndRepairText(cleanMarkdown);

    return {
      url,
      mode,
      title: sanitizedTitle,
      rawHtmlLength: rawHtml.length,
      cleanMarkdown: sanitizedCleanMarkdown,
      tokensEstimatedRaw,
      tokensEstimatedClean,
      tokensSavedPercentage,
      detectedTags,
      extractedEntities,
      authSuccess: authMeta?.authSuccess,
      loginDetected: authMeta?.loginDetected,
    };
  }

  /**
   * Classificador Deontológico Heurístico de Tags:
   * CFM (Médico), LGPD (Dados), ANVISA (Sanitário), ANS (Saúde Suplementar)
   */
  public static detectRegulatoryTags(cleanMarkdown: string, rawHtml: string): string[] {
    const textLower = (cleanMarkdown + ' ' + rawHtml).toLowerCase();
    const tags: string[] = [];

    // Tag CFM (Médico)
    const cfmSignals = [
      'crm',
      'rqe',
      'médic',
      'dermatolog',
      'cirurgi',
      'cardiolog',
      'ortoped',
      'pediatr',
      'consulta',
      'antes e depois',
      'antes/depois',
      'paciente',
      'tratamento',
      'prescrição',
    ];
    if (cfmSignals.some((sig) => textLower.includes(sig))) {
      tags.push('CFM');
    }

    // Tag LGPD (Dados e Privacidade)
    const lgpdSignals = [
      'privacidade',
      'lgpd',
      'dados pessoais',
      'consentimento',
      'termo de uso',
      'cookies',
      'agendar online',
      'agendamento',
      'formulário',
      'input',
      'fale conosco',
      'cadastre-se',
    ];
    if (lgpdSignals.some((sig) => textLower.includes(sig))) {
      tags.push('LGPD');
    }

    // Tag ANVISA (Vigilância Sanitária e Produtos)
    const anvisSignals = [
      'anvisa',
      'medicamento',
      'remédio',
      'tarja vermelha',
      'tarja preta',
      'toxina botulínica',
      'botox',
      'fármaco',
      'ácido hialurônico',
      'efeito terapêutico',
      'substância',
      'cosmético',
    ];
    if (anvisSignals.some((sig) => textLower.includes(sig))) {
      tags.push('ANVISA');
    }

    // Tag ANS (Saúde Suplementar e Planos)
    const ansSignals = [
      'ans',
      'plano de saúde',
      'convênio',
      'operadora',
      'unimed',
      'bradesco saúde',
      'sulamérica',
      'amil',
      'rede credenciada',
      'carência',
      'reembolso',
      'rol de procedimentos',
    ];
    if (ansSignals.some((sig) => textLower.includes(sig))) {
      tags.push('ANS');
    }

    // Tag PUBLICIDADE (Publicidade Médica e Vedação ao Sensacionalismo/Mercantilismo)
    const publicidadeSignals = [
      'antes e depois',
      'antes/depois',
      'preço promocional',
      'preco promocional',
      'desconto',
      'promoção',
      'promocao',
      'resultado garantido',
      'cura garantida',
      'o melhor médico',
      'a melhor clínica',
      'sorteio',
      'consórcio',
      'consorcio',
      'black friday',
      'sensacionalista',
      'publicidade',
      'propaganda',
    ];
    if (publicidadeSignals.some((sig) => textLower.includes(sig))) {
      tags.push('PUBLICIDADE');
    }

    // Tag TELEMEDICINA (Saúde Digital e Atendimento Remoto)
    const telemedicinaSignals = [
      'telemedicina',
      'teleconsulta',
      'consulta online',
      'atendimento remoto',
      'prescrição eletrônica',
      'prescricao eletronica',
      'receita digital',
      'teleatendimento',
    ];
    if (telemedicinaSignals.some((sig) => textLower.includes(sig))) {
      tags.push('TELEMEDICINA');
    }

    // --- 2. ESPECIALIDADES MÉDICAS GRANULARES (ALINHADAS COM O CATÁLOGO E NORMAS) ---
    if (textLower.includes('dermatolog')) {
      tags.push('DERMATOLOGIA');
    }
    if (textLower.includes('cirurgi')) {
      tags.push('CIRURGIA');
    }
    if (textLower.includes('pediatr')) {
      tags.push('PEDIATRIA');
    }
    if (textLower.includes('cardiolog')) {
      tags.push('CARDIOLOGIA');
    }
    if (textLower.includes('oftalmolog')) {
      tags.push('OFTALMOLOGIA');
    }
    if (textLower.includes('ortoped')) {
      tags.push('ORTOPEDIA');
    }
    if (textLower.includes('ginecolog') || textLower.includes('obstetr')) {
      tags.push('GINECOLOGIA');
    }
    if (textLower.includes('psiquiatr')) {
      tags.push('PSIQUIATRIA');
    }

    // --- 3. GATILHOS DEONTOLÓGICOS DE PUBLICIDADE, IMAGEM E PROMESSA DE RESULTADO ---
    if (
      textLower.includes('transformação') ||
      textLower.includes('transformacao') ||
      textLower.includes('transforme seu')
    ) {
      tags.push('TRANSFORMAÇÃO');
    }
    if (
      textLower.includes('antes e depois') ||
      textLower.includes('antes/depois') ||
      textLower.includes('before and after')
    ) {
      tags.push('ANTES E DEPOIS');
    }
    if (textLower.includes('fotos comparativas') || textLower.includes('foto comparativa')) {
      tags.push('FOTOS COMPARATIVAS');
    }
    if (
      textLower.includes('resultado garantido') ||
      textLower.includes('100% garantido') ||
      textLower.includes('garantia de resultado')
    ) {
      tags.push('GARANTIDO');
      tags.push('PROMESSA');
    }
    if (textLower.includes('cura definitiva')) {
      tags.push('CURA DEFINITIVA');
      tags.push('PROMESSA');
    }
    if (textLower.includes('o melhor médico') || textLower.includes('o melhor') || textLower.includes('a melhor clínica')) {
      tags.push('O MELHOR');
    }
    if (textLower.includes('infalível') || textLower.includes('infalivel')) {
      tags.push('INFALÍVEL');
      tags.push('PROMESSA');
    }

    // --- 4. GATILHOS DE MERCANTILIZAÇÃO, PREÇO E PROMOÇÃO ---
    if (textLower.includes('promoção') || textLower.includes('promocao')) {
      tags.push('PROMOÇÃO');
    }
    if (textLower.includes('desconto')) {
      tags.push('DESCONTO');
    }
    if (textLower.includes('black friday')) {
      tags.push('BLACK FRIDAY');
    }
    if (textLower.includes('sorteio')) {
      tags.push('SORTEIO');
    }
    if (textLower.includes('consórcio') || textLower.includes('consorcio')) {
      tags.push('CONSÓRCIO');
    }
    if (textLower.includes('cupom')) {
      tags.push('CUPOM');
    }
    if (textLower.includes('combo')) {
      tags.push('COMBO');
    }

    // --- 5. IDENTIFICAÇÃO E QUALIFICAÇÃO PROFISSIONAL ---
    if (/\brqe\b/i.test(textLower) || textLower.includes('registro de qualificação')) {
      tags.push('RQE');
      tags.push('ESPECIALIDADE');
    }
    if (/\bcrm\b/i.test(textLower)) {
      tags.push('CRM');
    }

    // --- 6. PRODUTOS E PROCEDIMENTOS REGULADOS ---
    if (textLower.includes('botox') || textLower.includes('toxina botulínica')) {
      tags.push('BOTOX');
    }
    if (textLower.includes('ácido hialurônico') || textLower.includes('acido hialuronico')) {
      tags.push('ÁCIDO HIALURÔNICO');
    }

    // Marque somente quando a própria norma estiver explicitamente revogada.
    if (isExplicitlyRevokedNormShared(cleanMarkdown, rawHtml)) {
      tags.push('REVOGADO');
    }

    // Padrão mínimo: se nenhuma específica bater, assume CFM por ser plataforma deontológica de saúde
    const thematicTags = tags.filter((t) => t !== 'REVOGADO');
    if (thematicTags.length === 0) {
      tags.push('CFM');
    }

    return Array.from(new Set(tags));
  }
}
