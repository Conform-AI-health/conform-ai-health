import fs from 'fs';
import { env } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import { Bulkhead } from '../../shared/bulkhead.js';
import { ScrapeResult } from '../scraperService.js';
import { AgentContext, ReconciliationOutput } from '../../shared/reconciliationTypes.js';
import { decryptModelApiKey } from '../../shared/encryption.js';
import { IAIProvider, AIProviderType, AIProviderHealth } from './aiProvider.interface.js';
import { GeminiProvider } from './geminiProvider.js';
import { OllamaProvider } from './ollamaProvider.js';
import { HeuristicProvider } from './heuristicProvider.js';
import { AIInvocationCacheService } from './aiInvocationCache.js';
import { resolveOllamaBaseUrl } from './aiUrlResolver.js';
import { createLogger } from '../../shared/logger.js';

const log = createLogger('ai-provider-factory');


export { resolveOllamaBaseUrl };

export class AIProviderFactory {
  private static providers: Map<AIProviderType, IAIProvider> = new Map();
  private static activeProviderName: AIProviderType = env.AI_PROVIDER;
  private static cachedActiveModel: any = null;
  private static cacheTimestamp: number = 0;

  // Bulkhead para limitar concorrência e proteger CPU/memória da aplicação
  public static aiBulkhead = new Bulkhead({
    name: 'AIPool',
    maxConcurrent: 5,
    maxQueue: 20,
    timeoutMs: 30000,
  });

  static {
    // Registra os 3 provedores oficiais no bootstrap
    this.providers.set('gemini', new GeminiProvider());
    this.providers.set('ollama', new OllamaProvider());
    this.providers.set('heuristic', new HeuristicProvider());
  }

  public static getProvider(type?: AIProviderType): IAIProvider {
    const target = type || this.activeProviderName;
    const provider = this.providers.get(target);
    if (!provider) {
      log.warn(`[AIProviderFactory] Provedor "${target}" não encontrado. Utilizando HeuristicProvider como contingência.`);
      return this.providers.get('heuristic')!;
    }
    return provider;
  }

  public static getActiveProviderName(): AIProviderType {
    return this.activeProviderName;
  }

  public static setActiveProvider(type: AIProviderType): void {
    if (env.NODE_ENV === 'production' && type === 'ollama') {
      log.warn('[AIProviderFactory] Provedor Ollama não pode ser ativado em produção.');
      return;
    }
    if (this.providers.has(type)) {
      this.activeProviderName = type;
      this.invalidateModelCache();
      log.info(`[AIProviderFactory] Provedor de IA alternado com sucesso para: ${type}`);
    } else {
      log.warn(`[AIProviderFactory] Tentativa de ativar provedor desconhecido: ${type}`);
    }
  }

  public static invalidateModelCache(): void {
    this.cachedActiveModel = null;
    this.cacheTimestamp = 0;
    void AIInvocationCacheService.invalidateAll('active_model_invalidated');
  }

  public static async getActiveModelConfig(): Promise<{
    id?: string;
    name: string;
    provider: AIProviderType;
    modelId: string;
    baseUrl?: string | null;
    apiKey?: string | null;
    temperature: number;
    maxTokens: number;
  }> {
    const now = Date.now();
    if (this.cachedActiveModel && now - this.cacheTimestamp < 30000) {
      return this.cachedActiveModel;
    }

    try {
      const activeFromDb = await prisma.aiModelConfig.findFirst({
        where: { isActive: true },
      });

      if (activeFromDb) {
        this.cachedActiveModel = {
          id: activeFromDb.id,
          name: activeFromDb.name,
          provider: activeFromDb.provider as AIProviderType,
          modelId: activeFromDb.modelId,
          baseUrl: resolveOllamaBaseUrl(activeFromDb.baseUrl),
          apiKey: decryptModelApiKey(activeFromDb.apiKey) || env.GEMINI_API_KEY,
          temperature: activeFromDb.temperature ?? 0.2,
          maxTokens: activeFromDb.maxTokens ?? 2048,
        };
        this.activeProviderName = this.cachedActiveModel.provider;
        this.cacheTimestamp = now;
        return this.cachedActiveModel;
      }
    } catch {
      // Fallback gracioso
    }

    return {
      name:
        this.activeProviderName === 'gemini'
          ? 'Google Gemini 3.5 Flash'
          : this.activeProviderName === 'ollama'
          ? 'Ollama Local'
          : 'Motor Heurístico Deontológico',
      provider: this.activeProviderName,
      modelId:
        this.activeProviderName === 'gemini'
          ? 'gemini-3.5-flash'
          : this.activeProviderName === 'ollama'
          ? env.OLLAMA_MODEL
          : 'regex-heuristic-v1',
      baseUrl: env.OLLAMA_BASE_URL,
      apiKey: env.GEMINI_API_KEY,
      temperature: 0.2,
      maxTokens: 2048,
    };
  }

  /**
   * Executa a reconciliação deontológica com proteção do Bulkhead e fallback em cascata
   */
  public static async reconcile(
    scrape: ScrapeResult,
    agentContext: AgentContext
  ): Promise<ReconciliationOutput> {
    const activeModel = await this.getActiveModelConfig();
    const primaryProvider = this.getProvider(activeModel.provider);

    return await this.aiBulkhead.execute(async () => {
      let primaryErrorMsg = '';

      // Tentativa 1: Provedor Ativo (Gemini ou Ollama)
      try {
        if (activeModel.provider !== 'heuristic') {
          return await primaryProvider.reconcile(scrape, agentContext, activeModel);
        }
      } catch (err: any) {
        primaryErrorMsg = String(err?.message || err);
        log.warn(`[AIProviderFactory] Falha no provedor primário ${activeModel.provider}: ${primaryErrorMsg}. Ativando cascata de resiliência...`);

        // Registra o erro exato do modelo na telemetria de governança
        if (prisma.systemLog?.create) {
          await prisma.systemLog.create({
            data: {
              level: 'ERROR',
              module: 'AI_ENGINE',
              message: `🚨 [AI_ENGINE] [MODEL_ERROR] Provedor "${activeModel.provider}" (${activeModel.modelId}) falhou: ${primaryErrorMsg.slice(0, 300)}`,
              details: JSON.stringify({
                provider: activeModel.provider,
                modelId: activeModel.modelId,
                error: primaryErrorMsg,
                stack: err?.stack,
                url: scrape.url,
                timestamp: new Date().toISOString(),
              }),
            },
          }).catch(() => {});
        }
      }

      // Ollama fica disponível como contingência somente em desenvolvimento.
      // AI-02: Garantir que o Ollama use parâmetros isolados (modelId e baseUrl) e nunca o modelId do Gemini
      if (activeModel.provider === 'gemini' && env.NODE_ENV !== 'production') {
        try {
          const ollama = this.getProvider('ollama');
          let ollamaDbConfig = null;
          try {
            ollamaDbConfig = await prisma.aiModelConfig.findFirst({
              where: { provider: 'ollama' },
            });
          } catch {
            // Falha graciosa de I/O
          }

          const ollamaModelConfig = {
            id: ollamaDbConfig?.id,
            name: ollamaDbConfig?.name || 'Ollama Local Fallback',
            provider: 'ollama' as AIProviderType,
            modelId: ollamaDbConfig?.modelId || env.OLLAMA_MODEL || 'qwen2.5:7b',
            baseUrl: resolveOllamaBaseUrl(ollamaDbConfig?.baseUrl),
            apiKey: null,
            temperature: ollamaDbConfig?.temperature ?? activeModel.temperature ?? 0.2,
            maxTokens: ollamaDbConfig?.maxTokens ?? activeModel.maxTokens ?? 2048,
          };

          return await ollama.reconcile(scrape, agentContext, ollamaModelConfig);
        } catch (err: any) {
          const ollamaErrorMsg = String(err?.message || err);
          log.warn(`[AIProviderFactory] Falha no Ollama Local: ${ollamaErrorMsg}. Ativando Heurística...`);

          await prisma.systemLog.create({
            data: {
              level: 'WARN',
              module: 'AI_ENGINE',
              message: `⚠️ [AI_ENGINE] [OLLAMA_FALLBACK_FAIL] Contingência local Ollama falhou: ${ollamaErrorMsg.slice(0, 200)}`,
              details: JSON.stringify({
                error: ollamaErrorMsg,
                timestamp: new Date().toISOString(),
              }),
            },
          }).catch(() => {});
        }
      }

      // Tentativa 3: Motor Heurístico Blindado de Contingência (Sem dependência de rede)
      const heuristic = this.getProvider('heuristic') as HeuristicProvider;
      return heuristic.executeHeuristic(
        scrape,
        `Contingência de emergência ativada após falha no modelo ${activeModel.name}`,
        agentContext,
        {
          isFallback: Boolean(primaryErrorMsg),
          failedProvider: activeModel.provider,
          modelError: primaryErrorMsg,
        }
      );
    });
  }

  /**
   * Executa teste diagnóstico de conectividade com o modelo
   */
  public static async testModelResponse(
    customPrompt?: string,
    targetModelId?: string,
    customBaseUrl?: string
  ): Promise<AIProviderHealth> {
    let activeModel: any = null;
    if (targetModelId) {
      activeModel = await prisma.aiModelConfig.findUnique({ where: { id: targetModelId } }).catch(() => null);
      if (activeModel) {
        if (activeModel.apiKey) {
          activeModel.apiKey = decryptModelApiKey(activeModel.apiKey) || activeModel.apiKey;
        }
        if (customBaseUrl && customBaseUrl.trim()) {
          activeModel.baseUrl = customBaseUrl.trim();
        } else if (activeModel.provider === 'ollama') {
          activeModel.baseUrl = resolveOllamaBaseUrl(activeModel.baseUrl);
        }
      }
    }
    if (!activeModel) {
      activeModel = await this.getActiveModelConfig();
      if (customBaseUrl && customBaseUrl.trim()) {
        activeModel.baseUrl = customBaseUrl.trim();
      }
    }

    const provider = this.getProvider(activeModel.provider);
    return await provider.testConnection(customPrompt, activeModel);
  }

  public static listProviders(): Array<{ id: AIProviderType; name: string; isActive: boolean }> {
    return Array.from(this.providers.entries()).map(([id, p]) => ({
      id,
      name: p.displayName,
      isActive: id === this.activeProviderName,
    }));
  }
}
