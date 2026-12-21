import bcrypt from 'bcrypt';
import { Role } from '../src/generated/prisma/client';
import { connectDatabase } from '../src/db';

const db = connectDatabase(process.env.DATABASE_URL);
const demoId = (n: number) => 'cdfd992b-cd56-4cf9-8667-' + String(n).padStart(12, '0');

async function main() {
  const password = process.env.DEMO_PASSWORD;
  if (!password || Buffer.byteLength(password) < 12 || Buffer.byteLength(password) > 72) {
    throw new Error('Set DEMO_PASSWORD to a development-only password of 12–72 bytes before seeding.');
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const seedApartment = (data: { number: string; building: string; floor: number; parkingSpaces?: string[]; storageUnit?: string }) =>
    db.apartment.upsert({
      where: { building_number: { building: data.building, number: data.number } }, update: {}, create: data,
    });
  const { id: unitA } = await seedApartment({ number: '304', building: 'A', floor: 3, parkingSpaces: ['P17'], storageUnit: 'S04' });
  await seedApartment({ number: '502', building: 'B', floor: 5 });
  for (const [email, role, name, apartmentId] of [
    ['resident@condohub.example', Role.resident, 'Marina Silva', unitA],
    ['staff@condohub.example', Role.staff, 'Alex Santos', null],
    ['admin@condohub.example', Role.administrator, 'Taylor Costa', null],
  ] as const) {
    await db.user.upsert({
      where: { email }, update: {},
      create: { name, email, phone: '+5500000000000', passwordHash, role, apartmentId, isVerified: true },
    });
  }

  const now = new Date();
  const tomorrow = new Date(now.getTime() + 86_400_000);
  const inTwoDays = new Date(now.getTime() + 2 * 86_400_000);
  const todayLabel = now.toISOString().slice(0, 10);
  await db.$transaction([
    db.condoSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1, name: 'CondoHub Demo', timeZone: 'America/Sao_Paulo' } }),
    db.visitor.upsert({
      where: { id: demoId(1) }, update: {},
      create: { id: demoId(1), name: 'Julia Lima', phone: '+5500000000001', arrivalDate: tomorrow, expirationDate: inTwoDays, accessCode: 'A3410', visitorType: 'guest', apartmentId: unitA },
    }),
    db.delivery.upsert({
      where: { id: demoId(2) }, update: {},
      create: { id: demoId(2), company: 'Correios', trackingNumber: 'DEMO123', receivedAt: now, recipientName: 'Marina Silva', packageType: 'Box', apartmentId: unitA },
    }),
    db.payment.upsert({
      where: { id: demoId(3) }, update: {},
      create: { id: demoId(3), referenceMonth: todayLabel.slice(0, 7), amount: 580.50, dueDate: tomorrow, apartmentId: unitA },
    }),
    db.reservation.upsert({
      where: { id: demoId(4) }, update: {},
      create: { id: demoId(4), area: 'pool', date: inTwoDays, startTime: '14:00', endTime: '16:00', reservationCode: 'POOL304', fee: 0, numberOfPeople: 4, residentName: 'Marina Silva', apartmentId: unitA },
    }),
    db.maintenanceRequest.upsert({
      where: { id: demoId(5) }, update: {},
      create: { id: demoId(5), category: 'plumbing', title: 'Leaking tap', requestDescription: 'The kitchen tap is dripping.', priority: 'medium', requesterName: 'Marina Silva', apartmentId: unitA },
    }),
    db.announcement.upsert({
      where: { id: demoId(6) }, update: {},
      create: { id: demoId(6), title: 'Water service notice', body: 'Routine maintenance is planned for next week.', category: 'maintenance' },
    }),
    db.appNotification.upsert({
      where: { id: demoId(7) }, update: {},
      create: { id: demoId(7), title: 'Delivery received', body: 'A package is at the front desk.', type: 'delivery', apartmentId: unitA },
    }),
    db.document.upsert({
      where: { id: demoId(8) }, update: {},
      create: { id: demoId(8), title: 'Building rules', category: 'rules', fileType: 'PDF', fileSize: 0 },
    }),
    db.communityPost.upsert({
      where: { id: demoId(9) }, update: {},
      create: { id: demoId(9), title: 'Looking for a book club', body: 'Does anyone meet on weekends?', category: 'general', authorName: 'Marina Silva', authorApartment: '304', apartmentId: unitA },
    }),
    db.message.upsert({
      where: { id: demoId(10) }, update: {},
      create: { id: demoId(10), text: 'Welcome! Let the front desk know if you need anything.', isFromUser: false, apartmentId: unitA },
    }),
    db.householdMember.upsert({
      where: { id: demoId(11) }, update: {},
      create: { id: demoId(11), name: 'Gabriel Silva', relationship: 'Sibling', apartmentId: unitA },
    }),
    db.pet.upsert({
      where: { id: demoId(12) }, update: {},
      create: { id: demoId(12), name: 'Pipoca', species: 'Dog', apartmentId: unitA },
    }),
    db.vehicle.upsert({
      where: { id: demoId(13) }, update: {},
      create: { id: demoId(13), licensePlate: 'DEMO304', model: 'Hatchback', color: 'Blue', parkingSpace: 'P17', apartmentId: unitA },
    }),
  ]);
}

main().catch((error: unknown) => {
  if (error instanceof Error) console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.$disconnect());
