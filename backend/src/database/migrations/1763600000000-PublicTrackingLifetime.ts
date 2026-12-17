import { MigrationInterface, QueryRunner } from 'typeorm';

export class PublicTrackingLifetime1763600000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE public_tracking_links (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        route_id uuid NOT NULL, organization_id uuid NOT NULL,
        vehicle_id uuid, driver_id uuid, expires_at timestamptz NOT NULL,
        location_stopped_at timestamptz, stop_reason text, summary jsonb NOT NULL
      );
      CREATE INDEX public_tracking_links_route_idx ON public_tracking_links(route_id);
      CREATE INDEX public_tracking_links_vehicle_idx ON public_tracking_links(vehicle_id)
        WHERE location_stopped_at IS NULL;
      CREATE FUNCTION stop_public_tracking_on_route_change() RETURNS trigger AS $$
      DECLARE why text;
      BEGIN
        IF TG_OP = 'DELETE' THEN
          UPDATE public_tracking_links SET location_stopped_at = clock_timestamp(), stop_reason = 'unavailable'
            WHERE route_id = OLD.id AND location_stopped_at IS NULL;
          RETURN OLD;
        END IF;
        IF TG_OP = 'UPDATE' THEN
          IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
            OR NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id
            OR NEW.driver_id IS DISTINCT FROM OLD.driver_id
            OR NEW.job_ids IS DISTINCT FROM OLD.job_ids THEN why := 'reassigned';
          ELSIF NEW.status::text IN ('completed', 'cancelled') THEN why := NEW.status::text;
          ELSIF NEW.workflow_status::text IN ('completed', 'cancelled') THEN why := NEW.workflow_status::text;
          ELSIF NEW.completed_at IS NOT NULL THEN why := 'completed';
          ELSIF NEW.deleted_at IS NOT NULL THEN why := 'unavailable';
          ELSIF OLD.actual_start IS NOT NULL AND NEW.actual_start IS DISTINCT FROM OLD.actual_start THEN why := 'journey_changed';
          ELSIF OLD.status::text = 'in_progress' AND NEW.status::text <> 'in_progress' THEN why := 'journey_changed';
          END IF;
          IF why IS NOT NULL THEN
            UPDATE public_tracking_links SET location_stopped_at = clock_timestamp(), stop_reason = why,
              summary = CASE WHEN why IN ('completed', 'cancelled') THEN
                jsonb_set(summary, '{routeRun}', (summary->'routeRun') || jsonb_build_object(
                  'status', why, 'workflowStatus', why, 'completedAt', NEW.completed_at))
                ELSE jsonb_set(summary, '{routeRun}', (summary->'routeRun') || jsonb_build_object(
                  'status', OLD.status::text, 'workflowStatus', OLD.workflow_status::text, 'completedAt', OLD.completed_at)) END
              WHERE route_id = OLD.id AND location_stopped_at IS NULL;
          ELSIF NEW.status IS DISTINCT FROM OLD.status OR NEW.workflow_status IS DISTINCT FROM OLD.workflow_status THEN
            UPDATE public_tracking_links SET summary = jsonb_set(summary, '{routeRun}',
              (summary->'routeRun') || jsonb_build_object('status', NEW.status::text, 'workflowStatus', NEW.workflow_status::text))
              WHERE route_id = OLD.id AND location_stopped_at IS NULL;
          END IF;
        END IF;
        -- A vehicle starting another journey must never remain visible through an older link.
        IF NEW.status::text = 'in_progress' AND NEW.actual_start IS NOT NULL AND NEW.vehicle_id IS NOT NULL THEN
          UPDATE public_tracking_links SET location_stopped_at = clock_timestamp(), stop_reason = 'journey_changed'
            WHERE vehicle_id = NEW.vehicle_id AND route_id <> NEW.id AND location_stopped_at IS NULL;
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER public_tracking_route_lifetime AFTER INSERT OR UPDATE OR DELETE ON routes
        FOR EACH ROW EXECUTE FUNCTION stop_public_tracking_on_route_change();
      CREATE FUNCTION stop_public_tracking_on_vehicle_change() RETURNS trigger AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          UPDATE public_tracking_links SET location_stopped_at = clock_timestamp(), stop_reason = 'unavailable'
            WHERE vehicle_id = OLD.id AND location_stopped_at IS NULL;
          RETURN OLD;
        END IF;
        IF NEW.organization_id IS DISTINCT FROM OLD.organization_id OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
          UPDATE public_tracking_links SET location_stopped_at = clock_timestamp(), stop_reason = 'reassigned'
            WHERE vehicle_id = OLD.id AND location_stopped_at IS NULL;
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER public_tracking_vehicle_lifetime AFTER UPDATE OR DELETE ON vehicles
        FOR EACH ROW EXECUTE FUNCTION stop_public_tracking_on_vehicle_change();
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TRIGGER public_tracking_route_lifetime ON routes;
      DROP TRIGGER public_tracking_vehicle_lifetime ON vehicles;
      DROP FUNCTION stop_public_tracking_on_vehicle_change();
      DROP FUNCTION stop_public_tracking_on_route_change();
      DROP TABLE public_tracking_links;
    `);
  }
}
