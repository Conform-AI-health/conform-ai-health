import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findReport: vi.fn(),
  findClient: vi.fn(),
  findScraped: vi.fn(),
  findAgent: vi.fn(),
}));

vi.mock('../repositories/reportRepository.js', () => ({
  ReportRepository: { findById: mocks.findReport, count: vi.fn(), findMany: vi.fn() },
}));
vi.mock('../repositories/clientRepository.js', () => ({
  ClientRepository: { findById: mocks.findClient, findClientScrapedData: mocks.findScraped, update: vi.fn() },
}));
vi.mock('../repositories/agentRepository.js', () => ({
  AgentRepository: { findById: mocks.findAgent, findMany: vi.fn(), count: vi.fn() },
}));
vi.mock('../config/redis.js', () => ({ auditQueue: { add: vi.fn() } }));
vi.mock('../services/auditSchedulerService.js', () => ({ AuditSchedulerService: {} }));

import { assertTenantScope } from '../shared/tenantScope.js';
import { ReportService } from '../services/reportService.js';
import { ClientService } from '../services/clientService.js';
import { AgentService } from '../services/agentService.js';

const unauthenticated = expect.objectContaining({ message: 'UNAUTHENTICATED', status: 401 });

describe('Escopo de tenant obrigatório nos services (fail-closed)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('assertTenantScope rejeita escopo ausente ou sem papel com 401', () => {
    expect(() => assertTenantScope(undefined)).toThrow('UNAUTHENTICATED');
    expect(() => assertTenantScope(null)).toThrow('UNAUTHENTICATED');
    expect(() => assertTenantScope({ role: '' })).toThrow('UNAUTHENTICATED');
    expect(() => assertTenantScope({ role: 'ADMIN' })).not.toThrow();
  });

  it('não consulta o banco quando o usuário não é informado', async () => {
    await expect(ReportService.getReportById('rep-1', undefined)).rejects.toEqual(unauthenticated);
    await expect(ReportService.listReports({ currentUser: undefined })).rejects.toEqual(unauthenticated);
    await expect(ReportService.notifyClient('rep-1', undefined)).rejects.toEqual(unauthenticated);
    await expect(ClientService.getClientById('cli-1', undefined)).rejects.toEqual(unauthenticated);
    await expect(ClientService.listScrapedData('cli-1', undefined)).rejects.toEqual(unauthenticated);
    await expect(AgentService.getModuleById('agt-1', undefined)).rejects.toEqual(unauthenticated);
    await expect(AgentService.listModules({ currentUser: undefined })).rejects.toEqual(unauthenticated);
    await expect(AgentService.runAudit('agt-1', {}, undefined)).rejects.toEqual(unauthenticated);

    expect(mocks.findReport).not.toHaveBeenCalled();
    expect(mocks.findClient).not.toHaveBeenCalled();
    expect(mocks.findScraped).not.toHaveBeenCalled();
    expect(mocks.findAgent).not.toHaveBeenCalled();
  });

  it('mantém o bloqueio de CLIENT acessando laudo de outra clínica', async () => {
    mocks.findReport.mockResolvedValue({ id: 'rep-1', clientId: 'cli-B', violations: [] });

    await expect(
      ReportService.getReportById('rep-1', { role: 'CLIENT', clientId: 'cli-A' })
    ).rejects.toThrow('TENANT_FORBIDDEN');
  });

  it('mantém o acesso de AUDITOR ao laudo de qualquer clínica', async () => {
    mocks.findReport.mockResolvedValue({ id: 'rep-1', clientId: 'cli-B', violations: [] });

    const report = await ReportService.getReportById('rep-1', { role: 'AUDITOR' });
    expect(report.id).toBe('rep-1');
  });
});
