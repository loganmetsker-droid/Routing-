import type { MigrationInterface, QueryRunner } from 'typeorm';

export class JobSignaturePolicy1790045000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query('ALTER TABLE jobs ADD COLUMN signature_policy jsonb');
  }

  async down(runner: QueryRunner) {
    // A rollback must never discard operator decisions.
    await runner.query('LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE');
    if ((await runner.query('SELECT 1 FROM jobs WHERE signature_policy IS NOT NULL LIMIT 1')).length) {
      throw new Error('Preserve signature decisions before reverting this migration.');
    }
    await runner.query('ALTER TABLE jobs DROP COLUMN signature_policy');
  }
}
