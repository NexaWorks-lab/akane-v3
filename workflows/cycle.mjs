// G8 の日次・週次処理が返すのは計画だけ。追記と鍵の管理は呼び出し側の担当。
import { validTimestamp } from '../data/events.mjs';
import { operationState, planIssue } from '../config/state.mjs';
import { checkQualification, hash, validId } from '../experiments/card.mjs';
import { readLedger } from '../experiments/journal.mjs';
import { planEvaluation } from '../experiments/analysis.mjs';
import { runStrategy } from '../strategy/run.mjs';

export function dailyPlan({ rows, env, now, policy, interimCheckpoint = null, quality }) {
  const ledger = readLedger(rows, env, now);
  const current = [...ledger.registered.values()].find((entry) => !entry.decision);
  if (!current) { return { status: 'NO_EXPERIMENT', event: null }; }
  if (!current.assignment) { return { status: 'WAIT_ASSIGNMENT', event: null }; }
  return planEvaluation({ rows, env, now, policy, id: current.registration.card.id, interimCheckpoint, quality });
}

export function weeklyPlan(options) { return runStrategy(options); }

/** 採用済みの実験と、有効な対照設定が揃った場合だけ次の設定版を準備する。 */
export function adoptionPlan({ rows, outboxRows, env, now, id, policy, operation, safetyOk }) {
  if (!validId(id) || !validTimestamp(now)) { throw new Error('AKANE_CYCLE_INPUT'); }
  if (safetyOk !== true || operation?.status !== 'ACTIVE' || operation.env !== env ||
      !validTimestamp(operation.expires_at) || operation.expires_at <= now) { return { status: 'WAIT_SAFETY', plan: null }; }

  const ledger = readLedger(rows, env, now);
  if (ledger.invalid || [...ledger.registered.values()].some((entry) => !entry.decision)) {
    return { status: 'WAIT_JOURNAL', plan: null };
  }
  const entry = ledger.registered.get(id);
  if (!entry?.decision || entry.decision.outcome !== 'ADOPTED' || entry.decision.recheck_on <= now.slice(0, 10)) {
    return { status: 'NO_ADOPTION', plan: null };
  }
  const { card } = entry.registration;
  checkQualification(card, policy);

  const current = operationState(rows, outboxRows, env);
  if (current.pending !== 0 || current.lastRejected !== null) { return { status: 'WAIT_OUTBOX', plan: null }; }
  if (!current.previous || hash(current.previous) !== hash(operation.params)) { return { status: 'STATE_CHANGED', plan: null }; }
  if (hash(current.previous) === card.variation_hash) { return { status: 'ALREADY_APPLIED', plan: null }; }
  if (hash(current.previous) !== card.baseline_hash) { return { status: 'STATE_CHANGED', plan: null }; }

  const plan = planIssue(current, policy.config, { param: card.change.param, value: String(card.change.to) });
  if (hash(plan.params) !== card.variation_hash) { return { status: 'STATE_CHANGED', plan: null }; }
  return { status: 'ADOPTION_READY', plan };
}

/** DEV の受け入れ履歴から、旧版と同じ内容を新しい版で発行する計画を作る。 */
export function rollbackPlan({ rows, outboxRows, policy, version }) {
  const env = 'DEV';
  const current = operationState(rows, outboxRows, env);
  if (current.pending !== 0 || current.lastRejected !== null) { return { status: 'WAIT_OUTBOX', plan: null }; }
  if (!Number.isSafeInteger(version) || version < 1 || version >= current.maxVersion) {
    return { status: 'VERSION_UNAVAILABLE', plan: null };
  }
  const key = 'BUNDLE_ACCEPTED:DEV:OPERATION:' + version;
  const target = operationState(rows.filter((row) => row?.[1] !== 'BUNDLE_ACCEPTED' || row[2] === key), [], env);
  if (target.maxVersion !== version) { return { status: 'VERSION_UNAVAILABLE', plan: null }; }
  const changes = policy.config.registry.params.filter((p) => current.previous[p.name] !== target.previous[p.name]);
  if (changes.length === 0) { return { status: 'ALREADY_APPLIED', plan: null }; }
  if (changes.length !== 1) { return { status: 'MULTIPLE_CHANGES', plan: null }; }
  const param = changes[0].name;
  const plan = planIssue(current, policy.config, { param, value: String(target.previous[param]) });
  if (hash(plan.params) !== hash(target.previous)) { return { status: 'STATE_CHANGED', plan: null }; }
  return { status: 'ROLLBACK_READY', plan };
}
