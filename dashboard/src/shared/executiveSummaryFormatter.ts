export interface PageSummaryInput {
  step?: number;
  url: string;
  title: string;
  verdict: string;
  score: number;
  summary: string;
  violationsCount?: number;
  violationSignatures?: string[];
}

const GENERIC_NO_VIOLATION_REGEX =
  /\bn[aã]o\s+(?:foram\s+identificadas?|foi\s+identificada|apresenta|contendo\s+qualquer|se\s+identificaram|h[aá]|houve)\s+(?:nenhuma\s+|quaisquer\s+)?(?:viola[cç][oõ]es|infra[cç][oõ]es|desacordos?|n[aã]o\s+conformidades|desvios|irregularidades)\b/i;

const GENERIC_PREAMBLE_REGEX =
  /^(?:o\s+conte[uú]do\s+(?:auditado|analisado|extra[ií]do)|a\s+(?:p[aá]gina|tela|interface|rota)\s+(?:auditada|analisada))\s+(?:refere-se\s+a\s+|consiste\s+em\s+|trata-se\s+de\s+|trata\s+de\s+|apresenta-se\s+como\s+)(?:uma?\s+)?/i;

function normalizeForComparison(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeSignificant(text: string): Set<string> {
  const stopWords = new Set([
    'de', 'da', 'do', 'das', 'dos', 'em', 'na', 'no', 'nas', 'nos', 'para', 'por',
    'com', 'sem', 'sob', 'sobre', 'entre', 'que', 'uma', 'um', 'uns', 'umas', 'ao',
    'aos', 'as', 'os', 'ou', 'se', 'foi', 'foram', 'ser', 'sao', 'esta', 'este',
  ]);
  const words = normalizeForComparison(text)
    .split(' ')
    .filter((w) => w.length > 2 && !stopWords.has(w));
  return new Set(words);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function capitalizeFirst(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function splitSentences(text: string): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];

  // Protege abreviações jurídicas/médicas comuns antes de quebrar sentenças
  const protectedText = cleaned
    .replace(/\b(Art|Arts|Inc|Par|Res|Dr|Dra|Sr|Sra|Prof|nº|n°|cap)\.\s+/gi, '$1__DOT__ ');

  const rawParts = protectedText.split(/(?<=[.!?])\s+(?=[A-ZÁÀÂÃÉÊÍÓÔÕÚÇ\[])/);
  return rawParts
    .map((p) => p.replace(/__DOT__/g, '.').trim())
    .filter((p) => p.length > 0);
}

function deduplicateGuardrailTags(text: string): string {
  const tagRegex = /\[Guardrails Anti-Alucinação:\s*\d+\s*alucinação\(ões\)\s*expurgada\(s\)\]\.?/gi;
  const matches = text.match(tagRegex);
  if (!matches || matches.length <= 1) return text;
  let seen = false;
  return text
    .replace(tagRegex, (m) => {
      if (!seen) {
        seen = true;
        return m;
      }
      return '';
    })
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function deduplicateSinglePageSummary(rawSummary: string): string {
  if (!rawSummary || typeof rawSummary !== 'string') return '';
  const withoutDupGuardrails = deduplicateGuardrailTags(rawSummary.trim());

  // Preserva parágrafos explícitos caso já existam, deduplicando sentenças globalmente
  const rawParagraphs = withoutDupGuardrails
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const seenFingerprints: Array<{ norm: string; tokens: Set<string> }> = [];
  const cleanParagraphs: string[] = [];

  for (const para of rawParagraphs) {
    const sentences = splitSentences(para);
    const kept: string[] = [];

    for (const sentence of sentences) {
      const norm = normalizeForComparison(sentence);
      if (!norm) continue;
      const tokens = tokenizeSignificant(sentence);
      const isDuplicate = seenFingerprints.some(
        (prev) =>
          prev.norm === norm ||
          (tokens.size >= 3 && prev.norm.includes(norm)) ||
          (tokens.size >= 5 && jaccardSimilarity(prev.tokens, tokens) >= 0.82)
      );
      if (!isDuplicate) {
        seenFingerprints.push({ norm, tokens });
        kept.push(sentence);
      }
    }

    if (kept.length > 0) {
      cleanParagraphs.push(kept.join(' '));
    }
  }

  return cleanParagraphs.join('\n\n').trim() || withoutDupGuardrails;
}

function detectSharedTitleSuffix(titles: string[]): string | null {
  if (titles.length < 2) return null;
  const suffixCounts = new Map<string, number>();
  for (const t of titles) {
    const match = t.match(/\s+(?:·|\||—|-)\s+([^·|—-]{2,40})$/);
    if (match && match[1]) {
      const suffix = match[1].trim();
      suffixCounts.set(suffix, (suffixCounts.get(suffix) || 0) + 1);
    }
  }
  for (const [suffix, count] of suffixCounts.entries()) {
    if (count >= 2) return suffix;
  }
  return null;
}

function cleanPageTitle(rawTitle: string, sharedSuffix: string | null): string {
  let title = (rawTitle || 'Página Auditada').trim();
  if (sharedSuffix) {
    const escaped = sharedSuffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    title = title.replace(new RegExp(`\\s+(?:·|\\||—|-)\\s+${escaped}$`, 'i'), '').trim();
  }
  return title || rawTitle.trim() || 'Página Auditada';
}

function formatConciseRoute(pageUrl: string, targetUrl?: string): {
  canonicalRouteKey: string;
  hasQuery: boolean;
  displayPath: string;
} {
  try {
    const parsed = new URL(pageUrl);
    const baseOrigin = targetUrl ? new URL(targetUrl).origin : parsed.origin;
    const cleanPath = parsed.pathname === '/' ? '/' : parsed.pathname.replace(/\/+$/, '');
    const canonicalRouteKey = `${parsed.origin.toLowerCase()}${cleanPath.toLowerCase()}`;
    const hasQuery = parsed.search.length > 1;
    const displayPath =
      parsed.origin === baseOrigin
        ? `${cleanPath}${hasQuery ? parsed.search : ''}`
        : parsed.toString();
    return { canonicalRouteKey, hasQuery, displayPath };
  } catch {
    return {
      canonicalRouteKey: pageUrl.trim().toLowerCase(),
      hasQuery: pageUrl.includes('?'),
      displayPath: pageUrl.trim(),
    };
  }
}

function formatVerdictBadge(verdict: string, score: number, violationsCount: number): string {
  const upper = String(verdict || 'CONFORME').toUpperCase();
  if (upper === 'CONFORME' && violationsCount === 0) {
    return '';
  }
  const label =
    upper === 'NAO_CONFORME'
      ? 'NÃO CONFORME'
      : upper === 'PARCIALMENTE_CONFORME'
      ? 'PARCIALMENTE CONFORME'
      : upper === 'INCONCLUSIVO'
      ? 'INCONCLUSIVO'
      : upper;
  return ` [${label} — ${score}/100]`;
}

function stripNestedPagePrefix(summary: string): string {
  return summary
    .replace(/^\[Página\s+#?\d+[^\]]*\]:\s*/i, '')
    .replace(/^Página\s+#?\d+\s+—[^:]+:\s*/i, '')
    .trim();
}

export function buildMultiPageExecutiveSummary(
  pages: PageSummaryInput[],
  targetUrl?: string
): string {
  if (!pages || pages.length === 0) return '';
  if (pages.length === 1) {
    return deduplicateSinglePageSummary(stripNestedPagePrefix(pages[0].summary));
  }

  const sharedSuffix = detectSharedTitleSuffix(pages.map((p) => p.title || ''));

  // 1. Filtra abas/filtros de query redundantes da mesma tela quando não trazem novas violações
  const seenBaseRoutes = new Map<
    string,
    { verdict: string; violationSigs: Set<string>; normalizedTitle: string }
  >();
  const distinctPages: Array<
    PageSummaryInput & { cleanTitle: string; displayPath: string }
  > = [];

  for (const page of pages) {
    const cTitle = cleanPageTitle(page.title, sharedSuffix);
    const normTitle = normalizeForComparison(cTitle);
    const { canonicalRouteKey, hasQuery, displayPath } = formatConciseRoute(page.url, targetUrl);
    const routeTitleKey = `${canonicalRouteKey}::${normTitle}`;
    const vCount = page.violationsCount ?? 0;
    const vSigs = new Set((page.violationSignatures || []).map(normalizeForComparison));

    const existingRoute = seenBaseRoutes.get(routeTitleKey);
    if (existingRoute && hasQuery) {
      const hasNewViolations =
        vCount > 0 &&
        (vSigs.size === 0 || Array.from(vSigs).some((sig) => !existingRoute.violationSigs.has(sig)));
      const sameVerdict = String(page.verdict) === existingRoute.verdict;
      if (!hasNewViolations && sameVerdict) {
        // Variante de filtro (?card=...) da mesma página já sintetizada sem novos achados: omite repetição
        continue;
      }
    }

    if (!existingRoute) {
      seenBaseRoutes.set(routeTitleKey, {
        verdict: String(page.verdict),
        violationSigs: new Set(vSigs),
        normalizedTitle: normTitle,
      });
    } else {
      vSigs.forEach((s) => existingRoute.violationSigs.add(s));
    }

    distinctPages.push({
      ...page,
      cleanTitle: cTitle,
      displayPath,
    });
  }

  if (distinctPages.length === 1) {
    return deduplicateSinglePageSummary(stripNestedPagePrefix(distinctPages[0].summary));
  }

  // 2. Constrói 1 parágrafo por página eliminando preâmbulos repetitivos e sentenças/disclaimers duplicados entre páginas
  const crossPageFingerprints: Array<{ norm: string; tokens: Set<string> }> = [];
  let genericNoViolationAlreadyEmitted = false;
  const paragraphs: string[] = [];

  distinctPages.forEach((page, idx) => {
    const rawBody = deduplicateGuardrailTags(stripNestedPagePrefix(page.summary || ''));
    const sentences = splitSentences(rawBody);
    const keptSentences: string[] = [];

    for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
      let sentence = sentences[sIdx];

      // Remove preâmbulo genérico redundante ("O conteúdo auditado refere-se a uma...") já que o cabeçalho identifica a página
      if (GENERIC_PREAMBLE_REGEX.test(sentence)) {
        const condensed = sentence.replace(GENERIC_PREAMBLE_REGEX, '');
        if (condensed.trim().length > 12) {
          sentence = capitalizeFirst(condensed);
        }
      }

      const norm = normalizeForComparison(sentence);
      if (!norm) continue;
      const tokens = tokenizeSignificant(sentence);
      const isGenericNoViolation = GENERIC_NO_VIOLATION_REGEX.test(sentence);

      // Evita repetir o mesmo disclaimer genérico de "Não foram identificadas violações às normas X, Y, Z" em todas as páginas
      if (isGenericNoViolation && (page.violationsCount ?? 0) === 0 && String(page.verdict) === 'CONFORME') {
        if (genericNoViolationAlreadyEmitted && keptSentences.length > 0) {
          continue;
        }
        genericNoViolationAlreadyEmitted = true;
      }

      const isCrossPageDuplicate = crossPageFingerprints.some(
        (prev) =>
          prev.norm === norm ||
          (tokens.size >= 6 && jaccardSimilarity(prev.tokens, tokens) >= 0.72)
      );

      if (isCrossPageDuplicate && keptSentences.length > 0) {
        continue;
      }

      crossPageFingerprints.push({ norm, tokens });
      keptSentences.push(sentence);
    }

    let finalBody = keptSentences.join(' ').trim();
    if (!finalBody) {
      finalBody =
        (page.violationsCount ?? 0) > 0
          ? 'Foram identificados apontamentos regulatórios detalhados na seção de violações.'
          : 'Conteúdo verificado sem desvios frente às normas vigentes aplicáveis.';
    } else if (
      String(page.verdict) === 'CONFORME' &&
      (page.violationsCount ?? 0) === 0 &&
      !GENERIC_NO_VIOLATION_REGEX.test(finalBody) &&
      !/\bconformidade\b|\batende\b|\bsem\s+(?:desvios|viola[cç][oõ]es|infra[cç][oõ]es|irregularidades)\b/i.test(
        finalBody
      )
    ) {
      finalBody = `${finalBody.replace(/[.!?]+$/, '')}, em conformidade com os normativos vigentes.`;
    }

    const verdictBadge = formatVerdictBadge(
      page.verdict,
      page.score,
      page.violationsCount ?? 0
    );
    paragraphs.push(
      `Página ${idx + 1} — ${page.cleanTitle} (${page.displayPath})${verdictBadge}: ${finalBody}`
    );
  });

  return paragraphs.join('\n\n');
}

/**
 * Converte e higieniza qualquer Sumário Executivo (incluindo laudos legados concatenados com " || ")
 * garantindo ausência de repetições e exatamente um parágrafo por página ("\n\n").
 */
export function formatExecutiveSummaryText(
  rawSummary?: string | null,
  targetUrl?: string
): string {
  if (!rawSummary || typeof rawSummary !== 'string') return '';
  const trimmed = rawSummary.trim();
  if (!trimmed) return '';

  // Detecta formato legado multipágina separado por " || " ou múltiplos blocos "[Página #X — ...]:"
  if (trimmed.includes(' || ') && /\[Página\s+#?\d+/i.test(trimmed)) {
    const withoutIntro = trimmed.replace(
      /^Auditoria\s+deontol[oó]gica\s+multip[aá]gina\s+conclu[ií]da[^:]*:\s*/i,
      ''
    );
    const rawParts = withoutIntro
      .split(/\s*\|\|\s*/)
      .map((s) => s.trim())
      .filter(Boolean);

    const parsedPages: PageSummaryInput[] = [];
    rawParts.forEach((part, idx) => {
      // Formato: [Página #1 — Título (http://...) | Tags: ... | CONFORME (100/100)]: Resumo...
      const headerMatch = part.match(/^\[Página\s+#?(\d+)\s+—\s+([^\]]+)\]:\s*([\s\S]*)$/i);
      if (!headerMatch) {
        parsedPages.push({
          step: idx + 1,
          url: targetUrl || `pagina-${idx + 1}`,
          title: `Página ${idx + 1}`,
          verdict: 'CONFORME',
          score: 100,
          summary: part,
          violationsCount: 0,
        });
        return;
      }

      const step = Number(headerMatch[1]) || idx + 1;
      const metaInside = headerMatch[2];
      const body = headerMatch[3].trim();

      const metaSegments = metaInside.split('|').map((s) => s.trim());
      const titleAndUrl = metaSegments[0] || `Página ${step}`;
      const urlMatch = titleAndUrl.match(/^(.*?)\s*\((https?:\/\/[^)]+|\/[^)]*)\)\s*$/);
      const title = (urlMatch ? urlMatch[1] : titleAndUrl).trim();
      const url = (urlMatch ? urlMatch[2] : targetUrl || `pagina-${step}`).trim();

      let verdict = 'CONFORME';
      let score = 100;
      for (const seg of metaSegments.slice(1)) {
        const verdictScoreMatch = seg.match(
          /\b(CONFORME|PARCIALMENTE_CONFORME|NAO_CONFORME|INCONCLUSIVO)\s*\((\d+)\/100\)/i
        );
        if (verdictScoreMatch) {
          verdict = verdictScoreMatch[1].toUpperCase();
          score = Number(verdictScoreMatch[2]);
        }
      }

      parsedPages.push({
        step,
        url,
        title,
        verdict,
        score,
        summary: body,
        violationsCount: verdict === 'CONFORME' ? 0 : 1,
      });
    });

    if (parsedPages.length > 0) {
      return buildMultiPageExecutiveSummary(parsedPages, targetUrl);
    }
  }

  return deduplicateSinglePageSummary(trimmed);
}

/**
 * Retorna a lista de parágrafos individuais do Sumário Executivo para renderização em UI/HTML/Markdown.
 */
export function splitExecutiveSummaryParagraphs(
  rawSummary?: string | null,
  targetUrl?: string
): string[] {
  const formatted = formatExecutiveSummaryText(rawSummary, targetUrl);
  if (!formatted) return [];
  return formatted
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}
