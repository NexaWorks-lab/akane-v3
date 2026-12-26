// G5 sim の試験（CI。少ない回数。秘密も通信も使わない）
//   node sim/test.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judge, judgeAllRisks, loadThresholds } from '../stats/judge.mjs';
import { makeTrial, trialSeed } from './generate.mjs';
import { evaluate, MODELS, RISKS, LIMITS, OUTCOMES, cellProblem, expectedReps } from './criteria.mjs';
import { spawnSync } from 'node:child_process';
import { readRecords, checkFinalStart, validateFinalRecord, checkRunHistory } from './history.mjs';
import { loadSim, simThresholds, seedNumber, runCells, buildRecord, validateRunArgs, validateFinalRequest, configurationHashes, writeRecord, sha, stableJson, SIM_BOOTSTRAP_REPS, RECORDS_DIR } from './run.mjs';
import { qualifyFinal } from './qualification.mjs';

const sim = loadSim();
const T = loadThresholds();
const T100 = simThresholds(T);
const types = sim.types.types;
// 長い実験に調整しても、統計結果を照合する試験は同じ28日分の入力で回す。
const fixtureTypes = Object.fromEntries(Object.entries(types).map(([id, type]) => [id, {
  ...type, period_days: 28, min_units: id === 'T1' ? 30 : 10
}]));
const scenarios = sim.scenarios.scenarios;
const sc = (id) => scenarios.find((x) => x.id === id);

let passed = 0;
const failures = [];
function ck(name, ok) { if (ok === true) { passed++; } else { failures.push(name); } }
const errOf = (fn) => { try { fn(); return null; } catch (e) { return e.message + (e.why ? ':' + e.why : ''); } };
const trial = (s, typeId, model, scenarioId, risk, models = sim.models) => makeTrial({ s, typeId, type: fixtureTypes[typeId], modelId: model, models,
  scenario: sc(scenarioId), effects: sim.scenarios.effects, risk: risk || 'MID' });
const modelFixture = (views, follows = sim.models.M0.follows) => ({ ...sim.models, M0: { views, follows } });
const constantViews = { mu: Math.log1p(10), role_diff: {}, weekday_diff: Array(7).fill(0), sigma_day: 0, sigma: 0 };

// ---------- 1. G4 の入力契約（全部の型・モデル・場面・区分で、入力不正にならない） ----------
let contractErrors = 0;
let contractRuns = 0;
Object.keys(types).forEach((ty) => MODELS.forEach((m) => scenarios.forEach((s) => {
  for (let k = 1; k <= 8; k++) {
    const t = trial(k, ty, m, s.id);
    RISKS.forEach((r) => {
      contractRuns++;
      const inp = Object.assign({}, t.input, { experiment: Object.assign({}, t.input.experiment, { risk: r }) });
      if (errOf(() => judge(inp, T100)) !== null) { contractErrors++; }
    });
  }
})));
ck('contract: no INPUT_INVALID across all types / models / scenarios / risks (' + contractRuns + ' runs)', contractErrors === 0);

ck('contract: units are never removed (POST: days × posts, DAY: days); scheduled_units equals the count', Object.keys(types).every((ty) =>
  scenarios.every((s) => {
    const t = trial(3, ty, 'M0', s.id);
    const type = fixtureTypes[ty];
    const days = s.small ? type.period_days / 2 : type.period_days;
    const n = type.unit === 'POST' ? days * type.posts_per_day : days;
    return t.input.units.length === n && (type.unit === 'POST' ? t.input.scheduled_units === n : t.input.scheduled_units === undefined);
  })));

ck('contract: DAY dates agree with block / weekday and every pair has one A and one B', ['T3', 'T4'].every((ty) => [1, 4, 10].every((id) => {
  const u = trial(5, ty, 'M0', id).input.units;
  const groups = {};
  u.forEach((x, i) => { if (x.block !== Math.floor(i / 14) || x.weekday !== i % 7) { groups.bad = true; } (groups[x.block + ':' + x.weekday] = groups[x.block + ':' + x.weekday] || []).push(x.assigned); });
  return !groups.bad && Object.keys(groups).every((k) => groups[k].slice().sort().join() === 'A,B');
})));

ck('assignment: POST blocks are balanced per role inside each 14-day segment', ['T1', 'T2'].every((ty) => [1, 2, 3].every((s) => {
  const u = trial(s, ty, 'M0', 1).input.units;
  const cnt = {};
  u.forEach((x) => {
    const seg = Math.floor((Date.parse(x.date) - Date.parse('2027-01-04')) / 86400000 / 14);
    const k = x.slot + ':' + seg;
    cnt[k] = cnt[k] || { A: 0, B: 0 };
    cnt[k][x.assigned]++;
  });
  return Object.keys(cnt).every((k) => cnt[k].A === cnt[k].B);
})));
ck('assignment: not a simple alternation (differs between seeds)', JSON.stringify(trial(1, 'T1', 'M0', 1).input.units.map((x) => x.assigned)) !==
  JSON.stringify(trial(2, 'T1', 'M0', 1).input.units.map((x) => x.assigned)));

// ---------- 2. 乱数・種 ----------
ck('seed: deterministic for the same (s, type, model, scenario)', JSON.stringify(trial(7, 'T1', 'M1', 7).input) === JSON.stringify(trial(7, 'T1', 'M1', 7).input));
ck('seed: any change of s / type / model / scenario changes the stream', new Set([
  trialSeed(7, 'T1', 'M1', 7), trialSeed(8, 'T1', 'M1', 7), trialSeed(7, 'T3', 'M1', 7), trialSeed(7, 'T1', 'M2', 7), trialSeed(7, 'T1', 'M1', 9)
]).size === 5);
ck('seed: risk does not change the data (same data for LOW / MID / HIGH)', JSON.stringify(trial(4, 'T2', 'M0', 3, 'LOW').input.units) ===
  JSON.stringify(trial(4, 'T2', 'M0', 3, 'HIGH').input.units));
ck('seed numbers: tuning 1..100000, final attempts do not overlap and start at 1,000,001', seedNumber('TUNE', null, 0) === 1 &&
  seedNumber('TUNE', null, 99999) === 100000 && errOf(() => seedNumber('TUNE', null, 100000)) === 'G5_TUNE_SEED_RANGE' &&
  seedNumber('FINAL', 1, 0) === 1000001 && seedNumber('FINAL', 1, 999999) === 2000000 && seedNumber('FINAL', 2, 0) === 2000001 &&
  seedNumber('FINAL', 3, 0) === 3000001 && errOf(() => seedNumber('FINAL', 4, 0)) === 'G5_ATTEMPT_INVALID' &&
  errOf(() => seedNumber('FINAL', 1, 1000000)) === 'G5_FINAL_SEED_RANGE');

// ---------- 3. 場面の中身 ----------
function many(ty, m, id, n, f) { const out = []; for (let s = 1; s <= n; s++) { out.push(f(trial(s, ty, m, id).input)); } return out; }
const missingStats = many('T1', 'M0', 6, 60, (inp) => {
  let v = 0; let a = 0;
  inp.units.forEach((u) => { if (u.applied === null) { a++; } else if (u.value === null) { v++; } });
  return { v, a, n: inp.units.length };
}).reduce((x, y) => ({ v: x.v + y.v, a: x.a + y.a, n: x.n + y.n }), { v: 0, a: 0, n: 0 });
ck('scenario 6: about 25% missing, half value=null and half applied=null', Math.abs((missingStats.v + missingStats.a) / missingStats.n - 0.25) < 0.02 &&
  Math.abs(missingStats.v / (missingStats.v + missingStats.a) - 0.5) < 0.06);
ck('scenario 10: imbalance removes only B (applied=null), about 10% of B', (() => {
  let bMiss = 0; let b = 0; let aMiss = 0;
  for (let s = 1; s <= 60; s++) { trial(s, 'T1', 'M0', 10).input.units.forEach((u) => { if (u.assigned === 'B') { b++; if (u.applied === null) { bMiss++; } } else if (u.applied === null) { aMiss++; } }); }
  return aMiss === 0 && Math.abs(bMiss / b - 0.10) < 0.02;
})());
ck('scenario 5: outliers are 50x views for about 1% of posts (none in scenario 1)', (() => {
  const models = modelFixture(constantViews);
  const share = (id) => {
    let big = 0; let n = 0;
    for (let s = 1; s <= 60; s++) {
      const vals = trial(s, 'T1', 'M0', id, 'MID', models).input.units.map((u) => u.value);
      if (vals.some((x) => x !== 10 && x !== 500)) { return NaN; }
      vals.forEach((x) => { n++; if (x === 500) { big++; } });
    }
    return big / n;
  };
  const s5 = share(5);
  return Math.abs(s5 - 0.01) < 0.006 && share(1) === 0;
})());
ck('views: oversized exponent and outlier remain valid integer counts', [1, 5].every((id) =>
  trial(2, 'T1', 'M1', id, 'MID', modelFixture({ ...constantViews, mu: 1000 })).input.units.every((u) => u.value === Number.MAX_SAFE_INTEGER)));
ck('models: a newly fixed role shift affects only its intended role', (() => {
  const base = modelFixture(constantViews);
  const models = { ...base, variants: { ...base.variants, M3: { ...base.variants.M3, role_shift: { R2: Math.log(2) } } } };
  return trial(2, 'T1', 'M3', 1, 'MID', models).input.units.every(u => u.value === (u.role === 'R2' ? 21 : 10));
})());
ck('effects: scenario 2 raises B, scenario 3 lowers B (views log scale and follows persons)', (() => {
  const diff = (ty, id) => {
    let sa = 0; let na = 0; let sb = 0; let nb = 0;
    for (let s = 1; s <= 150; s++) {
      trial(s, ty, 'M0', id).input.units.forEach((u) => {
        const y = ty === 'T4' ? u.value : (ty === 'T3' ? u.posts.reduce((p, x) => p + Math.log1p(x), 0) / u.posts.length : Math.log1p(u.value));
        if (u.assigned === 'A') { sa += y; na++; } else { sb += y; nb++; }
      });
    }
    return sb / nb - sa / na;
  };
  const e = sim.scenarios.effects;
  return Math.abs(diff('T1', 2) - e.views.POS) < 0.08 && Math.abs(diff('T1', 3) - e.views.NEG) < 0.08 &&
    Math.abs(diff('T4', 2) - e.follows.POS) < 0.35 && Math.abs(diff('T4', 3) - e.follows.NEG) < 0.35 && Math.abs(diff('T1', 1)) < 0.08;
})());
ck('follows: daily net values include negatives', trial(2, 'T4', 'M0', 1).input.units.some((u) => u.value < 0));
ck('small scenarios: POST keeps min_units and halves the period; DAY caps min_units at 7 and is flagged', (() => {
  const p = trial(1, 'T1', 'M0', 4);
  const d = trial(1, 'T3', 'M0', 8);
  const full = trial(1, 'T3', 'M0', 1);
  return p.stress === true && p.minUnitsCapped === false && p.input.experiment.min_units === fixtureTypes.T1.min_units &&
    p.input.experiment.end_date === '2027-01-17' && d.stress === true && d.minUnitsCapped === true && d.input.experiment.min_units === 7 &&
    full.stress === false && full.minUnitsCapped === false;
})());
ck('models: M2 doubles the day spread, M3 flips and scales role differences, M1 keeps the variance', (() => {
  const models = modelFixture(
    { ...constantViews, mu: 5.7, role_diff: { R2: -0.1, R3: 0.1, P: -0.3 }, sigma_day: 0.3, sigma: 0.8 },
    { lambda: 2, weekday_diff: Array(7).fill(0), sigma_day: 2.1, noise_sd: 2.1 }
  );
  const sdDay = (m) => {
    const vals = [];
    for (let s = 1; s <= 300; s++) { const u = trial(s, 'T4', m, 1, 'MID', models).input.units; vals.push(u[0].value); }
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    return Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (vals.length - 1));
  };
  const roleGap = (m) => {
    let r2 = 0; let r3 = 0; let n = 0;
    for (let s = 1; s <= 150; s++) {
      trial(s, 'T1', m, 1, 'MID', models).input.units.forEach((u) => { if (u.role === 'R2') { r2 += Math.log1p(u.value); n++; } if (u.role === 'R3') { r3 += Math.log1p(u.value); } });
    }
    return (r3 - r2) / n;
  };
  const m0 = sdDay('M0');
  const m2 = sdDay('M2');
  const m1 = sdDay('M1');
  const g0 = roleGap('M0');
  const g3 = roleGap('M3');
  return m2 / m0 > 1.35 && Math.abs(m1 / m0 - 1) < 0.15 && g0 > 0.1 && g3 < -0.2;
})());

// ---------- 4. bootstrap.reps 100 と 2,000 で判定が一致（推奨6） ----------
let same = 0;
let total = 0;
Object.keys(types).forEach((ty) => scenarios.forEach((s) => {
  for (let k = 1; k <= 25; k++) {
    const t = trial(k, ty, 'M0', s.id);
    const a = judge(t.input, T100);
    const b = judge(t.input, T);
    const brief = judge(t.input, T100, { bootstrapInterval: false });
    total++;
    if ([a, b].every((result) => result.outcome === brief.outcome &&
      JSON.stringify(result.record.reason_codes) === JSON.stringify(brief.record.reason_codes)) && brief.record.bootstrap_95 === null) { same++; }
  }
}));
ck('bootstrap omitted vs 100 vs 2000: same outcome and reason codes (' + total + ' trials)', same === total && total === 1000);
ck('shared evaluation: the three risk records match independent judge calls', Object.keys(types).every((ty) =>
  scenarios.every((s) => {
    const input = trial(7, ty, 'M0', s.id).input;
    const options = { bootstrapInterval: false };
    const grouped = judgeAllRisks(input, T100, options);
    return RISKS.every((risk) => {
      const separate = judge({ ...input, experiment: { ...input.experiment, risk } }, T100, options);
      return stableJson(grouped[risk]) === stableJson(separate);
    });
  })
));
ck('sim thresholds differ from the real ones only in bootstrap.reps', (() => {
  const a = JSON.parse(JSON.stringify(T)); const b = JSON.parse(JSON.stringify(T100));
  delete a.bootstrap.reps; delete b.bootstrap.reps;
  return stableJson(a) === stableJson(b) && T100.bootstrap.reps === 100 && T.bootstrap.reps === 2000;
})());

// ---------- 5. 合否（分母・全モデル・ストレス試験の除外・エラー） ----------
function cellsWith(fill) {
  const cells = { TX: {} };
  MODELS.forEach((m) => { cells.TX[m] = {}; scenarios.forEach((s) => { cells.TX[m][s.id] = {}; RISKS.forEach((r) => { cells.TX[m][s.id][r] = fill(m, s, r); }); }); });
  return cells;
}
const oc = (n, adopted, extra) => {
  const o = { ADOPTED: adopted, REJECTED_WORSE: 0, EXPIRED: 0, UNDECIDABLE_QUALITY: 0, UNDECIDABLE_SAMPLE: 0 };
  Object.assign(o, extra || {});
  o.EXPIRED = n - OUTCOMES.filter((k) => k !== 'EXPIRED').reduce((a, k) => a + o[k], 0);
  return o;
};
const goodCell = (m, s) => {
  const n = s.reps;
  const adopted = s.criteria === 'POWER' ? Math.round(n * 0.9) : (s.criteria === 'ZERO' ? Math.round(n * 0.02) : (s.criteria === 'NEG' ? Math.round(n * 0.002) : n));
  return { n, errors: 0, outcomes: oc(n, adopted) };
};
const EXP = { types: ['TX'], models: MODELS.slice(), scenarios, scale: 1 };
const ev = (cells) => evaluate(cells, EXP);
const v1 = ev(cellsWith(goodCell));
ck('criteria: all models / all criteria good -> PASS for every risk', RISKS.every((r) => v1.TX[r].status === 'PASS') && v1.TX.MID.checks.length === 4 * 6);
const v2 = ev(cellsWith((m, s) => (m === 'M3' && s.id === 7 ? { n: 10000, errors: 0, outcomes: oc(10000, 600) } : goodCell(m, s))));
ck('criteria: one model failing one criterion -> FAIL (no partial pass)', v2.TX.MID.status === 'FAIL' && v2.TX.MID.checks.filter((c) => !c.ok).length === 1);
const v3 = ev(cellsWith((m, s) => (s.stress || s.criteria === 'RECORD' ? { n: s.reps, errors: 0, outcomes: oc(s.reps, s.reps) } : goodCell(m, s))));
ck('criteria: stress / record-only scenarios never affect pass or fail', v3.TX.MID.status === 'PASS' && v3.TX.MID.checks.every((c) => [4, 5, 6, 8].indexOf(c.scenario) === -1));
const v4 = ev(cellsWith((m, s) => (m === 'M1' && s.id === 5 ? Object.assign(goodCell(m, s), { errors: 1 }) : goodCell(m, s))));
ck('criteria: any execution error -> INVALID_RUN (not PASS / FAIL), even in a record-only scenario', v4.TX.MID.status === 'INVALID_RUN' && v4.TX.LOW.status === 'INVALID_RUN');
const missingModel = cellsWith(goodCell); delete missingModel.TX.M2;
ck('criteria: a missing model -> INVALID_RUN', ev(missingModel).TX.HIGH.status === 'INVALID_RUN');
// レビュー必須2：集計の整合
const bad = (mut) => { const c = cellsWith(goodCell); mut(c); return ev(c).TX.MID; };
ck('criteria: n must equal the planned reps', bad((c) => { c.TX.M0[1].MID.n = 9999; c.TX.M0[1].MID.outcomes.EXPIRED -= 1; }).status === 'INVALID_RUN');
ck('criteria: outcomes must add up to n', bad((c) => { c.TX.M2[3].MID.outcomes.EXPIRED -= 5; }).problems.some((p) => p.indexOf('CELL_SUM') === 0));
ck('criteria: counts must be non-negative integers, no unknown outcome keys', [
  (c) => { const o = c.TX.M0[1].MID.outcomes; o.EXPIRED += o.ADOPTED + 1; o.ADOPTED = -1; },   // 合計は n のまま、負の数だけ
  (c) => { const o = c.TX.M0[1].MID.outcomes; o.EXPIRED -= 0.5; o.ADOPTED += 0.5; },               // 合計は n のまま、小数だけ
  (c) => { c.TX.M0[1].MID.outcomes.ADOPTED = 1.5; },
  (c) => { c.TX.M0[1].MID.outcomes.OTHER = 0; },
  (c) => { delete c.TX.M0[1].MID.outcomes.UNDECIDABLE_SAMPLE; },
  (c) => { c.TX.M0[1].MID.errors = -1; },
  (c) => { c.TX.M0[1].MID = null; }
].every((m) => bad(m).status === 'INVALID_RUN'));
ck('criteria: missing / extra / unknown cells are refused', [
  (c) => { delete c.TX.M1[9]; },
  (c) => { c.TX.M1[99] = c.TX.M1[1]; },
  (c) => { c.TX.M5 = c.TX.M0; },
  (c) => { delete c.TX.M0[2].HIGH; },
  (c) => { c.TX.M0[2].MAX = c.TX.M0[2].MID; },
  (c) => { c.TY = c.TX; }
].every((m) => bad(m).status === 'INVALID_RUN'));
ck('criteria: an expected type missing from the cells -> INVALID_RUN', evaluate(cellsWith(goodCell), { types: ['TX', 'TZ'], models: MODELS.slice(), scenarios, scale: 1 }).TZ.MID.status === 'INVALID_RUN');
ck('criteria: planned reps follow the scale', expectedReps(sc(1), 0.01) === 100 && expectedReps(sc(2), 0.0001) === 1 &&
  cellProblem({ n: 100, errors: 0, outcomes: oc(100, 3) }, 100) === null);
ck('criteria: the denominator includes undecidable results', (() => {
  // 効果ゼロ：採用 400 / 判定不能 5,000 / 期限終了 4,600（N=10,000）→ 4%（判定不能を除くと 8%）
  const c = ev(cellsWith((m, s) => (s.criteria === 'ZERO' ? { n: 10000, errors: 0, outcomes: oc(10000, 400, { UNDECIDABLE_QUALITY: 5000 }) } : goodCell(m, s))));
  const ch = c.TX.MID.checks.find((x) => x.scenario === 1);
  return ch.n === 10000 && ch.bound < 0.05 && ch.ok === true;
})());
ck('criteria: false adoption is judged by the Wilson upper bound, not the point estimate (4.7% of 10,000 fails)', (() => {
  const c = ev(cellsWith((m, s) => (s.id === 1 ? { n: 10000, errors: 0, outcomes: oc(10000, 470) } : goodCell(m, s))));
  const ch = c.TX.MID.checks.find((x) => x.scenario === 1 && x.model === 'M0');
  return c.TX.MID.status === 'FAIL' && ch.ok === false && ch.bound > 0.05;
})());
ck('criteria: negative-effect limit is 1% (2% fails, 0.2% passes)', (() => {
  const b2 = ev(cellsWith((m, s) => (s.id === 3 ? { n: 10000, errors: 0, outcomes: oc(10000, 200) } : goodCell(m, s))));
  return b2.TX.MID.status === 'FAIL' && LIMITS.NEG === 0.01 && LIMITS.ZERO === 0.05 && LIMITS.POWER === 0.7;
})());
ck('criteria: power uses the Wilson lower bound, false adoption the upper bound', (() => {
  const c = ev(cellsWith((m, s) => (s.criteria === 'POWER' ? { n: 1000, errors: 0, outcomes: oc(1000, 715) } : goodCell(m, s))));
  const ch = c.TX.MID.checks.find((x) => x.scenario === 2);
  return ch.bound < 0.715 && ch.bound > 0.68 && ch.ok === (ch.bound >= LIMITS.POWER);
})());

// ---------- 6. 実行の条件・記録 ----------
const args = (o) => Object.assign({ stage: 'TUNE', attempt: null, scale: 1, types: Object.keys(types), models: ['M0'], sim }, o);
const real = JSON.parse(JSON.stringify(sim)); real.models.params_source = 'VER2_AGGREGATE';
real.models.params_meta = { source: 'ver.2 投稿履歴・アカウント推移', period_from: '2026-09-01', period_to: '2026-12-15', method: 'moments', model_version: '1', aggregated_on: '2026-12-21' };
const placeholder = { ...sim, models: { ...sim.models, params_source: 'PLACEHOLDER', params_meta: null } };
ck('run args: placeholder parameters only allow CHECK', errOf(() => validateRunArgs(args({ sim: placeholder }))) === 'G5_PARAMS_PLACEHOLDER' &&
  validateRunArgs(args({ sim: placeholder, stage: 'CHECK', models: MODELS.slice() })) === true);
ck('run args: tuning uses M0 only; final must be full (all models / types / scale 1) and attempt 1..3', [
  [{ sim: real, models: ['M0', 'M1'] }, 'G5_TUNE_USES_M0_ONLY'],
  [{ sim: real, stage: 'FINAL', attempt: 1, models: ['M0'] }, 'G5_FINAL_MUST_BE_FULL'],
  [{ sim: real, stage: 'FINAL', attempt: 1, models: MODELS.slice(), scale: 0.5 }, 'G5_FINAL_MUST_BE_FULL'],
  [{ sim: real, stage: 'FINAL', attempt: 1, models: MODELS.slice(), types: ['T1'] }, 'G5_FINAL_MUST_BE_FULL'],
  [{ sim: real, stage: 'FINAL', attempt: 4, models: MODELS.slice() }, 'G5_ATTEMPT_INVALID'],
  [{ sim: real, stage: 'X' }, 'G5_STAGE_INVALID'],
  [{ sim: real, scale: 0 }, 'G5_SCALE_INVALID'],
  [{ sim: real, types: ['T9'] }, 'G5_SELECTION_INVALID'],
  [{ sim: real, types: ['T1', 'T1'] }, 'G5_SELECTION_INVALID'],
  [{ sim: real, stage: 'FINAL', attempt: 1, models: MODELS.slice(), types: ['T1', 'T1', 'T1', 'T1'] }, 'G5_SELECTION_INVALID'],
  [{ sim: real, stage: 'FINAL', attempt: 1, models: ['M0', 'M0', 'M2', 'M3'] }, 'G5_SELECTION_INVALID'],
  [{ sim: (() => { const x = JSON.parse(JSON.stringify(real)); x.models.params_meta.period_to = ''; return x; })() }, 'G5_PARAMS_META_MISSING'],
  [{ sim: real, stage: 'FINAL', attempt: 2, models: MODELS.slice() }, 'G5_CHANGES_REQUIRED'],
  [{ sim: real, stage: 'FINAL', attempt: 3, models: MODELS.slice(), changes: '  ' }, 'G5_CHANGES_REQUIRED']
].every(([o, code]) => errOf(() => validateRunArgs(args(o))) === code) &&
  validateRunArgs(args({ sim: real, stage: 'FINAL', attempt: 1, models: MODELS.slice() })) === true &&
  validateRunArgs(args({ sim: real, stage: 'FINAL', attempt: 2, models: MODELS.slice(), changes: 'T2 の期間を 42日に延長' })) === true);

const small = runCells({ stage: 'CHECK', scale: 0.0005, types: ['T2', 'T4'], models: ['M0', 'M3'], sim });
ck('run: small run has no errors and counts add up to n (3 risks on the same data)', Object.keys(small.cells).every((ty) => Object.keys(small.cells[ty]).every((m) =>
  Object.keys(small.cells[ty][m]).every((id) => RISKS.every((r) => {
    const c = small.cells[ty][m][id][r];
    return c.errors === 0 && Object.values(c.outcomes).reduce((a, b) => a + b, 0) === c.n;
  })))));
ck('run: stress flags are carried in the cells (scenarios 4 and 8 only)', Object.keys(small.cells.T4.M0).every((id) =>
  small.cells.T4.M0[id].MID.stress === (id === '4' || id === '8')) && small.cells.T4.M0['4'].MID.min_units_capped === true &&
  small.cells.T2.M0['4'].MID.min_units_capped === false);
const rec = buildRecord({ stage: 'CHECK', scale: 0.0005, sim }, small, null);
ck('run: each risk is really judged with its own thresholds (LOW adopts at least as often as HIGH, and more overall)', (() => {
  const reference = { ...sim, types: { ...sim.types, types: fixtureTypes }, thresholds: T };
  const r = runCells({ stage: 'CHECK', scale: 0.08, types: ['T1'], models: ['M0'], sim: reference });
  const a = (risk) => [1, 2, 7, 10].reduce((x, id) => x + r.cells.T1.M0[id][risk].outcomes.ADOPTED, 0);
  return a('LOW') >= a('MID') && a('MID') >= a('HIGH') && a('LOW') > a('HIGH');
})());
ck('trial: experiment ids are unique per trial (s, type, model, scenario, risk)', new Set([
  trial(1, 'T1', 'M0', 1).input.experiment.id, trial(2, 'T1', 'M0', 1).input.experiment.id, trial(1, 'T2', 'M0', 1).input.experiment.id,
  trial(1, 'T1', 'M1', 1).input.experiment.id, trial(1, 'T1', 'M0', 2).input.experiment.id, trial(1, 'T1', 'M0', 1, 'LOW').input.experiment.id
]).size === 6);
ck('run args: FINAL accepts the full set of types in any order', validateRunArgs(args({ sim: real, stage: 'FINAL', attempt: 1, models: ['M3', 'M2', 'M1', 'M0'], types: ['T4', 'T3', 'T2', 'T1'] })) === true);

// レビュー必須3：最終検証の履歴（再レビュー必須1：記録の形を完全に確かめる）
const TS = ['T1', 'T2', 'T3', 'T4'];
const cs = (items, k) => checkFinalStart(items, k, TS);
const H = 'a'.repeat(64);
const verdictOf = (status) => Object.fromEntries(TS.map((t) => [t, Object.fromEntries(RISKS.map((r) => [r, { status: typeof status === 'function' ? status(t, r) : status }]))]));
const finalRec = (attempt, status) => {
  const verdict = verdictOf(status);
  return { file: 'final-' + attempt + '-20270101T000000.json', rec: {
    kind: 'G5_FINAL', attempt, changes_since_previous: attempt >= 2 ? '閾値の再調整' : null, executed_at: '2027-01-01T00:00:00Z',
    run_id: String(1000 + attempt), run_attempt: '1', scale: 1,
    hashes: { thresholds: H, models: H, scenarios: H, types: H },
    settings: { sim_bootstrap_reps: 100, params_source: 'VER2_AGGREGATE', params_meta: { source: 'x' } },
    verdict, d2_mid: Object.fromEntries(TS.map((t) => [t, verdict[t].MID.status])) } };
};
const tweak = (attempt, status, f) => { const it = finalRec(attempt, status); f(it.rec, it); return it; };
const someFail = (t, r) => (t === 'T2' ? 'FAIL' : 'PASS');
ck('history: attempt 1 starts with no records; 2 needs a valid 1 with a FAIL; 3 needs 1 and 2', cs([], 1).previousValid.length === 0 &&
  cs([finalRec(1, someFail)], 2).previousValid.join() === '1' && cs([finalRec(1, someFail), finalRec(2, someFail)], 3).previousValid.join() === '1,2');
ck('history: attempt 2 or 3 without the earlier records is refused', errOf(() => cs([], 2)) === 'G5_ATTEMPT_OUT_OF_ORDER' &&
  errOf(() => cs([finalRec(1, someFail)], 3)) === 'G5_ATTEMPT_OUT_OF_ORDER' && errOf(() => cs([finalRec(2, someFail)], 3)) === 'G5_HISTORY_GAP');
ck('history: the same attempt cannot run again once it has a valid record', errOf(() => cs([finalRec(1, someFail)], 1)) === 'G5_ATTEMPT_ALREADY_DONE');
ck('history: an INVALID_RUN record does not count (the same attempt may run again)', (() => {
  const inv = finalRec(1, (t, r) => (t === 'T3' ? 'INVALID_RUN' : 'PASS'));
  return validateFinalRecord(inv, TS) === false && cs([inv], 1).previousValid.length === 0 && errOf(() => cs([inv], 2)) === 'G5_ATTEMPT_OUT_OF_ORDER';
})());
ck('history: two valid records for the same attempt -> broken history', errOf(() => cs([finalRec(1, someFail),
  Object.assign(finalRec(1, someFail), { file: 'final-1-20270102T000000.json' })], 2)) === 'G5_HISTORY_DUPLICATE');
ck('history: no more attempts after everything passed; never more than 3', errOf(() => cs([finalRec(1, 'PASS')], 2)) === 'G5_ALREADY_PASSED' &&
  errOf(() => cs([finalRec(1, someFail), finalRec(2, someFail), finalRec(3, someFail)], 4)) === 'G5_ATTEMPT_INVALID');
ck('history: the expected type set is required', errOf(() => checkFinalStart([], 1)) === 'G5_TYPES_REQUIRED' && errOf(() => checkFinalStart([], 1, [])) === 'G5_TYPES_REQUIRED');
ck('history: a full valid record passes the strict check', validateFinalRecord(finalRec(1, someFail), TS) === true && validateFinalRecord(finalRec(2, someFail), TS) === true);
// 再レビュー必須1：不正な記録では次の回へ進めない（1つずつ）
const badRecords = {
  'T1 only': tweak(1, someFail, (r) => { r.verdict = { T1: r.verdict.T1 }; r.d2_mid = { T1: r.d2_mid.T1 }; }),
  'T2-T4 missing but d2 full': tweak(1, someFail, (r) => { r.verdict = { T1: r.verdict.T1 }; }),
  'extra type': tweak(1, someFail, (r) => { r.verdict.T9 = r.verdict.T1; r.d2_mid.T9 = 'PASS'; }),
  'extra type in verdict only': tweak(1, someFail, (r) => { r.verdict.T9 = r.verdict.T1; }),
  'final file with another kind': tweak(1, someFail, (r) => { r.kind = 'G5_TUNE'; }),
  'risk missing': tweak(1, someFail, (r) => { delete r.verdict.T2.HIGH; }),
  'extra risk': tweak(1, someFail, (r) => { r.verdict.T2.XL = { status: 'PASS' }; }),
  'unknown status': tweak(1, someFail, (r) => { r.verdict.T3.LOW.status = 'OK'; }),
  'unknown status in MID': tweak(1, someFail, (r) => { r.verdict.T3.MID.status = 'pass'; r.d2_mid.T3 = 'pass'; }),
  'status missing': tweak(1, someFail, (r) => { r.verdict.T4.LOW = {}; }),
  'verdict array': tweak(1, someFail, (r) => { r.verdict = []; }),
  'verdict null': tweak(1, someFail, (r) => { r.verdict = null; }),
  'd2_mid mismatch': tweak(1, someFail, (r) => { r.d2_mid.T2 = 'PASS'; }),
  'd2_mid missing': tweak(1, someFail, (r) => { delete r.d2_mid; }),
  'hash missing': tweak(1, someFail, (r) => { delete r.hashes.types; }),
  'hash not hex64': tweak(1, someFail, (r) => { r.hashes.models = 'abc'; }),
  'hashes missing': tweak(1, someFail, (r) => { delete r.hashes; }),
  'scale not 1': tweak(1, someFail, (r) => { r.scale = 0.5; }),
  'bootstrap reps': tweak(1, someFail, (r) => { r.settings.sim_bootstrap_reps = 2000; }),
  'placeholder params': tweak(1, someFail, (r) => { r.settings.params_source = 'PLACEHOLDER'; }),
  'params_meta missing': tweak(1, someFail, (r) => { r.settings.params_meta = null; }),
  'settings missing': tweak(1, someFail, (r) => { delete r.settings; }),
  'run_id missing': tweak(1, someFail, (r) => { r.run_id = null; }),
  'run_id not digits': tweak(1, someFail, (r) => { r.run_id = 'abc'; }),
  'Re-run of a run': tweak(1, someFail, (r) => { r.run_attempt = '2'; }),
  'bad date': tweak(1, someFail, (r) => { r.executed_at = 'x'; }),
  'attempt out of range': tweak(1, someFail, (r) => { r.attempt = 9; }),
  'file name vs attempt': tweak(1, someFail, (r, it) => { it.file = 'final-2-x.json'; }),
};
const badKeys = Object.keys(badRecords).filter((k) => errOf(() => cs([badRecords[k]], 2)) !== 'G5_HISTORY_INVALID');
ck('history: every malformed record stops the next attempt (' + Object.keys(badRecords).length + ' kinds)' + (badKeys.length ? ' missed: ' + badKeys.join(',') : ''), badKeys.length === 0);
ck('history: attempt 2 record without changes is malformed', errOf(() => cs([finalRec(1, someFail), tweak(2, someFail, (r) => { r.changes_since_previous = ' '; })], 3)) === 'G5_HISTORY_INVALID');
ck('history: a record with T1 only cannot even be repeated quietly at attempt 1', errOf(() => cs([badRecords['T1 only']], 1)) === 'G5_HISTORY_INVALID');
ck('history: records folder is read strictly (bad names / bad JSON stop)', (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'g5h-'));
  const empty = readRecords(path.join(d, 'none')).length === 0;
  fs.writeFileSync(path.join(d, 'final-1-a.json'), JSON.stringify(finalRec(1, someFail).rec));
  const one = readRecords(d).length === 1 && cs(readRecords(d), 2).previousValid.join() === '1';
  fs.writeFileSync(path.join(d, 'oops.json'), '{}');
  const badName = errOf(() => readRecords(d)) === 'G5_HISTORY_NAME';
  fs.unlinkSync(path.join(d, 'oops.json'));
  fs.writeFileSync(path.join(d, 'final-2-b.json'), '{');
  const badJson = errOf(() => readRecords(d)) === 'G5_HISTORY_INVALID';
  return empty && one && badName && badJson;
})());
// 再レビュー必須2：記録をコミットする前の重複実行の防止（Actions の実行履歴）
const run = (id, attempt, status, conclusion) => ({ databaseId: id, displayTitle: 'simulation FINAL attempt ' + attempt, status, conclusion });
ck('runs: first run of an attempt is allowed (other attempts / failed runs / CHECK runs ignored)', checkRunHistory([
  run(1, 1, 'completed', 'failure'), run(2, 1, 'completed', 'cancelled'), run(3, 2, 'completed', 'success'),
  { databaseId: 4, displayTitle: 'simulation CHECK attempt 1', status: 'completed', conclusion: 'success' }, run(9, 1, 'in_progress', null)], 1, 9, 1) === true);
ck('runs: an attempt that already succeeded (even uncommitted) cannot run again', errOf(() => checkRunHistory([run(5, 1, 'completed', 'success')], 1, 9, 1)) === 'G5_FINAL_ATTEMPT_ALREADY_SUCCEEDED');
ck('runs: another run of the same attempt still running -> stop', errOf(() => checkRunHistory([run(5, 2, 'queued', null)], 2, 9, 1)) === 'G5_FINAL_ALREADY_RUNNING' &&
  errOf(() => checkRunHistory([run(5, 2, 'in_progress', null)], 2, 9, '1')) === 'G5_FINAL_ALREADY_RUNNING');
ck('runs: Re-run (run_attempt 2+) is refused; unreadable history is refused', errOf(() => checkRunHistory([], 1, 9, 2)) === 'G5_FINAL_RERUN_NOT_ALLOWED' &&
  errOf(() => checkRunHistory(null, 1, 9, 1)) === 'G5_RUN_HISTORY_UNREADABLE');
ck('runs: the current run itself is not counted', checkRunHistory([run(9, 1, 'in_progress', null)], 1, '9', '1') === true);
ck('run: FINAL outside Actions is refused before any work', (() => {
  const r = spawnSync(process.execPath, [new URL('./run.mjs', import.meta.url).pathname, '--stage', 'FINAL', '--attempt', '1'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  return r.status !== 0 && /G5_FINAL_NOT_IN_ACTIONS/.test(r.stderr + r.stdout);
})());
ck('request: FINAL commit title, attempt and four configuration hashes must agree', (() => {
  const request = { attempt: 1, changes: '', hashes: configurationHashes(sim) };
  const title = 'simulation FINAL attempt 1';
  return validateFinalRequest(request, sim, title) === request &&
    errOf(() => validateFinalRequest(request, sim, 'simulation FINAL attempt 2')) === 'G5_FINAL_REQUEST_INVALID' &&
    errOf(() => validateFinalRequest({ ...request, attempt: 4 }, sim, 'simulation FINAL attempt 4')) === 'G5_FINAL_REQUEST_INVALID' &&
    Object.keys(request.hashes).every((key) => errOf(() => validateFinalRequest({
      ...request, hashes: { ...request.hashes, [key]: '0'.repeat(64) }
    }, sim, title)) === 'G5_FINAL_REQUEST_CONFIG_CHANGED');
})());
ck('run: the TUNE CLI selects only M0 when no model list is passed', (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g5-tune-'));
  const out = path.join(dir, 'tune.json');
  try {
    const r = spawnSync(process.execPath, [new URL('./run.mjs', import.meta.url).pathname, '--stage', 'TUNE', '--scale', '0.0001', '--types', 'T4', '--out', out], {
      encoding: 'utf8', env: { PATH: process.env.PATH }
    });
    if (sim.models.params_source === 'PLACEHOLDER') {
      return r.status !== 0 && r.stdout.includes('G5_PARAMS_PLACEHOLDER') && !fs.existsSync(out);
    }
    if (r.status !== 0) { return false; }
    const result = JSON.parse(fs.readFileSync(out, 'utf8'));
    return result.kind === 'G5_TUNE' && Object.keys(result.cells.T4).join() === 'M0' && result.seed_range.join() === '1,1';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})());
ck('run: CLI worker results match the sequential cells for the same inputs', (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g5-workers-'));
  const out = path.join(dir, 'check.json');
  const scale = 0.0001;
  try {
    const r = spawnSync(process.execPath, [new URL('./run.mjs', import.meta.url).pathname, '--stage', 'CHECK', '--scale', String(scale),
      '--types', 'T4', '--models', 'M0,M3', '--out', out], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    if (r.status !== 0) { return false; }
    const result = JSON.parse(fs.readFileSync(out, 'utf8'));
    const sequential = runCells({ stage: 'CHECK', scale, types: ['T4'], models: ['M0', 'M3'], sim });
    return stableJson(result.cells) === stableJson(sequential.cells);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})());
ck('history: the committed records folder exists and is readable', Array.isArray(readRecords(path.join(path.dirname(new URL(import.meta.url).pathname), 'records'))));

ck('record: hashes of thresholds / models / scenarios / types, settings and seed range are recorded', /^[0-9a-f]{64}$/.test(rec.hashes.thresholds) &&
  rec.hashes.models === sha(sim.models) && rec.hashes.scenarios === sha(sim.scenarios) && rec.settings.params_source === sim.models.params_source &&
  rec.settings.thresholds_version === sim.thresholds.version && rec.kind === 'G5_CHECK' && rec.seed_range.join() === '1,5' &&
  rec.hashes.thresholds === sha(sim.thresholds) && rec.settings.sim_bootstrap_interval === false &&
  rec.settings.sim_bootstrap_reps === SIM_BOOTSTRAP_REPS && SIM_BOOTSTRAP_REPS === 100 && rec.d2_mid === null && 'params_meta' in rec.settings);
ck('record: a record file is never overwritten', (() => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'g5-')), 'r.json');
  writeRecord(f, { a: 1 });
  const e = errOf(() => writeRecord(f, { a: 2 }));
  return e === 'G5_RECORD_EXISTS' && JSON.parse(fs.readFileSync(f, 'utf8')).a === 1;
})());
ck('config files: models M1..M3 are fixed relative transforms; 10 scenarios with the spec reps', sim.models.variants.M1.eps === 't3' &&
  sim.models.variants.M2.sigma_day_mult === 2 && sim.models.variants.M3.role_diff_mult === -1.5 &&
  scenarios.map((s) => s.reps).join() === '10000,1000,10000,1000,1000,1000,10000,1000,10000,10000' &&
  scenarios.filter((s) => s.criteria === 'ZERO').map((s) => s.id).join() === '1,7,10' &&
  scenarios.filter((s) => s.criteria === 'NEG').map((s) => s.id).join() === '3,9' && scenarios.filter((s) => s.criteria === 'POWER').map((s) => s.id).join() === '2' &&
  scenarios.filter((s) => s.stress).map((s) => s.id).join() === '4,8');

// ---------- 7. D2 最終記録からの運用基準の確定 ----------
const qualificationRecord = (attempt) => {
  const item = finalRec(attempt, someFail);
  const cells = Object.fromEntries(TS.map((type) => [type, cellsWith((model, scenario, risk) => {
    const fails = (type === 'T2' && risk !== 'LOW') || (type === 'T1' && risk === 'HIGH');
    if (fails && model === 'M2' && scenario.criteria === 'POWER') { return { n: scenario.reps, errors: 0, outcomes: oc(scenario.reps, 0) }; }
    return goodCell(model, scenario);
  }).TX]));
  const verdict = evaluate(cells, { types: TS, models: MODELS, scenarios, scale: 1 });
  Object.assign(item.rec, { commit: 'b'.repeat(40), hashes: configurationHashes(sim), cells, verdict,
    d2_mid: Object.fromEntries(TS.map((type) => [type, verdict[type].MID.status])) });
  return item;
};
ck('qualification: the last allowed attempt retains only qualifying types, risks and settings', (() => {
  const results = [qualificationRecord(1), qualificationRecord(2), qualificationRecord(3)];
  const { thresholds, qualification } = qualifyFinal(results, sim);
  return thresholds.validated && thresholds.validation_attempt === 3 && stableJson(thresholds.risk) === stableJson(sim.thresholds.risk) &&
    qualification.history.length === 3 && qualification.record_hash === sha(results[2].rec) &&
    qualification.operational_thresholds_hash === sha(thresholds) && Object.keys(qualification.types).join() === 'T1,T3,T4' &&
    qualification.types.T1.risks.join() === 'LOW,MID' && qualification.types.T1.period_days === types.T1.period_days;
})());
ck('qualification: missing retries, configuration changes and wrong cell verdicts are refused', (() => {
  const history = [qualificationRecord(1), qualificationRecord(2)];
  const wrongConfig = qualificationRecord(3);
  wrongConfig.rec.hashes.types = H;
  const wrongVerdict = qualificationRecord(3);
  wrongVerdict.rec.verdict.T2.MID.status = 'PASS';
  wrongVerdict.rec.d2_mid.T2 = 'PASS';
  return errOf(() => qualifyFinal(history, sim)) === 'G5_D2_RETRY_REQUIRED' &&
    errOf(() => qualifyFinal([...history, wrongConfig], sim)) === 'G5_QUALIFICATION_CONFIG' &&
    errOf(() => qualifyFinal([...history, wrongVerdict], sim)) === 'G5_QUALIFICATION_VERDICT';
})());
ck('qualification: validated operational thresholds match the committed final record and permitted types', (() => {
  const file = new URL('./qualification.json', import.meta.url);
  if (!T.validated) { return !fs.existsSync(file); }
  if (!fs.existsSync(file)) { return false; }
  const expected = qualifyFinal(readRecords(RECORDS_DIR), sim);
  return stableJson(T) === stableJson(expected.thresholds) &&
    stableJson(JSON.parse(fs.readFileSync(file, 'utf8'))) === stableJson(expected.qualification);
})());

console.log('G5 sim: ' + passed + ' PASS / ' + failures.length + ' FAIL');
if (failures.length) { console.log('FAIL: ' + failures.join(' | ')); process.exitCode = 1; }
