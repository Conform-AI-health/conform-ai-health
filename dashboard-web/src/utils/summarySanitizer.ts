/**
 * Sanitizador e Formatador de Sumário Executivo para UI (Cockpit do Auditor e Portal do Cliente)
 * - Remove vazamentos técnicos de infraestrutura/RAG no Portal do Cliente;
 * - Converte laudos legados concatenados com " || " em parágrafos distintos por página;
 * - Elimina sentenças e abas de filtro repetidas, garantindo um parágrafo por página auditada.
 */

function normalizeSummaryKey(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function splitExecutiveSummaryParagraphs(
  summary?: string | null,
  fallbackText: string = 'Sem resumo executivo disponível.'
): string[] {
  if (!summary || typeof summary !== 'string' || !summary.trim()) {
    return [fallbackText];
  }

  let normalized = summary.trim();

  // Compatibilidade retroativa com sumários legados concatenados com " || "
  if (normalized.includes(' || ') && /\[Página\s+#?\d+/i.test(normalized)) {
    normalized = normalized
      .replace(/^Auditoria\s+deontol[oó]gica\s+multip[aá]gina\s+conclu[ií]da[^:]*:\s*/i, '')
      .split(/\s*\|\|\s*/)
      .map((part, idx) => {
        const match = part.match(/^\[Página\s+#?(\d+)\s+—\s+([^\]]+)\]:\s*([\s\S]*)$/i);
        if (!match) return part.trim();
        const metaParts = match[2].split('|').map((s) => s.trim());
        const titleWithUrl = metaParts[0] || `Página ${idx + 1}`;
        const urlMatch = titleWithUrl.match(/^(.*?)\s*\((https?:\/\/[^)]+|\/[^)]*)\)\s*$/);
        const rawTitle = (urlMatch ? urlMatch[1] : titleWithUrl)
          .replace(/\s+(?:·|\||—)\s+[^·|—]{2,35}$/, '')
          .trim();
        let displayPath = urlMatch ? urlMatch[2] : '';
        try {
          if (displayPath.startsWith('http')) {
            const u = new URL(displayPath);
            displayPath = `${u.pathname}${u.search}`;
          }
        } catch {
          // Mantém string original
        }
        return `Página ${idx + 1} — ${rawTitle}${displayPath ? ` (${displayPath})` : ''}: ${match[3].trim()}`;
      })
      .filter(Boolean)
      .join('\n\n');
  }

  const rawParagraphs = normalized
    .split(/\n{2,}|\r?\n(?=(?:Página\s+#?\d+|\[Página\s+#?\d+))/i)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const seenParagraphKeys = new Set<string>();
  const uniqueParagraphs: string[] = [];

  for (const para of rawParagraphs) {
    const key = normalizeSummaryKey(para);
    if (!key || seenParagraphKeys.has(key)) continue;
    seenParagraphKeys.add(key);
    uniqueParagraphs.push(para);
  }

  return uniqueParagraphs.length > 0 ? uniqueParagraphs : [fallbackText];
}

export function formatClientAuditSummary(summary?: string | null): string {
  if (!summary || typeof summary !== 'string' || !summary.trim()) {
    return 'Laudo preliminar de conformidade deontológica emitido pela auditoria preventiva.';
  }

  const technicalKeywords = [
    'A recuperação encontrou',
    'chunks indexados',
    'Modelo esperado',
    'npm run rag:reindex',
    'Sem embedding',
    'dimensão inválida',
    'modelo diferente',
    'metadado ausente',
    'norma-pai ausente',
    'A IA não foi chamada',
    'tokens',
    'gemini-embedding',
  ];

  const hasTechnicalData = technicalKeywords.some((kw) =>
    summary.toLowerCase().includes(kw.toLowerCase())
  );

  if (hasTechnicalData) {
    return 'Auditoria preliminar inconclusiva: O canal digital foi submetido à varredura preventiva e encontra-se em fase de validação complementar pela equipe de governança e auditoria regulatória. Revisão humana em andamento.';
  }

  const paragraphs = splitExecutiveSummaryParagraphs(
    summary,
    'Laudo preliminar de conformidade deontológica emitido pela auditoria preventiva.'
  );
  return paragraphs.join('\n\n');
}
