import { describe, it, expect } from 'vitest';
import { summarizeTokenBenchmark, renderMarkdownTable } from '../scripts/benchmarkTokenReduction.js';

describe('Benchmark de redução de tokens', () => {
  const samples = [
    { category: 'A', source: 'a.com.br', rawChars: 4000, cleanChars: 400 },
    { category: 'B', source: 'b.com.br', rawChars: 1000, cleanChars: 500 },
    { category: 'C', source: 'c.com.br', rawChars: 2000, cleanChars: 200 },
  ];

  it('calcula tokens (1 token ≈ 4 caracteres), economia ponderada, média e mediana', () => {
    const s = summarizeTokenBenchmark(samples);
    expect(s.rows.map((r) => [r.rawTokens, r.cleanTokens, r.savedPercent])).toEqual([
      [1000, 100, 90],
      [250, 125, 50],
      [500, 50, 90],
    ]);
    expect(s.totalRawTokens).toBe(1750);
    expect(s.totalCleanTokens).toBe(275);
    expect(s.weightedSavedPercent).toBe(84.3);
    expect(s.meanSavedPercent).toBe(76.7);
    expect(s.medianSavedPercent).toBe(90);
  });

  it('não gera economia negativa nem divide por zero', () => {
    const s = summarizeTokenBenchmark([{ category: 'X', source: 'x', rawChars: 0, cleanChars: 10 }]);
    expect(s.rows[0].savedPercent).toBe(0);
    expect(summarizeTokenBenchmark([]).weightedSavedPercent).toBe(0);
  });

  it('renderiza tabela Markdown com linha de total', () => {
    const table = renderMarkdownTable(summarizeTokenBenchmark(samples));
    expect(table).toContain('| A | a.com.br |');
    expect(table).toContain('**Total (ponderado)** | 3 páginas');
    expect(table).toContain('Mediana: 90%');
  });
});
