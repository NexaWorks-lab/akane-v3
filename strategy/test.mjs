import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jstTimestamp } from '../config/issue.mjs';
import { buildRow } from '../data/events.mjs';
import { SLOTS } from '../data/quality.mjs';
import { loadPolicy } from '../experiments/card.mjs';
import { decisionInput, eventInput, planRegistration } from '../experiments/journal.mjs';
import { addDays } from '../stats/dataset.mjs';
import { parseProposals } from './proposals.mjs';
import { runStrategy } from './run.mjs';
import { summarize } from './summary.mjs';

const env = 'PROD';
const now = '2027-02-01T10:00:00+09:00';
const day = now.slice(0, 10);
const policy = loadPolicy();
const params = policy.config.baseline.params;
const operation = { env, status: 'ACTIVE', expires_at: '2027-02-10T00:00:00+09:00', params };
const roleCycle = ['123', '231', '312'];
const snapshot = { now, env, operation, safetyOk: true, roleCycle, seed: 42 };
const first = { type: 'E1', param: 'B_BULLET_PCT', value: 35, hypothesis: '通常投稿の閲覧を比較する' };
const second = { type: 'E3', param: 'FIRST_LINE_STYLE', value: 'MURMUR', hypothesis: '冒頭の型による閲覧の差を確かめる' };
const product = { type: 'E6', param: 'PRODUCT_ANGLE_MODE', value: 'SPACE', hypothesis: '角度を変えた場合を比較する' };
const bodyLink = { type: 'E7', param: 'LINK_POSITION', value: 'BODY', hypothesis: 'リンクの位置と閲覧の関係を確かめる' };
const response = (...proposals) => JSON.stringify({ proposals });

function row(type, key, payload, at, environment = env, source = 'GAS-' + environment) {
  const e = eventInput(environment, type, key, payload, at);
  return buildRow({ ...e, source }, environment, at);
}

function history() {
  const rows = [];
  for (let i = 0; i < 14; i++) {
    const date = addDays(day, i - 18);
    for (const [s, slot] of SLOTS.entries()) {
      const time = date + 'T' + slot.time + ':00+09:00';
      const postId = String(987654321000 + i * 4 + s);
      rows.push(row('POST_PUBLISHED', date + ':' + slot.id, {
        post_id: postId, text: '集計に出さない試験用の投稿', url: 'https://example.test/only-in-fixture'
      }, time));
      rows.push(row('METRIC_72H', postId, { posted_at: time, views: i + s, likes: 0, replies: 0, reposts: 0, quotes: 0 },
        jstTimestamp(Date.parse(time) + 73 * 3600000)));
    }
    rows.push(row('FOLLOWERS_DAILY', date, { followers: 100 + i }, date + 'T05:00:00+09:00'));
    const observed = addDays(date, 1) + 'T05:00:00+09:00';
    rows.push(row('CLICKS_DAILY', date + ':ALL', { date, total: 2, urls: 1 }, observed));
  }
  const final = addDays(day, -4);
  rows.push(row('FOLLOWERS_DAILY', final, { followers: 114 }, final + 'T05:00:00+09:00'));
  return rows;
}

const sample = history();
const ready = { ...snapshot, rows: sample };

function runFor(data, proposalText, options = {}) {
  return runStrategy({ policy, readSnapshot: async () => data,
    generateWithGemini: async () => ({ ok: true, text: proposalText, truncated: false }), ...options });
}

test('2週間の成熟した実投稿とクリック・フォローを集計し、原文や識別子を送らない', () => {
  const past = addDays(day, -18);
  const external = [
    row('POST_SKIPPED', past + ':S1', { reason: 'DRY_RUN', text: '試験用下書き' }, past + 'T07:00:00+09:00', 'DEV'),
    row('METRIC_72H', '999888777666', { views: 1110 }, addDays(past, 4) + 'T06:00:00+09:00')
  ];
  const x = summarize({ ...ready, rows: [...sample, ...external].reverse(), productSlot: 'S4' }, policy).summary;
  assert.deepEqual(x.weeks.map(({ posts, measured_72h, clicks, follows_delta }) => [posts, measured_72h, clicks, follows_delta]),
    [[28, 28, 14, 7], [28, 28, 14, 7]]);
  assert.equal(x.weeks[0].median_views_72h, 4.5);
  assert.equal(x.weeks[1].median_views_72h, 11.5);
  assert.deepEqual(x.coverage, { days: 14, normal_measured: 42, complete_days: 14, complete_day_pairs: 7 });
  assert.equal(x.revenue_measured, false);
  assert.doesNotMatch(JSON.stringify(x), /987654321000|999888777666|example\.test|試験用|EVT_/);
});

test('72時間窓の外・別の投稿時刻・孤立した閲覧を除き、クリックの欠けをnullに残す', () => {
  const changed = sample.slice();
  const original = JSON.parse(changed[1][8]);
  const date = addDays(day, -18);
  changed[1] = row('METRIC_72H', '987654321000', original, addDays(date, 2) + 'T08:00:00+09:00');
  changed[3] = row('METRIC_72H', '987654321001', { ...JSON.parse(changed[3][8]), posted_at: original.posted_at }, changed[3][4]);
  const x = summarize({ ...ready, rows: changed.filter((r) => r[2] !== 'CLICKS_DAILY:' + date + ':ALL'), productSlot: 'S4' }, policy).summary;
  assert.equal(x.weeks[0].measured_72h, 26);
  assert.equal(x.weeks[0].clicks, null);
  assert.equal(x.weeks[0].posts, 28);
  assert.equal(x.weeks[1].clicks, 14);
});

test('正式なJSONは整形を許し、同名キー・追加項目・4件目・プレーンテキストを拒否する', () => {
  assert.deepEqual(parseProposals(' { "proposals": [ {"value":35,"type":"E1", "hypothesis":"閲覧の変化を調べる", "param":"B_BULLET_PCT"} ] }'),
    [{ ...first, hypothesis: '閲覧の変化を調べる' }]);
  assert.deepEqual(parseProposals(response()), []);
  for (const text of [
    '```json\n' + response(first) + '\n```', response(first, first, first, first),
    '{"proposals":[],"proposals":[]}', '{"proposals":[],"\u005fextra":0}',
    '{"proposals":[{"type":"E1","param":"B_BULLET_PCT","value":34,"\u0076alue":35,"hypothesis":"閲覧"}]}',
    response({ ...first, risk: 'LOW' }), response({ ...first, value: 35.5 }), response({ ...first, hypothesis: 'https://example.test' }),
    ' '.repeat(8193)
  ]) { assert.throws(() => parseProposals(text), /PROPOSAL_FORMAT/); }
});

test('Geminiには要約と許可値を渡し、候補3件からG6で使える最初の1件だけを準備する', async () => {
  let reads = 0;
  let calls = 0;
  const result = await runStrategy({ policy, readSnapshot: async () => { reads++; return ready; },
    generateWithGemini: async ({ prompt, json, temperature }) => {
      calls++;
      assert.equal(json, true);
      assert.equal(temperature, 0.2);
      assert.match(prompt, /B_BULLET_PCT/);
      assert.doesNotMatch(prompt, /987654321000|集計に出さない|EXP_EVIDENCE|example\.test|PRODUCT_ANGLE_MODE/);
      return { ok: true, text: response(product, first, second), truncated: false };
    }
  });
  assert.equal(calls, 1);
  assert.equal(reads, 2);
  assert.equal(result.status, 'PLANNED');
  assert.equal(result.origin, 'GEMINI');
  assert.deepEqual(result.rejected, ['CHANGE_NOT_ELIGIBLE']);
  assert.equal(result.plan.events.length, 2);
  const { card } = result.plan.registration;
  assert.equal(card.start_date, '2027-02-02');
  assert.equal(card.min_units, 655);
  assert.equal(card.risk, 'MID');
  assert.equal(card.margin_bps, 2000);
  assert.equal(card.change.param, first.param);
  assert.equal(card.seed, snapshot.seed);
});

test('DRY_RUNだけ・期限切れ・未確認の安全状態・出力異常では登録しない', async () => {
  for (const [data, code] of [
    [{ ...ready, safetyOk: false }, 'SAFETY_BLOCKED'],
    [{ ...ready, operation: { ...operation, status: 'EXPIRED' } }, 'OPERATION_UNAVAILABLE'],
    [{ ...ready, rows: [row('POST_SKIPPED', day + ':S1', { reason: 'DRY_RUN' }, day + 'T07:00:00+09:00')] }, 'NO_ELIGIBLE_CHANGE'],
    [{ ...ready, rows: [...sample, ['invalid']] }, 'DATA_QUALITY']
  ]) {
    let calls = 0;
    const r = await runFor(data, null, { generateWithGemini: async () => { calls++; } });
    assert.equal(r.code, code);
    assert.equal(r.plan, null);
    assert.equal(calls, 0);
  }
  const modelError = await runFor(ready, null, { generateWithGemini: async () => { throw new Error('試験用の非公開メッセージ'); } });
  assert.deepEqual(modelError, { status: 'WAIT', code: 'GEMINI_UNAVAILABLE', plan: null });
  const truncated = await runFor(ready, null, { generateWithGemini: async () => ({ ok: true, text: response(first), truncated: true }) });
  assert.deepEqual(truncated, modelError);
  assert.equal((await runFor(ready, 'JSON以外')).code, 'PROPOSAL_FORMAT');
});

test('本文リンクの承認・1回の変更幅・容量見込みを満たさない候補は登録しない', async () => {
  let r = await runFor(ready, response(bodyLink, { ...first, value: 46 }));
  assert.deepEqual(r.rejected, ['CHANGE_NOT_ELIGIBLE', 'CHANGE_NOT_ELIGIBLE']);
  assert.equal(r.plan, null);
  r = await runFor({ ...ready, linkBodyApproved: true }, response(bodyLink));
  assert.equal(r.plan.registration.card.unit, 'DAY');
  assert.equal(r.plan.registration.card.min_units, 436);
  assert.equal(r.plan.registration.card.change.to, 'BODY');
  const duplicateRows = Array(4500).fill(sample.at(-1));
  r = await runFor({ ...ready, rows: sample.concat(duplicateRows) }, response(first));
  assert.equal(r.code, 'NO_ELIGIBLE_CHANGE');
});

test('提案を待つ間に基準値・安全状態が変わったときは再審査して止める', async () => {
  let read = 0;
  const changed = { ...ready, operation: { ...operation, params: { ...params, B_BULLET_PCT: 30 } } };
  const result = await runFor(ready, response(first), { readSnapshot: async () => read++ ? changed : ready });
  assert.equal(result.code, 'STATE_CHANGED');
  assert.equal(result.plan, null);
  read = 0;
  const unsafe = await runFor(ready, response(first), { readSnapshot: async () => read++ ? { ...ready, safetyOk: false } : ready });
  assert.equal(unsafe.code, 'SAFETY_BLOCKED');
});

test('応答待ちの間に本文リンクが承認されても、その回で渡した許可範囲を広げない', async () => {
  let read = 0;
  const result = await runFor(ready, response(bodyLink, first), {
    readSnapshot: async () => read++ ? { ...ready, linkBodyApproved: true } : ready
  });
  assert.deepEqual(result.rejected, ['CHANGE_NOT_ELIGIBLE']);
  assert.equal(result.plan.registration.card.type, 'E1');
});

function prior(outcome, start_date = addDays(day, -740)) {
  const oldNow = addDays(start_date, -1) + 'T10:00:00+09:00';
  const end_date = addDays(start_date, 671);
  const judged_on = addDays(end_date, 5);
  const p = planRegistration({ rows: [], policy, env, now: oldNow, seed: 7,
    operation: { ...operation, expires_at: addDays(start_date, 9) + 'T10:00:00+09:00' }, proposal: {
      id: 'EXP_PRIOR_TEST', type: 'E1', hypothesis: '事前登録の試験専用', unit: 'POST', metric: 'VIEWS', risk: 'MID',
      min_units: 655, margin_bps: 2000, role_cycle: roleCycle, start_date, end_date,
      change: { param: first.param, from: 25, to: 35 }
    } });
  const items = p.events.slice();
  if (outcome) {
    const recheck_on = outcome === 'ADOPTED' ? addDays(judged_on, 30) : null;
    items.push(decisionInput(p.registration, { experiment_id: 'EXP_PRIOR_TEST', outcome, stage: 'FINAL', judged_on,
      thresholds_version: 2, thresholds_validated: true, estimate: 0.2, confidence: 0.99, recheck_on, valid_until: recheck_on,
      unused_text: '要約には載せない試験専用データ' }, judged_on + 'T07:00:00+09:00'));
  }
  return items.map((e) => buildRow(e, env, e.observed_at));
}

test('進行中または過去に棄却された実験を重ねて登録しない', async () => {
  const open = await runFor({ ...ready, rows: sample.concat(prior(null, day)) }, response(first));
  assert.equal(open.code, 'EXPERIMENT_OPEN');
  const rejected = await runFor({ ...ready, rows: sample.concat(prior('REJECTED_WORSE')) }, response(first, second));
  assert.deepEqual(rejected.rejected, ['AKANE_EXPERIMENT_REPEATED_HYPOTHESIS']);
  assert.equal(rejected.plan.registration.card.type, 'E3');
});

test('再検証日が来た採用済み設定は同じリスクで旧値を比較し、Geminiを呼ばない', async () => {
  const current = { ...ready, rows: sample.concat(prior('ADOPTED')),
    operation: { ...operation, params: { ...params, B_BULLET_PCT: 35 } } };
  let calls = 0;
  const r = await runFor(current, null, { generateWithGemini: async () => { calls++; return response(); } });
  assert.equal(calls, 0);
  assert.equal(r.origin, 'RECHECK');
  assert.deepEqual(r.plan.registration.card.change, { param: 'B_BULLET_PCT', from: 35, to: 25 });
  const x = summarize({ ...current, productSlot: 'S4' }, policy).summary;
  assert.equal(x.decisions[0].outcome, 'ADOPTED');
  assert.doesNotMatch(JSON.stringify(x), /EXP_PRIOR_TEST|事前登録の試験専用|要約には載せない/);
});
