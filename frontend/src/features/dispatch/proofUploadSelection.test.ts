import { expect, test } from 'vitest';
import { proofFileAccept, proofFileMaxBytes, proofFileSelectionError } from './proofUploadSelection';

test('all four supported proof types can be selected up to the exact server limit', () => {
  expect(proofFileAccept).toBe('image/jpeg,image/png,image/webp,application/pdf');
  for (const [name, type] of [
    ['photo.jpeg', 'image/jpeg'], ['photo.png', 'image/png'],
    ['photo.webp', 'image/webp'], ['proof.pdf', 'application/pdf'],
  ]) {
    expect(proofFileSelectionError({ name, type, size: 15_728_640 })).toBeNull();
  }
});

test('empty, too large and unsupported files are rejected before transfer', () => {
  const pdf = { name: 'proof.pdf', type: 'application/pdf', size: 32 };
  expect(proofFileSelectionError({ ...pdf, size: 0 })).toMatch(/empty/i);
  expect(proofFileSelectionError({ ...pdf, size: proofFileMaxBytes + 1 })).toMatch(/15 MiB/i);
  expect(proofFileSelectionError({ ...pdf, type: 'image/heic' })).toMatch(/Choose a JPEG/i);
  expect(proofFileSelectionError({ ...pdf, name: 'photo.heic', type: '' })).toMatch(/Choose a JPEG/i);
  expect(proofFileSelectionError({ ...pdf, type: '' })).toBeNull();
});
