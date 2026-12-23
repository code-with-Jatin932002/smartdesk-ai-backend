-- CreateEnum
CREATE TYPE "TicketAiInsightKind" AS ENUM ('CLASSIFICATION', 'PRIORITY', 'SUMMARY', 'RESOLUTION');

-- CreateEnum
CREATE TYPE "TicketAiDecision" AS ENUM ('PENDING', 'ACCEPTED', 'OVERRIDDEN', 'DISMISSED');

-- CreateTable
CREATE TABLE "ticket_ai_insights" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "ticketId" UUID NOT NULL,
    "kind" "TicketAiInsightKind" NOT NULL,
    "result" JSONB NOT NULL,
    "sourceFingerprint" CHAR(64) NOT NULL,
    "promptVersion" INTEGER NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "model" VARCHAR(80) NOT NULL,
    "decision" "TicketAiDecision" NOT NULL DEFAULT 'PENDING',
    "appliedValue" VARCHAR(40),
    "decidedByMembershipId" UUID,
    "decidedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ticket_ai_insights_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_embeddings" (
    "ticketId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "embedding" public.vector(768),
    "embeddingModel" VARCHAR(80) NOT NULL,
    "contentHash" CHAR(64) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ticket_embeddings_pkey" PRIMARY KEY ("ticketId")
);

-- CreateIndex
CREATE INDEX "ticket_ai_insights_organizationId_kind_decision_idx" ON "ticket_ai_insights"("organizationId", "kind", "decision");

-- CreateIndex
CREATE UNIQUE INDEX "ticket_ai_insights_ticketId_kind_key" ON "ticket_ai_insights"("ticketId", "kind");

-- CreateIndex
CREATE INDEX "ticket_embeddings_organizationId_idx" ON "ticket_embeddings"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "ticket_embeddings_ticketId_organizationId_key" ON "ticket_embeddings"("ticketId", "organizationId");

-- AddForeignKey
ALTER TABLE "ticket_ai_insights" ADD CONSTRAINT "ticket_ai_insights_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_ai_insights" ADD CONSTRAINT "ticket_ai_insights_ticketId_organizationId_fkey" FOREIGN KEY ("ticketId", "organizationId") REFERENCES "tickets"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_ai_insights" ADD CONSTRAINT "ticket_ai_insights_decidedByMembershipId_organizationId_fkey" FOREIGN KEY ("decidedByMembershipId", "organizationId") REFERENCES "memberships"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_embeddings" ADD CONSTRAINT "ticket_embeddings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_embeddings" ADD CONSTRAINT "ticket_embeddings_ticketId_organizationId_fkey" FOREIGN KEY ("ticketId", "organizationId") REFERENCES "tickets"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

