CREATE TABLE `api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`token_prefix` text NOT NULL,
	`token_hash` text NOT NULL,
	`scopes` text NOT NULL,
	`printer_ids` text,
	`target_ids` text,
	`confirm_prints` integer DEFAULT false NOT NULL,
	`created_by` text,
	`created_at` text NOT NULL,
	`last_used_at` text,
	`expires_at` text,
	`revoked_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_token_hash_unique` ON `api_keys` (`token_hash`);--> statement-breakpoint
CREATE TABLE `assets` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`mime` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`width` integer,
	`height` integer,
	`created_by` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`at` text NOT NULL,
	`actor_type` text NOT NULL,
	`actor_id` text,
	`action` text NOT NULL,
	`entity_type` text,
	`entity_id` text,
	`details` text,
	`ip` text
);
--> statement-breakpoint
CREATE INDEX `audit_at` ON `audit_log` (`at`);--> statement-breakpoint
CREATE TABLE `counters` (
	`name` text PRIMARY KEY NOT NULL,
	`value` integer DEFAULT 0 NOT NULL,
	`step` integer DEFAULT 1 NOT NULL,
	`prefix` text DEFAULT '' NOT NULL,
	`pad` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `drafts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`template_id` text,
	`base_version` integer,
	`document` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `drafts_user_template` ON `drafts` (`user_id`,`template_id`);--> statement-breakpoint
CREATE TABLE `events` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`type` text NOT NULL,
	`payload` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `events_id_unique` ON `events` (`id`);--> statement-breakpoint
CREATE INDEX `events_created` ON `events` (`created_at`);--> statement-breakpoint
CREATE TABLE `fonts` (
	`asset_id` text PRIMARY KEY NOT NULL,
	`family` text NOT NULL,
	`family_lower` text NOT NULL,
	`weight` integer NOT NULL,
	`style` text NOT NULL,
	`postscript_name` text,
	`source` text NOT NULL,
	`license_note` text
);
--> statement-breakpoint
CREATE TABLE `ipp_jobs` (
	`printer_id` text NOT NULL,
	`ipp_job_id` integer NOT NULL,
	`job_id` text NOT NULL,
	PRIMARY KEY(`printer_id`, `ipp_job_id`)
);
--> statement-breakpoint
CREATE TABLE `job_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`node_id` text NOT NULL,
	`attempt_no` integer NOT NULL,
	`state` text NOT NULL,
	`labels_done` integer DEFAULT 0 NOT NULL,
	`bytes_sent` integer DEFAULT 0 NOT NULL,
	`confirmation` text,
	`error_code` text,
	`error_message` text,
	`offered_at` text NOT NULL,
	`started_at` text,
	`finished_at` text,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `attempts_job` ON `job_attempts` (`job_id`);--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` text NOT NULL,
	`source` text NOT NULL,
	`title` text NOT NULL,
	`user_id` text,
	`api_key_id` text,
	`printer_id` text NOT NULL,
	`target_id` text,
	`template_id` text,
	`template_version` integer,
	`document` text,
	`records` text NOT NULL,
	`copies` integer NOT NULL,
	`label_count` integer NOT NULL,
	`kind` text NOT NULL,
	`source_blob` text,
	`source_mime` text,
	`raster_options` text,
	`render_context` text,
	`state` text NOT NULL,
	`hold_reason` text,
	`hold_details` text,
	`policy_override` text,
	`artifact_manifest` text,
	`diagnostics` text NOT NULL,
	`error_code` text,
	`error_message` text,
	`idempotency_scope` text,
	`idempotency_key` text,
	`request_fingerprint` text,
	`reprint_of` text,
	`priority` integer DEFAULT 0 NOT NULL,
	`media_roll_id` text,
	`dispatched_at` text,
	`started_at` text,
	`finished_at` text,
	`labels_done` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `jobs_state` ON `jobs` (`state`);--> statement-breakpoint
CREATE INDEX `jobs_printer_queue` ON `jobs` (`printer_id`,`state`,`priority`,`created_at`);--> statement-breakpoint
CREATE INDEX `jobs_created` ON `jobs` (`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_idempotency` ON `jobs` (`idempotency_scope`,`idempotency_key`);--> statement-breakpoint
CREATE TABLE `ledger` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`job_id` text NOT NULL,
	`label_index` integer NOT NULL,
	`at` text NOT NULL,
	`printer_id` text NOT NULL,
	`media_roll_id` text,
	`media_profile_id` text,
	`template_id` text,
	`template_version` integer,
	`source` text NOT NULL,
	`user_id` text,
	`api_key_id` text,
	`outcome` text NOT NULL,
	`confirmation` text NOT NULL,
	`length_mm` real
);
--> statement-breakpoint
CREATE INDEX `ledger_at` ON `ledger` (`at`);--> statement-breakpoint
CREATE INDEX `ledger_printer_at` ON `ledger` (`printer_id`,`at`);--> statement-breakpoint
CREATE INDEX `ledger_template_at` ON `ledger` (`template_id`,`at`);--> statement-breakpoint
CREATE INDEX `ledger_roll` ON `ledger` (`media_roll_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_job_label` ON `ledger` (`job_id`,`label_index`);--> statement-breakpoint
CREATE TABLE `media_profiles` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`width_mm` real NOT NULL,
	`length_mm` real,
	`gap_mm` real DEFAULT 0 NOT NULL,
	`sensing` text NOT NULL,
	`material` text NOT NULL,
	`corner_radius_mm` real DEFAULT 0 NOT NULL,
	`color` text DEFAULT '#ffffff' NOT NULL,
	`vendor_sku` text,
	`labels_per_roll` integer,
	`roll_length_mm` real,
	`price_cents` integer,
	`notes` text,
	`archived` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE `media_rolls` (
	`id` text PRIMARY KEY NOT NULL,
	`profile_id` text NOT NULL,
	`label` text NOT NULL,
	`initial_quantity` real NOT NULL,
	`remaining_quantity` real NOT NULL,
	`warn_threshold` real DEFAULT 0 NOT NULL,
	`status` text NOT NULL,
	`printer_id` text,
	`loaded_at` text,
	`emptied_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`profile_id`) REFERENCES `media_profiles`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `rolls_printer` ON `media_rolls` (`printer_id`,`status`);--> statement-breakpoint
CREATE TABLE `node_pairing_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`created_by` text,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`used_at` text,
	`node_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `node_pairing_tokens_token_hash_unique` ON `node_pairing_tokens` (`token_hash`);--> statement-breakpoint
CREATE TABLE `nodes` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`credential_hash` text NOT NULL,
	`platform` text,
	`version` text,
	`protocol` integer,
	`last_seen_at` text,
	`last_ip` text,
	`disabled_at` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `printer_setting_changes` (
	`id` text PRIMARY KEY NOT NULL,
	`printer_id` text NOT NULL,
	`requested` text NOT NULL,
	`persist` integer NOT NULL,
	`state` text NOT NULL,
	`readback` text,
	`error` text,
	`created_by` text,
	`created_at` text NOT NULL,
	`finished_at` text
);
--> statement-breakpoint
CREATE TABLE `printers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`location` text,
	`driver` text NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`serial` text,
	`identity_key` text NOT NULL,
	`node_id` text,
	`node_local_id` text,
	`connection` text,
	`adopted` integer DEFAULT false NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`deleted` integer DEFAULT false NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`capabilities` text NOT NULL,
	`settings_schema` text NOT NULL,
	`actions` text DEFAULT '[]' NOT NULL,
	`observed_settings` text,
	`observed_settings_at` text,
	`status` text NOT NULL,
	`status_at` text,
	`calibration_offset_x_mm` real DEFAULT 0 NOT NULL,
	`calibration_offset_y_mm` real DEFAULT 0 NOT NULL,
	`output_rotation` integer DEFAULT 0 NOT NULL,
	`auto_rotate_direction` text DEFAULT 'cw' NOT NULL,
	`max_labels_per_job` integer,
	`mismatch_policy` text DEFAULT 'hold' NOT NULL,
	`loaded_roll_id` text,
	`ipp_enabled` integer DEFAULT false NOT NULL,
	`ipp_slug` text NOT NULL,
	`ipp_access` text DEFAULT 'lan' NOT NULL,
	`ipp_uuid` text NOT NULL,
	`continuous_default_length_mm` real DEFAULT 50 NOT NULL,
	`capability_overrides` text,
	`job_settings` text DEFAULT '{}' NOT NULL,
	`ipp_default_policy` text DEFAULT 'fit' NOT NULL,
	`ipp_dither` text DEFAULT 'auto' NOT NULL,
	`hardware_counter` integer,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `printers_identity_key_unique` ON `printers` (`identity_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `printers_ipp_slug_unique` ON `printers` (`ipp_slug`);--> statement-breakpoint
CREATE INDEX `printers_node` ON `printers` (`node_id`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`ip` text,
	`user_agent` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `targets` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`media_profile_id` text,
	`printer_ids` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `targets_slug_unique` ON `targets` (`slug`);--> statement-breakpoint
CREATE TABLE `template_versions` (
	`template_id` text NOT NULL,
	`version` integer NOT NULL,
	`document` text NOT NULL,
	`contract_hash` text NOT NULL,
	`change_note` text,
	`created_by` text,
	`created_at` text NOT NULL,
	PRIMARY KEY(`template_id`, `version`),
	FOREIGN KEY (`template_id`) REFERENCES `templates`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `templates` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`tags` text NOT NULL,
	`favorite` integer DEFAULT false NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	`current_version` integer NOT NULL,
	`recommended_media_profile_ids` text NOT NULL,
	`thumbnail_blob` text,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`last_printed_at` text,
	`print_count` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `templates_archived_favorite` ON `templates` (`archived`,`favorite`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`display_name` text NOT NULL,
	`password_hash` text NOT NULL,
	`role` text NOT NULL,
	`locale` text DEFAULT 'de' NOT NULL,
	`default_printer_id` text,
	`disabled_at` text,
	`created_at` text NOT NULL,
	`last_login_at` text,
	`failed_logins` integer DEFAULT 0 NOT NULL,
	`locked_until` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_username_unique` ON `users` (`username`);--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`webhook_id` text NOT NULL,
	`event_seq` integer NOT NULL,
	`attempt` integer NOT NULL,
	`state` text NOT NULL,
	`next_attempt_at` text,
	`response_status` integer,
	`error` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `webhooks` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`url` text NOT NULL,
	`secret_enc` text NOT NULL,
	`events` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_by` text,
	`created_at` text NOT NULL
);
