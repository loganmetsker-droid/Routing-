// Existing synthetic Trovan preview recording. Chapter starts were checked against
// the actual 24fps MP4, not inferred from equal chapter lengths.
export const productTour = {
  source: '/marketing/trovan-product-tour.mp4',
  poster: '/marketing/trovan-product-tour-poster.webp',
  captions: '/marketing/trovan-product-tour.vtt',
  duration: 35.041667,
  chapters: [
  {
    "title": "Operations dashboard",
    "start": 0,
    "description": "The operations dashboard shows the sample day’s exceptions, work queue and route totals."
  },
  {
    "title": "Route planning",
    "start": 5.125,
    "description": "The planning map shows sample routes, connected stops and draft route summaries."
  },
  {
    "title": "Dispatch board",
    "start": 10,
    "description": "The Dispatch board pairs the route map with assignments and execution priorities."
  },
  {
    "title": "Route execution",
    "start": 14.875,
    "description": "The route-run screen shows progress, exceptions and stop details."
  },
  {
    "title": "Fleet tracking",
    "start": 19.75,
    "description": "The telemetry screen shows vehicle status alongside the fleet map."
  },
  {
    "title": "Proof of delivery",
    "start": 24.625,
    "description": "Proof of delivery shows a sample evidence list and the selected stop’s record."
  },
  {
    "title": "Customer tracking",
    "start": 29.5,
    "description": "A sample customer tracking page shows delivery status and stop progress."
  }
],
} as const;
