-- External API (website integration). Safe to run more than once. MariaDB syntax (IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS `api_clients` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` int(10) unsigned NOT NULL,
  `branch_id` int(10) unsigned NOT NULL,
  `name` varchar(150) NOT NULL,
  `key_hash` char(64) NOT NULL,
  `webhook_url` varchar(500) DEFAULT NULL,
  `webhook_secret` varchar(128) DEFAULT NULL,
  `is_active` tinyint(1) NOT NULL DEFAULT 1,
  `last_used_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_api_clients_key_hash` (`key_hash`),
  KEY `idx_api_clients_branch` (`business_id`,`branch_id`),
  CONSTRAINT `fk_api_clients_business` FOREIGN KEY (`business_id`) REFERENCES `businesses` (`id`),
  CONSTRAINT `fk_api_clients_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `webhook_outbox` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `api_client_id` int(10) unsigned NOT NULL,
  `sku` varchar(50) NOT NULL,
  `payload` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`payload`)),
  `status` enum('pending','sent','failed') NOT NULL DEFAULT 'pending',
  `attempts` int(11) NOT NULL DEFAULT 0,
  `next_try_at` datetime NOT NULL DEFAULT current_timestamp(),
  `last_error` varchar(500) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  KEY `idx_webhook_outbox_due` (`status`,`next_try_at`),
  CONSTRAINT `fk_webhook_outbox_client` FOREIGN KEY (`api_client_id`) REFERENCES `api_clients` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

ALTER TABLE `sales`
  ADD COLUMN IF NOT EXISTS `channel` enum('pos','online') NOT NULL DEFAULT 'pos',
  ADD COLUMN IF NOT EXISTS `external_ref` varchar(100) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS `api_client_id` int(10) unsigned DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS `oversold` tinyint(1) NOT NULL DEFAULT 0,
  MODIFY COLUMN `payment_method` enum('cash','qr','online_banking','fpx','card') NOT NULL DEFAULT 'cash';
ALTER TABLE `sales` ADD UNIQUE KEY IF NOT EXISTS `uq_sales_external` (`api_client_id`,`external_ref`);

ALTER TABLE `stock_movements`
  ADD COLUMN IF NOT EXISTS `external_ref` varchar(100) DEFAULT NULL,
  MODIFY COLUMN `payment_method` enum('cash','qr','online_banking','fpx','card') DEFAULT NULL;

-- Lets the catalogue endpoint report "changed since" for quantity changes.
ALTER TABLE `product_branch_stock`
  ADD COLUMN IF NOT EXISTS `updated_at` datetime NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp();
