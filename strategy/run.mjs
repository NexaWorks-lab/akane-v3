// G7 の1回分。Gemini の通信は15に委ね、登録・発行はG8に委ねる。
import { checkOperationBody, checkParamsInRange } from '../config/rules.mjs';
import { validTimestamp } from '../data/events.mjs';
import { MAX_ROWS } from '../data/sheets.mjs';
import { addDays } from '../stats/dataset.mjs';
import { hash, loadPolicy, qualifiedType, validEnv, validRoleCycle, validSeed } from '../experiments/card.mjs';
import { planRegistration } from '../experiments/journal.mjs';
import { geminiPrompt, parseProposals } from './proposals.mjs';
import { summarize } from './summary.mjs';

const wait = (code) => ({ status: 'WAIT', code, plan: null });

function readyOperation(operation, env, now, firstDay, registry) {
  return operation?.status === 'ACTIVE' && operation.env === env && validTimestamp(operation.expires_at) &&
    operation.expires_at > now && operation.expires_at >= addDays(firstDay, 1) + 'T00:00:00+09:00' &&
    checkParamsInRange(operation.params, registry).ok;
}

function fits(qualified, coverage, availableRows, rowRate, missingMax) {
  if (!qualified || qualified.metric !== 'VIEWS' || rowRate * qualified.period_days + 3 > availableRows) { return false; }
  const normalSlots = coverage.days * qualified.posts_per_day;
  if (qualified.unit === 'POST') {
    const rate = coverage.normal_measured / normalSlots;
    return 1 - rate <= missingMax && (qualified.period_days * qualified.posts_per_day / 2) * rate >= qualified.min_units;
  }
  return 1 - coverage.complete_days / coverage.days <= missingMax &&
    qualified.period_days / coverage.days * coverage.complete_day_pairs >= qualified.min_units;
}

function allowedChanges(snapshot, policy, risk, measured) {
  const { registry, baseline, allowlist, constitution } = policy.config;
  const editorial = constitution.CONSTITUTION.EDITORIAL;
  if (constitution.CONSTITUTION.INVIOLABLE.PROHIBIT_PAID_API !== true ||
      editorial.PRODUCT_POST_TARGET_PER_DAY !== 1 || editorial.PRODUCT_POST_MINIMIZATION_ALLOWED !== false ||
      editorial.POST_MAX_PER_DAY < 4 || constitution.MAX_CONCURRENT_EXPERIMENTS !== 1) { return []; }
  const params = snapshot.operation.params;
  const availableRows = MAX_ROWS - snapshot.rows.length;
  const rowRate = measured.rowsAdded / measured.summary.coverage.days;
  return registry.params.flatMap((param) => {
    const qualified = qualifiedType(param.experiment, risk, policy);
    if (!fits(qualified, measured.summary.coverage, availableRows, rowRate, policy.thresholds.missing_rate_max) ||
        !allowlist.experiments.some((e) => e.type === param.experiment && e.unit === qualified.unit)) { return []; }
    const current = params[param.name];
    const low = param.type === 'INT' ? Math.max(param.min, current - param.step) : null;
    const high = param.type === 'INT' ? Math.min(param.max, current + param.step) : null;
    const options = param.type === 'INT' ? Array.from({ length: high - low + 1 }, (_, i) => low + i) : param.values;
    const values = options.filter((value) => {
      if (value === current || (param.name === 'LINK_POSITION' && value === 'BODY' && snapshot.linkBodyApproved !== true)) { return false; }
      return checkOperationBody({ schema: registry.schema, params: { ...params, [param.name]: value } },
        { baseline, registry, previous: params }).ok;
    });
    return values.length ? [{ type: param.experiment, param: param.name, current, values,
      unit: qualified.unit, period_days: qualified.period_days, min_units: qualified.min_units }] : [];
  });
}

function prepare(snapshot, policy, risk) {
  if (!snapshot || !Array.isArray(snapshot.rows) || !validEnv(snapshot.env) || !validTimestamp(snapshot.now) ||
      !validRoleCycle(snapshot.roleCycle) || !validSeed(snapshot.seed)) { return wait('INPUT_INVALID'); }
  if (snapshot.safetyOk !== true) { return wait('SAFETY_BLOCKED'); }
  const firstDay = addDays(snapshot.now.slice(0, 10), 1);
  if (!readyOperation(snapshot.operation, snapshot.env, snapshot.now, firstDay, policy.config.registry)) { return wait('OPERATION_UNAVAILABLE'); }
  let measured;
  try { measured = summarize({ ...snapshot, productSlot: snapshot.operation.params.PRODUCT_SLOT }, policy); }
  catch { return wait('JOURNAL_INVALID'); }
  const { ledger } = measured;
  if ([...ledger.registered.values()].some((entry) => !entry.decision)) { return wait('EXPERIMENT_OPEN'); }
  if (measured.summary.data_quality.length > 0) { return wait('DATA_QUALITY'); }
  const allowed = allowedChanges(snapshot, policy, risk, measured);
  if (allowed.length === 0) { return wait('NO_ELIGIBLE_CHANGE'); }
  const fingerprint = hash({ env: snapshot.env, firstDay, params: snapshot.operation.params, roleCycle: snapshot.roleCycle, seed: snapshot.seed });
  return { status: 'READY', snapshot, firstDay, allowed, measured, fingerprint };
}

function planFirst(proposals, ctx, policy, risk, origin) {
  const { snapshot, firstDay } = ctx;
  const rejected = [];
  for (const p of proposals) {
    const allowed = ctx.allowed.find((a) => a.type === p.type && a.param === p.param && a.values.includes(p.value));
    if (!allowed) { rejected.push('CHANGE_NOT_ELIGIBLE'); continue; }
    const q = qualifiedType(p.type, risk, policy);
    const change = { param: p.param, from: allowed.current, to: p.value };
    const id = 'EXP_' + hash({ env: snapshot.env, firstDay, change, type: p.type, metric: q.metric }).slice(0, 32);
    const proposal = { id, hypothesis: p.hypothesis, type: p.type, unit: q.unit, metric: q.metric, risk, change,
      min_units: q.min_units, margin_bps: Math.round(q.margin * 10000), role_cycle: snapshot.roleCycle.slice(),
      start_date: firstDay, end_date: addDays(firstDay, q.period_days - 1) };
    let plan;
    try { plan = planRegistration({ ...snapshot, policy, proposal }); } catch (e) {
      const code = /^AKANE_EXPERIMENT_[A-Z_]+$/.test(e.message) ? e.message : 'REGISTRATION_UNAVAILABLE';
      rejected.push(code);
      continue;
    }
    return { status: 'PLANNED', origin, rejected, plan };
  }
  return { status: 'NO_PROPOSAL', rejected, plan: null };
}

function rechecks(ctx, risk) {
  const date = ctx.snapshot.now.slice(0, 10);
  return [...ctx.measured.ledger.registered.values()].filter(({ registration, decision }) => {
    const card = registration.card;
    return decision?.outcome === 'ADOPTED' && card.risk === risk && decision.recheck_on <= date &&
      card.change.to === ctx.snapshot.operation.params[card.change.param];
  }).sort((a, b) => b.decision.judged_on.localeCompare(a.decision.judged_on)).map(({ registration }) => {
    const { type, change } = registration.card;
    return { type, param: change.param, value: change.from, hypothesis: '採用した値を以前の値と再比較する' };
  });
}

export async function runStrategy({ readSnapshot, generateWithGemini, policy = loadPolicy(), risk = 'MID' }) {
  if (typeof readSnapshot !== 'function' || typeof generateWithGemini !== 'function' || !['LOW', 'MID', 'HIGH'].includes(risk)) {
    return wait('INPUT_INVALID');
  }
  async function readPrepared() {
    let snapshot;
    try { snapshot = await readSnapshot(); } catch { return wait('SNAPSHOT_UNAVAILABLE'); }
    return prepare(snapshot, policy, risk);
  }
  const first = await readPrepared();
  if (first.status !== 'READY') { return first; }

  const recheck = planFirst(rechecks(first, risk), first, policy, risk, 'RECHECK');
  if (recheck.plan) { return recheck; }

  const prompt = geminiPrompt(first.measured.summary, first.allowed);
  let modelResult;
  try { modelResult = await generateWithGemini({ prompt, json: true, temperature: 0.2 }); }
  catch { return wait('GEMINI_UNAVAILABLE'); }
  if (modelResult?.ok !== true || modelResult.truncated === true) { return wait('GEMINI_UNAVAILABLE'); }
  let proposals;
  try { proposals = parseProposals(modelResult.text); }
  catch { return wait('PROPOSAL_FORMAT'); }
  if (proposals.length === 0) { return { status: 'NO_PROPOSAL', rejected: [], plan: null }; }

  const latest = await readPrepared();
  if (latest.status !== 'READY') { return latest; }
  if (latest.fingerprint !== first.fingerprint) { return wait('STATE_CHANGED'); }
  const allowed = latest.allowed.map((rule) => {
    const original = first.allowed.find((x) => x.type === rule.type && x.param === rule.param);
    return { ...rule, values: rule.values.filter((value) => original?.values.includes(value)) };
  });
  return planFirst(proposals, { ...latest, allowed }, policy, risk, 'GEMINI');
}
