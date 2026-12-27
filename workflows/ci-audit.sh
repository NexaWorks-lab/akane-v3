#!/usr/bin/env bash
set -euo pipefail

g8_scan_dir=$(mktemp -d "${RUNNER_TEMP}/g8-gitleaks.XXXXXXXX")
trap 'rm -rf -- "$g8_scan_dir"' EXIT

# CLI の配布物を固定し、検査結果を公開ログの外で処理する。
curl --proto '=https' --proto-redir '=https' --location --fail --silent --show-error --max-time 45 --retry 2 \
  'https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz' \
  --output "$g8_scan_dir/gitleaks.tar.gz"
printf '%s  %s\n' '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb' "$g8_scan_dir/gitleaks.tar.gz" |
  sha256sum --check --status
tar --no-same-owner --no-same-permissions -xzf "$g8_scan_dir/gitleaks.tar.gz" -C "$g8_scan_dir" gitleaks

# G1・G3 の公開試験データから生成する固定値だけを除外する。
node --input-type=module - > "$g8_scan_dir/gitleaks.toml" <<'JS'
import { createHash } from 'node:crypto';
import { rowKeyOf, sendIdOf } from './config/outbox.mjs';

const fixtures = [
  createHash('sha256').update('akane-v3-g1-public-test-key-not-a-secret').digest('hex'),
  createHash('sha256').update('akane-v3-g1-other-test-key').digest('hex'),
  rowKeyOf(sendIdOf('BUNDLE_V1'), 'BUNDLE_V2')
];
const regexes = fixtures.map((value) => '^' + value + '$');
console.log(`[extend]
useDefault = true

[[allowlists]]
targetRules = ["generic-api-key"]
description = "Known public test-vector values"
condition = "AND"
paths = ['^(config|security)/vectors\\.json$']
regexes = ${JSON.stringify(regexes)}

[[allowlists]]
targetRules = ["generic-api-key"]
description = "Label used to derive a public test value"
condition = "AND"
paths = ['^workflows/ci-audit\\.sh$']
regexes = ['^akane-v3-g1-other-test-key$']`);
JS

if "$g8_scan_dir/gitleaks" git --no-banner --no-color --redact=100 --log-opts='--all HEAD' \
  --config "$g8_scan_dir/gitleaks.toml" --exit-code 23 --report-format json \
  --report-path "$g8_scan_dir/findings.json" . > "$g8_scan_dir/result.log" 2>&1; then
  echo 'G8_SECRET_SCAN_OK'
else
  g8_scan_status=$?
  if [ "$g8_scan_status" -eq 23 ]; then
    node - "$g8_scan_dir/findings.json" <<'JS'
const fs = require('node:fs');
const findings = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const rules = new Map();
for (const finding of findings) {
  const rule = /^[a-z0-9-]{1,64}$/.test(finding.RuleID) ? finding.RuleID : 'unknown';
  rules.set(rule, (rules.get(rule) ?? 0) + 1);
}
for (const [rule, count] of rules) { console.log(`G8_SECRET_SCAN_FINDING ${rule} ${count}`); }
JS
  else
    echo "G8_SECRET_SCAN_ERROR $g8_scan_status"
  fi
  exit 1
fi
