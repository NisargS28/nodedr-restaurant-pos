CREATE TABLE "quick_service_holds" (
    "id" UUID NOT NULL,
    "branchId" TEXT NOT NULL,
    "customerId" TEXT,
    "type" "OrderType" NOT NULL,
    "label" TEXT,
    "lines" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "saveId" UUID NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "quick_service_holds_pkey" PRIMARY KEY ("branchId", "id")
);

CREATE INDEX "quick_service_holds_branchId_updatedAt_idx"
    ON "quick_service_holds"("branchId", "updatedAt");

ALTER TABLE "quick_service_holds" ADD CONSTRAINT "quick_service_holds_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "quick_service_holds" ADD CONSTRAINT "quick_service_holds_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
