import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config/prisma.js', () => ({
  prisma: {
    $runCommandRaw: vi.fn(async () => ({ ok: 1 })),
  },
}));

import { prisma } from '../config/prisma.js';
import { ensureSystemLogRetention, SYSTEM_LOG_TTL_INDEX_NAME } from '../shared/autoMigrate.js';

describe('retenção de system_logs (índice TTL)', () => {
  beforeEach(() => {
    vi.mocked(prisma.$runCommandRaw).mockReset();
    vi.mocked(prisma.$runCommandRaw).mockResolvedValue({ ok: 1 } as never);
  });

  it('cria índice TTL em createdAt com o prazo em segundos', async () => {
    await ensureSystemLogRetention(90);

    expect(prisma.$runCommandRaw).toHaveBeenCalledWith({
      createIndexes: 'system_logs',
      indexes: [{ key: { createdAt: 1 }, name: SYSTEM_LOG_TTL_INDEX_NAME, expireAfterSeconds: 90 * 86400 }],
    });
  });

  it('ajusta o prazo via collMod quando o índice já existe com outro TTL', async () => {
    vi.mocked(prisma.$runCommandRaw)
      .mockRejectedValueOnce(new Error('IndexOptionsConflict'))
      .mockResolvedValueOnce({ ok: 1 } as never);

    await ensureSystemLogRetention(30);

    expect(prisma.$runCommandRaw).toHaveBeenLastCalledWith({
      collMod: 'system_logs',
      index: { name: SYSTEM_LOG_TTL_INDEX_NAME, expireAfterSeconds: 30 * 86400 },
    });
  });

  it('remove o índice TTL quando a retenção é 0', async () => {
    await ensureSystemLogRetention(0);

    expect(prisma.$runCommandRaw).toHaveBeenCalledTimes(1);
    expect(prisma.$runCommandRaw).toHaveBeenCalledWith({ dropIndexes: 'system_logs', index: SYSTEM_LOG_TTL_INDEX_NAME });
  });

  it('ignora a remoção quando o índice TTL não existe', async () => {
    vi.mocked(prisma.$runCommandRaw).mockRejectedValueOnce(new Error('index not found with name [idx_system_logs_ttl]'));

    await expect(ensureSystemLogRetention(0)).resolves.toBeUndefined();
  });

  it('não interrompe o bootstrap se o MongoDB recusar o comando', async () => {
    vi.mocked(prisma.$runCommandRaw).mockRejectedValue(new Error('not authorized'));

    await expect(ensureSystemLogRetention(90)).resolves.toBeUndefined();
  });
});
