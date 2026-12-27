import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { OUTBOX_HEADERS, outboxRow } from '../config/outbox.mjs';
import { buildRow, HEADERS } from '../data/events.mjs';
import { hash, qualifiedType, loadPolicy } from '../experiments/card.mjs';
import { eventInput, planRegistration } from '../experiments/journal.mjs';
import { addDays } from '../stats/dataset.mjs';
import { mockCycle } from './mock-dev.mjs';
import { mockExperimentTransfer } from './mock-experiment-transfer.mjs';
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

test('署名付き実験データの受信は、書き換え・期限切れ・環境違い・対象外の記録を止める', () => {
  const policy = loadPolicy();
  const q = qualifiedType('E1', 'MID', policy);
  const rows = [];
  const start = addDays(at.slice(0, 10), 1);
  const opts = { rows, policy, env: 'DEV', now: at, seed: 42,
    operation: { env: 'DEV', status: 'ACTIVE', expires_at: '2027-02-10T10:00:00+09:00', params: policy.config.baseline.params },
    proposal: { id: 'EXP_TRANSFER-1', hypothesis: '閲覧の違いを比較する', type: 'E1', unit: q.unit, metric: q.metric,
      risk: 'MID', min_units: q.min_units, margin_bps: Math.round(q.margin * 10000), start_date: start,
      end_date: addDays(start, q.period_days - 1), change: { param: 'B_BULLET_PCT', from: 25, to: 35 },
      role_cycle: ['123', '231', '312'] } };
  const transfer = mockExperimentTransfer(rows, { operationAt: () => opts.operation, safetyOk: true });
  const { events } = planRegistration(opts);
  const row = transfer.sign(events, at);
  const altered = row[1].replace('閲覧の違い', '閲覧の増加');
  for (const [input, time, env, code] of [
    [[row[0], altered, at], at, 'DEV', 'SEND_ID'],
    [outboxRow(altered, at), at, 'DEV', 'SIGNATURE'],
    [row, '2027-02-02T10:00:00+09:00', 'DEV', 'TIME'],
    [row, '2027-02-01T09:54:59+09:00', 'DEV', 'TIME'],
    [row, at, 'PROD', 'CONTEXT'],
    [transfer.sign([events[0]], at), at, 'DEV', 'EVENTS'],
    [transfer.sign([events[1], events[0]], at), at, 'DEV', 'EVENTS'],
    [transfer.sign([{ ...events[0], event_id: events[1].event_id }, events[1]], at), at, 'DEV', 'EVENTS'],
    [transfer.sign([eventInput('DEV', 'HALT_CLEARED', 'EXP_TRANSFER-1', {}, at)], at), at, 'DEV', 'EVENTS'],
    [transfer.sign([eventInput('DEV', 'DECISION', 'EXP_TRANSFER-1', { outcome: 'ADOPTED' }, at)], at), at, 'DEV',
      'AKANE_G8_JOURNAL_NOT_AUTHORIZED']
  ]) {
    const received = transfer.receive(input, time, env);
    assert.equal(received.code, code);
    assert.equal(received.written, 0);
    assert.equal(rows.length, 0);
  }
  assert.equal(transfer.intake(row[0], [row], at, { env: 'PROD', readOutbox: () => assert.fail('PROD では読まない') }).code, 'CONTEXT');
  assert.equal(transfer.intake(row[0], [], at).code, 'OUTBOX_MISSING');
  assert.equal(transfer.intake(row[0], [row, [row[0], altered, at]], at).code, 'OUTBOX_CONFLICT');
  assert.equal(transfer.intake(row[0], null, at).code, 'OUTBOX_UNREADABLE');
  assert.equal(transfer.intake(row[0], [row], at, { deadlineMs: Date.parse(at) }).code, 'DEADLINE');
  assert.equal(transfer.intake(row[0], [row], at, { checkJournal: () => false }).code, 'AKANE_G8_JOURNAL_NOT_AUTHORIZED');
  assert.equal(rows.length, 0);
  rows.push(buildRow(events[0], 'DEV', at));
  assert.equal(transfer.intake(row[0], [row], at).written, 1);
  const replay = transfer.intake(row[0], [row], at);
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicates, 2);
  assert.equal(replay.written, 0);
  assert.equal(transfer.slot(at.slice(0, 10), at), null);
  assert.equal(transfer.slot(start, start + 'T07:00:00+09:00').registration.card.id, opts.proposal.id);
  const revised = planRegistration({ ...opts, rows: [], proposal: { ...opts.proposal, hypothesis: '別の内容' } });
  const revisedRow = transfer.sign(revised.events, at);
  assert.equal(transfer.intake(revisedRow[0], [revisedRow], at).code, 'AKANE_G8_JOURNAL_CONFLICT');
  assert.equal(rows.length, 2);
});

test('GAS は受信時の運用設定・安全状態と G6 の割り当てを独立に確かめる', () => {
  const policy = loadPolicy();
  const q = qualifiedType('E1', 'MID', policy);
  const start = addDays(at.slice(0, 10), 1);
  const operation = { env: 'DEV', status: 'ACTIVE', expires_at: '2027-02-10T10:00:00+09:00',
    params: policy.config.baseline.params };
  const proposal = { id: 'EXP_ADMISSION', hypothesis: '閲覧を比較する', type: 'E1', unit: q.unit, metric: q.metric,
    risk: 'MID', min_units: q.min_units, margin_bps: Math.round(q.margin * 10000), start_date: start,
    end_date: addDays(start, q.period_days - 1), change: { param: 'B_BULLET_PCT', from: 25, to: 35 },
    role_cycle: ['312', '231', '123'] };
  for (const seed of [0, 1, 42, 0xffffffff]) {
    for (const slot of ['S3', 'S4']) {
      const current = { ...operation, params: { ...operation.params, PRODUCT_SLOT: slot } };
      const { events } = planRegistration({ rows: [], policy, env: 'DEV', now: at, seed, operation: current, proposal });
      const transfer = mockExperimentTransfer([], { operationAt: () => current, safetyOk: true });
      const packet = transfer.sign(events, at);
      assert.equal(transfer.intake(packet[0], [packet], at).written, 2);
    }
  }
  const { events, registration, assignment } = planRegistration({
    rows: [], policy, env: 'DEV', now: at, seed: 42, operation, proposal
  });
  const { assignment_hash: _originalHash, ...body } = assignment;
  const pos = body.arms.search(/[AB]/);
  const swapped = { ...body, arms: body.arms.slice(0, pos) + (body.arms[pos] === 'A' ? 'B' : 'A') + body.arms.slice(pos + 1) };
  const rehashed = { ...swapped, assignment_hash: hash(swapped) };
  const forged = [
    eventInput('DEV', 'EXPERIMENT_REGISTERED', proposal.id, { ...registration, assignment_hash: rehashed.assignment_hash }, at),
    eventInput('DEV', 'ASSIGNMENT_ISSUED', proposal.id, rehashed, at)
  ];
  for (const [current, safetyOk, input] of [
    [operation, true, forged],
    [operation, false, events],
    [undefined, true, events],
    [{ ...operation, expires_at: start + 'T23:59:59+09:00' }, true, events],
    [{ ...operation, params: { ...operation.params, B_BULLET_PCT: 30 } }, true, events]
  ]) {
    const rows = [];
    const transfer = mockExperimentTransfer(rows, { operationAt: () => current, safetyOk });
    const packet = transfer.sign(input, at);
    assert.equal(transfer.intake(packet[0], [packet], at).code, 'AKANE_G8_JOURNAL_NOT_AUTHORIZED');
    assert.equal(rows.length, 0);
  }

  const rows = events.map((event) => buildRow(event, 'DEV', at));
  const receiver = mockExperimentTransfer(rows);
  const judged = addDays(proposal.end_date, 5);
  const finalAt = judged + 'T22:30:00+09:00';
  const recheck = addDays(judged, 30);
  const record = { experiment_id: proposal.id, outcome: 'ADOPTED', stage: 'FINAL', judged_on: judged,
    thresholds_version: 2, thresholds_validated: true, metric: 'VIEWS', unit: 'POST', effect_unit: 'LOG1P_VIEWS_DIFF',
    period: { start: proposal.start_date, end: proposal.end_date }, recheck_on: recheck, valid_until: recheck };
  const makeDecision = (r, decisionAt) => eventInput('DEV', 'DECISION', proposal.id, {
    v: 1, card_hash: registration.card_hash, experiment_id: proposal.id, outcome: r.outcome, stage: r.stage,
    judged_on: r.judged_on, thresholds_version: r.thresholds_version, recheck_on: r.recheck_on,
    record_json: JSON.stringify(r)
  }, decisionAt);
  const tooEarly = addDays(judged, -1);
  for (const [input, date] of [
    [{ ...record, judged_on: tooEarly }, tooEarly + 'T22:30:00+09:00'],
    [{ ...record, thresholds_validated: false }, finalAt],
    [{ ...record, metric: 'FOLLOWS' }, finalAt],
    [{ ...record, period: { start: start, end: tooEarly } }, finalAt],
    [{ ...record, recheck_on: addDays(judged, 31), valid_until: addDays(judged, 31) }, finalAt]
  ]) {
    const packet = receiver.sign([makeDecision(input, date)], date);
    assert.equal(receiver.intake(packet[0], [packet], date).code, 'AKANE_G8_JOURNAL_NOT_AUTHORIZED');
    assert.equal(rows.length, 2);
  }
  const decision = receiver.sign([makeDecision(record, finalAt)], finalAt);
  assert.equal(receiver.intake(decision[0], [decision], finalAt).written, 1);
  assert.equal(receiver.intake(decision[0], [decision], finalAt).duplicates, 1);
  assert.equal(rows.length, 3);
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
