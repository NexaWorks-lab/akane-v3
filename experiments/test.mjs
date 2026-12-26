import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { loadPolicy, hash } from './card.mjs';
import { assignedSlot, makeAssignment, slotTreatment } from './assignment.mjs';
import { buildJudgeInput, planEvaluation } from './analysis.mjs';
import { eventInput, planRegistration, readLedger } from './journal.mjs';
import { addDays } from '../stats/dataset.mjs';
import { buildRow, rowToRecord } from '../data/events.mjs';
import { SLOTS, isCount } from '../data/quality.mjs';
import { canonicalJson } from '../security/canonical.mjs';
import { jstTimestamp } from '../config/issue.mjs';

const env = 'PROD';
const now = '2027-01-03T10:00:00+09:00';
const start = '2027-01-04';
const policy = loadPolicy();
const params = policy.config.baseline.params;
const operation = { status: 'ACTIVE', env, expires_at: '2027-01-17T10:00:00+09:00', params };
const proposal = {
  id: 'EXP_EXAMPLE', hypothesis: 'Bの構成が通常投稿の閲覧を改善する', type: 'E1', unit: 'POST', metric: 'VIEWS',
  risk: 'MID', min_units: 655, margin_bps: 2000, start_date: start, end_date: addDays(start, 671),
  change: { param: 'B_BULLET_PCT', from: 25, to: 35 }, role_cycle: ['123', '231', '312']
};
const setup = { env, now, policy, proposal, operation, rows: [], seed: 42 };
const plan = planRegistration(setup);
const dayProposal = { ...proposal, type: 'E5', unit: 'DAY', min_units: 436, end_date: addDays(start, 1343),
  change: { param: 'PRODUCT_SLOT', from: 'S4', to: 'S3' } };
const dayPlan = planRegistration({ ...setup, proposal: dayProposal });
const rowsOf = (events, environment = env) => events.map((e) => buildRow(e, environment, e.observed_at));
const rows = rowsOf(plan.events);
const dayRows = rowsOf(dayPlan.events);
const finalNow = addDays(proposal.end_date, 5) + 'T00:00:00+09:00';
const middle = addDays(start, 336) + 'T22:00:00+09:00';

function row(type, key, payload, at, environment = env) {
  return rowsOf([eventInput(environment, type, key, payload, at)], environment)[0];
}

function build(inputRows, at = finalNow, stage = 'FINAL') {
  const ledger = readLedger(inputRows, env, at);
  return buildJudgeInput({ ledger, entry: ledger.registered.get(proposal.id), stage, now: at });
}

function actual(snapshot, d, slot, n) {
  const date = addDays(start, d);
  const key = date + ':' + slot;
  const time = SLOTS.find((s) => s.id === slot).time;
  const plannedAt = date + 'T' + time + ':00+09:00';
  const publishedAt = date + 'T' + time + ':40+09:00';
  const measuresAt = jstTimestamp(Date.parse(publishedAt) + 73 * 3600000);
  const treatment = slotTreatment(snapshot.registration, snapshot.assignment, date, slot, params);
  const postId = String(n + 100000);
  const value = (treatment.evidence.applied === 'A' ? 16 : 60) + ((n * 7 + d * d) % 17);
  const { evidence } = treatment;
  return [
    row('POST_PLANNED', key, { experiment: evidence }, plannedAt),
    row('POST_PUBLISHED', key, { experiment: evidence, post_id: postId }, publishedAt),
    row('METRIC_72H', postId, { posted_at: publishedAt, views: value, likes: 0, replies: 0, reposts: 0, quotes: 0 }, measuresAt)
  ];
}

test('G5の正式記録と運用基準の一致を確認してから使う', () => {
  assert.equal(policy.thresholds.validation_attempt, 3);
  assert.deepEqual(Object.keys(policy.qualification.types), ['T1', 'T3', 'T4']);
  assert.equal(policy.qualification.d2_mid.T2, 'FAIL');
  for (const edit of [{ min_units: 654 }, { margin_bps: 1000 }, { end_date: addDays(start, 672) }]) {
    assert.throws(() => planRegistration({ ...setup, proposal: { ...proposal, ...edit } }), /NOT_QUALIFIED/);
  }
  const unvalidated = { ...policy, thresholds: { ...policy.thresholds, validated: false } };
  assert.throws(() => planRegistration({ ...setup, policy: unvalidated }), /NOT_QUALIFIED/);
  const failedRisk = { ...policy, qualification: { ...policy.qualification, types: {
    ...policy.qualification.types, T1: { ...policy.qualification.types.T1, risks: ['HIGH'] }
  } } };
  assert.throws(() => planRegistration({ ...setup, policy: failedRisk }), /NOT_QUALIFIED/);
});

test('E6の運用登録はT2不合格で止まり、リンク本文の実験には確認が必要', () => {
  const prod = { ...proposal, type: 'E6', end_date: addDays(start, 1679), min_units: 546,
    change: { param: 'PRODUCT_ANGLE_MODE', from: 'ROTATE', to: 'SPACE' } };
  assert.throws(() => planRegistration({ ...setup, proposal: prod }), /NOT_QUALIFIED/);
  const link = { ...dayProposal, type: 'E7', change: { param: 'LINK_POSITION', from: 'REPLY', to: 'BODY' } };
  assert.throws(() => planRegistration({ ...setup, proposal: link }), /LINK_BODY_APPROVAL_REQUIRED/);
  assert.equal(planRegistration({ ...setup, proposal: link, linkBodyApproved: true }).events.length, 2);
});

test('E1〜E5の対応項目と、単一変更・範囲・直前の値を確認する', () => {
  for (const [type, param, from, to] of [
    ['E2', 'THEME_SEASON_BONUS_X10', 15, 20], ['E3', 'FIRST_LINE_STYLE', 'SCENE', 'MURMUR'],
    ['E4', 'NORMAL_LINES_MAX', 4, 3]
  ]) {
    assert.equal(planRegistration({ ...setup, proposal: { ...proposal, type, change: { param, from, to } } }).events.length, 2);
  }
  assert.equal(dayPlan.registration.card.type, 'E5');
  for (const change of [
    { param: 'B_BULLET_PCT', from: 25, to: 36 }, { param: 'LINK_POSITION', from: 'REPLY', to: 'BODY' },
    { param: 'B_BULLET_PCT', from: 25, to: 25 }, { param: 'B_BULLET_PCT', from: 25, to: 35, extra: true }
  ]) {
    assert.throws(() => planRegistration({ ...setup, proposal: { ...proposal, change } }), /CHANGE_NOT_ALLOWED|CARD_INVALID/);
  }
  assert.throws(() => planRegistration({ ...setup, proposal: { ...proposal, change: { ...proposal.change, from: 20 } } }), /CONTROL_CHANGED/);
  assert.throws(() => planRegistration({ ...setup, proposal: { ...proposal, role_cycle: ['123', '123', '123'] } }), /CARD_INVALID/);
});

test('期限切れ・異なる環境の運用設定・開始済みの登録を拒否', () => {
  for (const settings of [{ expires_at: now }, { status: 'EXPIRED' }, { env: 'DEV' }, { expires_at: '2027-01-04T10:00:00+09:00' }]) {
    assert.throws(() => planRegistration({ ...setup, operation: { ...operation, ...settings } }), /OPERATION_UNAVAILABLE/);
  }
  assert.throws(() => planRegistration({ ...setup, now: start + 'T00:00:00+09:00' }), /START_NOT_FUTURE/);
});

test('2つの記録はG2で読める。部分成功から再開し、登録済みの種は変更できない', () => {
  assert.ok(rows.every(rowToRecord));
  const retry = planRegistration({ ...setup, rows: rows.slice(0, 1) });
  assert.deepEqual(retry.events, plan.events.slice(1));
  assert.deepEqual(planRegistration({ ...setup, rows: [...rows, ...rows] }).events, []);
  assert.throws(() => planRegistration({ ...setup, rows: rows.slice(0, 1), seed: 43 }), /REGISTRATION_CHANGED/);
  assert.throws(() => planRegistration({ ...setup, rows, proposal: { ...proposal, id: 'EXP_OTHER' } }), /ALREADY_ACTIVE/);
  assert.throws(() => readLedger(rows.slice(1), env, now), /JOURNAL_INVALID/);
});

test('隔離された登録・改変された割り当て・訂正による事前登録の変更を拒否', () => {
  const duplicate = Array.from(rows[0]);
  duplicate[8] = canonicalJson({ ...plan.registration, card_hash: '0'.repeat(64) });
  assert.throws(() => readLedger([rows[0], duplicate, rows[1]], env, now), /JOURNAL_INVALID/);
  const edited = { ...plan.assignment, arms: plan.assignment.arms.replace('A', 'B') };
  const editedRow = row('ASSIGNMENT_ISSUED', proposal.id, edited, now);
  assert.throws(() => readLedger([rows[0], editedRow], env, now), /ASSIGNMENT_CHANGED/);
  const corrected = eventInput(env, 'CORRECTION', 'SYNTHETIC', { value: plan.registration }, now);
  corrected.corrects = rows[0][3];
  assert.throws(() => readLedger([...rows, ...rowsOf([corrected])], env, now), /JOURNAL_INVALID/);
  const dev = rowsOf(plan.events, 'DEV');
  assert.equal(readLedger([...rows, ...dev], env, now).registered.size, 1);
});

test('投稿単位は14日の境界をまたがず、役割ごとに同数。余った枠も保存する', () => {
  assert.deepEqual(makeAssignment(plan.registration), plan.assignment);
  const otherSeed = planRegistration({ ...setup, seed: 43 });
  assert.notEqual(otherSeed.assignment.arms, plan.assignment.arms);
  for (let d = 0; d < 672; d += 14) {
    const counts = {};
    for (let i = d; i < d + 14; i++) {
      for (const { id } of SLOTS) {
        const a = assignedSlot(plan.registration.card, plan.assignment, addDays(start, i), id);
        if (a) { counts[a.role + a.assigned] = (counts[a.role + a.assigned] ?? 0) + 1; }
      }
    }
    assert.deepEqual(Object.values(counts), [7, 7, 7, 7, 7, 7]);
  }
  const shorter = { ...plan.registration.card, min_units: 2, end_date: addDays(start, 14) };
  const remainder = makeAssignment({ v: 1, card: shorter, card_hash: hash(shorter) });
  assert.deepEqual(remainder.remainders, ['2027-01-18:S1', '2027-01-18:S2', '2027-01-18:S3']);
  assert.equal(remainder.arms.slice(-4).replaceAll('-', '').length, 3);
});

test('日単位は曜日ごとにA/Bを1日ずつ振り、E5でも商品枠は1日1枠', () => {
  const a = dayPlan.assignment;
  for (let days = 0; days < 1344; days += 14) {
    for (let w = 0; w < 7; w++) {
      const p = days + w;
      const q = p + 7;
      assert.deepEqual([a.arms[p], a.arms[q]].sort(), ['A', 'B']);
      for (const i of [p, q]) {
        assert.equal(a.roles.slice(i * 4, i * 4 + 4).split('').sort().join(''), '123P');
        assert.equal(a.roles[i * 4 + (a.arms[i] === 'B' ? 2 : 3)], 'P');
      }
    }
  }
  assert.ok(canonicalJson(a).length < 8192);
});

test('GAS用の読み取りとNodeで同じ枠の条件・役割・設定になる', () => {
  const ctx = vm.createContext({
    akane_utilsCanonicalJson_: (value) => canonicalJson(JSON.parse(JSON.stringify(value))),
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
      computeDigest: (alg, data, charset) => {
        assert.equal(alg, 'SHA_256');
        assert.equal(charset, 'UTF_8');
        return Array.from(new Int8Array(createHash('sha256').update(data, 'utf8').digest()));
      }
    }
  });
  vm.runInContext(fs.readFileSync(new URL('./G6_ExperimentSlot.gs', import.meta.url), 'utf8'), ctx);
  const pick = ctx.akane_g6Slot_;
  for (const { registration, assignment } of [plan, dayPlan]) {
    for (const d of [0, 1, 2, 6, 7, 13, 14, 15, 26, 27]) {
      for (const { id } of SLOTS) {
        const date = addDays(start, d);
        const fromGas = pick(registration, assignment, env, date, id, params);
        assert.deepEqual(JSON.parse(JSON.stringify(fromGas)), slotTreatment(registration, assignment, date, id, params));
      }
    }
  }
  const wrong = { ...plan.assignment, arms: plan.assignment.arms.replace('A', 'B') };
  delete wrong.assignment_hash;
  wrong.assignment_hash = hash(wrong);
  assert.throws(() => pick(plan.registration, wrong, env, start, 'S1', params), /ASSIGNMENT_CHANGED/);
  assert.throws(() => pick(plan.registration, plan.assignment, 'DEV', start, 'S1', params), /ASSIGNMENT_UNAVAILABLE/);
  assert.throws(() => pick(plan.registration, plan.assignment, env, start, 'S1', { ...params, PRODUCT_SLOT: 'S3' }), /CONTROL_CHANGED/);
});

test('予定が実績から消えない。DRY_RUNと他環境の実投稿は計測に入らない', () => {
  const one = actual(plan, 0, 'S1', 1);
  const skipped = row('POST_SKIPPED', start + ':S2', { reason: 'DRY_RUN' }, start + 'T12:00:00+09:00');
  const otherEnv = row('POST_PUBLISHED', start + ':S2', { post_id: '105' }, start + 'T12:00:00+09:00', 'DEV');
  const input = build(rows.concat(one, [skipped, otherEnv]));
  assert.equal(input.scheduled_units, 3 * 672);
  assert.equal(input.units.length, input.scheduled_units);
  assert.ok(isCount(input.units[0].value));
  assert.equal(input.units[1].applied, null);
  assert.equal(input.units[1].value, null);
  assert.equal(input.units[2].applied, null);
  assert.equal(input.quality.ok, true);
});

test('予定枠と一致しない実投稿や割り当ての反転は品質判定を止める', () => {
  const one = actual(plan, 0, 'S1', 1);
  const rowData = JSON.parse(one[1][8]);
  rowData.experiment.slot_key = start + ':S2';
  const mismatched = row('POST_PUBLISHED', start + ':S1', rowData, one[1][4]);
  const moved = row('POST_PUBLISHED', start + ':S4', rowData, one[1][4]);
  assert.ok(build([...rows, one[0], mismatched, one[2]]).quality.codes.includes('ASSIGNMENT_EVIDENCE'));
  assert.ok(build([...rows, moved]).quality.codes.includes('UNSCHEDULED_EXPERIMENT_SLOT'));
  const reg = plan.registration.card;
  const planned = JSON.parse(one[0][8]);
  for (const data of [planned, rowData]) {
    const a = data.experiment.assigned === 'A' ? 'B' : 'A';
    Object.assign(data.experiment, { applied: a, slot_key: start + ':S1', params_hash: a === 'B' ? reg.variation_hash : reg.baseline_hash });
  }
  const wrongArm = build([...rows, row('POST_PLANNED', start + ':S1', planned, one[0][4]),
    row('POST_PUBLISHED', start + ':S1', rowData, one[1][4]), one[2]]);
  assert.notEqual(wrongArm.units[0].assigned, wrongArm.units[0].applied);
  assert.ok(wrongArm.quality.codes.includes('ASSIGNMENT_VIOLATION'));
});

test('72h窓の外、別の投稿時刻、隔離された計測を閲覧に使わない', () => {
  const [planned, published, metric] = actual(plan, 0, 'S1', 1);
  const reading = JSON.parse(metric[8]);
  for (const invalid of [
    row('METRIC_72H', '100001', reading, addDays(start, 2) + 'T08:00:00+09:00'),
    row('METRIC_72H', '100001', { ...reading, posted_at: start + 'T08:00:00+09:00' }, metric[4]),
    row('METRIC_72H', '100001', { ...reading, views: -1 }, metric[4])
  ]) { assert.equal(build([...rows, planned, published, invalid]).units[0].value, null); }
  const corrupted = metric.slice();
  corrupted[8] = canonicalJson({ ...reading, views: 999 });
  const isolated = build([...rows, planned, published, metric, corrupted]);
  assert.equal(isolated.units[0].value, null);
  assert.ok(isolated.quality.codes.includes('OBSERVATION_CONFLICT'));
});

test('中間ではペアの後半も到来した日だけを数え、日単位の予定を落とさない', () => {
  const dayMiddle = addDays(start, 672) + 'T22:00:00+09:00';
  const input = build(dayRows, dayMiddle, 'INTERIM');
  assert.equal(input.units.length, 672);
  assert.equal(input.scheduled_units, undefined);
  assert.ok(input.units.every((u) => u.applied === null && u.posts === null));
  const measured = SLOTS.flatMap(({ id }, i) => actual(dayPlan, 0, id, i + 1));
  const withDay = build(dayRows.concat(measured), dayMiddle, 'INTERIM');
  assert.equal(withDay.units[0].posts.length, 3);
  assert.equal(withDay.units[0].applied, withDay.units[0].assigned);
});

test('内容ゲートの最終見送りと実際の送信失敗だけをガードレールに渡す', () => {
  const evidence = slotTreatment(plan.registration, plan.assignment, start, 'S1', params).evidence;
  const when = start + 'T07:03:00+09:00';
  const skip = (body) => row('POST_SKIPPED', start + ':S1', { experiment: evidence, ...body }, when);
  const gate = build([...rows, skip({ reason: 'F2' })]).guardrail.slots[0];
  assert.deepEqual([gate.gate_final_fail, gate.attempted, gate.post_failed], [true, false, false]);
  const failed = build([...rows, skip({ reason: 'F5', attempted: true })]).guardrail.slots[0];
  assert.deepEqual([failed.gate_final_fail, failed.attempted, failed.post_failed], [false, true, true]);
  const dry = build([...rows, skip({ reason: 'DRY_RUN', attempted: true })]).guardrail.slots[0];
  assert.deepEqual([dry.gate_final_fail, dry.attempted, dry.post_failed], [false, false, false]);
});

test('計測の猶予を待つ。品質判定不能を追記したら次回は再判定しない', () => {
  const base = { rows, env, now: proposal.end_date + 'T22:00:00+09:00', id: proposal.id, policy };
  assert.equal(planEvaluation(base).status, 'WAIT');
  const r = planEvaluation({ ...base, now: finalNow });
  assert.equal(r.status, 'UNDECIDABLE_QUALITY');
  assert.equal(JSON.parse(r.event.payload.record_json).estimate, null);
  const result = planEvaluation({ ...base, now: finalNow, rows: rows.concat(rowsOf([r.event])) });
  assert.deepEqual(result, { status: 'DECIDED', event: null });
  const t = addDays(proposal.end_date, 7);
  assert.throws(() => planRegistration({ ...setup, now: finalNow, rows: rows.concat(rowsOf([r.event])),
    operation: { ...operation, expires_at: addDays(t, 10) + 'T12:00:00+09:00' },
    proposal: { ...proposal, id: 'EXP_REPEAT', start_date: t, end_date: addDays(t, 671) } }), /REPEATED_HYPOTHESIS/);
});

test('登録から計測・中間継続・最終採用・冪等な読み直しまでG4で通る', () => {
  const live = [...rows];
  for (let d = 0; d < 672; d++) {
    for (let i = 0; i < 3; i++) { live.push(...actual(plan, d, SLOTS[i].id, d * 4 + i)); }
  }
  const args = { rows: live, env, id: proposal.id, policy };
  assert.equal(planEvaluation({ ...args, now: addDays(start, 335) + 'T23:00:00+09:00' }).status, 'WAIT');
  const first = planEvaluation({ ...args, now: middle });
  assert.equal(first.status, 'CONTINUE');
  assert.equal(first.event, null);
  assert.equal(planEvaluation({ ...args, now: addDays(start, 337) + 'T22:00:00+09:00', interimCheckpoint: first.checkpoint }).status, 'WAIT');
  const end = planEvaluation({ ...args, now: finalNow, interimCheckpoint: first.checkpoint });
  assert.equal(end.status, 'ADOPTED');
  const decision = JSON.parse(end.event.payload.record_json);
  assert.equal(decision.thresholds_version, 2);
  assert.equal(decision.n.a, 1008);
  assert.equal(decision.n.b, 1008);
  assert.equal(decision.valid_until, addDays(finalNow.slice(0, 10), 30));
  assert.equal(planEvaluation({ ...args, now: finalNow, rows: live.concat(rowsOf([end.event])) }).status, 'DECIDED');
});
