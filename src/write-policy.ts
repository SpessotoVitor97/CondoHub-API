import { randomBytes } from 'node:crypto';
import { DeliveryStatus, MaintenanceStatus, PaymentStatus, Role, VisitorStatus } from './generated/prisma/client';
import { HttpError } from './http';

type Fields = Record<string, unknown>;
const hour = 3_600_000;
export const durationHours = [1, 2, 4, 8, 12, 24];
export const liveVisitorStatuses = [VisitorStatus.pending, VisitorStatus.active];
const canCancelMaintenance = [MaintenanceStatus.reported, MaintenanceStatus.under_review];
export const unsettledPayments: PaymentStatus[] = [PaymentStatus.pending, PaymentStatus.overdue];

function has(statuses: string[], status: unknown) {
  return typeof status === 'string' && statuses.includes(status);
}

function conflict(code: string, message: string): never {
  throw new HttpError(409, message, code);
}

function invalid(code: string, message: string): never {
  throw new HttpError(400, message, code);
}

export function issueVisitorPass(data: Fields, now: Date) {
  validateVisitPhone(data.phone);
  validateVisitWindow(data.arrivalDate as Date, data.expirationDate as Date, now);
  data.accessCode = randomBytes(6).toString('hex').toUpperCase();
  data.passIssued = true;
}

function validateVisitPhone(phone: unknown) {
  if (typeof phone !== 'string' || phone.replace(/\D/g, '').length < 10) {
    invalid('VISITOR_INVALID_PHONE', 'Visitor phone must contain at least ten digits');
  }
}

function validateVisitWindow(arrival: Date, expiration: Date, now: Date) {
  if (arrival < now) invalid('VISITOR_START_IN_PAST', 'Visitor arrival cannot be in the past');
  if (!durationHours.includes((expiration.getTime() - arrival.getTime()) / hour)) {
    invalid('VISITOR_INVALID_DURATION', 'Visitor duration must be 1, 2, 4, 8, 12, or 24 hours');
  }
}

export function visitorPass(row: Fields, role: Role, now: Date) {
  const { passIssued, ...data } = row;
  const { arrivalDate, expirationDate, status, accessCode } = data;
  const validFrom = arrivalDate as Date;
  const validUntil = expirationDate as Date;
  const live = has(liveVisitorStatuses, status);
  const valid = live && validFrom <= now && now <= validUntil;
  const allowedActions: string[] = [];
  if (live && now <= validUntil) allowedActions.push('cancel');
  if (role !== Role.resident) {
    if (status === VisitorStatus.pending && valid) allowedActions.push('activate');
    if (status === VisitorStatus.active) allowedActions.push('complete');
  }
  return {
    ...data, allowedActions,
    accessPass: {
      qrPayload: passIssued ? 'condohub:visitor:v1:' + accessCode : null,
      validFrom, validUntil, isValid: Boolean(passIssued) && valid,
    },
  };
}

export function updateVisitor(row: Fields, data: Fields, now: Date) {
  const arrival = row.arrivalDate as Date;
  const expiration = row.expirationDate as Date;
  const newArrival = (data.arrivalDate as Date | undefined) ?? arrival;
  const newExpiration = (data.expirationDate as Date | undefined) ?? expiration;
  if (data.phone !== undefined && data.phone !== row.phone) validateVisitPhone(data.phone);
  if (newArrival.getTime() !== arrival.getTime() || newExpiration.getTime() !== expiration.getTime()) {
    if (row.status !== VisitorStatus.pending || now >= arrival) {
      conflict('VISITOR_WINDOW_LOCKED', 'Only a future pending visit can be rescheduled');
    }
    validateVisitWindow(newArrival, newExpiration, now);
  }
  if (data.status === undefined) return;
  const allowed = data.status === VisitorStatus.cancelled ? has(liveVisitorStatuses, row.status) && now <= newExpiration :
    data.status === VisitorStatus.active ? row.status === VisitorStatus.pending && newArrival <= now && now <= newExpiration :
      data.status === VisitorStatus.completed && row.status === VisitorStatus.active;
  if (!allowed) conflict('VISITOR_INVALID_TRANSITION', 'Visitor status transition is not allowed');
}

export function updateMaintenance(row: Fields, data: Fields, now: Date) {
  delete data.completedAt;
  if (data.status === undefined || data.status === row.status) return;
  if (row.status === MaintenanceStatus.cancelled || row.status === MaintenanceStatus.completed ||
    (data.status === MaintenanceStatus.cancelled && !has(canCancelMaintenance, row.status))) {
    conflict('MAINTENANCE_INVALID_TRANSITION', 'Maintenance status transition is not allowed');
  }
  if (data.status === MaintenanceStatus.completed) data.completedAt = now;
}

export function wantsPickup(data: Fields) {
  return data.status === DeliveryStatus.picked_up || data.pickupAt instanceof Date;
}

export function updateDelivery(row: Fields, data: Fields, now: Date) {
  delete data.receivedAt;
  if (row.status === DeliveryStatus.expected && data.status === DeliveryStatus.received) data.receivedAt = now;
  if (!wantsPickup(data)) {
    delete data.pickupAt;
    if (row.status === DeliveryStatus.picked_up && data.status !== undefined) {
      conflict('DELIVERY_INVALID_TRANSITION', 'A picked-up delivery cannot be reopened');
    }
    return;
  }
  if (data.status !== undefined && data.status !== DeliveryStatus.picked_up) {
    invalid('DELIVERY_INVALID_PICKUP', 'Pickup timestamp and status conflict');
  }
  if (row.status !== DeliveryStatus.ready_for_pickup && row.status !== DeliveryStatus.picked_up) {
    conflict('DELIVERY_NOT_READY', 'Delivery is not ready for pickup');
  }
  data.status = DeliveryStatus.picked_up;
  data.pickupAt = row.status === DeliveryStatus.picked_up ? row.pickupAt ?? now : now;
}

export function updatePayment(row: Fields, data: Fields, userId: string, now: Date) {
  delete data.paidDate;
  if (row.status === PaymentStatus.paid) {
    const immutable = ['status', 'amount', 'referenceMonth', 'dueDate', 'apartmentId', 'paymentMethod'];
    if (immutable.some((key) => data[key] !== undefined &&
      (key === 'amount' ? Number(row[key]) !== data[key] : key === 'dueDate' ?
        (row[key] as Date).getTime() !== (data[key] as Date).getTime() : row[key] !== data[key]))) {
      conflict('PAYMENT_ALREADY_RECORDED', 'A recorded payment cannot be changed');
    }
    return;
  }
  if (data.status === undefined || data.status === row.status) return;
  if (!has(unsettledPayments, row.status)) conflict('PAYMENT_INVALID_TRANSITION', 'Payment status transition is not allowed');
  if (data.status === PaymentStatus.paid) {
    if (!(data.paymentMethod === undefined ? row.paymentMethod : data.paymentMethod)) {
      invalid('PAYMENT_METHOD_REQUIRED', 'Recording payment requires a payment method');
    }
    data.paidDate = now;
    data.recordedById = userId;
  }
}
