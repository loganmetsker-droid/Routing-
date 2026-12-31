// The adapter verifies the durable receipt inside the same transaction as the
// correction. Never copy rejected audit data (especially contacts) into errors.
import { isDeepStrictEqual } from 'node:util';
import { requirePin } from './integrity.mjs';

const uuid = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const exact = (actual, expected) => requirePin(isDeepStrictEqual(actual, expected));

function contact(email, phone) {
  const domain = email?.lastIndexOf('@');
  const digits = phone?.replace(/\D/g,'');
  return {
    email: !email ? null : domain > 0 ? '***'+email.slice(domain) : '[present]',
    phone: !phone ? null : digits ? '***'+digits.slice(-2) : '[present]',
  };
}

function version(value) {
  requirePin(uuid(value?.id) && Number.isSafeInteger(value.versionNumber) && value.versionNumber > 0 &&
    typeof value.status === 'string');
  return { id:value.id, versionNumber:value.versionNumber, status:value.status };
}

function assignment(before, after, body, routeId) {
  const {driverId, expectedUpdatedAt} = body;
  const vehicleId = before.vehicleId;
  const prior = before.effects, next = after.effects;
  requirePin(uuid(driverId) && uuid(vehicleId) && ['planned','assigned'].includes(before.status) &&
    ['planned','ready_for_dispatch'].includes(before.workflowStatus) &&
    ['planned','ready_for_dispatch'].includes(after.workflowStatus) &&
    Number.isFinite(Date.parse(after.updatedAt)) && Array.isArray(prior?.jobs) &&
    ['available','off_duty'].includes(prior.driver?.status) &&
    [null,vehicleId].includes(prior.driver.currentVehicleId) && Array.isArray(next?.createdRouteVersions));
  const jobs = prior.jobs.map(job => {
    requirePin(uuid(job?.id) && ['pending','unscheduled','assigned'].includes(job.status) &&
      (job.assignedRouteId === null || job.assignedRouteId === routeId));
    return { id:job.id, status:job.status, assignedRouteId:job.assignedRouteId };
  });
  requirePin(!jobs.length || uuid(routeId));
  const previousVersion = prior.latestRouteVersion === null ? null : version(prior.latestRouteVersion);
  const created = next.createdRouteVersions.map(version);
  const latest = created.at(-1) ?? previousVersion;
  requirePin(latest && created.every((item,i) =>
    item.versionNumber > (i ? created[i-1].versionNumber : previousVersion?.versionNumber ?? 0)));
  exact(before, {driverId:null, vehicleId, status:before.status, workflowStatus:before.workflowStatus,
    updatedAt:expectedUpdatedAt, effects:{
      driver:{id:driverId,status:prior.driver.status,currentVehicleId:prior.driver.currentVehicleId},
      vehicle:{id:vehicleId,status:'available'}, jobs, latestRouteVersion:previousVersion,
    }});
  exact(after, {driverId, vehicleId, status:'assigned', workflowStatus:after.workflowStatus,
    updatedAt:after.updatedAt, effects:{
      driver:{id:driverId,status:'on_route',currentVehicleId:vehicleId},
      vehicle:{id:vehicleId,status:'in_route'},
      jobs:jobs.map(({id})=>({id,status:'assigned',assignedRouteId:routeId})),
      latestRouteVersion:latest, createdRouteVersions:created,
    }});
}

export function verifyWriteAudit(action, row, body, sessionId) {
  const before = row?.old_value;
  requirePin(before && row.new_value && body);
  const {supportSessionId, targetOrganizationId, requestId, ...after} = row.new_value;
  requirePin(uuid(sessionId) && supportSessionId === sessionId && uuid(targetOrganizationId) && uuid(requestId));
  const match = (type, name) => requirePin(row.entity_type === type && row.action === name);
  switch (action) {
    case 'renameCustomer':
      match('customer','support_customer.rename');
      exact(before,{name:body.expectedName});
      exact(after,{name:body.name.trim()});
      break;
    case 'correctCustomerContact': {
      match('customer','support_customer.correct_contact');
      const changedFields = [];
      if (body.expectedEmail !== body.email) changedFields.push('email');
      if (body.expectedPhone !== body.phone) changedFields.push('phone');
      requirePin(changedFields.length);
      exact(before,contact(body.expectedEmail,body.expectedPhone));
      exact(after,{...contact(body.email,body.phone),changedFields});
      break;
    }
    case 'renameJobCustomer':
      match('job','support_job.correct_customer_name');
      exact(before,{customerName:body.expectedCustomerName,revision:body.expectedRevision});
      exact(after,{customerName:body.customerName.trim(),revision:body.expectedRevision+1});
      break;
    case 'acknowledgeException':
      match('dispatch_exception','support_exception.acknowledge');
      exact(before,{status:'OPEN',revision:body.expectedRevision});
      exact(after,{status:'ACKNOWLEDGED',revision:body.expectedRevision+1});
      break;
    case 'assignInitialRouteDriver':
      match('route','support_route.assign_initial_driver');
      assignment(before,after,body,row.entity_id);
      break;
    default: requirePin(false);
  }
}
