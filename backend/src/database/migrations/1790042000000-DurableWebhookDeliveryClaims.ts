import { MigrationInterface, QueryRunner } from 'typeorm';

export class DurableWebhookDeliveryClaims1790042000000 implements MigrationInterface {
  name = 'DurableWebhookDeliveryClaims1790042000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE webhook_deliveries
        ADD COLUMN IF NOT EXISTS service_access_version integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS delivery_mode varchar(8) NOT NULL DEFAULT 'dispatch',
        ADD COLUMN IF NOT EXISTS lease_token uuid NULL,
        ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz NULL
    `);
    // Existing pending events created after the current active service epoch
    // remain eligible. Older events stay at version zero and cannot revive
    // after a prior suspension/reactivation.
    await queryRunner.query(`
      UPDATE webhook_deliveries AS delivery
      SET service_access_version = access.version
      FROM organization_service_access AS access
      WHERE delivery.organization_id = access.organization_id
        AND delivery.status = 'PENDING'
        AND access.status = 'active'
        AND delivery.created_at >= access.changed_at
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_pending_claim
      ON webhook_deliveries (organization_id, created_at)
      WHERE status = 'PENDING'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS idx_webhook_deliveries_pending_claim`);
    await queryRunner.query(`
      ALTER TABLE webhook_deliveries
        DROP COLUMN IF EXISTS lease_expires_at,
        DROP COLUMN IF EXISTS lease_token,
        DROP COLUMN IF EXISTS delivery_mode,
        DROP COLUMN IF EXISTS service_access_version
    `);
  }
}
