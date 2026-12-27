import { Router } from 'express';
import { z } from 'zod';
import { principal } from './auth';
import { Prisma, PrismaClient } from './generated/prisma/client';
import { uuid } from './http';
import { homeSummary, paymentTotals, summaryApartment, unreadNotifications } from './read-data';

const scope = z.object({ apartmentId: uuid.optional() }).strict();

export function summaryRoutes(db: PrismaClient, now: () => Date) {
  const router = Router();

  router.get('/home/summary', async (req, res) => {
    const user = principal(req);
    const { apartmentId } = scope.parse(req.query);
    const asOf = now();
    res.json(await db.$transaction(async (tx) =>
      homeSummary(tx, await summaryApartment(tx, user, apartmentId), user.id, asOf),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }));
  });

  router.get('/payments/summary', async (req, res) => {
    const { apartmentId } = scope.parse(req.query);
    const unit = await summaryApartment(db, principal(req), apartmentId);
    res.json({ apartmentId: unit, asOf: now(), ...await paymentTotals(db, unit) });
  });

  router.get('/notifications/summary', async (req, res) => {
    const { apartmentId } = scope.parse(req.query);
    const unit = await summaryApartment(db, principal(req), apartmentId);
    res.json({ apartmentId: unit, asOf: now(), unreadCount: await unreadNotifications(db, unit) });
  });

  return router;
}
