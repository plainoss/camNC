CREATE TABLE IF NOT EXISTS `agent_drafts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`mode` text NOT NULL,
	`target_doc_id` text,
	`base_revision` integer,
	`revision_seq` integer DEFAULT 1 NOT NULL,
	`title` text NOT NULL,
	`summary` text NOT NULL,
	`document_json` text NOT NULL,
	`script_source` text NOT NULL,
	`warnings_json` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`expires_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_drafts_user_status_updated_idx` ON `agent_drafts` (`user_id`,`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_drafts_expires_at_idx` ON `agent_drafts` (`expires_at`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `agent_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`target_doc_id` text,
	`base_revision` integer DEFAULT 0 NOT NULL,
	`base_doc_json` text NOT NULL,
	`scripts_json` text NOT NULL,
	`latest_script_id` text,
	`latest_candidate_json` text,
	`latest_report_json` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`expires_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_sessions_user_updated_idx` ON `agent_sessions` (`user_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_sessions_expires_at_idx` ON `agent_sessions` (`expires_at`);