import { prisma } from '../config/prisma.js';
import { Prisma, ScrapedPage } from '@prisma/client';

export class ScrapedPageRepository {
  public static findById(id: string): Promise<ScrapedPage | null> {
    return prisma.scrapedPage.findUnique({ where: { id } });
  }

  public static findMany(params: {
    where?: Prisma.ScrapedPageWhereInput;
    skip?: number;
    take?: number;
    orderBy?: Prisma.ScrapedPageOrderByWithRelationInput;
  }): Promise<ScrapedPage[]> {
    return prisma.scrapedPage.findMany(params);
  }

  public static count(where?: Prisma.ScrapedPageWhereInput): Promise<number> {
    return where ? prisma.scrapedPage.count({ where }) : prisma.scrapedPage.count();
  }

  public static upsertByUrl(
    url: string,
    data: Omit<Prisma.ScrapedPageCreateInput, 'url'>
  ): Promise<ScrapedPage> {
    return prisma.scrapedPage.upsert({
      where: { url },
      update: data,
      create: { url, ...data },
    });
  }

  public static delete(id: string): Promise<ScrapedPage> {
    return prisma.scrapedPage.delete({ where: { id } });
  }
}
