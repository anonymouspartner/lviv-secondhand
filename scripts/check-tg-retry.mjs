#!/usr/bin/env node
// Runs scripts/tg-curl.sh against a fake curl and checks the one rule that
// matters: a post is retried only when it cannot have been delivered.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'tg-retry-'));
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`✗ ${msg}`); } };

// Exits with the next code in $CODES on each call (the last one repeats) and
// prints a body every time, so a leaked partial body would show up in stdout.
writeFileSync(join(dir, 'curl'), `#!/usr/bin/env bash
echo x >> "$CALLS"
n=$(wc -l < "$CALLS")
codes=($CODES)
i=$((n - 1)); [ "$i" -ge "\${#codes[@]}" ] && i=$((\${#codes[@]} - 1))
printf 'body%s' "$n"
exit "\${codes[$i]}"
`, { mode: 0o755 });

function run(mode, codes) {
  const calls = join(dir, 'calls');
  writeFileSync(calls, '');
  const r = spawnSync('bash', [join(root, 'scripts/tg-curl.sh'), mode, 'https://example.invalid'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CODES: codes, CALLS: calls, TG_RETRY_DELAY: '0' },
  });
  return { rc: r.status, out: r.stdout, calls: readFileSync(calls, 'utf8').split('\n').length - 1 };
}
function expect(mode, codes, rc, calls, out) {
  const r = run(mode, codes);
  check(r.rc === rc && r.calls === calls && r.out === out,
    `${mode} with curl exits [${codes}]: expected rc ${rc}, ${calls} call(s), "${out}"; got ${JSON.stringify(r)}`);
}

try {
  for (const mode of ['read', 'send']) {
    expect(mode, '0', 0, 1, 'body1');
    for (const code of [5, 6, 7, 35]) expect(mode, `${code} 0`, 0, 2, 'body2');
    expect(mode, '35', 35, 5, '');
  }
  for (const code of [28, 52, 56]) {
    expect('send', `${code} 0`, code, 1, '');
    expect('send', `35 ${code} 0`, code, 2, '');
    expect('read', `${code} 0`, 0, 2, 'body2');
  }

  // The poster must actually go through the wrapper, in the right mode.
  const yml = readFileSync(join(root, '.github/workflows/telegram-channel-post.yml'), 'utf8');
  check(!/curl [^\n]*\$API/.test(yml), 'telegram-channel-post.yml calls the Telegram API with bare curl');
  for (const m of ['getMe', 'getChat', 'getChatMember']) {
    check(new RegExp(`tg-curl\\.sh read [^\\n]*\\$API/${m}"`).test(yml), `${m} does not use tg-curl.sh read`);
  }
  check(/tg-curl\.sh send [^\n]*\$API\/\$1"/.test(yml), 'send() does not use tg-curl.sh send');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failed) { console.error(`${failed} check(s) failed.`); process.exit(1); }
console.log('✓ Telegram retries: dropped connections retry, possibly-delivered posts do not.');
