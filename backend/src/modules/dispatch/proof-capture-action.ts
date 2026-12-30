import { ConflictException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { EntityManager, IsNull } from 'typeorm';
import { ProofArtifact } from './entities/proof-artifact.entity';
import { ProofCaptureAction } from './entities/proof-capture-action.entity';
import type { RouteRunStop } from './entities/route-run-stop.entity';

type Scope = Pick<ProofCaptureAction, 'id' | 'actorId' | 'organizationId' | 'routeId' | 'routeRunStopId'>;

export function proofScope(stop: RouteRunStop, actorId: string | undefined, id: string): Scope {
  if (!stop.organizationId || !actorId) throw new UnauthorizedException('Proof capture requires an authenticated user');
  return { id, organizationId: stop.organizationId, actorId, routeId: stop.routeId, routeRunStopId: stop.id };
}

export function proofDigest(input: unknown): string {
  // JSON object field order is incidental; stroke and point order is significant.
  const canonical = JSON.stringify(input, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  return createHash('sha256').update(canonical).digest('hex');
}

// Called only under the existing access and assignment checks. Never look up a
// receipt by the caller's action ID alone or return an object from another stop.
export async function readCapture(manager: EntityManager, scope: Scope, expected?: { kind: string; digest: string }) {
  const action = await manager.findOneBy(ProofCaptureAction, scope);
  if (!action) return null;
  if (expected && (action.kind !== expected.kind || action.digest !== expected.digest)) {
    throw new ConflictException('This upload action already has different content. Check saved proof.');
  }
  if (!action.proofId) return { status: 'pending' as const, proof: null };
  const proof = await manager.findOneBy(ProofArtifact, {
    id: action.proofId, organizationId: scope.organizationId, routeRunStopId: scope.routeRunStopId,
    createdByUserId: scope.actorId, type: action.kind,
  });
  if (!proof) throw new ServiceUnavailableException('Proof receipt requires operator review');
  return { status: 'completed' as const, proof };
}

export async function replayCapture(manager: EntityManager, scope: Scope, kind: string, digest: string) {
  const previous = await readCapture(manager, scope, { kind, digest });
  if (previous?.status === 'pending') {
    throw new ConflictException('Upload not yet confirmed. Check saved proof or contact dispatch.');
  }
  return previous?.proof;
}

// The stop write lock serializes retries. A globally unique ID also rejects
// accidental reuse across stops, accounts or fleets before storage is touched.
export async function reserveCapture(manager: EntityManager, scope: Scope, kind: string, digest: string,
  intentId: string | null, proofId: string | null) {
  const inserted = await manager.createQueryBuilder().insert().into(ProofCaptureAction)
    .values({ ...scope, kind, digest, intentId, proofId }).orIgnore().returning('id').execute();
  if (inserted.raw.length !== 1) throw new ConflictException('Proof action unavailable. Check saved proof.');
}

export async function settleCapture(manager: EntityManager, scope: Scope, intentId: string, proofId: string) {
  const settled = await manager.update(ProofCaptureAction, { ...scope, intentId, proofId: IsNull() }, { proofId });
  if (settled.affected !== 1) throw new ServiceUnavailableException('Proof reservation requires operator review');
}
