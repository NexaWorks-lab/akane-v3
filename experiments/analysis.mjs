// 予定表を主にして、実投稿と 72h 実績を枠ごとに照合する。
import { validDateKey, validTimestamp } from '../data/events.mjs';
import { SLOTS, POLICY, isCount } from '../data/quality.mjs';
import { judge } from '../stats/judge.mjs';
import { addDays, dayIndex } from '../stats/dataset.mjs';
import { checkQualification, fail, finalReadyOn, firstInterimOn, validId } from './card.mjs';
import { assignedSlot } from './assignment.mjs';
import { decisionInput, readLedger } from './journal.mjs';

const HOUR = 3600000;
const PUBLICATION_TYPES = ['POST_PLANNED', 'POST_SENDING', 'POST_PUBLISHED', 'POST_SKIPPED', 'POST_RESULT_UNKNOWN'];
const POST_ID = /^[0-9]{1,30}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;

function stageAt(card, now, checkpoint) {
  const date = now.slice(0, 10);
  const middle = firstInterimOn(card);
  if (checkpoint !== null && (!validTimestamp(checkpoint?.completed_at) || checkpoint.completed_at > now ||
      checkpoint.experiment_id !== card.id || checkpoint.stage !== 'INTERIM' ||
      checkpoint.completed_at.slice(0, 10) < middle || checkpoint.completed_at.slice(0, 10) >= card.end_date ||
      checkpoint.completed_at.slice(11, 16) < '22:00')) { fail('CHECKPOINT_INVALID'); }
  if (date >= finalReadyOn(card)) { return 'FINAL'; }
  if (checkpoint === null && date >= middle && date < card.end_date && now.slice(11, 16) >= '22:00') { return 'INTERIM'; }
  return null;
}

function scheduleThrough(card, assignment, upper) {
  const stop = upper < card.end_date ? upper : card.end_date;
  const limit = dayIndex(stop) - dayIndex(card.start_date);
  const byDay = new Map();
  for (let d = 0; d <= limit; d++) {
    const withinBlock = d % 14;
    if (card.unit === 'DAY' && withinBlock < 7 && d + 7 > limit) { continue; }
    const date = addDays(card.start_date, d);
    byDay.set(date, SLOTS.map(({ id }) => assignedSlot(card, assignment, date, id)).filter(Boolean));
  }
  return byDay;
}

export function buildJudgeInput({ ledger, entry, stage, now, quality = { ok: true, codes: [] } }) {
  if (typeof quality?.ok !== 'boolean' || !Array.isArray(quality.codes) ||
      !Array.from(quality.codes).every((c) => typeof c === 'string' && CODE.test(c))) { fail('QUALITY_INVALID'); }
  const { registration, assignment } = entry;
  const { card, card_hash } = registration;
  const { replay } = ledger;
  const judged_on = now.slice(0, 10);
  const byDay = scheduleThrough(card, assignment, judged_on);
  const expected = new Set([...byDay.values()].flatMap((slots) => slots.map((s) => s.slot_key)));
  const codes = new Set(quality.codes);
  if (ledger.invalid) { codes.add('EVENT_ROW_INVALID'); }
  const postIds = new Map();
  const conflicts = new Set(replay.quarantined);
  for (const a of replay.anomalies) {
    if (a.kind === 'DOUBLE_PUBLISH' || a.kind === 'FIRST_ONLY_DUPLICATE') { conflicts.add(a.subject_key); }
  }
  for (const [key, e] of Object.entries(replay.subjects)) {
    const type = e.adopted.event_type;
    if (!PUBLICATION_TYPES.includes(type)) { continue; }
    const slotKey = key.slice(type.length + 1);
    const date = slotKey.slice(0, 10);
    const marked = e.value.experiment?.experiment_id === card.id;
    if (marked && !expected.has(slotKey)) {
      const inUnpairedDay = card.unit === 'DAY' && validDateKey(date) && date >= card.start_date && date <= judged_on &&
        date <= card.end_date && /^\d{4}-\d\d-\d\d:S[1-4]$/.test(slotKey) && !byDay.has(date);
      if (!inUnpairedDay) { codes.add('UNSCHEDULED_EXPERIMENT_SLOT'); }
    }
    if (type === 'POST_PUBLISHED' && !e.quarantined && typeof e.value.post_id === 'string' && POST_ID.test(e.value.post_id)) {
      const id = e.value.post_id;
      postIds.set(id, (postIds.get(id) ?? 0) + 1);
    }
  }

  function readSubject(key) {
    if (conflicts.has(key)) { codes.add('OBSERVATION_CONFLICT'); return null; }
    const e = replay.subjects[key];
    if (!e) { return null; }
    if (e.adopted.source !== 'GAS-' + card.env) { codes.add('OBSERVATION_SOURCE'); return null; }
    return e;
  }

  function matchEvidence(record, planned) {
    const tag = record.value.experiment;
    const at = Date.parse(record.adopted.observed_at);
    const time = SLOTS.find((s) => s.id === planned.slot).time;
    const start = Date.parse(planned.date + 'T' + time + ':00+09:00');
    const expectedHash = tag?.applied === 'B' ? card.variation_hash : card.baseline_hash;
    if (record.corrected || !tag || tag.experiment_id !== card.id || tag.card_hash !== card_hash ||
        tag.assignment_hash !== assignment.assignment_hash || tag.slot_key !== planned.slot_key ||
        tag.role !== planned.role || tag.assigned !== planned.assigned || !['A', 'B'].includes(tag.applied) ||
        tag.params_hash !== expectedHash || at < start || at > start + POLICY.SLOT_WINDOW_H * HOUR) {
      codes.add('ASSIGNMENT_EVIDENCE');
      return null;
    }
    if (tag.applied !== planned.assigned) { codes.add('ASSIGNMENT_VIOLATION'); }
    return tag.applied;
  }

  function measure(planned) {
    const get = (type) => readSubject(type + ':' + planned.slot_key);
    const plan = get('POST_PLANNED');
    const published = get('POST_PUBLISHED');
    const skipped = get('POST_SKIPPED');
    const sending = get('POST_SENDING');
    const unknown = get('POST_RESULT_UNKNOWN');
    const result = { applied: null, value: null, attempted: false, post_failed: false, gate_final_fail: false };
    if (skipped?.value.reason === 'DRY_RUN') {
      if (published || sending || unknown) { codes.add('POST_EVIDENCE_CONFLICT'); }
      return result;
    }
    if (unknown) { codes.add('POST_RESULT_UNKNOWN'); }
    if (skipped?.value.experiment) {
      const used = matchEvidence(skipped, planned);
      result.gate_final_fail = used !== null && skipped.value.reason === 'F2';
      if (used !== null && skipped.value.attempted === true) {
        result.attempted = true;
        result.post_failed = true;
      }
    }
    if (sending && matchEvidence(sending, planned) !== null) {
      result.attempted = true;
      result.post_failed = !published;
      if (!published && !skipped) { codes.add('POST_SENDING_OPEN'); }
    }
    if (!published) { return result; }
    if (skipped || unknown || !plan || plan.adopted.observed_at > published.adopted.observed_at) {
      codes.add('POST_EVIDENCE_CONFLICT');
      return result;
    }
    const used = matchEvidence(published, planned);
    if (used === null || matchEvidence(plan, planned) !== used) { codes.add('ASSIGNMENT_EVIDENCE'); return result; }
    result.applied = used;
    result.attempted = true;
    const { post_id } = published.value;
    const published_at = published.adopted.observed_at;
    if (typeof post_id !== 'string' || !POST_ID.test(post_id) || postIds.get(post_id) !== 1 ||
        published_at.slice(0, 10) !== planned.date ||
        (published.value.published_at !== undefined && published.value.published_at !== published_at)) {
      codes.add('POST_IDENTITY');
      return result;
    }
    const metric = readSubject('METRIC_72H:' + post_id);
    if (!metric || metric.value.missing === true) { return result; }
    const age = Date.parse(metric.adopted.observed_at) - Date.parse(published_at);
    if (metric.value.posted_at !== published_at || age < 72 * HOUR || age > POLICY.METRIC_MAX_AGE_H * HOUR ||
        !POLICY.POST_METRICS.every((key) => isCount(metric.value[key]))) { return result; }
    result.value = metric.value.views;
    return result;
  }

  const units = [];
  const guardrail = { slots: [], views: { A: [], B: [] } };
  for (const [date, slots] of byDay) {
    const measured = slots.map((s) => {
      const { applied, value, attempted, post_failed, gate_final_fail } = measure(s);
      guardrail.slots.push({ slot_key: s.slot_key, assigned: s.assigned, attempted, post_failed, gate_final_fail });
      const primary = card.unit === 'POST' || s.role !== 'P';
      if (primary && applied === s.assigned && value !== null) { guardrail.views[s.assigned].push(value); }
      return { ...s, applied, value };
    });
    if (card.unit === 'POST') {
      for (const s of measured) {
        units.push({ unit_key: s.slot_key, date, slot: s.slot, role: s.role, assigned: s.assigned, applied: s.applied, value: s.value });
      }
    } else {
      const { assigned, block, weekday } = measured[0];
      const mismatched = measured.find((s) => s.applied !== null && s.applied !== assigned);
      const applied = mismatched ? mismatched.applied : (measured.every((s) => s.applied === assigned) ? assigned : null);
      const views = measured.filter((s) => s.role !== 'P').map((s) => s.value);
      units.push({ unit_key: date, date, block, weekday, assigned, applied, posts: views.every(isCount) ? views : null });
    }
  }

  const experiment = { id: card.id, unit: card.unit, metric: card.metric, risk: card.risk, margin: card.margin_bps / 10000,
    min_units: card.min_units, start_date: card.start_date, end_date: card.end_date };
  const input = { experiment, stage, judged_on, units, quality: { ok: quality.ok && codes.size === 0, codes: [...codes].sort() }, guardrail };
  if (card.unit === 'POST') { input.scheduled_units = expected.size; }
  return input;
}

export function planEvaluation({ rows, env, now, id, policy, interimCheckpoint = null, quality }) {
  if (!validId(id)) { fail('CARD_INVALID'); }
  const ledger = readLedger(rows, env, now);
  const entry = ledger.registered.get(id);
  if (!entry?.assignment) { fail('ASSIGNMENT_UNAVAILABLE'); }
  if (entry.decision) { return { status: 'DECIDED', event: null }; }
  const { card, card_hash } = entry.registration;
  checkQualification(card, policy);
  if (interimCheckpoint !== null && interimCheckpoint?.card_hash !== card_hash) { fail('CHECKPOINT_INVALID'); }
  const stage = stageAt(card, now, interimCheckpoint);
  if (!stage) { return { status: 'WAIT', event: null }; }

  const input = buildJudgeInput({ ledger, entry, stage, now, quality });
  const { outcome, record } = judge(input, policy.thresholds);
  if (outcome === 'CONTINUE') {
    return { status: outcome, event: null, checkpoint: { experiment_id: id, card_hash, stage, completed_at: now } };
  }
  const audit = { ...record, data_quality_codes: input.quality.codes };
  return { status: outcome, event: decisionInput(entry.registration, audit, now) };
}
