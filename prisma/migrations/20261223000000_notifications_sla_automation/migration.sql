-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('TICKET_CREATED', 'TICKET_ASSIGNED', 'TICKET_STATUS_CHANGED', 'TICKET_COMMENTED', 'TICKET_RESOLVED', 'TICKET_REOPENED', 'SLA_APPROACHING', 'SLA_BREACHED', 'TICKET_ESCALATED', 'REMINDER');

-- CreateEnum
CREATE TYPE "EmailDeliveryStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'SENT', 'FAILED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "SlaEventKind" AS ENUM ('FIRST_RESPONSE_WARNING', 'FIRST_RESPONSE_BREACHED', 'RESOLUTION_WARNING', 'RESOLUTION_BREACHED', 'ESCALATED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "TicketActivityType" ADD VALUE 'SLA_WARNING';
ALTER TYPE "TicketActivityType" ADD VALUE 'SLA_BREACHED';
ALTER TYPE "TicketActivityType" ADD VALUE 'ESCALATED';

-- AlterTable
ALTER TABLE "memberships" ADD COLUMN     "notificationPreferences" JSONB NOT NULL DEFAULT '{}';

-- AlterTable
ALTER TABLE "ticket_activities" ADD COLUMN     "notificationProcessedAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "tickets" ADD COLUMN     "escalationLevel" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "recipientMembershipId" UUID NOT NULL,
    "type" "NotificationType" NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "body" VARCHAR(1000) NOT NULL,
    "ticketId" UUID,
    "data" JSONB NOT NULL DEFAULT '{}',
    "dedupeKey" VARCHAR(200) NOT NULL,
    "readAt" TIMESTAMPTZ(3),
    "emailStatus" "EmailDeliveryStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
    "emailAttempts" INTEGER NOT NULL DEFAULT 0,
    "emailError" VARCHAR(300),
    "emailSentAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sla_events" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "ticketId" UUID NOT NULL,
    "kind" "SlaEventKind" NOT NULL,
    "dueAt" TIMESTAMPTZ(3) NOT NULL,
    "level" INTEGER NOT NULL DEFAULT 0,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sla_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "notifications_organizationId_recipientMembershipId_readAt_c_idx" ON "notifications"("organizationId", "recipientMembershipId", "readAt", "createdAt");

-- CreateIndex
CREATE INDEX "notifications_emailStatus_createdAt_idx" ON "notifications"("emailStatus", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_recipientMembershipId_dedupeKey_key" ON "notifications"("recipientMembershipId", "dedupeKey");

-- CreateIndex
CREATE INDEX "sla_events_organizationId_kind_occurredAt_idx" ON "sla_events"("organizationId", "kind", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "sla_events_ticketId_kind_dueAt_level_key" ON "sla_events"("ticketId", "kind", "dueAt", "level");

-- CreateIndex
CREATE INDEX "ticket_activities_notificationProcessedAt_createdAt_idx" ON "ticket_activities"("notificationProcessedAt", "createdAt");

-- CreateIndex
CREATE INDEX "tickets_organizationId_resolvedAt_idx" ON "tickets"("organizationId", "resolvedAt");

-- CreateIndex
CREATE INDEX "tickets_organizationId_assigneeMembershipId_status_idx" ON "tickets"("organizationId", "assigneeMembershipId", "status");

-- CreateIndex
CREATE INDEX "tickets_status_dueAt_idx" ON "tickets"("status", "dueAt");

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_recipientMembershipId_organizationId_fkey" FOREIGN KEY ("recipientMembershipId", "organizationId") REFERENCES "memberships"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_ticketId_organizationId_fkey" FOREIGN KEY ("ticketId", "organizationId") REFERENCES "tickets"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sla_events" ADD CONSTRAINT "sla_events_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sla_events" ADD CONSTRAINT "sla_events_ticketId_organizationId_fkey" FOREIGN KEY ("ticketId", "organizationId") REFERENCES "tickets"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;


-- Activities that existed before the notification outbox must not trigger notifications retroactively.
UPDATE "ticket_activities" SET "notificationProcessedAt" = now() WHERE "notificationProcessedAt" IS NULL;
