ALTER TABLE "Visitor" ADD COLUMN "passIssued" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "Visitor_issued_access_code" ON "Visitor" ("accessCode") WHERE "passIssued";

ALTER TABLE "CommunityPost" ALTER COLUMN "apartmentId" DROP NOT NULL;

ALTER TABLE "Payment" ADD COLUMN "recordedById" UUID;
