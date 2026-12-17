/** Shared with multipart regressions; only the proof endpoint uses these bounds. */
export const PROOF_UPLOAD_OPTIONS = {
  limits: {
    fileSize: 15 * 1024 * 1024,
    files: 1,
    fields: 16,
    parts: 18,
    fieldNameSize: 100,
    fieldSize: 64 * 1024,
    headerPairs: 1000,
  },
};
