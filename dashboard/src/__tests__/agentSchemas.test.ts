import { describe, it, expect, vi } from 'vitest';

vi.mock('../services/agentService.js', () => ({ AgentService: {} }));
vi.mock('../services/auditSchedulerService.js', () => ({
  AuditSchedulerService: { isValidCron: () => true },
}));

const { createAgentSchema, updateAgentSchema } = await import('../controllers/agentController.js');

describe('Schemas de agente', () => {
  it('criação aplica os defaults', () => {
    const data = createAgentSchema.parse({ name: 'Agente CFM' });
    expect(data).toMatchObject({
      category: 'DEONTOLOGIA_MEDICA',
      extractionMode: 'FIRECRAWL',
      tags: ['cfm'],
      regulatoryFramework: 'Conformidade Deontológica em Saúde',
      hasAuth: false,
      enabled: true,
    });
  });

  it('atualização parcial não preenche campos omitidos com defaults', () => {
    const data = updateAgentSchema.parse({ name: 'Agente renomeado' });
    expect(data).toEqual({ name: 'Agente renomeado' });
  });

  it('atualização preserva valores enviados', () => {
    const data = updateAgentSchema.parse({ extractionMode: 'CHEERIO', enabled: false });
    expect(data).toEqual({ extractionMode: 'CHEERIO', enabled: false });
  });
});
