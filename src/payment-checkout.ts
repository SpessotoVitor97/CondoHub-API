import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { principal } from './auth';
import { Payment, PaymentMethod, PaymentStatus, PrismaClient, Role } from './generated/prisma/client';
import { HttpError, uuid } from './http';

const checkout = z.object({
  paymentMethod: z.enum(PaymentMethod),
  mockOutcome: z.enum(['approved', 'declined']).default('approved'),
}).strict();
const payableStatuses: PaymentStatus[] = [PaymentStatus.pending, PaymentStatus.overdue];

export function serializePayment({ mockPaidById: _actor, mockTransactionId: _transaction, ...payment }: Payment) {
  return { ...payment, amount: Number(payment.amount) };
}

export function paymentCheckoutRoutes(db: PrismaClient, now: () => Date) {
  const router = Router();

  router.post('/payments/:id/pay', async (req, res) => {
    const user = principal(req);
    if (user.role !== Role.resident || !user.apartmentId) throw new HttpError(403, 'Resident with an assigned apartment required');
    const id = uuid.parse(req.params.id);
    const { paymentMethod, mockOutcome } = checkout.parse(req.body);
    const scope = { id, apartmentId: user.apartmentId };
    let payment: Payment | null | undefined;
    if (mockOutcome === 'approved') {
      [payment] = await db.payment.updateManyAndReturn({
        where: { ...scope, status: { in: payableStatuses } },
        data: {
          status: PaymentStatus.paid, paymentMethod, paidDate: now(),
          mockTransactionId: 'mock-' + randomUUID(), mockPaidById: user.id,
        },
      });
    }
    payment ??= await db.payment.findFirst({ where: scope });
    if (!payment) throw new HttpError(404, 'Payment not found', 'PAYMENT_NOT_FOUND');
    if (payment.status === PaymentStatus.paid && payment.mockTransactionId) {
      res.json({ ...serializePayment(payment), mock: true, mockTransactionId: payment.mockTransactionId });
      return;
    }
    if (mockOutcome === 'declined' && payableStatuses.includes(payment.status)) {
      res.status(402).json({ error: 'Mock payment declined; no funds were moved', code: 'MOCK_PAYMENT_DECLINED', mock: true });
      return;
    }
    throw new HttpError(409, 'Payment is not eligible for mock checkout', 'PAYMENT_NOT_PAYABLE');
  });

  return router;
}
