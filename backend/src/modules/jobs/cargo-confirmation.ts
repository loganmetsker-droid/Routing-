import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { isReviewableManifest, type JobLoadRequirements, type JobRoutingRequirements } from '@shared/contracts';

const quantities = ['palletCount', 'palletLengthIn', 'palletWidthIn', 'palletHeightIn', 'palletWeightLb'] as const;
export type CargoLoad = Record<(typeof quantities)[number], number> & { stackable: boolean };
export type CargoConfirmation = { id: string; source: 'measured' | 'manifest' | 'fleet_profile'; profileId?: string;
  jobId: string; organizationId: string; actorId: string; confirmedAt: string; fingerprint: string };
type CargoJob = { id?: string; organizationId?: string | null; weight?: number | string | null; volume?: number | string | null;
  quantity?: number | string | null; routingRequirements?: JobRoutingRequirements | null; cargoConfirmation?: CargoConfirmation | null };

export function cleanCargoLoad(input: unknown): CargoLoad {
  const load = input as Partial<CargoLoad> | null;
  if (!load || Array.isArray(load) || Object.keys(load).some(k => ![...quantities, 'stackable'].includes(k))
      || quantities.some(k => typeof load[k] !== 'number' || !Number.isFinite(load[k]) || load[k]! <= 0)
      || !Number.isSafeInteger(load.palletCount) || typeof load.stackable !== 'boolean') {
    throw new BadRequestException('Enter a positive whole pallet count, dimensions in inches, weight per pallet in pounds and a stacking decision.');
  }
  const result = Object.fromEntries([...quantities, 'stackable'].map(k => [k, (load as CargoLoad)[k as keyof CargoLoad]])) as CargoLoad;
  if (!Number.isFinite(result.palletCount * result.palletWeightLb) || !Number.isFinite(result.palletCount * result.palletLengthIn * result.palletWidthIn * result.palletHeightIn)) {
    throw new BadRequestException('The cargo totals must be finite.');
  }
  return result;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => [k, canonical(v)]));
  return value;
}
export function cargoFingerprint(job: CargoJob): string | null {
  const load = job.routingRequirements?.load;
  if (!load) return null;
  if (load.palletGroups?.length ? !completeGroups(load) : (quantities.some(k => typeof load[k] !== 'number' ||
      !Number.isFinite(load[k]) || load[k]! <= 0) || !Number.isSafeInteger(load.palletCount) || typeof load.stackable !== 'boolean')) return null;
  const scalar = (v: unknown) => v == null ? null : Number(v);
  return createHash('sha256').update(JSON.stringify(canonical({ load, weight: scalar(job.weight), volume: scalar(job.volume), quantity: scalar(job.quantity) }))).digest('hex');
}
export function makeCargoConfirmation(job: CargoJob, actorId: string, source: CargoConfirmation['source'], profileId?: string): CargoConfirmation {
  const fingerprint = cargoFingerprint(job);
  if (!job.id || !job.organizationId || !actorId || !fingerprint || (source === 'fleet_profile' && !profileId)) {
    throw new BadRequestException('A complete reviewed load, fleet job and operator are required.');
  }
  return { id: randomUUID(), actorId, jobId: job.id, organizationId: job.organizationId, source, ...(profileId ? {profileId} : {}),
    confirmedAt: new Date().toISOString(), fingerprint };
}
export function hasConfirmedCargo(job: CargoJob): boolean {
  const c = job?.cargoConfirmation;
  return !!(c?.id && c.actorId && c.confirmedAt && c.jobId === job.id && c.organizationId === job.organizationId &&
    (c.source === 'measured' || c.source === 'manifest' || (c.source === 'fleet_profile' && c.profileId)) && c.fingerprint && c.fingerprint === cargoFingerprint(job));
}

function completeGroups(load: JobLoadRequirements) {
  return isReviewableManifest(load.palletGroups);
}

/** Attest the stored, locked manifest. No replacement group data is accepted from a caller. */
export function measuredManifest(existing: JobLoadRequirements | null | undefined): JobLoadRequirements {
  if (!existing || !completeGroups(existing)) throw new BadRequestException('Every pallet group needs explicit count, dimensions, weight and stackability before confirmation.');
  const groups = existing.palletGroups!;
  const palletCount = groups.reduce((n,g) => n + g.quantity,0);
  const totalWeightKg = Number((groups.reduce((n,g) => n + g.quantity * g.weightLb,0)/2.2046226218).toFixed(2));
  const totalVolumeM3 = Number((groups.reduce((n,g) => n + g.quantity * g.lengthIn * g.widthIn * g.heightIn,0)/61023.7441).toFixed(2));
  if (!Number.isSafeInteger(palletCount) || ![totalWeightKg,totalVolumeM3].every(v => Number.isFinite(v) && v > 0)) {
    throw new BadRequestException('Manifest totals exceed the supported range or precision.');
  }
  // Strip obsolete uniform measurements; capacity/packing reads actual groups, not an average pallet.
  const {palletLengthIn:_l,palletWidthIn:_w,palletHeightIn:_h,palletWeightLb:_lb,...constraints} = existing;
  // A restrictive load-level flag must not be silently discarded by a group-level fit reader.
  if ((existing.stackable === false || existing.fragile === true) && groups.some(g => g.stackable && !g.fragile)) {
    throw new BadRequestException('Resolve the conflict between load-level and pallet-group stacking restrictions before confirmation.');
  }
  return {...constraints,palletCount,totalWeightKg,totalVolumeM3,palletGroups:groups,
    stackable:existing.stackable !== false && groups.every(g => g.stackable && !g.fragile)};
}

export function measuredCargo(existing: JobLoadRequirements | null | undefined, input: CargoLoad): JobLoadRequirements {
  // Never flatten a mixed manifest or silently drop packing constraints.
  if ((existing?.palletGroups?.length ?? 0) > 1) {
    throw new BadRequestException('This load contains different pallet groups. Review every group in the saved manifest.');
  }
  if (existing?.palletGroups?.length && existing.palletGroups.some(g => g.lengthIn !== input.palletLengthIn ||
    g.widthIn !== input.palletWidthIn || g.heightIn !== input.palletHeightIn || g.weightLb !== input.palletWeightLb ||
    (g.stackable != null && g.stackable !== input.stackable)) ||
    existing?.palletGroups?.length && existing.palletGroups.reduce((sum,g) => sum + g.quantity, 0) !== input.palletCount) {
    throw new BadRequestException('This load contains different pallet groups. Review the individual groups before confirming; no measurements were changed.');
  }
  const totalWeightKg = Number((input.palletCount * input.palletWeightLb / 2.2046226218).toFixed(2));
  const totalVolumeM3 = Number((input.palletCount * input.palletLengthIn * input.palletWidthIn * input.palletHeightIn / 61023.7441).toFixed(2));
  if (totalWeightKg <= 0 || totalVolumeM3 <= 0) throw new BadRequestException('Measured cargo is below the supported weight or volume precision.');
  return { ...existing, ...input, totalWeightKg, totalVolumeM3,
    ...(existing?.palletGroups?.length ? {palletGroups:existing.palletGroups.map(g => ({...g,stackable:input.stackable}))} : {}) };
}
