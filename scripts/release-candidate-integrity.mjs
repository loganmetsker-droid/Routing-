import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const manifestName = 'release-candidate-manifest.json';
export const sha256Pattern = /^[a-f0-9]{64}$/;
const sha256 = (input) => createHash('sha256').update(input).digest('hex');

export function assertCandidatePath(path) {
  if (typeof path !== 'string' || /[\\\x00-\x1f\x7f]/.test(path)
      || path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Invalid relative release file path.');
  }
}

export function listCandidateFiles(root, { rejectEmpty = false } = {}) {
  function visit(path, label, files) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('Release candidate contains a symbolic link.');
    if (stat.isDirectory()) {
      const children = readdirSync(path);
      if (rejectEmpty && label && !children.length) {
        throw new Error('Release candidate contains an unexpected empty directory.');
      }
      for (const name of children) {
        const child = label ? label + '/' + name : name;
        assertCandidatePath(child);
        visit(resolve(path, name), child, files);
      }
      return;
    }
    if (!stat.isFile() || !label) throw new Error('Invalid release candidate file or directory.');
    files.push(label);
  }
  const files = [];
  visit(root, '', files);
  return files.sort();
}

export function readReleaseFile(root, path) {
  assertCandidatePath(path);
  const location = resolve(root, path);
  if (!lstatSync(location).isFile()) throw new Error('Release input is not a regular file.');
  const fd = openSync(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new Error('Release input is not a regular file.');
    const data = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    if (before.size !== BigInt(data.length) || before.mtimeNs !== after.mtimeNs
        || before.ctimeNs !== after.ctimeNs) {
      throw new Error('Release input changed while reading: ' + path);
    }
    return {
      data,
      entry: { path, bytes: data.length, sha256: sha256(data), executable: Boolean(before.mode & 0o111n) },
    };
  } finally {
    closeSync(fd);
  }
}

export const releaseContentDigest = (entries) => sha256(JSON.stringify(entries));

export function verifyCandidateIntegrity(root, expectedDigest) {
  if (expectedDigest !== undefined && !sha256Pattern.test(expectedDigest)) {
    throw new Error('Expected release content SHA-256 must be 64 lowercase hex characters.');
  }
  const files = listCandidateFiles(root, { rejectEmpty: true });
  if (!files.includes(manifestName)) throw new Error('Release candidate integrity manifest is missing.');
  let manifest;
  try {
    manifest = JSON.parse(readReleaseFile(root, manifestName).data.toString('utf8'));
  } catch {
    throw new Error('Unable to read release candidate integrity manifest.');
  }
  if (!manifest || manifest.schemaVersion !== 2 || !Array.isArray(manifest.files)) {
    throw new Error('Release candidate requires a version 2 integrity manifest.');
  }
  const entries = manifest.files.map((file) => {
    assertCandidatePath(file?.path);
    const { path, bytes, sha256, executable } = file;
    if (!Number.isSafeInteger(bytes) || bytes < 0 || typeof sha256 !== 'string'
        || !sha256Pattern.test(sha256) || typeof executable !== 'boolean') {
      throw new Error('Invalid file receipt in release candidate manifest.');
    }
    return { path, bytes, sha256, executable };
  });
  const payload = files.filter((path) => path !== manifestName);
  if (manifest.fileCount !== entries.length || payload.length !== entries.length
      || entries.some(({ path }, index) => path !== payload[index])) {
    throw new Error('Release candidate file inventory does not match its manifest.');
  }
  for (const entry of entries) {
    const actual = readReleaseFile(root, entry.path).entry;
    if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256 || actual.executable !== entry.executable) {
      throw new Error('Release candidate file does not match its manifest: ' + entry.path);
    }
  }
  const digest = releaseContentDigest(entries);
  if (digest !== manifest.contentSha256) throw new Error('Release candidate content SHA-256 is inconsistent.');
  if (expectedDigest !== undefined && digest !== expectedDigest) {
    throw new Error('Release candidate content SHA-256 does not match the expected digest.');
  }
  return digest;
}
