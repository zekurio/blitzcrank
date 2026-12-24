CREATE TABLE `actions` (
	`jobId` text NOT NULL,
	`key` text NOT NULL,
	`result` text,
	PRIMARY KEY(`jobId`, `key`),
	FOREIGN KEY (`jobId`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `jobs` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`payload` text NOT NULL,
	`createdAt` integer NOT NULL,
	`status` text NOT NULL,
	`error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_id_unique` ON `jobs` (`id`);--> statement-breakpoint
CREATE INDEX `jobs_unfinished` ON `jobs` (`sequence`) WHERE status in ('queued','running','cancelling');--> statement-breakpoint
CREATE TABLE `watches` (
	`id` text PRIMARY KEY NOT NULL,
	`threadKey` text NOT NULL,
	`thread` text NOT NULL,
	`runId` text NOT NULL,
	`targetKey` text NOT NULL,
	`target` text NOT NULL,
	`reason` text NOT NULL,
	`admin` integer NOT NULL,
	`source` text NOT NULL,
	`chain` integer NOT NULL,
	`status` text NOT NULL,
	`baseline` text NOT NULL,
	`createdAt` integer NOT NULL,
	`expiresAt` integer NOT NULL,
	`nextPollAt` integer NOT NULL,
	`lastPolledAt` integer,
	`consecutiveErrors` integer DEFAULT 0 NOT NULL,
	`outcome` text
);
--> statement-breakpoint
CREATE INDEX `watches_active` ON `watches` (`nextPollAt`) WHERE status = 'active';--> statement-breakpoint
CREATE INDEX `watches_thread_active` ON `watches` (`threadKey`,`createdAt`) WHERE status = 'active';