-- Historical checks and attempts that never finished parsing have unknown counts.
ALTER TABLE "SourceHealthLog" ADD COLUMN "parsedCount" INTEGER;
ALTER TABLE "SourceHealthLog" ADD COLUMN "newCount" INTEGER;
ALTER TABLE "SourceHealthLog" ADD COLUMN "revisedCount" INTEGER;
ALTER TABLE "SourceHealthLog" ADD COLUMN "isBackfill" BOOLEAN;
