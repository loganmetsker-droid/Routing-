import { lstatSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readReleaseFile } from './release-candidate-integrity.mjs';
import { projectReleaseVersionHistory } from './project-release-version-history.mjs';

const receiptName = 'rollback-receipt.json';
const providers = {
  'cloudflare-before.json': 'cloudflare',
  'cloudflare-staff-before.json': 'cloudflare',
  'render-backend-before.json': 'render',
  'render-routing-before.json': 'render',
};
const payloadFiles = [...Object.keys(providers), 'release-sha.txt'];

function collect(directory, target, attemptedSha, runId, runAttempt, verify) {
  if (!['staging', 'production'].includes(target) || !/^[a-f0-9]{40}$/.test(attemptedSha) ||
      !/^[1-9][0-9]{0,19}$/.test(runId) || !/^[1-9][0-9]{0,9}$/.test(runAttempt)) {
    throw new Error('Invalid rollback evidence identity');
  }
  if (!lstatSync(directory).isDirectory()) throw new Error('Invalid rollback evidence directory');
  const expectedNames = (verify ? [...payloadFiles, receiptName] : payloadFiles).slice().sort();
  if (JSON.stringify(readdirSync(directory).sort()) !== JSON.stringify(expectedNames)) {
    throw new Error('Invalid rollback evidence inventory');
  }
  const read = (path) => {
    if (lstatSync(resolve(directory, path)).size > 1_048_576) throw new Error('Rollback evidence too large');
    return readReleaseFile(directory, path);
  };
  const histories = {};
  const files = payloadFiles.map(path => {
    const { data, entry } = read(path);
    if (path === 'release-sha.txt') {
      if (data.toString('utf8') !== attemptedSha + '\n') throw new Error('Unexpected attempted SHA');
    } else {
      const rows = JSON.parse(data);
      const provider = providers[path];
      if (provider === 'render' && (rows.length > 1 || rows.some(row => row?.status !== 'live'))) {
        throw new Error('Render rollback snapshot must identify at most one live deployment per service');
      }
      const source = provider === 'cloudflare' ? rows : rows.map(row => ({ deploy: {
        id: row.id, status: row.status, createdAt: row.createdAt, commit: { id: row.commitSha },
      } }));
      if (JSON.stringify(projectReleaseVersionHistory(provider, source)) !== JSON.stringify(rows)) {
        throw new Error('Rollback history includes unapproved provider fields');
      }
      histories[path] = rows.length;
    }
    const { sha256, bytes } = entry;
    return { path, sha256, bytes };
  });
  const identity = { target, attemptedSha, runId, runAttempt };
  const receipt = { schemaVersion: 1, ...identity, files };
  if (verify) {
    if (JSON.stringify(JSON.parse(read(receiptName).data)) !== JSON.stringify(receipt)) {
      throw new Error('Rollback receipt does not match this run or file contents');
    }
    console.log(JSON.stringify({ ok: true, ...identity, histories }));
  } else {
    writeFileSync(resolve(directory, receiptName), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  }
}

try {
  const [mode, directory, target, attemptedSha, runId, runAttempt] = process.argv.slice(2);
  if (process.argv.length !== 8 || !['--capture', '--verify'].includes(mode) || !directory) {
    throw new Error('Invalid rollback evidence command');
  }
  collect(directory, target, attemptedSha, runId, runAttempt, mode === '--verify');
} catch {
  // Do not reveal paths, provider diagnostic bodies, or arbitrary receipt fields.
  console.error('Rollback evidence is incomplete or does not match the expected release run and attempt.');
  process.exitCode = 1;
}
