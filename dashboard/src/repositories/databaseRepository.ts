import { prisma } from '../config/prisma.js';

export class DatabaseRepository {
  public static ping(): Promise<unknown> {
    return prisma.$runCommandRaw({ ping: 1 });
  }
}
