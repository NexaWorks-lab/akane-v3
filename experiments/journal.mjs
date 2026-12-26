// シートは G2 と同じ規則で再構成する。GAS 12 が追記するイベント入力だけを返す。
import { reconstruct, rowToRecord, validDateKey, validTimestamp } from '../data/events.mjs';
import { addDays } from '../stats/dataset.mjs';
import { fail, finalReadyOn, firstInterimOn, hash, registeredCard, validEnv, validHash, validId, validateCardShape } from './card.mjs';
import { makeAssignment, verifyAssignment } from './assignment.mjs';

const TYPES = ['EXPERIMENT_REGISTERED', 'ASSIGNMENT_ISSUED', 'DECISION'];
const OUTCOMES = ['ADOPTED', 'REJECTED_WORSE', 'EXPIRED', 'UNDECIDABLE_QUALITY', 'UNDECIDABLE_SAMPLE'];

function subject(type, id) { return type + ':' + id; }

export function eventInput(env, type, id, payload, observedAt) {
  const subject_key = subject(type, id);
  const h = hash({ env, subject_key, observedAt, payload });
  const uid = [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join('-');
  return { event_id: 'EVT_' + uid, event_type: type, subject_key, observed_at: observedAt, payload };
}

function readDecision(entry, registration) {
  const d = entry.value;
  const { card, card_hash } = registration;
  if (entry.adopted.observed_at.slice(0, 10) !== d?.judged_on || d.v !== 1 || d.card_hash !== card_hash ||
      d.experiment_id !== card.id || !OUTCOMES.includes(d.outcome) || !validDateKey(d.judged_on) ||
      !['INTERIM', 'FINAL'].includes(d.stage) || (d.stage === 'INTERIM' && !['UNDECIDABLE_QUALITY', 'REJECTED_WORSE'].includes(d.outcome)) ||
      (d.stage === 'FINAL' ? d.judged_on < finalReadyOn(card) :
        d.judged_on < firstInterimOn(card) || d.judged_on >= card.end_date || entry.adopted.observed_at.slice(11, 16) < '22:00') ||
      d.thresholds_version !== card.thresholds_version || typeof d.record_json !== 'string') { fail('JOURNAL_INVALID'); }
  let record;
  try { record = JSON.parse(d.record_json); } catch { fail('JOURNAL_INVALID'); }
  for (const key of ['experiment_id', 'outcome', 'stage', 'judged_on', 'thresholds_version', 'recheck_on']) {
    if (record?.[key] !== d[key]) { fail('JOURNAL_INVALID'); }
  }
  if (record.thresholds_validated !== true || (['ADOPTED', 'EXPIRED'].includes(d.outcome) ?
    (!validDateKey(d.recheck_on) || d.recheck_on <= d.judged_on || record.valid_until !== d.recheck_on) : d.recheck_on !== null)) {
    fail('JOURNAL_INVALID');
  }
  return d;
}

export function readLedger(rows, env, now) {
  if (!Array.isArray(rows) || !validEnv(env) || !validTimestamp(now)) { fail('JOURNAL_INPUT'); }
  const records = [];
  let invalid = false;
  for (const raw of rows) {
    if (Array.isArray(raw) && raw.every((x) => x === '')) { continue; }
    const r = rowToRecord(raw);
    if (!r) {
      if (Array.isArray(raw) && validEnv(raw[7]) && raw[7] !== env) { continue; }
      if (TYPES.includes(raw?.[1])) { fail('JOURNAL_INVALID'); }
      invalid = true;
    } else if (r.env === env && r.observed_at <= now && r.recorded_at <= now) {
      records.push(r);
    }
  }
  const replay = reconstruct(records);
  const critical = (key) => TYPES.some((type) => key.startsWith(type + ':'));
  if (replay.quarantined.some(critical) || replay.anomalies.some((a) => critical(a.subject_key))) {
    fail('JOURNAL_INVALID');
  }
  const registered = new Map();
  for (const type of TYPES) {
    for (const [key, e] of Object.entries(replay.subjects)) {
      if (!key.startsWith(type + ':')) { continue; }
      const id = key.slice(type.length + 1);
      if (!validId(id) || e.corrected || e.adopted.source !== 'GAS-' + env) { fail('JOURNAL_INVALID'); }
      if (type === 'EXPERIMENT_REGISTERED') {
        const r = e.value;
        const card = validateCardShape(r?.card);
        if (r.v !== 1 || Object.keys(r).sort().join(',') !== 'assignment_hash,card,card_hash,v' ||
            r.card_hash !== hash(card) || !validHash(r.assignment_hash) ||
            card.env !== env || card.id !== id || card.start_date <= e.adopted.observed_at.slice(0, 10)) { fail('JOURNAL_INVALID'); }
        registered.set(id, { registration: r, registeredAt: e.adopted.observed_at, assignment: null, decision: null });
      } else {
        const existing = registered.get(id);
        if (!existing || e.adopted.observed_at < existing.registeredAt) { fail('JOURNAL_INVALID'); }
        if (type === 'ASSIGNMENT_ISSUED') {
          if (e.adopted.observed_at.slice(0, 10) >= existing.registration.card.start_date) { fail('JOURNAL_INVALID'); }
          existing.assignment = verifyAssignment(existing.registration, e.value);
        } else {
          if (!existing.assignment) { fail('JOURNAL_INVALID'); }
          existing.decision = readDecision(e, existing.registration);
        }
      }
    }
  }
  const open = [...registered.values()].filter((e) => !e.decision);
  if (open.length > 1) { fail('JOURNAL_INVALID'); }
  return { replay, registered, invalid };
}

/** 登録の直前に最新のイベントを渡す。片方だけ書けた再試行は残りの1行だけ作る。 */
export function planRegistration({ rows, policy, env, now, proposal, operation, seed, linkBodyApproved }) {
  const ledger = readLedger(rows, env, now);
  if (ledger.invalid) { fail('JOURNAL_INVALID'); }
  if (!operation || operation.status !== 'ACTIVE' || operation.env !== env ||
      !validTimestamp(operation.expires_at) || operation.expires_at <= now) { fail('OPERATION_UNAVAILABLE'); }
  const proposed = registeredCard({ ...proposal, env, seed }, operation.params, policy, linkBodyApproved);
  const assignment = makeAssignment(proposed);
  const registration = { ...proposed, assignment_hash: assignment.assignment_hash };
  const { card } = registration;
  const current = ledger.registered.get(card.id);
  if (current) {
    if (current.registration.card_hash !== registration.card_hash || current.registration.assignment_hash !== registration.assignment_hash ||
        (current.assignment && current.assignment.assignment_hash !== assignment.assignment_hash)) { fail('REGISTRATION_CHANGED'); }
    if (current.assignment) { return { registration, assignment, events: [] }; }
  }
  if (card.start_date <= now.slice(0, 10)) { fail('START_NOT_FUTURE'); }
  if (operation.expires_at < addDays(card.start_date, 1) + 'T00:00:00+09:00') { fail('OPERATION_UNAVAILABLE'); }

  for (const { registration: previous, decision } of ledger.registered.values()) {
    const before = previous.card;
    if (before.id === card.id) { continue; }
    if (!decision) { fail('ALREADY_ACTIVE'); }
    if (card.start_date <= before.end_date && before.start_date <= card.end_date && decision.stage === 'FINAL') {
      fail('ALREADY_ACTIVE');
    }
    const sameChange = before.type === card.type && before.metric === card.metric &&
      hash(before.change) === hash(card.change);
    if (sameChange && (decision.recheck_on === null || now.slice(0, 10) < decision.recheck_on)) {
      fail('REPEATED_HYPOTHESIS');
    }
  }
  const events = [];
  if (!current) { events.push(eventInput(env, TYPES[0], card.id, registration, now)); }
  events.push(eventInput(env, TYPES[1], card.id, assignment, now));
  return { registration, assignment, events };
}

export function decisionInput(registration, record, now) {
  if (!OUTCOMES.includes(record.outcome) || record.experiment_id !== registration.card.id) { fail('DECISION_INVALID'); }
  const { experiment_id, outcome, stage, judged_on, recheck_on, thresholds_version } = record;
  const payload = { v: 1, experiment_id, outcome, stage, judged_on, recheck_on, thresholds_version,
    card_hash: registration.card_hash, record_json: JSON.stringify(record) };
  readDecision({ adopted: { observed_at: now }, value: payload }, registration);
  return eventInput(registration.card.env, 'DECISION', experiment_id, payload, now);
}
