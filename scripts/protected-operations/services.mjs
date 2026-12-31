// Only the offline operator entry point needs these services. No Nest app,
// scheduled tasks, queues, outbound webhooks or customer browser are started.
import { createRequire } from 'node:module';
const req = createRequire(new URL('../../backend/package.json',import.meta.url));
const compiled = path => req('./dist/backend/src/'+path);
const unavailable = () => { throw new Error('No outbound dispatch in protected operations'); };
export const { DataSource } = req('typeorm');
export const { JwtService } = req('@nestjs/jwt');
export const { ProtectedWorkos } = compiled('modules/auth/protected-workos.js');
export const { FinanceBindingService, financeOrderDigest } = compiled('modules/subscriptions/finance-binding.service.js');
export const { Subscription } = compiled('modules/subscriptions/entities/subscription.entity.js');
export const { PilotContractEvent } = compiled('modules/staff-operations/entities/pilot-contract-event.entity.js');
const Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
const User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
const Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
const Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
const Support = compiled('modules/staff-operations/entities/staff-support-session.entity.js').StaffSupportSession;
const Log = compiled('common/audit/audit-log.entity.js').AuditLog;
const Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
const Job = compiled('modules/jobs/entities/job.entity.js').Job;
const Customer = compiled('modules/customers/entities/customer.entity.js').Customer;
const Link = compiled('modules/dispatch/entities/public-tracking-link.entity.js').PublicTrackingLink;
const Route = compiled('modules/dispatch/entities/route.entity.js').Route;
const RunStop = compiled('modules/dispatch/entities/route-run-stop.entity.js').RouteRunStop;
const DispatchException = compiled('modules/dispatch/entities/dispatch-exception.entity.js').DispatchException;
const Version = compiled('modules/dispatch/entities/route-version.entity.js').RouteVersion;
const Event = compiled('modules/dispatch/entities/dispatch-event.entity.js').DispatchEvent;
const Reroute = compiled('modules/dispatch/entities/reroute-request.entity.js').RerouteRequest;
const DispatchService = compiled('modules/dispatch/dispatch.service.js').DispatchService;
const Driver = compiled('modules/drivers/entities/driver.entity.js').Driver;
const Vehicle = compiled('modules/vehicles/entities/vehicle.entity.js').Vehicle;
const Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
const Shift = compiled('modules/drivers/entities/shift.entity.js').Shift;
export const entities = [Subscription, PilotContractEvent, Organization, User, Membership, Session, Support, Log, Access, Revocation, Job, Customer,
  Link, Route, RunStop, Driver, Vehicle, Shift, DispatchException, Version, Event, Reroute];

export const models = { Organization, User, Membership, Session, Support, Log, Access, Revocation, Job, Customer,
  Link, Route, RunStop, Driver, Vehicle, Shift, DispatchException, Version, Event, Reroute };

export function guardedDispatch(db) {
  const repo = entity => db.getRepository(entity);
  const dispatchConfig = { get: (key, fallback) => key === 'ROUTING_SERVICE_URL'
    ? 'http://127.0.0.1:1' : key === 'DISPATCH_EVENT_RETENTION_DAYS' ? '0' : fallback };
  const Presentation = compiled('modules/dispatch/services/dispatch-presentation.service.js').DispatchPresentationService;
  const Events = compiled('modules/dispatch/services/dispatch-events.service.js').DispatchEventsService;
  const Versioning = compiled('modules/dispatch/services/route-versioning.service.js').RouteVersioningService;
  const Optimizer = compiled('modules/dispatch/services/dispatch-optimizer-state.service.js').DispatchOptimizerStateService;
  const presentation = new Presentation();
  const events = new Events(repo(Event), dispatchConfig);
  const versions = new Versioning(repo(Route), repo(Version), events, presentation);
  const optimizer = new Optimizer(repo(Event), events);
  return new DispatchService(repo(Route), repo(Vehicle), repo(Driver), repo(Job),
    repo(Reroute), repo(Event), repo(Version), { post: unavailable }, dispatchConfig,
    { emitRouteUpdated: unavailable }, {}, events, presentation, versions, optimizer);
}
