import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { OUTBOX_HEADERS } from '../config/outbox.mjs';
import { buildRow, HEADERS } from '../data/events.mjs';
import { eventInput } from '../experiments/journal.mjs';
import { mockCycle } from './mock-dev.mjs';
import { readSnapshot, reportFor } from './readonly.mjs';
import { changeRisk, gitRisk } from './risk.mjs';

const mainId = 'test_main_sheet_example';
const linkId = 'test_link_sheet_example';
const at = '2027-02-01T10:00:00+09:00';
const nowMs = Date.parse(at);
const fixture = buildRow(eventInput('PROD', 'POST_PUBLISHED', '2027-02-01:S1',
  { post_id: '1234567890123', text: '非公開の模擬原文', url: 'https://example.test/fixture' }, at), 'PROD', at);

test('DEVの計測から再検証・設定復元まで、副作用なしで一巡する', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { assert.fail('模擬確認では通信しない'); });
  const result = await mockCycle();
  assert.equal(result.outcome, 'ADOPTED');
  assert.equal(result.interim, 'CONTINUE');
  assert.equal(result.missing, 'UNDECIDABLE_QUALITY');
  assert.equal(result.recheck, 'RECHECK');
  assert.ok(result.rollbackVersion > result.version);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('日次・週次が読み取るのは指定の2シートで、レポートは件数と固定のコードだけ', async () => {
  const urls = [];
  const token = 'synthetic-fixture';
  const snapshot = await readSnapshot({ mainId, linkId, token, fetchImpl: async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    const parsed = new URL(url);
    assert.equal(parsed.hostname, 'sheets.googleapis.com');
    urls.push(decodeURIComponent(parsed.pathname));
    return { status: 200, json: async () => ({ values: parsed.pathname.includes(mainId) ? [HEADERS, fixture] : [OUTBOX_HEADERS] }) };
  } });
  assert.deepEqual(urls.sort(), [`/v4/spreadsheets/${linkId}/values/'送信箱_運用'!A1:C`, `/v4/spreadsheets/${mainId}/values/'イベント'!A1:J`]);
  const daily = reportFor('daily', snapshot, nowMs);
  const weekly = reportFor('weekly', snapshot, nowMs);
  assert.match(daily, /NO_EXPERIMENT/);
  assert.match(daily, /受信確認：ACCEPTED/);
  assert.match(weekly, /計測済み投稿/);
  for (const report of [daily, weekly]) {
    assert.doesNotMatch(report, /1234567890123|非公開の模擬原文|https?:\/\/|EVT_|test_(?:main|link)_sheet|synthetic-fixture/);
  }
});

test('シートを取り違えた場合や認証が失敗した場合は定型コードで停止', async () => {
  const forbidden = async () => ({ status: 403, json: async () => { assert.fail('403の応答本文は読まない'); } });
  await assert.rejects(readSnapshot({ mainId, linkId: mainId, token: 'fixture', fetchImpl: forbidden }), /AKANE_CYCLE_SHEET_TARGET/);
  await assert.rejects(readSnapshot({ mainId, linkId, token: 'fixture', fetchImpl: forbidden }), /AKANE_(DATA|LINK)_READ_STATUS_403/);
});

test('PRのリスクは最も高いパスから求め、未分類や起点不明はK4', () => {
  assert.equal(changeRisk([]), 'NONE');
  assert.equal(changeRisk(['README.md']), 'K1');
  assert.equal(changeRisk(['README.md', 'data/quality.mjs']), 'K2a');
  assert.equal(changeRisk(['data/quality.mjs', 'stats/test.mjs']), 'K2b');
  assert.equal(changeRisk(['data/sheets.mjs', 'sim/test.mjs']), 'K3');
  assert.equal(changeRisk(['.github/workflows/ci.yml', 'config/registry.json']), 'K4');
  assert.equal(changeRisk(['future/settings.dat']), 'K4');
  assert.deepEqual(gitRisk('0'.repeat(40)), { risk: 'K4', count: null });
});

test('日次・週次はmain/公開/読み取り用。統治はオーナーの手動下見。CIに秘密を渡さない', () => {
  const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
  for (const mode of ['daily', 'weekly']) {
    const text = workflow(mode);
    assert.match(text, /\b(?:schedule|workflow_dispatch):/);
    assert.match(text, /github\.ref == 'refs\/heads\/main'/);
    assert.match(text, /repository\.private\) == 'false'/);
    assert.match(text, /access_token_scopes: https:\/\/www\.googleapis\.com\/auth\/spreadsheets\.readonly/);
    assert.match(text, /create_credentials_file: false/);
    assert.match(text, new RegExp('run: node workflows/run\\.mjs ' + mode));
    assert.doesNotMatch(text, /SIGNING_KEY|contents: write|spreadsheets\n/);
  }
  const governance = workflow('governance');
  assert.match(governance, /workflow_dispatch:/);
  assert.match(governance, /github\.actor == github\.repository_owner/);
  assert.match(governance, /github\.triggering_actor == github\.repository_owner/);
  assert.doesNotMatch(governance, /push:|schedule:|secrets\.|id-token:|contents: write/);
  const ci = workflow('ci').replace(/^#.*$/gm, '');
  assert.match(ci, /fetch-depth: 0/);
  assert.match(ci, /bash workflows\/ci-audit\.sh/);
  assert.match(ci, /node --test workflows\/test\.mjs/);
  assert.doesNotMatch(ci, /pull_request_target|secrets\.|id-token:|contents: write/);
});

test('運用設定の署名済み全文を実行ログの環境変数に出さず、同じ実行の成果物で渡す', () => {
  const yaml = readFileSync(new URL('../.github/workflows/issue-operation.yml', import.meta.url), 'utf8');
  assert.match(yaml, /GITHUB_OUTPUT="\$RUNNER_TEMP\/akane-bundle\.txt" node config\/issue-run\.mjs sign/);
  assert.match(yaml, /retention-days: 1\b/);
  assert.match(yaml, /BUNDLE="\$\{signed_bundle#bundle=\}" node config\/issue-run\.mjs append/);
  assert.equal((yaml.match(/name: signed-operation-\$\{\{ github.run_attempt \}\}/g) ?? []).length, 2);
  assert.doesNotMatch(yaml, /needs\.sign\.outputs\.bundle|\n\s+run-id:|\n\s+BUNDLE:/);
});
