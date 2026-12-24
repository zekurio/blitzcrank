import { sql } from "drizzle-orm"
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core"

import type { JobStatus } from "./jobs.ts"
import type { WatchRecord } from "./watch-types.ts"

export const jobs = sqliteTable(
  "jobs",
  {
    sequence: integer().primaryKey({ autoIncrement: true }),
    id: text().notNull().unique(),
    payload: text().notNull(),
    createdAt: integer().notNull(),
    status: text().$type<JobStatus>().notNull(),
    error: text(),
  },
  (t) => [
    index("jobs_unfinished")
      .on(t.sequence)
      .where(sql`status in ('queued','running','cancelling')`),
  ],
)

export const actions = sqliteTable(
  "actions",
  {
    jobId: text()
      .notNull()
      .references(() => jobs.id),
    key: text().notNull(),
    result: text({ mode: "json" }).$type<{ value?: unknown }>(),
  },
  (t) => [primaryKey({ columns: [t.jobId, t.key] })],
)

export const watches = sqliteTable(
  "watches",
  {
    id: text().primaryKey(),
    threadKey: text().notNull(),
    thread: text({ mode: "json" }).$type<WatchRecord["thread"]>().notNull(),
    runId: text().notNull(),
    targetKey: text().notNull(),
    target: text({ mode: "json" }).$type<WatchRecord["target"]>().notNull(),
    reason: text().notNull(),
    admin: integer({ mode: "boolean" }).notNull(),
    source: text().notNull(),
    chain: integer().notNull(),
    status: text().$type<WatchRecord["status"]>().notNull(),
    baseline: text({ mode: "json" }).$type<WatchRecord["baseline"]>().notNull(),
    createdAt: integer().notNull(),
    expiresAt: integer().notNull(),
    nextPollAt: integer().notNull(),
    lastPolledAt: integer(),
    consecutiveErrors: integer().notNull().default(0),
    outcome: text({ mode: "json" }).$type<
      NonNullable<WatchRecord["outcome"]>
    >(),
  },
  (t) => [
    index("watches_active")
      .on(t.nextPollAt)
      .where(sql`status = 'active'`),
    index("watches_thread_active")
      .on(t.threadKey, t.createdAt)
      .where(sql`status = 'active'`),
  ],
)

// Initial migration embedded in the standalone executable.
export const initialSchema = `
BEGIN IMMEDIATE;
CREATE TABLE jobs (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
  createdAt INTEGER NOT NULL, status TEXT NOT NULL, error TEXT
);
CREATE TABLE actions (
  jobId TEXT NOT NULL REFERENCES jobs(id), key TEXT NOT NULL,
  result TEXT, PRIMARY KEY(jobId, key)
);
-- Finished jobs stay for review, so without this every lookup of the
-- unfinished ones would read the whole history.
CREATE INDEX jobs_unfinished ON jobs(sequence)
  WHERE status IN ('queued', 'running', 'cancelling');
CREATE TABLE watches (
  id TEXT PRIMARY KEY NOT NULL,
  threadKey TEXT NOT NULL,
  thread TEXT NOT NULL,
  runId TEXT NOT NULL,
  targetKey TEXT NOT NULL,
  target TEXT NOT NULL,
  reason TEXT NOT NULL,
  admin INTEGER NOT NULL,
  source TEXT NOT NULL,
  chain INTEGER NOT NULL,
  status TEXT NOT NULL,
  baseline TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  nextPollAt INTEGER NOT NULL,
  lastPolledAt INTEGER,
  consecutiveErrors INTEGER NOT NULL DEFAULT 0,
  outcome TEXT
);
CREATE INDEX watches_active ON watches(nextPollAt)
  WHERE status = 'active';
CREATE INDEX watches_thread_active ON watches(threadKey, createdAt)
  WHERE status = 'active';
PRAGMA user_version = 1;
COMMIT;
`
