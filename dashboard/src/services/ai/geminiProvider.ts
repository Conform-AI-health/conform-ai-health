import { GoogleGenAI } from '@google/genai';
import { env } from '../../config/env.js';
import { CircuitBreaker } from '../../shared/circuitBreaker.js';
import { AIGuardrails } from '../../shared/aiGuardrails.js';
import { ScrapeResult } from '../scraperService.js';
import { AgentContext, ReconciliationOutput, reconciliationOutputSchema } from '../../shared/reconciliationTypes.js';
import { IAIProvider, AIProviderHealth, AIProviderType } from './aiProvider.interface.js';
import { createLogger } from '../../shared/logger.js';

const log = createLogger('gemini-provider');


export class GeminiProvider implements IAIProvider {
  public readonly providerId: AIProviderType = 'gemini';
  public readonly displayName: string = 'Google Gemini';

  private circuitBreaker = new CircuitBreaker({
    name: 'GeminiReconciliation',
    failureThreshold: 3,
    resetTimeoutMs: 15000,
    successThreshold: 2,
  });

  public getCircuitBreaker(): CircuitBreaker {
    return this.circuitBreaker;
  }

  public async reconcile(
    scrape: ScrapeResult,
    agentContext: AgentContext,
    modelConfig?: any
  ): Promise<ReconciliationOutput> {
    return await this.circuitBreaker.execute(async () => {
      const apiKey = modelConfig?.apiKey || env.GEMINI_API_KEY;
      let modelId = modelConfig?.modelId || 'gemini-3.5-flash';

      if (modelId === 'gemini-2.0-flash' || modelId === 'gemini-2.5-flash') {
        modelId = 'gemini-3.5-flash';
      }

      if (!apiKey || apiKey === 'mock-key-for-tests-and-dev') {
        throw new Error('Chave de API do Gemini não configurada em ambiente real.');
      }

      const ai = new GoogleGenAI({ apiKey });

      // Pre-Execution Guardrails: Sanitização profunda e delimitação com Nonce dinâmico (C04)
      const secureAudit = AIGuardrails.generateSecureAuditBlock(
        scrape.cleanMarkdown.substring(0, 36000),
        scrape.url
      );
      const groundingInstructions = AIGuardrails.buildGroundingPromptInstructions(agentContext.activeNorms);

      const relevantNorms = agentContext.activeNorms
        .map((n) => `[${n.normCode} - ${n.article}] ${n.title}: ${n.content} (Severidade: ${n.severityDefault})`)
        .join('\n');

      const promptAlreadyEmbedsNorms =
        /\{normasVigentesDoEscopo\}|\{CONTEUDO_DAS_NORMAS_MD\}/i.test(agentContext.systemPrompt) ||
        (agentContext.activeNorms.length > 0 &&
          agentContext.systemPrompt.includes(agentContext.activeNorms[0].content.slice(0, 60)));

      const resolvedSystemPrompt = agentContext.systemPrompt.replace(
        /\{normasVigentesDoEscopo\}|\{CONTEUDO_DAS_NORMAS_MD\}/gi,
        relevantNorms
      );

      const systemInstruction = `${resolvedSystemPrompt}\n\n${groundingInstructions}`;
      const normsSection = promptAlreadyEmbedsNorms
        ? `NORMAS RECUPERADAS (${agentContext.activeNorms.length} dispositivos já carregados nas instruções de sistema acima):\n${agentContext.activeNorms
            .map((n) => `- [${n.normCode} - ${n.article}] ${n.title} (Severidade: ${n.severityDefault})`)
            .join('\n')}`
        : `NORMAS RECUPERADAS:\n${relevantNorms}`;

      const prompt = `CONTEÚDO AUDITADO:
Título: ${scrape.title}
URL: ${scrape.url}

${secureAudit.secureBlock}

${normsSection}

ENTIDADES DETECTADAS NO PROCESSAMENTO DA PÁGINA:
- CRMs: ${scrape.extractedEntities.extractionCompleted ? (scrape.extractedEntities.crms.join(', ') || 'Nenhum detectado') : 'Extração não confirmada'}
- RQEs: ${scrape.extractedEntities.extractionCompleted ? (scrape.extractedEntities.rqes.join(', ') || 'Nenhum detectado') : 'Extração não confirmada'}
- Estados (UF): ${scrape.extractedEntities.states.join(', ') || 'Nenhum detectado'}
- Menção a Antes/Depois: ${scrape.extractedEntities.hasBeforeAfterMention}
- Menção a Promoção/Descontos: ${scrape.extractedEntities.hasPromotionalPricing}
- Menção a Promessa/Garantia de Resultado: ${scrape.extractedEntities.hasGuaranteedResultMention}

INSTRUÇÃO DE RESPOSTA:
Realize a auditoria com base estritamente no escopo e diretrizes do agente e nas normas vinculadas.
Retorne o resultado estritamente em formato JSON estruturado conforme o seguinte contrato:
{
  "verdict": "CONFORME" | "PARCIALMENTE_CONFORME" | "NAO_CONFORME",
  "score": número de 0 a 100,
  "summary": "Síntese diagnóstica direta desta página em 1 a 2 frases objetivas, descrevendo especificamente a finalidade concreta da tela e seus achados reais, sem preâmbulos genéricos ('O conteúdo auditado refere-se a...') e sem listar normas não relacionadas",
  "violations": [
    {
      "normArticle": "Artigo específico infringido",
      "normCode": "Código da norma infringida",
      "severity": "LEVE" | "MEDIA" | "GRAVE" | "CRITICA",
      "detectedText": "Trecho ou evidência identificada",
      "correctiveAdvice": "Recomendação de correção"
    }
  ]
}
`;

      let response: any;
      const maxRetries = 3;

      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          response = await ai.models.generateContent({
            model: modelId,
            contents: prompt,
            config: {
              systemInstruction,
              responseMimeType: 'application/json',
            },
          });
          break;
        } catch (err: any) {
          const errMsg = String(err?.message || err);
          const isTransient =
            errMsg.includes('503') ||
            errMsg.includes('UNAVAILABLE') ||
            errMsg.includes('high demand') ||
            errMsg.includes('429') ||
            errMsg.includes('RESOURCE_EXHAUSTED') ||
            errMsg.includes('timeout') ||
            errMsg.includes('ECONNRESET');

          if (isTransient && attempt < maxRetries) {
            const backoffMs = attempt * 2000;
            log.warn(`⏳ [GeminiProvider] Erro transitório na API (${errMsg.slice(0, 120)}...). Tentativa ${attempt}/${maxRetries}. Aguardando ${backoffMs}ms para retry...`);
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
          } else {
            log.error(`❌ [GeminiProvider] Falha definitiva após ${attempt} tentativa(s): ${errMsg}`);
            throw err;
          }
        }
      }

      let responseText = response.text || '{}';
      if (responseText.includes('```')) {
        responseText = responseText.replace(/```json/gi, '').replace(/```/g, '').trim();
      }

      let parsed: any;
      try {
        parsed = JSON.parse(responseText);
      } catch {
        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          parsed = JSON.parse(jsonMatch[0]);
        } else {
          throw new Error('A resposta gerada pelo modelo Gemini não contém um JSON válido.');
        }
      }

      const usage: any = (response as any).usageMetadata || {};
      const promptTokens = usage.promptTokenCount || Math.ceil(prompt.length / 4);
      const completionTokens = usage.candidatesTokenCount || Math.ceil(responseText.length / 4);
      const totalTokens = usage.totalTokenCount || (promptTokens + completionTokens);

      const sourcesUsed = agentContext.activeNorms.map((n) => `${n.normCode} (${n.article}): ${n.title}`);

      return reconciliationOutputSchema.parse({
        ...parsed,
        promptTokens,
        completionTokens,
        totalTokens,
        sourcesUsed,
        aiModelUsed: `gemini:${modelId}`,
      });
    });
  }

  public async testConnection(customPrompt?: string, targetModel?: any): Promise<AIProviderHealth> {
    const startTime = Date.now();
    const apiKey = targetModel?.apiKey || env.GEMINI_API_KEY;
    let modelId = targetModel?.modelId || 'gemini-3.5-flash';
    if (modelId === 'gemini-2.0-flash' || modelId === 'gemini-2.5-flash') {
      modelId = 'gemini-3.5-flash';
    }

    const prompt =
      customPrompt ||
      'Teste de integridade Conform.AI: Confirme em uma frase sucinta a prontidão para auditoria deontológica com base no catálogo normativo dinâmico.';

    if (!apiKey || apiKey === 'mock-key-for-tests-and-dev') {
      return {
        provider: 'gemini',
        model: modelId,
        status: 'DEGRADED',
        latencyMs: Date.now() - startTime,
        response: 'Ambiente de teste/desenvolvimento: Chave GEMINI_API_KEY mockada. Operando em modo de simulação local.',
        testedAt: new Date().toISOString(),
      };
    }

    try {
      const ai = new GoogleGenAI({ apiKey });
      const res = await ai.models.generateContent({
        model: modelId,
        contents: prompt,
      });
      return {
        provider: 'gemini',
        model: modelId,
        status: 'ONLINE',
        latencyMs: Date.now() - startTime,
        response: res.text || 'Modelo Gemini respondeu com sucesso ao teste deontológico.',
        testedAt: new Date().toISOString(),
      };
    } catch (err: any) {
      return {
        provider: 'gemini',
        model: modelId,
        status: 'OFFLINE',
        latencyMs: Date.now() - startTime,
        response: `Falha na comunicação com o Gemini: ${err.message}`,
        testedAt: new Date().toISOString(),
      };
    }
  }
}
