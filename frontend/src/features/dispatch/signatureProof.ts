export type SignaturePoint = { x: number; y: number };

type SignatureArtifactCandidate = {
  id: string;
  type: string;
  metadata?: unknown;
  createdAt?: string;
};

function thinStroke(stroke: SignaturePoint[]): SignaturePoint[] {
  if (stroke.length <= 2) return stroke;
  return stroke.filter((_, index) => index === 0 || index === stroke.length - 1 || index % 2 === 0);
}

/** Thin dense pointer input while preserving endpoints and the submitted shape. */
export function appendSignaturePoint(strokes: SignaturePoint[][], point: SignaturePoint): SignaturePoint[][] {
  if (strokes.length === 0) return [[point]];
  let next = strokes.map((stroke) => stroke.slice());
  const lastIndex = next.length - 1;
  if (next[lastIndex].length >= 1024) next[lastIndex] = thinStroke(next[lastIndex]);
  if (next.reduce((count, stroke) => count + stroke.length, 0) >= 4096) {
    next = next.map(thinStroke);
  }
  if (next.reduce((count, stroke) => count + stroke.length, 0) >= 4096) return next;
  next[lastIndex] = [...next[lastIndex], point];
  return next;
}

export function startSignatureStroke(strokes: SignaturePoint[][], point: SignaturePoint): SignaturePoint[][] {
  if (strokes.length >= 64) return strokes;
  return appendSignaturePoint([...strokes, []], point);
}

/** Accept only a bounded, drawable trace before rendering or submitting it. */
export function parseSignatureStrokes(value: unknown): SignaturePoint[][] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null;
  let pointCount = 0;
  let drawable = false;
  const strokes: SignaturePoint[][] = [];
  for (const rawStroke of value) {
    if (!Array.isArray(rawStroke) || rawStroke.length === 0 || rawStroke.length > 1024) return null;
    pointCount += rawStroke.length;
    if (pointCount > 4096) return null;
    const stroke: SignaturePoint[] = [];
    let previous: SignaturePoint | null = null;
    for (const rawPoint of rawStroke) {
      const point = rawPoint && typeof rawPoint === 'object' && !Array.isArray(rawPoint)
        ? rawPoint as Record<string, unknown>
        : null;
      if (!point || typeof point.x !== 'number' || typeof point.y !== 'number' ||
        !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
        point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return null;
      const next = { x: point.x, y: point.y };
      if (previous && (previous.x !== next.x || previous.y !== next.y)) drawable = true;
      stroke.push(next);
      previous = next;
    }
    strokes.push(stroke);
  }
  return drawable ? strokes : null;
}

export function isValidSignatureProofMetadata(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const metadata = value as Record<string, unknown>;
  return typeof metadata.signerName === 'string' &&
    metadata.signerName.trim().length > 0 && metadata.signerName.trim().length <= 200 &&
    parseSignatureStrokes(metadata.strokes) !== null;
}

/** Match the server-selected proof when present; never display a name-only legacy row as a signature. */
export function selectValidSignatureArtifact<T extends SignatureArtifactCandidate>(
  artifacts: T[],
  preferredId?: string | null,
): T | null {
  const valid = artifacts.filter((artifact) =>
    artifact.type.toUpperCase() === 'SIGNATURE' && isValidSignatureProofMetadata(artifact.metadata));
  if (preferredId) return valid.find((artifact) => artifact.id === preferredId) ?? null;
  return valid.slice().sort((left, right) =>
    String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))[0] ?? null;
}
