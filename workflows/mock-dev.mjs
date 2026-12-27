// DEV の模擬一巡。イベント、送信箱、署名鍵はこの実行のメモリだけに置く。
import { randomBytes } from 'node:crypto';
import { issueOperation, jstTimestamp } from '../config/issue.mjs';
import { runAppend, runSign } from '../config/issue-run.mjs';
import { ackInput, intakePlan, outboxRow } from '../config/outbox.mjs';
import { checkBundleBody } from '../config/rules.mjs';
import { operationState, planIssue } from '../config/state.mjs';
import { buildRow } from '../data/events.mjs';
import { SLOTS } from '../data/quality.mjs';
import { slotTreatment } from '../experiments/assignment.mjs';
import { finalReadyOn, firstInterimOn, hash, loadPolicy, periodOf } from '../experiments/card.mjs';
import { eventInput, planRegistration, readLedger } from '../experiments/journal.mjs';
import { verifyBundle } from '../security/bundle.mjs';
import { canonicalJson } from '../security/canonical.mjs';
import { addDays } from '../stats/dataset.mjs';
import { adoptionPlan, dailyPlan, rollbackPlan, weeklyPlan } from './cycle.mjs';
import { mockExperimentTransfer } from './mock-experiment-transfer.mjs';

const env = 'DEV';
const firstRun = '2027-02-01T10:00:00+09:00';
const HOUR = 3600000;

function requireStep(ok, step) {
  if (!ok) { throw new Error('AKANE_CYCLE_MOCK_' + step); }
}

function asRow(type, id, payload, at) {
  return buildRow(eventInput(env, type, id, payload, at), env, at);
}

function acceptedRow(text, bundle, now) {
  const { kind, version, content_hash } = bundle;
  const id = hash({ e: env, h: content_hash, k: kind, t: 'BUNDLE_ACCEPTED', v: version });
  const event_id = 'EVT_' + [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20, 32)].join('-');
  return buildRow({ event_id, event_type: 'BUNDLE_ACCEPTED', subject_key: 'BUNDLE_ACCEPTED:' + env + ':' + kind + ':' + version,
    observed_at: bundle.issued_at, payload: { bundle: text, content_hash, kind, version } }, env, now);
}

function mockReceiver(config) {
  const rows = [];
  const outboxRows = [];
  const acked = new Set();
  const key = randomBytes(32).toString('hex');
  let current = null;

  function accept(text, now) {
    const result = verifyBundle(text, { key, env, nowMs: Date.parse(now) });
    if (!result.ok) { return result; }
    const b = result.bundle;
    if (current && b.version < current.version) { return { ok: false, code: 'AKANE_BUNDLE_VERSION_OLD' }; }
    if (current && b.version === current.version) {
      return b.content_hash === current.content_hash ? { ok: true, idempotent: true } :
        { ok: false, code: 'AKANE_BUNDLE_SAME_VERSION_DIFFERENT_HASH' };
    }
    const checked = checkBundleBody(b.kind, b.body, b, { registry: config.registry, baseline: config.baseline,
      previous: current?.body.params ?? null });
    if (!checked.ok) { return checked; }
    rows.push(acceptedRow(text, b, now));
    current = b;
    return { ok: true, accepted: true };
  }

  function receive(now) {
    const actions = intakePlan(outboxRows, acked, (text) => accept(text, now));
    for (const action of actions.filter((item) => item.action === 'ACK')) {
      rows.push(buildRow(ackInput(env, action.sendId, action.result, action.code, now), env, now));
      acked.add(action.sendId);
    }
    return actions;
  }

  async function apply(plan, now) {
    const nowMs = () => Date.parse(now);
    const planText = canonicalJson(plan);
    const { text } = runSign({ config, planText, nowMs, key });
    const { sendId } = await runAppend({ config, planText, nowMs, bundleText: text,
      readEvents: async () => rows, readOutbox: async () => outboxRows,
      appendRow: async (row) => { outboxRows.push(row); } });
    requireStep(receive(now).some((item) => item.sendId === sendId && item.result === 'ACCEPTED'), 'RECEIVE');
    return text;
  }

  function operationAt(now) {
    return { env, status: current.expires_at > now ? 'ACTIVE' : 'EXPIRED', expires_at: current.expires_at, params: current.body.params };
  }

  async function renew(now) {
    const state = operationState(rows, outboxRows, env);
    await apply(planIssue(state, config, { param: 'NONE', value: '' }), now);
  }

  function testInvalidSignature(now) {
    const next = planIssue(operationState(rows, outboxRows, env), config, { param: 'NONE', value: '' });
    const text = issueOperation({ ...next, config, nowMs: Date.parse(now), key });
    const bundle = JSON.parse(text);
    bundle.signature = (bundle.signature.startsWith('0') ? '1' : '0') + bundle.signature.slice(1);
    const corrupted = outboxRow(canonicalJson(bundle), now);
    const [action] = intakePlan([corrupted], [], (input) => accept(input, now));
    requireStep(action.result === 'REJECTED' && action.code === 'AKANE_BUNDLE_SIGNATURE_INVALID', 'SIGNATURE');
  }

  return { rows, outboxRows, accept, apply, receive, operationAt, renew, testInvalidSignature };
}

function simulatedHistory(day, firstId) {
  const rows = [];
  for (let offset = -18; offset <= -5; offset++) {
    const date = addDays(day, offset);
    for (const [index, slot] of SLOTS.entries()) {
      const publishedAt = date + 'T' + slot.time + ':00+09:00';
      const postId = String(firstId + (offset + 18) * SLOTS.length + index);
      rows.push(asRow('POST_PUBLISHED', date + ':' + slot.id, { post_id: postId }, publishedAt));
      rows.push(asRow('METRIC_72H', postId, { posted_at: publishedAt, views: 16 + index, likes: 0, replies: 0, reposts: 0, quotes: 0 },
        jstTimestamp(Date.parse(publishedAt) + 73 * HOUR)));
    }
  }
  return rows;
}

function simulateSlots(plan, params) {
  const { registration, assignment } = plan;
  const { card } = registration;
  const measured = [];
  const skipped = [];
  let postIndex = 0;
  for (let offset = 0; offset < periodOf(card); offset++) {
    const date = addDays(card.start_date, offset);
    for (const slot of SLOTS) {
      if (slot.id === card.product_slot) { continue; }
      const key = date + ':' + slot.id;
      const openAt = date + 'T' + slot.time + ':00+09:00';
      const publishedAt = date + 'T' + slot.time + ':40+09:00';
      const { evidence } = slotTreatment(registration, assignment, date, slot.id, params);
      const planned = asRow('POST_PLANNED', key, { experiment: evidence }, openAt);
      const id = String(100000 + postIndex);
      const views = (evidence.applied === 'A' ? 16 : 60) + ((postIndex * 7 + offset * offset) % 17);
      measured.push(planned, asRow('POST_PUBLISHED', key, { post_id: id, experiment: evidence }, publishedAt),
        asRow('METRIC_72H', id, { posted_at: publishedAt, views, likes: 0, replies: 0, reposts: 0, quotes: 0 },
          jstTimestamp(Date.parse(publishedAt) + 73 * HOUR)));
      skipped.push(planned, asRow('POST_SKIPPED', key, { experiment: evidence, reason: 'DRY_RUN' }, publishedAt));
      postIndex++;
    }
  }
  return { measured, skipped };
}

export async function mockCycle(policy = loadPolicy()) {
  const receiver = mockReceiver(policy.config);
  const { rows, outboxRows } = receiver;
  await receiver.renew(firstRun);
  rows.push(...simulatedHistory(firstRun.slice(0, 10), 1000));

  function propose(now) {
    return weeklyPlan({ policy, readSnapshot: async () => ({ rows, env, now, safetyOk: true, seed: 42,
      roleCycle: ['123', '231', '312'], operation: receiver.operationAt(now) }),
    generateWithGemini: async () => ({ ok: true, truncated: false, text: JSON.stringify({ proposals: [
      { type: 'E1', param: 'B_BULLET_PCT', value: 35, hypothesis: '通常投稿の閲覧を比較する' }
    ] }) }) });
  }

  const proposal = await propose(firstRun);
  requireStep(proposal.status === 'PLANNED' && proposal.origin === 'GEMINI', 'PROPOSAL');
  const { plan } = proposal;
  const { card } = plan.registration;
  const transfer = mockExperimentTransfer(rows, { operationAt: receiver.operationAt, safetyOk: true });
  const registrationRow = transfer.sign(plan.events, firstRun);
  const receivedRegistration = transfer.intake(registrationRow[0], [registrationRow], firstRun);
  const replayedRegistration = transfer.intake(registrationRow[0], [registrationRow], firstRun);
  requireStep(receivedRegistration.ok && receivedRegistration.written === 2, 'REGISTRATION_TRANSFER');
  requireStep(replayedRegistration.ok && replayedRegistration.written === 0, 'REGISTRATION_TRANSFER_REPLAY');
  const duplicate = planRegistration({ rows, env, policy, now: firstRun, seed: card.seed,
    operation: receiver.operationAt(firstRun), proposal: card });
  requireStep(duplicate.events.length === 0, 'DUPLICATE_REGISTRATION');

  const { measured, skipped } = simulateSlots(plan, receiver.operationAt(firstRun).params);
  const interimDay = firstInterimOn(card);
  const finalNow = finalReadyOn(card) + 'T10:00:00+09:00';
  // 14日の期限を越える実験期間は、13日おきに対照の設定を同じ値で更新する。
  for (let offset = 13; offset <= periodOf(card) + 4; offset += 13) {
    await receiver.renew(addDays(firstRun.slice(0, 10), offset) + 'T10:00:00+09:00');
  }
  const insufficient = dailyPlan({ rows: [...rows, ...skipped], env, now: finalNow, policy });
  requireStep(insufficient.status === 'UNDECIDABLE_QUALITY', 'MISSING_DATA');
  const dryRows = [...rows, ...skipped, buildRow(insufficient.event, env, finalNow)];
  requireStep(adoptionPlan({ rows: dryRows, outboxRows, env, now: finalNow, id: card.id, policy, safetyOk: true,
    operation: receiver.operationAt(finalNow) }).status === 'NO_ADOPTION', 'MISSING_ADOPTION');

  rows.push(...measured);
  requireStep(dailyPlan({ rows, env, now: interimDay + 'T21:59:59+09:00', policy }).status === 'WAIT', 'INTERIM_EARLY');
  const interimNow = interimDay + 'T22:23:00+09:00';
  const interim = dailyPlan({ rows, env, now: interimNow, policy });
  requireStep(interim.status === 'CONTINUE', 'INTERIM');
  const checkpoint = JSON.parse(JSON.stringify(interim.checkpoint));
  requireStep(dailyPlan({ rows, env, now: interimNow, policy, interimCheckpoint: checkpoint }).status === 'WAIT', 'INTERIM_REPLAY');

  const final = dailyPlan({ rows, env, now: finalNow, policy, interimCheckpoint: checkpoint });
  requireStep(final.status === 'ADOPTED', 'FINAL');
  const decisionRow = transfer.sign([final.event], finalNow);
  const receivedDecision = transfer.intake(decisionRow[0], [decisionRow], finalNow);
  const replayedDecision = transfer.intake(decisionRow[0], [decisionRow], finalNow);
  requireStep(receivedDecision.ok && receivedDecision.written === 1, 'DECISION_TRANSFER');
  requireStep(replayedDecision.ok && replayedDecision.written === 0, 'DECISION_TRANSFER_REPLAY');
  requireStep(dailyPlan({ rows, env, now: finalNow, policy }).status === 'NO_EXPERIMENT', 'FINAL_REPLAY');

  const adoption = { rows, outboxRows, env, now: finalNow, id: card.id, policy, operation: receiver.operationAt(finalNow) };
  requireStep(adoptionPlan({ ...adoption, safetyOk: false }).status === 'WAIT_SAFETY', 'SAFETY');
  const adopt = adoptionPlan({ ...adoption, safetyOk: true });
  requireStep(adopt.status === 'ADOPTION_READY', 'ADOPTION_PLAN');
  const text = await receiver.apply(adopt.plan, finalNow);
  const version = adopt.plan.version;
  requireStep(receiver.accept(text, finalNow).idempotent === true && receiver.receive(finalNow).every((x) => x.action === 'SKIP'), 'RESEND');
  requireStep(adoptionPlan({ ...adoption, safetyOk: true, operation: receiver.operationAt(finalNow) }).status === 'ALREADY_APPLIED', 'ADOPTION_REPLAY');
  receiver.testInvalidSignature(finalNow);

  const replayed = operationState(rows.slice().reverse(), outboxRows, env);
  const recalled = readLedger(rows.slice().reverse(), env, finalNow).registered.get(card.id);
  requireStep(replayed.maxVersion === version && replayed.pending === 0 && recalled.decision.outcome === 'ADOPTED' &&
    hash(replayed.previous) === card.variation_hash && hash(receiver.operationAt(finalNow).params) === card.variation_hash, 'REPLAY');

  const recheckDay = recalled.decision.recheck_on;
  const recheckNow = recheckDay + 'T10:00:00+09:00';
  rows.push(...simulatedHistory(recheckDay, 2000));
  for (let date = addDays(finalNow.slice(0, 10), 13); date <= recheckDay; date = addDays(date, 13)) {
    await receiver.renew(date + 'T10:00:00+09:00');
  }
  const recheck = await propose(recheckNow);
  requireStep(recheck.status === 'PLANNED' && recheck.origin === 'RECHECK' && recheck.plan.registration.card.change.to === card.change.from, 'RECHECK');

  const rollback = rollbackPlan({ rows, outboxRows, policy, version: version - 1 });
  requireStep(rollback.status === 'ROLLBACK_READY', 'ROLLBACK_PLAN');
  await receiver.apply(rollback.plan, recheckNow);
  const restored = operationState(rows, outboxRows, env);
  requireStep(restored.maxVersion === rollback.plan.version && hash(restored.previous) === card.baseline_hash && restored.pending === 0, 'ROLLBACK');

  return { outcome: final.status, missing: insufficient.status, interim: interim.status, version, rollbackVersion: restored.maxVersion,
    recheck: recheck.origin };
}
