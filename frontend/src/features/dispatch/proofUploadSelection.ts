// Mirrors the existing proof upload endpoint. The API still verifies the bytes.
const proofMimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const proofExtensions = /\.(jpe?g|png|webp|pdf)$/i;
export const proofFileAccept = proofMimeTypes.join(',');
export const proofFileMaxBytes = 15 * 1024 * 1024;
export const proofFileHelp = 'JPEG, PNG, WebP, or PDF · up to 15 MiB per file.';

export function proofFileSelectionError(file: Pick<File, 'name' | 'type' | 'size'>): string | null {
  if (file.size === 0) return 'The selected file is empty. Choose a different file.';
  if (file.size > proofFileMaxBytes) return 'This file exceeds 15 MiB. Choose a smaller file.';
  const type = file.type.toLowerCase();
  const unspecified = !type || type === 'application/octet-stream';
  if (unspecified ? !proofExtensions.test(file.name) : !proofMimeTypes.includes(type)) {
    return 'Choose a JPEG, PNG, WebP, or PDF file.';
  }
  return null;
}
