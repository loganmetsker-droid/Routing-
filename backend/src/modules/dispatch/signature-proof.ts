const MAX_SIGNATURE_STROKES = 64;
const MAX_SIGNATURE_POINTS_PER_STROKE = 1024;
const MAX_SIGNATURE_POINTS = 4096;

/** A typed name or an empty/undrawable stroke is not signature evidence. */
export function hasDrawableSignature(metadata: Record<string, unknown> | null | undefined): boolean {
  const signerName = metadata?.signerName;
  const strokes = metadata?.strokes;
  if (typeof signerName !== 'string' || !signerName.trim() || signerName.trim().length > 200 ||
      !Array.isArray(strokes) || strokes.length === 0 || strokes.length > MAX_SIGNATURE_STROKES) {
    return false;
  }
  let pointCount = 0;
  let drawable = false;
  for (const stroke of strokes) {
    if (!Array.isArray(stroke) || stroke.length === 0 || stroke.length > MAX_SIGNATURE_POINTS_PER_STROKE) {
      return false;
    }
    pointCount += stroke.length;
    if (pointCount > MAX_SIGNATURE_POINTS) return false;
    let previous: { x: number; y: number } | null = null;
    for (const point of stroke) {
      if (!point || typeof point !== 'object' || Array.isArray(point)) return false;
      const { x, y } = point as Record<string, unknown>;
      if (typeof x !== 'number' || typeof y !== 'number' ||
          !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
        return false;
      }
      if (previous && (previous.x !== x || previous.y !== y)) drawable = true;
      previous = { x, y };
    }
  }
  return drawable;
}
