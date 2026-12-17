// This is a document permission boundary, not authorization to read a run.
export const isDriverRunDocument = (path) => /^\/driver\/route-runs\/[A-Za-z0-9_-]+\/?$/.test(path);
