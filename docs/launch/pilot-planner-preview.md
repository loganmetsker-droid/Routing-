# Homepage planner image — 23 November 2026

`frontend/public/marketing/pilot-planner-preview.png` is an unretouched local screenshot of Trovan’s customer planner, not an illustration, customer record, optimized road-route claim, or hosted acceptance record.

- Source: the first-fleet local integration candidate’s `RoutingWorkspacePage` and its built-in `clean-route-day` fixture. Installed Chrome, light appearance, CSS viewport 1100 × 900, device scale 1.5 (1650 × 1350 PNG).
- Capture: start the repository’s `scripts/playwright-preview-server.mjs` on loopback; use `e2e/helpers/preview-session.ts` with the synthetic dispatcher and no real token. Open `/routing?serviceDate=2026-06-03&workspaceMode=test&scenario=clean-route-day`, choose **Routes**, wait for the planner and fonts, then capture the viewport. The synthetic service date differs from the capture date in the app header.
- Network: allow only the loopback preview and loopback mock API; block service workers and non-loopback requests. The app’s Clean map requests external Esri tiles, which were blocked. The Routes tab is a real non-map view. No tiles were substituted or product text, metrics, identity, preview labels or warnings concealed. The 57 planner checks and 120 stops belong to the synthetic fixture.
- Source PNG SHA-256: `fc479574ca866b5d68819466f4c9326e8883263b039e8834e474985c72ff51a6` (273,701 bytes). Responsive WebP renditions use the same uncropped image, width 640 (35,624 bytes), 768 (46,532 bytes), or 1650 (126,358 bytes). Use the 1650-wide descriptor and intrinsic dimensions 1650 × 1350 for the full image.
- Suggested accessible description: “Trovan route planner showing draft checks, planned mileage, and route summaries for a sample fleet.”
