CREATE TABLE `batches` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` text NOT NULL,
	`title` text NOT NULL,
	`source` text NOT NULL,
	`user_id` text,
	`api_key_id` text,
	`job_count` integer NOT NULL,
	`finished_at` text,
	`reprint_of` text,
	`idempotency_scope` text,
	`idempotency_key` text,
	`request_fingerprint` text
);
--> statement-breakpoint
CREATE INDEX `batches_created` ON `batches` (`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `batches_idempotency` ON `batches` (`idempotency_scope`,`idempotency_key`);--> statement-breakpoint
ALTER TABLE `jobs` ADD `batch_id` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `batch_index` integer;--> statement-breakpoint
CREATE INDEX `jobs_batch` ON `jobs` (`batch_id`,`batch_index`);