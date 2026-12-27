import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { principal } from './auth';
import { PaymentMethod, PaymentStatus, Prisma, PrismaClient, Role } from './generated/prisma/client';
import { HttpError, uuid } from './http';
import { unsettledPayments, updatePayment } from './write-policy';

const checkout = z.object({
  paymentMethod: z.enum(PaymentMethod),
  mockOutcome: z.enum(['approved', 'declined']).default('approved'),
}).strict();

export function serializePayment(row: Record<string, unknown>) {
  const data = { ...row };
  delete data.recordedById;
  delete data.mockTransactionId;
  return { ...data, amount: Number(data.amount) };
}

export function paymentCheckoutRoutes(db: PrismaClient, now: () => Date) {
    const router = Router();

  router.post('/payments/:id/pay', async (req, res) => {
    const user = principal(req);
    if (user.role !== Role.resident || !user.apartmentId) throw new HttpError(403, 'Resident with an assigned apartment required');
    const id = uuid.parse(req.params.id);
    const { paymentMethod, mockOutcome } = checkout.parse(req.body);
    const apartmentId = user.apartmentId;
    const payment = await db.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Payment" WHERE id = ${id}::uuid AND "apartmentId" = ${apartmentId}::uuid FOR UPDATE
      `;
      if (!locked) throw new HttpError(404, 'Payment not found', 'PAYMENT_NOT_FOUND');
      const current = await tx.payment.findUniqueOrThrow({ where: { id } });
      if (current.status === PaymentStatus.paid && current.mockTransactionId) return current;
      if (!unsettledPayments.includes(current.status)) {
        throw new HttpError(409, 'Payment is not eligible for mock checkout', 'PAYMENT_NOT_PAYABLE');
      }
      if (mockOutcome === 'declined') return null;
      const data: Prisma.PaymentUncheckedUpdateInput = {
        status: PaymentStatus.paid, paymentMethod, mockTransactionId: 'mock-' + randomUUID(),
      };
      updatePayment(current, data, user.id, now());
      return tx.payment.update({ where: { id }, data });
    });
    if (!payment) {
      res.status(402).json({ error: 'Mock payment declined; no funds were moved', code: 'MOCK_PAYMENT_DECLINED', mock: true });
      return;
    }
    res.json({ ...serializePayment(payment), mock: true, mockTransactionId: payment.mockTransactionId });
  });

  return router;
}
