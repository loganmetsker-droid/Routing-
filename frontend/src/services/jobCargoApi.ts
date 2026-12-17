import { unwrapApiData, isReviewableManifest, manifestGroupKeys as groupKeys, type ReviewedPalletGroup } from '@shared/contracts';
export { isReviewableManifest, type ReviewedPalletGroup };
import { apiFetch } from './api.session';
import { isPreview } from './api.preview';
import { isRecord } from './api.types';

export const cargoDimensions = {
  palletCount: 'Number of pallets',
  palletLengthIn: 'Length per pallet (in)',
  palletWidthIn: 'Width per pallet (in)',
  palletHeightIn: 'Height per pallet (in)',
  palletWeightLb: 'Weight per pallet (lb)',
} as const;
export type CargoDimension = keyof typeof cargoDimensions;
export const dimensionKeys = Object.keys(cargoDimensions) as CargoDimension[];
export type CargoLoad = Record<CargoDimension, number> & { stackable: boolean };
export type CargoProfile = { id: string; name: string; load: CargoLoad };
export type CargoDecision = { source: 'measured'; load: CargoLoad } | { source: 'fleet_profile'; profileId: string } | { source: 'manifest' };

export function sameManifest(value: unknown, target: ReviewedPalletGroup[]) {
  return isReviewableManifest(value) && value.length === target.length &&
    value.every((g, i) => groupKeys.every(k => JSON.stringify(g[k]) === JSON.stringify(target[i][k])));
}

export function isCargoLoad(value: unknown): value is CargoLoad {
  return isRecord(value) && typeof value.stackable === 'boolean' &&
    Number.isSafeInteger(value.palletCount) && dimensionKeys.every(key => {
      const n = value[key];
      return typeof n === 'number' && Number.isFinite(n) && n > 0;
    });
}

export function sameCargo(value: unknown, target: CargoLoad) {
  return isCargoLoad(value) && value.stackable === target.stackable &&
    dimensionKeys.every(key => value[key] === target[key]);
}

const isProfile = (value: unknown): value is CargoProfile => isRecord(value) &&
  typeof value.id === 'string' && Boolean(value.id.trim()) && typeof value.name === 'string' &&
  Boolean(value.name.trim()) && isCargoLoad(value.load);

async function cargoRequest(path: string, payload?: unknown): Promise<unknown> {
  if (isPreview()) throw new Error('Cargo confirmation requires a live fleet workspace.');
  const response = await apiFetch(path, payload === undefined ? { cache: 'no-store' } :
    { method: 'POST', body: JSON.stringify(payload) });
  const raw: unknown = await response.json();
  if (isRecord(raw) && raw.error != null) throw new Error('The server did not return a successful cargo response.');
  return unwrapApiData<unknown>(raw);
}

export async function listCargoProfiles(): Promise<CargoProfile[]> {
  const data = await cargoRequest('/api/jobs/cargo-profiles');
  const records = Array.isArray(data) ? data : isRecord(data) ? data.items ?? data.profiles : null;
  if (!Array.isArray(records) || !records.every(isProfile))
    throw new Error('Could not verify the approved fleet profile list.');
  return records;
}

export async function createCargoProfile(name: string, load: CargoLoad): Promise<CargoProfile> {
  const data = await cargoRequest('/api/jobs/cargo-profiles', { name, load });
  if (!isRecord(data) || !isProfile(data.profile) || data.profile.name !== name || !sameCargo(data.profile.load, load))
    throw new Error('The server did not return a matching fleet profile receipt.');
  return data.profile;
}

export async function confirmCargo(jobId: string, expectedRevision: number, decision: CargoDecision): Promise<number> {
  const data = await cargoRequest(`/api/jobs/${encodeURIComponent(jobId)}/confirm-cargo`, { expectedRevision, ...decision });
  const job = isRecord(data) && isRecord(data.job) ? data.job : null;
  if (!job || job.id !== jobId || job.cargoVerified !== true || typeof job.revision !== 'number' ||
    !Number.isSafeInteger(job.revision) || job.revision <= expectedRevision)
    throw new Error('The server did not return a matching cargo confirmation receipt.');
  return job.revision;
}
