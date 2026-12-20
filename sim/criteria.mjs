// G5 sim：D2 の合否（仕様 7.7.3、G5 設計案 v0.3 の 5章）
// - 分母＝その場面の全回数 N（判定不能を含む）。誤採用率は Wilson 95% 上限、検出力は Wilson 95% 下限。
// - 型×リスク区分ごとに、4つのモデルすべて・3基準すべてに合格したときだけ PASS。
// - 集計の整合（レビュー必須2）：期待する型・モデル・場面・区分のセルがちょうどそろい（不足・余分なし）、
//   各セルの n が予定の回数と一致し、5種類の結果の数が非負の整数で合計が n、エラーが 0。どれかが崩れていれば INVALID_RUN。
// - ストレス試験・記録用の場面は合否に使わない（整合の確認はする）。

import { wilson } from '../stats/dist.mjs';

export const Z95 = 1.959963984540054;
export const LIMITS = Object.freeze({ ZERO: 0.05, NEG: 0.01, POWER: 0.70 });
export const MODELS = Object.freeze(['M0', 'M1', 'M2', 'M3']);
export const RISKS = Object.freeze(['LOW', 'MID', 'HIGH']);
export const OUTCOMES = Object.freeze(['ADOPTED', 'REJECTED_WORSE', 'EXPIRED', 'UNDECIDABLE_QUALITY', 'UNDECIDABLE_SAMPLE']);

export function expectedReps(scenario, scale) {
  return Math.max(1, Math.round(scenario.reps * (scale === undefined ? 1 : scale)));
}

const sameSet = (a, b) => a.length === b.length && new Set(a).size === a.length && a.slice().sort().join() === b.slice().sort().join();
const nonNegInt = (x) => Number.isSafeInteger(x) && x >= 0;

/** 1つのセルの整合。問題があれば理由のコード、なければ null。 */
export function cellProblem(c, n) {
  if (c === null || typeof c !== 'object' || c.outcomes === null || typeof c.outcomes !== 'object') { return 'CELL_SHAPE'; }
  if (!nonNegInt(c.n) || c.n !== n) { return 'CELL_N'; }
  if (!nonNegInt(c.errors)) { return 'CELL_ERRORS_SHAPE'; }
  const keys = Object.keys(c.outcomes);
  if (!keys.every((k) => OUTCOMES.indexOf(k) !== -1) || !OUTCOMES.every((k) => nonNegInt(c.outcomes[k]))) { return 'CELL_OUTCOMES'; }
  if (c.errors > 0) { return 'CELL_ERRORS'; }
  const sum = OUTCOMES.reduce((s, k) => s + c.outcomes[k], 0);
  if (sum !== c.n) { return 'CELL_SUM'; }
  return null;
}

/**
 * cells：{ [type]: { [model]: { [scenarioId]: { [risk]: { n, errors, outcomes:{...} } } } } }
 * expect：{ types:[...], models:[...], scenarios:[...]（scenarios.json の要素）, scale }
 * 返り値：{ [type]: { [risk]: { status, problems:[...], checks:[...] } } }（期待する型ごと）
 */
export function evaluate(cells, expect) {
  const out = {};
  const typesOk = cells && typeof cells === 'object' && sameSet(Object.keys(cells), expect.types);
  expect.types.forEach((type) => {
    out[type] = {};
    RISKS.forEach((risk) => {
      const problems = [];
      const checks = [];
      if (!typesOk) { problems.push('TYPES_MISMATCH'); }
      const byModel = cells && cells[type];
      if (!byModel || !sameSet(Object.keys(byModel), expect.models)) { problems.push('MODELS_MISMATCH'); }
      expect.models.forEach((m) => {
        const byScenario = byModel && byModel[m];
        if (!byScenario || !sameSet(Object.keys(byScenario), expect.scenarios.map((s) => String(s.id)))) { problems.push('SCENARIOS_MISMATCH:' + m); return; }
        expect.scenarios.forEach((sc) => {
          const byRisk = byScenario[sc.id];
          if (!byRisk || !sameSet(Object.keys(byRisk), RISKS.slice())) { problems.push('RISKS_MISMATCH:' + m + ':' + sc.id); return; }
          const c = byRisk[risk];
          const pr = cellProblem(c, expectedReps(sc, expect.scale));
          if (pr) { problems.push(pr + ':' + m + ':' + sc.id); return; }
          if (sc.stress || sc.criteria === 'RECORD') { return; }
          const adopted = c.outcomes.ADOPTED;
          const w = wilson(adopted, c.n, Z95);
          let ok;
          let bound;
          if (sc.criteria === 'POWER') { bound = w ? w[0] : null; ok = bound !== null && bound >= LIMITS.POWER; }
          else { bound = w ? w[1] : null; ok = bound !== null && bound <= LIMITS[sc.criteria]; }
          checks.push({ model: m, scenario: sc.id, criteria: sc.criteria, n: c.n, adopted, bound, ok });
        });
      });
      const expectedChecks = expect.models.length * expect.scenarios.filter((s) => !s.stress && s.criteria !== 'RECORD').length;
      let status;
      if (problems.length > 0 || checks.length !== expectedChecks) { status = 'INVALID_RUN'; }
      else { status = checks.every((x) => x.ok) ? 'PASS' : 'FAIL'; }
      out[type][risk] = { status, problems, checks };
    });
  });
  return out;
}
