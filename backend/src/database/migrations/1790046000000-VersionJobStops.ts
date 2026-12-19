import type { MigrationInterface, QueryRunner } from 'typeorm';

export class VersionJobStops1790046000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query('ALTER TABLE job_stops ADD COLUMN superseded_at timestamptz');
    await runner.query('CREATE UNIQUE INDEX idx_job_stops_current_order ON job_stops (job_id, stop_order) WHERE superseded_at IS NULL');
    await runner.query('ALTER TABLE job_stops DROP CONSTRAINT job_stops_job_id_stop_order_key');
  }

  async down(runner: QueryRunner) {
    if ((await runner.query('SELECT 1 FROM job_stops WHERE superseded_at IS NOT NULL LIMIT 1')).length) {
      throw new Error('Cannot revert versioned job stops while historical versions exist.');
    }
    await runner.query('ALTER TABLE job_stops ADD CONSTRAINT job_stops_job_id_stop_order_key UNIQUE (job_id, stop_order)');
    await runner.query('DROP INDEX idx_job_stops_current_order');
    await runner.query('ALTER TABLE job_stops DROP COLUMN superseded_at');
  }
}
