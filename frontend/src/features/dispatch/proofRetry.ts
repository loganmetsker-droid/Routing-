import { getProofReceipt } from './api/routeRunsApi';
import { getSessionRevision } from '../../services/customerSessionBoundary';

export type ProofKind = 'SIGNATURE' | 'BOL' | 'DOCUMENT';
type Receipt = { kind: ProofKind; actionId: string };

// Only an opaque operation ID survives reload. No files, names, signatures,
// credentials or customer notes. An ID is never evidence of success.
export function proofRetry(stopId: string, routeId: string, driverId: string, organizationId: string) {
  const revision = getSessionRevision();
  const prefix = ['trovan-proof-v1', organizationId, driverId, routeId, stopId].map(encodeURIComponent).join(':');
  const key = (kind: ProofKind) => prefix + ':' + kind;
  let saving = false;
  let timestamp: string | undefined;
  const pending = (): Receipt | undefined => {
    for (const kind of ['SIGNATURE', 'BOL', 'DOCUMENT'] as const) {
      const actionId = sessionStorage.getItem(key(kind));
      if (actionId) return { kind, actionId };
    }
  };
  function assertSession() {
    if (revision !== getSessionRevision()) throw new Error('Session changed. Check saved proof.');
  }
  function clear(receipt: Receipt) {
    if (sessionStorage.getItem(key(receipt.kind)) === receipt.actionId) {
      sessionStorage.removeItem(key(receipt.kind));
      timestamp = undefined;
    }
  }

  async function check(receipt: Receipt) {
    assertSession();
    const result = await getProofReceipt(stopId, receipt.actionId);
    assertSession();
    if (result.status === 'pending') throw new Error('Upload not confirmed yet. Check saved proof or contact dispatch. Do not upload another copy.');
    return result.proofId;
  }

  return {
    pending,
    async run(kind: ProofKind, send: (actionId: string, capturedAt: string) => Promise<unknown>,
      refresh: (proofId: string) => Promise<boolean>) {
      if (saving) return false;
      saving = true;
      try {
        assertSession();
        const previous = pending();
        if (previous) {
          const savedId = await check(previous);
          if (savedId) {
            if (!await refresh(savedId)) throw new Error('Proof was received. Refresh the route before continuing.');
            clear(previous);
            if (kind !== previous.kind) {
              throw new Error('Previous proof confirmed. Please select the next upload again.');
            }
            // The receipt proves the earlier save, not the current selection.
            return 'recovered' as const;
          }
          if (kind !== previous.kind) throw new Error('Check the previous upload before adding more proof.');
        }
        const receipt = previous ?? { kind, actionId: crypto.randomUUID() };
        sessionStorage.setItem(key(kind), receipt.actionId);
        timestamp ??= new Date().toISOString();
        await send(receipt.actionId, timestamp);
        assertSession();
        clear(receipt);
        return 'sent' as const;
      } finally {
        saving = false;
      }
    },
    async reconcile(refresh: (proofId: string) => Promise<boolean>) {
      const receipt = pending();
      if (!receipt || saving) return;
      const savedId = await check(receipt);
      if (!savedId) return 'missing';
      if (!await refresh(savedId)) throw new Error('Proof was received. Refresh the route before continuing.');
      clear(receipt);
      return receipt.kind;
    },
  };
}
