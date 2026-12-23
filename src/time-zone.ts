import { Prisma } from './generated/prisma/client';

export function normalizeNamedTimeZone(timeZone: string) {
  if (/^[+-]/.test(timeZone)) return timeZone;
  return new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;
}

export async function condoTimeZone(db: Prisma.TransactionClient) {
  const settings = await db.condoSettings.findUnique({ where: { id: 1 }, select: { timeZone: true } });
  return normalizeNamedTimeZone(settings?.timeZone ?? 'America/Sao_Paulo');
}

export function zoneParameter(timeZone: string) {
  if (!/^[+-]/.test(timeZone)) return Prisma.sql`${timeZone}::text`;
  const offset = new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;
  return Prisma.sql`${offset}::interval`;
}
