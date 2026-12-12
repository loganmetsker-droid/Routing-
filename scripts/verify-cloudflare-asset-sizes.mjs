import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Same per-file limit for Workers Free and Paid static assets.
export const cloudflareAssetMaxBytes = 25 * 1024 * 1024;

export function verifyCloudflareAssetSizes(directory) {
  const root = resolve(directory);
  const issues = [];
  let count = 0;
  function scan(path) {
    const source = join(root, path);
    const entry = lstatSync(source);
    if (entry.isDirectory()) {
      for (const name of readdirSync(source).sort()) scan(join(path, name));
    } else if (entry.isFile() && path) {
      count += 1;
      if (entry.size > cloudflareAssetMaxBytes) {
        issues.push(`${JSON.stringify(path)} is ${entry.size} bytes (limit ${cloudflareAssetMaxBytes})`);
      }
    } else {
      issues.push(`${JSON.stringify(path || '.')} must be a directory or regular file, not a link or special entry`);
    }
  }
  scan('');
  if (!count) issues.push('build contains no regular assets');
  if (issues.length) throw new Error(issues.join('\n'));
  return count;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const roots = process.argv.slice(2);
  if (!roots.length) {
    console.error('Provide the exact Cloudflare asset directory or directories to check.');
    process.exitCode = 1;
  }
  for (const root of roots) {
    try {
      console.log(`${JSON.stringify(root)}: ${verifyCloudflareAssetSizes(root)} files within the Cloudflare limit`);
    } catch (error) {
      console.error(`${JSON.stringify(root)}: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
