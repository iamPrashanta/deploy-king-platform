ALTER TABLE "sites" ALTER COLUMN "php_version" SET DEFAULT 'auto';--> statement-breakpoint
-- Apps made before "auto" existed hold the old default 8.2, which broke projects that need a newer PHP
-- (Laravel 13 needs 8.3). "auto" picks the lowest PHP the project's composer.json accepts.
UPDATE "sites" SET "php_version" = 'auto' WHERE "php_version" = '8.2';
