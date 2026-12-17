import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { describe, expect, it } from 'vitest';
import { FleetCargoConfirmation1790044000000 } from '../../database/migrations/1790044000000-FleetCargoConfirmation';

const url = process.env.TROVAN6_TEST_DATABASE_URL;
describe.skipIf(!url)('cargo migration on a historical fleet job', () => {
  it('does not backfill approval and can be reversed without changing the original job', async () => {
    const target = new URL(url!);
    if (!['localhost','127.0.0.1'].includes(target.hostname) || !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) throw Error('Disposable loopback database required');
    const db = await new DataSource({type:'postgres',url}).initialize();
    const q = db.createQueryRunner();
    try {
      await q.connect(); await q.startTransaction();
      // Roll back this complete scoped fixture, not the application's real migration history.
      const schema = 'cargo_migration_' + randomUUID().replaceAll('-','');
      await q.query('CREATE SCHEMA '+schema);
      await q.query('SET LOCAL search_path TO '+schema+',public');
      await q.query('CREATE TABLE organizations(id uuid PRIMARY KEY)');
      await q.query('CREATE TABLE jobs(id uuid PRIMARY KEY,organization_id uuid, weight numeric,volume numeric,quantity int,routing_requirements jsonb)');
      const id = randomUUID(), org = randomUUID(), synthetic = {load:{palletWeightLb:600, stackable:true}};
      await q.query('INSERT INTO organizations VALUES ($1)',[org]);
      await q.query('INSERT INTO jobs VALUES ($1,$2,600,1,1,$3::jsonb)',[id,org,JSON.stringify(synthetic)]);
      const migration = new FleetCargoConfirmation1790044000000();
      await migration.up(q);
      expect(await q.query('SELECT cargo_confirmation,routing_requirements FROM jobs WHERE id=$1',[id])).toEqual([{cargo_confirmation:null,routing_requirements:synthetic}]);
      expect(await q.query('SELECT id FROM fleet_cargo_profiles')).toEqual([]);
      await migration.down(q);
      expect(await q.query('SELECT id,routing_requirements FROM jobs WHERE id=$1',[id])).toEqual([{id,routing_requirements:synthetic}]);
      expect(await q.query('SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name=$3',[schema,'jobs','cargo_confirmation'])).toEqual([{n:0}]);
    } finally {
      if (q.isTransactionActive) await q.rollbackTransaction();
      await q.release(); await db.destroy();
    }
  });
});
