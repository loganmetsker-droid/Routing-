import { MigrationInterface, QueryRunner } from 'typeorm';

export class FleetCargoConfirmation1790044000000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query('ALTER TABLE jobs ADD COLUMN cargo_confirmation jsonb');
    await db.query(`CREATE TABLE fleet_cargo_profiles (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id), name varchar(100) NOT NULL,
      load jsonb NOT NULL, approved_by uuid NOT NULL, approved_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,name))`);
    // Also invalidate on writes outside JobsService. Reverting a measurement later must not revive approval.
    await db.query(`CREATE FUNCTION invalidate_job_cargo() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.cargo_confirmation IS NOT NULL AND OLD.cargo_confirmation IS NOT DISTINCT FROM NEW.cargo_confirmation
           AND (OLD.routing_requirements->'load' IS DISTINCT FROM NEW.routing_requirements->'load'
             OR OLD.weight IS DISTINCT FROM NEW.weight OR OLD.volume IS DISTINCT FROM NEW.volume
             OR OLD.quantity IS DISTINCT FROM NEW.quantity OR OLD.organization_id IS DISTINCT FROM NEW.organization_id)
        THEN NEW.cargo_confirmation := NULL; END IF;
        RETURN NEW;
      END; $$`);
    await db.query('CREATE TRIGGER clear_stale_cargo BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION invalidate_job_cargo()');
  }
  async down(db: QueryRunner) {
    await db.query('DROP TRIGGER clear_stale_cargo ON jobs');
    await db.query('DROP FUNCTION invalidate_job_cargo()');
    await db.query('DROP TABLE fleet_cargo_profiles');
    await db.query('ALTER TABLE jobs DROP COLUMN cargo_confirmation');
  }
}
