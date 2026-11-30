import { prisma } from '../config/prisma.js';
import { Prisma, SystemLog } from '@prisma/client';
import { publishTelemetryEvent } from '../shared/telemetryEvents.js';

export class SystemLogRepository {
  public static async create(data: Prisma.SystemLogCreateInput): Promise<SystemLog | null> {
    try {
      const log = await prisma.systemLog.create({ data });
      publishTelemetryEvent('SYSTEM_LOG');
      return log;
    } catch (err: any) {
      if (String(err?.message || '').includes('Transactions are not supported')) {
        try {
          const nowIso =
            data.createdAt instanceof Date
              ? data.createdAt.toISOString()
              : typeof data.createdAt === 'string'
              ? data.createdAt
              : new Date().toISOString();
          await (prisma as any).$runCommandRaw({
            insert: 'system_logs',
            documents: [
              {
                level: data.level,
                message: data.message,
                module: data.module,
                ...(data.correlationId ? { correlationId: data.correlationId } : {}),
                ...(data.details ? { details: data.details } : {}),
                createdAt: { $date: nowIso },
              },
            ],
          });
          publishTelemetryEvent('SYSTEM_LOG');
        } catch {
          // Ignora falha secundária de log
        }
      }
      return null;
    }
  }

  public static insert(data: Prisma.SystemLogCreateInput): Promise<SystemLog> {
    return prisma.systemLog.create({ data });
  }

  public static findRecent(take: number): Promise<SystemLog[]> {
    return prisma.systemLog.findMany({
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  public static findPage(skip: number, take: number): Promise<SystemLog[]> {
    return prisma.systemLog.findMany({
      skip,
      take,
      orderBy: { createdAt: 'desc' },
    });
  }

  public static count(): Promise<number> {
    return prisma.systemLog.count();
  }
}
