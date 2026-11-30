import fs from 'node:fs';
import path from 'node:path';

/**
 * Benchmark reproduzível de redução de tokens (HTML bruto → Markdown limpo).
 * Usa o mesmo pipeline de produção (ScraperService.processHtml) e a mesma estimativa de 1 token ≈ 4 caracteres.
 *
 * Execução:
 *   npm --prefix dashboard run benchmark:tokens                       # usa docs/benchmarks/token-benchmark-urls.txt
 *   npm --prefix dashboard run benchmark:tokens -- --dir ./paginas    # arquivos .html locais
 *   npm --prefix dashboard run benchmark:tokens -- https://exemplo.com.br
 *   ... -- --json                                                     # saída em JSON
 */

export interface TokenBenchmarkSample {
  category: string;
  source: string;
  rawChars: number;
  cleanChars: number;
}

export interface TokenBenchmarkRow extends TokenBenchmarkSample {
  rawTokens: number;
  cleanTokens: number;
  savedPercent: number;
}

export interface TokenBenchmarkSummary {
  rows: TokenBenchmarkRow[];
  totalRawTokens: number;
  totalCleanTokens: number;
  weightedSavedPercent: number;
  meanSavedPercent: number;
  medianSavedPercent: number;
}

const estimateTokens = (chars: number) => Math.ceil(chars / 4);
const savedPercent = (raw: number, clean: number) =>
  raw > 0 ? Math.round((Math.max(0, raw - clean) / raw) * 1000) / 10 : 0;

export function summarizeTokenBenchmark(samples: TokenBenchmarkSample[]): TokenBenchmarkSummary {
  const rows = samples.map((s) => {
    const rawTokens = estimateTokens(s.rawChars);
    const cleanTokens = estimateTokens(s.cleanChars);
    return { ...s, rawTokens, cleanTokens, savedPercent: savedPercent(rawTokens, cleanTokens) };
  });
  const totalRawTokens = rows.reduce((acc, r) => acc + r.rawTokens, 0);
  const totalCleanTokens = rows.reduce((acc, r) => acc + r.cleanTokens, 0);
  const percents = rows.map((r) => r.savedPercent).sort((a, b) => a - b);
  const mid = Math.floor(percents.length / 2);
  const median =
    percents.length === 0 ? 0 : percents.length % 2 ? percents[mid] : (percents[mid - 1] + percents[mid]) / 2;
  const mean = percents.length ? percents.reduce((a, b) => a + b, 0) / percents.length : 0;
  return {
    rows,
    totalRawTokens,
    totalCleanTokens,
    weightedSavedPercent: savedPercent(totalRawTokens, totalCleanTokens),
    meanSavedPercent: Math.round(mean * 10) / 10,
    medianSavedPercent: Math.round(median * 10) / 10,
  };
}

export function renderMarkdownTable(summary: TokenBenchmarkSummary): string {
  const fmt = (n: number) => n.toLocaleString('pt-BR');
  const lines = [
    '| Categoria | Fonte | HTML bruto (KB) | Markdown limpo (KB) | Tokens brutos | Tokens limpos | Economia |',
    '| :--- | :--- | ---: | ---: | ---: | ---: | ---: |',
    ...summary.rows.map(
      (r) =>
        `| ${r.category} | ${r.source} | ${fmt(Math.round(r.rawChars / 102.4) / 10)} | ${fmt(
          Math.round(r.cleanChars / 102.4) / 10
        )} | ${fmt(r.rawTokens)} | ${fmt(r.cleanTokens)} | ${fmt(r.savedPercent)}% |`
    ),
    `| **Total (ponderado)** | ${summary.rows.length} páginas | | | **${fmt(summary.totalRawTokens)}** | **${fmt(
      summary.totalCleanTokens
    )}** | **${fmt(summary.weightedSavedPercent)}%** |`,
  ];
  return `${lines.join('\n')}\n\nMédia por página: ${fmt(summary.meanSavedPercent)}% · Mediana: ${fmt(
    summary.medianSavedPercent
  )}%`;
}

function parseUrlList(file: string): { category: string; url: string }[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const [category, url] = l.includes('|') ? l.split('|') : ['URL', l];
      return { category: category.trim(), url: url.trim() };
    });
}

async function main() {
  // Só o pipeline de extração é usado; nada conecta em banco ou Redis.
  process.env.DATABASE_URL ||= 'mongodb://localhost:27017/benchmark';
  process.env.JWT_SECRET ||= 'benchmark-only-secret-not-used';
  process.env.JWT_REFRESH_SECRET ||= 'benchmark-only-refresh-not-used';
  process.env.LOG_LEVEL ||= 'silent';

  const { ScraperService } = await import('../services/scraperService.js');
  const { safeHttpGet, DEFAULT_BROWSER_HEADERS } = await import('../shared/security.js');
  const { TextEncodingSanitizer } = await import('../shared/textEncodingSanitizer.js');

  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const dirIdx = args.indexOf('--dir');
  const fileIdx = args.indexOf('--file');
  const urlArgs = args.filter((a) => /^https?:\/\//.test(a));
  const defaultList = path.resolve(__dirname, '../../../docs/benchmarks/token-benchmark-urls.txt');
  // `npm --prefix dashboard run` troca o cwd; caminhos relativos partem de onde o comando foi chamado.
  const callerDir = process.env.INIT_CWD || process.cwd();

  const samples: TokenBenchmarkSample[] = [];
  const failures: string[] = [];

  if (dirIdx >= 0) {
    const dir = path.resolve(callerDir, args[dirIdx + 1]);
    for (const name of fs.readdirSync(dir).filter((f) => /\.html?$/i.test(f)).sort()) {
      const html = TextEncodingSanitizer.decodeBufferWithAutoEncoding(fs.readFileSync(path.join(dir, name)));
      const r = ScraperService.processHtml(`file://${name}`, html, 'CHEERIO' as any);
      samples.push({ category: 'Arquivo', source: name, rawChars: html.length, cleanChars: r.cleanMarkdown.length });
    }
  } else {
    const targets = urlArgs.length
      ? urlArgs.map((url) => ({ category: 'URL', url }))
      : parseUrlList(fileIdx >= 0 ? path.resolve(callerDir, args[fileIdx + 1]) : defaultList);
    for (const { category, url } of targets) {
      try {
        const resp = await safeHttpGet(url, {
          headers: DEFAULT_BROWSER_HEADERS,
          timeout: 20000,
          retries: 1,
          responseType: 'arraybuffer',
        });
        const contentType = String(resp.headers['content-type'] || '').toLowerCase();
        const html = TextEncodingSanitizer.decodeBufferWithAutoEncoding(Buffer.from(resp.data), contentType);
        const r = ScraperService.processHtml(url, html, 'CHEERIO' as any);
        samples.push({ category, source: new URL(url).hostname, rawChars: html.length, cleanChars: r.cleanMarkdown.length });
      } catch (err: any) {
        failures.push(`${url}: ${err?.message ?? err}`);
      }
    }
  }

  const summary = summarizeTokenBenchmark(samples);
  if (asJson) {
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), ...summary, failures }, null, 2));
  } else {
    console.log(`Benchmark de redução de tokens — ${new Date().toISOString().slice(0, 10)}\n`);
    console.log(renderMarkdownTable(summary));
    if (failures.length) console.log(`\nIgnoradas (${failures.length}):\n- ${failures.join('\n- ')}`);
  }
  process.exitCode = samples.length ? 0 : 1;
}

const isDirectRun = process.argv[1]?.replace(/\\/g, '/').match(/scripts\/benchmarkTokenReduction\.(ts|js)$/);
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
