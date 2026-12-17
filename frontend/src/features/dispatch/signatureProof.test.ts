import { describe, expect, it } from 'vitest';
import {
  appendSignaturePoint,
  isValidSignatureProofMetadata,
  parseSignatureStrokes,
  selectValidSignatureArtifact,
  startSignatureStroke,
} from './signatureProof';

describe('signature proof trace', () => {
  const drawn = [[{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }]];

  it('keeps a bounded drawn signature for review', () => {
    expect(parseSignatureStrokes(drawn)).toEqual(drawn);
    expect(isValidSignatureProofMetadata({ signerName: 'Jordan', strokes: drawn })).toBe(true);
    expect(isValidSignatureProofMetadata({ signerName: 'Jordan' })).toBe(false);
  });

  it.each([
    undefined,
    [],
    [null],
    [[null]],
    [[{ x: 0.1, y: 0.2 }]],
    [[{ x: 0.1, y: 0.2 }, { x: 0.1, y: 0.2 }]],
    [[{ x: 0.1, y: 0.2 }, { x: Number.NaN, y: 0.3 }]],
    [[{ x: 0.1, y: 0.2 }, { x: 2, y: 0.3 }]],
    [Array.from({ length: 1025 }, (_, index) => ({ x: index % 2 ? 0.1 : 0.2, y: 0.3 }))],
  ])('rejects missing, malformed, undrawable, or excessive traces', (value) => {
    expect(parseSignatureStrokes(value)).toBeNull();
  });

  it('keeps long pen input within the server limits without losing the endpoints', () => {
    let strokes = [[{ x: 0.1, y: 0.2 }]];
    for (let index = 1; index <= 2500; index += 1) {
      strokes = appendSignaturePoint(strokes, { x: 0.1 + index / 5000, y: 0.2 + index / 6000 });
    }
    expect(strokes[0].length).toBeLessThanOrEqual(1024);
    expect(strokes[0][0]).toEqual({ x: 0.1, y: 0.2 });
    expect(strokes[0].at(-1)).toEqual({ x: 0.6, y: 0.2 + 2500 / 6000 });
    expect(parseSignatureStrokes(strokes)).not.toBeNull();
  });

  it('thins across strokes when total pointer input reaches the server limit', () => {
    const strokes = Array.from({ length: 4 }, (_, strokeIndex) =>
      Array.from({ length: 1024 }, (_, pointIndex) => ({ x: pointIndex / 1023, y: strokeIndex / 4 })));
    const appended = appendSignaturePoint(strokes, { x: 0.9, y: 0.9 });
    expect(appended.reduce((count, stroke) => count + stroke.length, 0)).toBeLessThanOrEqual(4096);
    expect(appended[3].at(-1)).toEqual({ x: 0.9, y: 0.9 });
    expect(parseSignatureStrokes(appended)).not.toBeNull();
  });

  it('compacts at pointer-down before adding a new stroke at the total limit', () => {
    const strokes = Array.from({ length: 4 }, (_, strokeIndex) =>
      Array.from({ length: 1024 }, (_, pointIndex) => ({ x: pointIndex / 1023, y: strokeIndex / 4 })));
    const started = startSignatureStroke(strokes, { x: 0.1, y: 0.9 });
    expect(started).toHaveLength(5);
    expect(started[4]).toEqual([{ x: 0.1, y: 0.9 }]);
    expect(started.reduce((count, stroke) => count + stroke.length, 0)).toBeLessThanOrEqual(4096);
    expect(parseSignatureStrokes(started)).not.toBeNull();
  });

  it('shows only a valid signature and honors the server-selected artifact ID', () => {
    const artifacts = [
      { id: 'legacy', type: 'SIGNATURE', metadata: { signerName: 'Old name' }, createdAt: '2026-01-01' },
      { id: 'first-valid', type: 'SIGNATURE', metadata: { signerName: 'First', strokes: drawn }, createdAt: '2026-01-02' },
      { id: 'latest-valid', type: 'SIGNATURE', metadata: { signerName: 'Latest', strokes: drawn }, createdAt: '2026-01-03' },
    ];
    expect(selectValidSignatureArtifact(artifacts, 'first-valid')?.id).toBe('first-valid');
    expect(selectValidSignatureArtifact(artifacts, 'legacy')).toBeNull();
    expect(selectValidSignatureArtifact(artifacts)?.id).toBe('latest-valid');
  });
});
