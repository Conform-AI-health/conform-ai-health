import { prisma } from '../config/prisma.js';
import { Prisma } from '@prisma/client';

export class NormRepository {
  public static findMany<T extends Prisma.NormFindManyArgs>(args: Prisma.SelectSubset<T, Prisma.NormFindManyArgs>) {
    return prisma.norm.findMany<T>(args);
  }

  public static findFirst<T extends Prisma.NormFindFirstArgs>(args: Prisma.SelectSubset<T, Prisma.NormFindFirstArgs>) {
    return prisma.norm.findFirst<T>(args);
  }

  public static count(where?: Prisma.NormWhereInput): Promise<number> {
    return where ? prisma.norm.count({ where }) : prisma.norm.count();
  }

  public static update<T extends Prisma.NormUpdateArgs>(args: Prisma.SelectSubset<T, Prisma.NormUpdateArgs>) {
    return prisma.norm.update<T>(args);
  }

  public static async aggregateTagCounts(): Promise<Array<{ _id: string; count: number }>> {
    return (await prisma.norm.aggregateRaw({
      pipeline: [
        { $unwind: '$tags' },
        { $group: { _id: '$tags', count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
      ],
    })) as unknown as Array<{ _id: string; count: number }>;
  }

  public static findChunks<T extends Prisma.NormChunkFindManyArgs>(
    args: Prisma.SelectSubset<T, Prisma.NormChunkFindManyArgs>
  ) {
    return prisma.normChunk.findMany<T>(args);
  }

  public static countChunks(where?: Prisma.NormChunkWhereInput): Promise<number> {
    return where ? prisma.normChunk.count({ where }) : prisma.normChunk.count();
  }
}
