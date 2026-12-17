import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Exercise the instructions an operator actually copies, with an independent oracle.
const runbook = await readFile(new URL('../docs/runbooks/staging-proof-recovery.md', import.meta.url), 'utf8');
const section = runbook.split('### Local byte comparison\n')[1]?.split('\n## ')[0] ?? '';
const blocks = [...section.matchAll(/^```bash\n([\s\S]*?)\n```$/gm)];
assert.equal(blocks.length, 1, 'Expected exactly one Bash command block for local comparison');
const script = blocks[0][1];
const fixture = Buffer.from([0x54, 0x00, 0x72, 0xf1, 0x0a]);
const digest = createHash('sha256').update(fixture).digest('hex');

for (const scenario of [
  'distinct valid readbacks', 'wrong original digest', 'malformed digest', 'missing digest',
  'damaged backup', 'damaged recovery', 'empty backup', 'missing backup', 'missing recovery',
  'hard-linked copies', 'symlinked backup', 'symlinked recovery', 'unavailable hash command',
]) {
  test(scenario, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'trovan-byte-check-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const backup = join(dir, 'backup-readback.bin');
    const recovery = join(dir, 'recovered-readback.bin');
    if (!['missing backup', 'symlinked backup'].includes(scenario)) {
      const content = scenario === 'empty backup' ? Buffer.alloc(0) : scenario === 'damaged backup' ? 'other' : fixture;
      await writeFile(backup, content);
    }
    if (scenario === 'hard-linked copies') await link(backup, recovery);
    else if (scenario === 'symlinked recovery') await symlink(backup, recovery);
    else if (scenario !== 'missing recovery') await writeFile(recovery, scenario === 'damaged recovery' ? 'other' : fixture);
    if (scenario === 'symlinked backup') await symlink(recovery, backup);

    const env = { PATH: scenario === 'unavailable hash command' ? dir : '/usr/bin:/bin' };
    if (scenario !== 'missing digest') {
      env.TROVAN_SYNTHETIC_PROOF_SHA256 = scenario === 'malformed digest' ? 'xyz' : scenario === 'wrong original digest' ? '0'.repeat(64) : digest;
    }
    const result = spawnSync('/bin/bash', ['-c', script], { cwd: dir, env, encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    const shouldPass = scenario === 'distinct valid readbacks';
    assert.equal(result.status === 0, shouldPass, scenario);
    assert.equal(result.stdout.includes('Both synthetic readbacks match'), shouldPass, scenario);
  });
}
