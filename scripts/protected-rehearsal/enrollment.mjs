// The simulator can only replay its local, synthetic reviews and receipts.
// createRehearsal also checks the database, runtime and both operator sessions.
import { rehearsalEnrollment } from '../protected-operations/enrollment.mjs';
import { requirePin, reviewDigest, sealReview } from './policy.mjs';

export async function enrollment(manager,r,actor,action,digest,deadline,expectedReceipt) {
  const review = sealReview(r);
  requirePin(reviewDigest(review) === digest);
  return rehearsalEnrollment(manager,review,actor,action,digest,deadline,expectedReceipt);
}
