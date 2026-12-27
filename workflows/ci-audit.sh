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

if ! "$g8_scan_dir/gitleaks" git --no-banner --no-color --redact=100 --log-opts='--all HEAD' . > "$g8_scan_dir/result.log" 2>&1; then
  echo 'G8_SECRET_SCAN_FAILED'
  exit 1
fi
echo 'G8_SECRET_SCAN_OK'
