// G6 の事前登録。G3 の変更規則と G5 の合格条件を両方適用する。
import fs from 'node:fs';
import { loadConfig, isPlainObject, checkOperationBody, checkParamsInRange } from '../config/rules.mjs';
import { validDateKey } from '../data/events.mjs';
import { canonicalJson } from '../security/canonical.mjs';
import { sha256Hex } from '../security/bundle.mjs';
import { loadThresholds } from '../stats/judge.mjs';
import { addDays, dayIndex } from '../stats/dataset.mjs';
import { readRecords } from '../sim/history.mjs';
import { loadSim, RECORDS_DIR, stableJson } from '../sim/run.mjs';
import { qualifyFinal } from '../sim/qualification.mjs';

const TYPE_FOR_EXPERIMENT = Object.freeze({ E1: 'T1', E2: 'T1', E3: 'T1', E4: 'T1', E5: 'T3', E6: 'T2', E7: 'T3' });
const CARD_KEYS = 'baseline_hash,change,end_date,env,hypothesis,id,margin_bps,metric,min_units,product_slot,qualification_hash,risk,role_cycle,seed,start_date,thresholds_version,type,unit,v,variation_hash';
const SLOT_ROLES = /^[123]{3}$/;

export const validId = (id) => typeof id === 'string' && /^EXP_[A-Za-z0-9_-]{1,60}$/.test(id);
export const validEnv = (env) => env === 'PROD' || env === 'DEV';
export const hash = (value) => sha256Hex(canonicalJson(value));
export const validHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const validSeed = (seed) => Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff;
export const periodOf = (card) => dayIndex(card.end_date) - dayIndex(card.start_date) + 1;
export const firstInterimOn = (card) => addDays(card.start_date, Math.floor(periodOf(card) / 2));
export const finalReadyOn = (card) => addDays(card.end_date, 5);

export function fail(code) {
  throw new Error('AKANE_EXPERIMENT_' + code);
}

export function loadPolicy() {
  const config = loadConfig();
  const thresholds = loadThresholds();
  const qualification = JSON.parse(fs.readFileSync(new URL('../sim/qualification.json', import.meta.url), 'utf8'));
  const verified = qualifyFinal(readRecords(RECORDS_DIR), loadSim());
  if (stableJson(qualification) !== stableJson(verified.qualification) ||
      stableJson(thresholds) !== stableJson(verified.thresholds)) { fail('QUALIFICATION_INVALID'); }
  return { config, thresholds, qualification, qualificationHash: hashQualification(qualification) };
}

// G5 の設定には小数がある。G5 と同じ、キーを整列した表現を使う。
function hashQualification(qualification) {
  return sha256Hex(stableJson(qualification));
}

export function validRoleCycle(cycle) {
  return Array.isArray(cycle) && cycle.length === 3 &&
    Array.from(cycle).every((row) => typeof row === 'string' && SLOT_ROLES.test(row) && new Set(row).size === 3) &&
    [0, 1, 2].every((i) => new Set(cycle.map((row) => row[i])).size === 3);
}

export function validateCardShape(card) {
  if (!isPlainObject(card) || Object.keys(card).sort().join(',') !== CARD_KEYS || card.v !== 1 ||
      !validId(card.id) || !validEnv(card.env) || typeof card.hypothesis !== 'string' ||
      (card.hypothesis.trim() === '' || card.hypothesis.length > 280 || /[\u0000-\u001f\u007f]|https?:\/\//i.test(card.hypothesis)) ||
      typeof card.type !== 'string' || !Object.hasOwn(TYPE_FOR_EXPERIMENT, card.type) || !['POST', 'DAY'].includes(card.unit) ||
      card.metric !== 'VIEWS' || !['LOW', 'MID', 'HIGH'].includes(card.risk) ||
      !Number.isSafeInteger(card.margin_bps) || card.margin_bps < 1 || card.margin_bps >= 10000 ||
      !Number.isSafeInteger(card.min_units) || card.min_units < 2 ||
      !validDateKey(card.start_date) || !validDateKey(card.end_date) || periodOf(card) < 1 || periodOf(card) > 4000 ||
      !validRoleCycle(card.role_cycle) || !['S3', 'S4'].includes(card.product_slot) ||
      !validSeed(card.seed) ||
      !validHash(card.baseline_hash) || !validHash(card.qualification_hash) || !validHash(card.variation_hash) ||
      !Number.isSafeInteger(card.thresholds_version) || card.thresholds_version < 1 || !isPlainObject(card.change) ||
      Object.keys(card.change).sort().join(',') !== 'from,param,to' || typeof card.change.param !== 'string' ||
      card.change.from === card.change.to || ![card.change.from, card.change.to].every((v) =>
        typeof v === 'string' || Number.isSafeInteger(v))) { fail('CARD_INVALID'); }
  if (card.unit === 'DAY' && (periodOf(card) % 14 !== 0 || card.min_units > periodOf(card) / 2)) {
    fail('CARD_INVALID');
  }
  return card;
}

export function registeredCard(proposal, currentParams, policy, linkBodyApproved = false) {
  if (!isPlainObject(proposal)) { fail('CARD_INVALID'); }
  const { allowlist, registry, baseline } = policy.config;
  const { param, from, to } = proposal.change ?? {};
  if (!registry.params.some((p) => p.name === param && p.experiment === proposal.type)) { fail('CHANGE_NOT_ALLOWED'); }
  if (!checkParamsInRange(currentParams, registry).ok) { fail('OPERATION_UNAVAILABLE'); }
  const variation = { ...currentParams, [param]: to };
  const change = checkOperationBody({ schema: registry.schema, params: variation }, { registry, baseline, previous: currentParams });
  if (!change.ok) { fail('CHANGE_NOT_ALLOWED'); }
  const card = validateCardShape({ ...proposal, v: 1, baseline_hash: hash(currentParams), variation_hash: hash(variation), product_slot: currentParams.PRODUCT_SLOT,
    thresholds_version: policy.thresholds.version, qualification_hash: policy.qualificationHash });
  checkQualification(card, policy);

  if (!allowlist.experiments.some((e) => e.type === card.type && e.unit === card.unit)) { fail('CHANGE_NOT_ALLOWED'); }
  if (currentParams[param] !== from) { fail('CONTROL_CHANGED'); }
  if (param === 'LINK_POSITION' && to === 'BODY' && linkBodyApproved !== true) { fail('LINK_BODY_APPROVAL_REQUIRED'); }
  return { v: 1, card, card_hash: hash(card) };
}

export function qualifiedType(type, risk, policy) {
  const { thresholds, qualification } = policy;
  const typeId = typeof type === 'string' && Object.hasOwn(TYPE_FOR_EXPERIMENT, type) ? TYPE_FOR_EXPERIMENT[type] : null;
  const qualified = qualification.types[typeId];
  const roles = typeId === 'T2' ? 'P' : 'R1,R2,R3';
  if (thresholds.validated !== true || qualification.d2_mid[typeId] !== 'PASS' || !qualified ||
      !qualified.risks.includes(risk) || qualified.roles.join(',') !== roles || qualified.posts_per_day !== qualified.roles.length) {
    return null;
  }
  return qualified;
}

export function checkQualification(card, policy) {
  const qualified = qualifiedType(card.type, card.risk, policy);
  if (!qualified || card.thresholds_version !== policy.thresholds.version ||
      card.qualification_hash !== policy.qualificationHash || card.metric !== qualified.metric ||
      card.unit !== qualified.unit || periodOf(card) !== qualified.period_days ||
      card.min_units !== qualified.min_units || card.margin_bps !== Math.round(qualified.margin * 10000)) {
    fail('NOT_QUALIFIED');
  }
}
