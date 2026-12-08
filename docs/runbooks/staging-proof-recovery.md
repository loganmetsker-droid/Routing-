# Protected staging proof-file recovery — proposed drill

Status: **not approved or run**. The existing R2 smoke proves a round-trip with bytes kept by the same process. This drill instead tests whether a separately stored provider copy can be recovered when the primary is unavailable. It proves neither a production backup schedule nor a retention promise.

## Mechanism and cost to verify

R2's [S3 compatibility table](https://developers.cloudflare.com/r2/api/s3/api/) does not implement bucket versioning. [Bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/) prevent deletion or overwrite during retention but cannot recover a missing object. Cloudflare's [Super Slurper](https://developers.cloudflare.com/r2/data-migration/super-slurper/) documents an R2 source and R2 destination for managed one-off copies; it supports source selection and explicitly skipping destination overwrites. The [provider API](https://developers.cloudflare.com/api/resources/r2/subresources/super_slurper/) exposes exact-key selection. Use that approved boundary or a demonstrably unique synthetic prefix whose only entry has been independently listed. Do not allow a full-bucket job or assume continuous replication.

Use three distinct private Standard storage buckets: the source containing only the approved synthetic fixture, a backup, and an initially empty recovery target. Do not point production or an existing staging application at the recovery bucket. Use bucket-scoped credentials; the backup grant must not be available to the application. Confirm that the staged account can use the proposed separate buckets and that no jurisdiction changes are needed. The backup and recovery grants should be separated and short-lived where supported; do not reuse production or broadly scoped credentials. See [R2 token permissions](https://developers.cloudflare.com/r2/api/tokens/).

The proposed exercise makes two managed copies of one object up to 1 MiB, plus the original write and bounded read/list verification. Under [published R2 Standard pricing](https://developers.cloudflare.com/r2/pricing/#super-slurper), the tool has no separate fee and each sub-100 MiB destination copy uses one Class A operation. At most 3 MiB of additional simultaneous object data and the small request count should be **$0 incremental** if available account-wide bucket, storage and request allowances cover them. Confirm the actual account headroom, source-side requests and terms before authorizing the drill. This is not checkout verification, a spending cap, or a price for ongoing production backups. Do not run if the quota or proposed resource count differs.

## Sequence after approval

1. Pin the exact staging SHA and operator. Review the three bucket identities, exact synthetic key, allowed credentials, written test scope and cleanup authority before any remote action. No production grants, customer objects, public bucket access, persistence settings, existing locks, lifecycles or database settings are part of this exercise.
2. Upload one representative synthetic proof through the authorized staging workflow, or use an already-authorized staging workflow's synthetic output if the source is dedicated to the exercise. Confirm its application readback and record its SHA-256 and length before copying. Store those values in the private drill record; do not store a real proof object there.
3. Copy only the exact synthetic object, primary → backup, with overwrite disabled. Record provider job completion, source and destination in private evidence, and independently download the backup bytes to verify the original digest. A successful task status alone is insufficient. Cloudflare notes that [ETags can differ on copy](https://developers.cloudflare.com/r2/data-migration/super-slurper/#etags).
4. Simulate primary loss **without deleting it**: operate from a fresh restore session without primary-read credentials or a primary download. Prove the restore identity cannot read the primary and can only read the backup and write to the isolated recovery target. Confirm the recovery key is absent under independently authorized read credentials; access denial is not evidence of absence. Copy the same key, backup → recovery, with overwrite disabled. Confirm provider completion and independently download the recovered bytes. A primary loss-of-access drill does not prove recovery from a Cloudflare account-wide outage or loss of both copies.
5. Compare the two freshly downloaded copies to the original digest using the block below. For the application recovery checkpoint, use a separately approved, isolated verification runtime with the recovery bucket and matching synthetic database reference. Confirm the authorized user can download and verify that exact file, and that the unrelated synthetic tenant cannot. If that runtime is not available, record storage-only recovery as partial; do not silently switch the running application or mark the gate passed.
6. Privately retain exact SHA, synthetic ID, provider job references, observed start/end times, copy age, byte length and SHA-256, restore grant boundaries, application verification and cleanup outcome. Do not publish filenames, bucket/credential details or file contents. Cleanup requires the approved scoped procedure; this dry-run design does not authorize deleting objects, revoking someone else's grants or removing locks.

### Local byte comparison

Run this in Bash after separate authorised downloads of the backup and recovered files. Set `TROVAN_SYNTHETIC_PROOF_SHA256` to the reviewed lowercase original digest recorded **before** the drill, not a digest computed from a recovery result. Use the exact two local filenames below. This block reads local files only; it does not fetch anything, alter files, or certify their provider provenance.

```bash
(
set -u
proof_fail() { printf 'Byte check failed: %s\n' "$1" >&2; exit 1; }
[[ "${TROVAN_SYNTHETIC_PROOF_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] || proof_fail 'invalid original digest'
[[ ! backup-readback.bin -ef recovered-readback.bin ]] || proof_fail 'readbacks refer to the same file'
for proof_readback in backup-readback.bin recovered-readback.bin; do
  [[ -f "$proof_readback" && -s "$proof_readback" && ! -L "$proof_readback" ]] || proof_fail 'expected non-empty, regular, non-symlink readback'
  proof_line="$(shasum -a 256 "$proof_readback")" || proof_fail 'checksum command failed'
  [[ "${proof_line%% *}" == "$TROVAN_SYNTHETIC_PROOF_SHA256" ]] || proof_fail 'digest mismatch'
done
printf '%s\n' 'Both synthetic readbacks match the recorded original digest (byte check only).'
)
```

## Decisions this drill cannot make

Before any customer proof data, approve the ongoing backup location, capture frequency and monitoring, recovery-point and recovery-time targets, retention/lock policy, access review, deletion/export treatment of surviving copies, and the owner/legal wording. A separate bucket in the same account limits application-level loss but does not isolate account-wide loss. No production backup, independent account, new provider, or customer-facing guarantee is selected here. The launch gate stays open until the real protected drill and ongoing handling policy have been reviewed.
