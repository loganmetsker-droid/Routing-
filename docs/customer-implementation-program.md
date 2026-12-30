# Customer Implementation Program

Curriculum version 1.2. The Jobs procedures and companion guide were updated 2026-12-10; the lesson recertification version is unchanged.

## Purpose

This is the acceptance map for the customer-led implementation and training program. A customer may use video, written procedures, or both. The required workspace task, knowledge check, and saved readiness evidence are the same in either format.

The searchable Academy guide is canonical. The versioned Customer Launch Docket is the printable handoff companion.

### Route Operations and Driver Quick Start update

Use the in-app written guide for cargo, explicit stop signatures, separate route start, and the proof picker. The existing videos and downloaded guides are overviews until reviewed against the new steps. This text update does not reset lesson completion.

Instructor check: import the unchanged two-stop template. Match a measured load or approved fleet profile to each saved job. Save and reopen each signature choice. Correct one routing-critical value and confirm the old draft cannot be used; solve again, then publish and send. Confirm the actual start separately. Reject an unsupported proof file, choose a supported file and verify the correct stop and artifact in a fresh dispatcher session. Record a non-serviced outcome honestly and confirm its follow-up remains open.

Ask the dispatcher to explain why sending is not starting, and what to do when a job changes after solving. Ask the driver which files are supported and whether an unconfirmed upload permits departure. A video watch or correct answer is not evidence that any save occurred.

Recapture after visual review: Jobs cargo and reopening the receipt; explicit pickup and delivery signature choices; correction and re-solve; Dispatch sent versus started; proof rejection and retry; fresh dispatcher readback and a non-serviced follow-up. Update captions, written fallback, downloadable docket, chapter times and media receipts together. Do not replace captions independently of the recorded audio.

For an assisted first-fleet session, use the [operator-led script and two-stop rehearsal file](runbooks/operator-first-fleet-onboarding.md). It separates a successful preview from a verified save and names the stop conditions before dispatch.

## Start-to-finish curriculum

| Stage | Target | Owner | Video track | Written procedures | Required evidence |
|---|---|---|---|---:|---|
| 1. Kickoff and ownership | Day 1 | Customer Champion | Start Here | 2 | Champion, pilot team, practice date, support path, and docket |
| 2. Workspace foundation | Day 1 | Champion or Admin | Workspace Setup | 2 | Workspace settings and successful role-based sign-ins |
| 3. Operational records | Day 2 | Champion, Admin, or fleet owner | Workspace Setup | 3 | Active Driver, ready vehicle, and accurate pilot customers |
| 4. Route-day data | Day 3 | Dispatcher | Route Operations | 2 | Reconciled import, valid locations, and explained exclusions |
| 5. Plan and approve | Day 4 | Dispatcher | Route Operations | 2 | Provider provenance, resolved blockers, and published version |
| 6. Dispatch and practice | Days 5-6 | Dispatcher and pilot Driver | Route Operations and Driver Quick Start | 4 | Dispatch, Driver events, proof, message history, and resolved exception |
| 7. Monitor and close | Day 6 | Dispatcher, Champion, and Viewer | Route Operations and Viewer Basics | 3 | Tracking state, proof, resolved exceptions, and closed route record |
| 8. Readiness and first 30 days | Day 7 and ongoing | Customer Champion | Go-Live | 3 | Ready-for-review state, signoff, launch date, KPI owners, and escalation path |

Total: 8 stages and 21 written procedures.

## Customer artifacts

- Authenticated Academy overview and role-filtered lessons: `/academy`
- Searchable written program, index, Q&A, and troubleshooting: `/academy/guide`
- Mobile Driver help: `/driver/help`
- Public searchable knowledge base: `/support`
- Versioned docket ZIP: `/downloads/trovan-customer-launch-docket-v1.zip`
- Customer Launch Docket PDF: `/downloads/trovan-customer-launch-docket-v1.pdf`
- Driver Quick Start PDF: `/downloads/trovan-driver-quick-start-v1.pdf`
- Six captioned local-AI lessons: `frontend/public/training/*.mp4`
- Eighteen Playwright-captured annotated screenshots: `frontend/public/training/guides/*.png`

## Training-media acceptance

- Real sanitized interface is recorded with Playwright.
- A visible cursor glides to and clicks the documented controls.
- Desktop recordings are 1280 by 720; Driver recordings are centered mobile captures.
- Final video is 30 fps H.264 with AAC audio and fast-start metadata.
- Narration is refined by the configured server-local model and synthesized by local Kokoro TTS.
- The synthesized narration and captions do not say the product brand name.
- Every lesson includes WebVTT captions, a transcript-equivalent article, chapters, a workspace task, and a knowledge check.

## Written-guide acceptance

Each procedure includes the audience, page route, goal, annotated screenshot, exact click target, instruction, expected result, safety warning where needed, and completion evidence. Every procedure belongs to exactly one program stage. Every video chapter links to one or more existing procedures.

The guide contains common implementation Q&A and symptom-first troubleshooting. Troubleshooting paths include the likely cause, ordered customer checks, and the precise condition for escalation.

## Automated verification

- Catalog unit tests validate role filtering, media fields, content versions, 8 stages, 21 unique procedures, chapter-to-procedure mappings, screenshots, Q&A, and troubleshooting.
- Playwright tests validate public support search and downloads, Owner access to all stages and procedures, image responses, video chapter seeking, persisted lesson completion, and the mobile Driver guide.
- The preview browser cases use synthetic browser storage, not the production API. For a **real local** progress check, build the backend, then run `PLAYWRIGHT_CHANNEL=chrome node scripts/rehearse-first-fleet-academy.mjs` from an isolated checkout. The harness requires installed PostgreSQL with PostGIS (set `FLEET_PG_BIN` to its binary directory if needed), Redis and a local browser. It provisions its own empty local database, leaves email unconfigured, rejects one submission, retries against the real API, and signs in again in a new browser context to compare the saved lesson to PostgreSQL. It never takes an existing database URL. This is not evidence of hosted WorkOS, actual email delivery or a customer's signoff.
- The same real-local rehearsal also checks the signed-in owner's team membership, a genuinely empty invitation list, and keyboard recovery when invitation or readiness evidence is unavailable. It never creates an invitation.
- Media scripts validate minimum duration, caption coverage, 30 fps video, H.264/AAC codecs, and zero spoken brand-name detections.
- The docket builder fails when a required screenshot is missing. For a full release, render every PDF page and review layout, clipping, and legibility. For a targeted guide correction, verify that only the intended package entries changed and inspect the rendered pages affected by the correction.

## Readiness rule

Implementation progress shows training and workspace activity. Separate counts can come from separate routes and people. A review invitation is not approval to launch. Bring the same practice route and jobs, its provider-backed road evidence, assignment and actual start, terminal stop outcomes, and required proof read back by dispatch. Resolve missing evidence in its source workspace, not with a browser-only checkbox.

## Ownership boundary

The customer Champion owns data preparation, internal scheduling, team completion, the practice route, and reinforcement. Standard onboarding includes Academy, docket, best-effort support, and one 30-minute readiness review. Data cleanup, custom integrations, live team training, onsite implementation, and customer-specific process design remain separately scoped.
