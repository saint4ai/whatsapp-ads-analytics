-- 008_cohort_tables.sql — забытая миграция cohort-фичи (модели+крон+вебхук есть, таблиц не было).
-- Не tenant-scoped (нет tenant_id) → RLS не нужен. Пустые таблицы = no-op, если фича не используется.
--
-- ИДЕМПОТЕНТНО (IF NOT EXISTS + DO-guard на FK), как 002–005: применение ручное, БЕЗ ledger
-- (_prisma_migrations не ведётся, см. Makefile) — повторный/пакетный прогон migrations/*.sql
-- (штатный сценарий при переносе сервера) не должен падать на «already exists».

-- CreateTable
CREATE TABLE IF NOT EXISTS "CohortGroup" (
    "id" TEXT NOT NULL,
    "instanceName" TEXT NOT NULL,
    "groupJid" TEXT NOT NULL,
    "inviteLink" TEXT,
    "name" TEXT NOT NULL,
    "cohortDate" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CohortGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "ScheduledPost" (
    "id" TEXT NOT NULL,
    "cohortGroupId" TEXT NOT NULL,
    "deadlineAt" TIMESTAMP(3) NOT NULL,
    "theme" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "mediaFile" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "sentAt" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "ScheduledPost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "GroupJoin" (
    "id" TEXT NOT NULL,
    "cohortGroupId" TEXT,
    "groupJid" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "matched" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "GroupJoin_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "CohortGroup_groupJid_key" ON "CohortGroup"("groupJid");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "CohortGroup_cohortDate_idx" ON "CohortGroup"("cohortDate");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ScheduledPost_status_deadlineAt_idx" ON "ScheduledPost"("status", "deadlineAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "GroupJoin_groupJid_phone_key" ON "GroupJoin"("groupJid", "phone");

-- AddForeignKey (PG не поддерживает ADD CONSTRAINT IF NOT EXISTS → guard через pg_constraint)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ScheduledPost_cohortGroupId_fkey') THEN
    ALTER TABLE "ScheduledPost" ADD CONSTRAINT "ScheduledPost_cohortGroupId_fkey" FOREIGN KEY ("cohortGroupId") REFERENCES "CohortGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'GroupJoin_cohortGroupId_fkey') THEN
    ALTER TABLE "GroupJoin" ADD CONSTRAINT "GroupJoin_cohortGroupId_fkey" FOREIGN KEY ("cohortGroupId") REFERENCES "CohortGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
