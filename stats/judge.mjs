// G4 stats：判定の手順（仕様書 v0.6 7.3.4 と G4 設計案 v0.3 の 4章）と、判断記録の中身（10章）
//
// 0 入力 → 1 品質 → 2 ガードレール → 3 中間 → 4 件数 → 4b 推定不能 → 5 採用 → 6 棄却 → 7 検証期限終了
// 返り値：{ outcome, record }。中間で結論が出ないときは { outcome:'CONTINUE', record:null }。
// 入力不正は例外（AKANE_STATS_INPUT_INVALID）。判断記録は作らない。
// 判断記録の数値は丸めない。文章・投稿文・個人情報は入れない。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tCdf, tQuantile } from './dist.mjs';
import { seedOf } from './rng.mjs';
import { estimatePost } from './cr2.mjs';
import { estimatePaired } from './paired.mjs';
import { medianCheck, bootstrap } from './robust.mjs';
import { checkHeader, countUnits, guardrails, addDays, fail } from './dataset.mjs';

const SAMPLE_CODES = ['NOT_ENOUGH_CLUSTERS', 'NO_CONTRAST'];

export function loadThresholds(dir) {
  const d = dir || path.dirname(fileURLToPath(import.meta.url));
  return validateThresholds(JSON.parse(fs.readFileSync(path.join(d, 'thresholds.json'), 'utf8')));
}

export function validateThresholds(t) {
  const num = (x) => typeof x === 'number' && Number.isFinite(x);
  const prob = (x) => num(x) && x > 0 && x < 1;
  // validated と validation_attempt の整合：未検証なら回数は null、検証済みなら 1〜3（7.7.4 の最大3回）
  const ok = t && Number.isSafeInteger(t.version) && t.version >= 1 && typeof t.validated === 'boolean' &&
    (t.validated ? (Number.isSafeInteger(t.validation_attempt) && t.validation_attempt >= 1 && t.validation_attempt <= 3)
      : t.validation_attempt === null) &&
    ['LOW', 'MID', 'HIGH'].every((r) => t.risk && t.risk[r] && prob(t.risk[r].improve) && prob(t.risk[r].big_worse)) &&
    prob(t.reject_p_worse) && prob(t.interim_reject_p_worse) && prob(t.missing_rate_max) &&
    t.guardrail && Number.isSafeInteger(t.guardrail.gate_fail_min) && t.guardrail.gate_fail_min >= 1 &&
    prob(t.guardrail.fail_rate_max) && prob(t.guardrail.fail_rate_gap) &&
    Number.isSafeInteger(t.guardrail.fail_min_attempts) && t.guardrail.fail_min_attempts >= 1 &&
    prob(t.guardrail.median_ratio_max) && Number.isSafeInteger(t.guardrail.median_min_n) && t.guardrail.median_min_n >= 1 &&
    t.validity_days && Number.isSafeInteger(t.validity_days.ADOPTED) && t.validity_days.ADOPTED >= 1 &&
    Number.isSafeInteger(t.validity_days.EXPIRED) && t.validity_days.EXPIRED >= 1 &&
    t.bootstrap && Number.isSafeInteger(t.bootstrap.reps) && t.bootstrap.reps >= 100 && prob(t.bootstrap.min_valid_ratio) &&
    t.tolerance && prob(t.tolerance.rank) && prob(t.tolerance.cr2);
  if (!ok) { throw new Error('AKANE_STATS_THRESHOLDS_INVALID'); }
  return t;
}

/** 推定（指標・単位に応じて）。返り値は estimatePost / estimatePaired と同じ形。 */
function estimate(input, counts, t) {
  if (input.experiment.unit === 'POST') {
    return estimatePost(counts.valid, t.tolerance);
  }
  return estimatePaired(counts.pairs.map((p) => ({ a: p.a.y, b: p.b.y })));
}

/** 中央値の確認とブートストラップの集団。 */
function clustersOf(input, counts) {
  if (input.experiment.unit === 'POST') {
    const byDay = new Map();
    counts.valid.forEach((r) => {
      if (!byDay.has(r.date)) { byDay.set(r.date, { A: [], B: [] }); }
      byDay.get(r.date)[r.applied].push(r.raw);
    });
    return Array.from(byDay.keys()).sort().map((d) => byDay.get(d));
  }
  return counts.pairs.map((p) => ({ A: [p.a.raw], B: [p.b.raw] }));   // 組を単位にする（A/B の対応を崩さない）
}

/** 事後の近似（t 分布）。 */
export function posterior(est, metric, margin) {
  const z = (c) => (c - est.estimate) / est.se;
  const bigWorse = metric === 'VIEWS' ? Math.log(1 - margin) : -margin;
  const q = tQuantile(0.975, est.df);
  const out = {
    p_improve: 1 - tCdf(z(0), est.df),
    p_worse: tCdf(z(0), est.df),
    p_big_worse: tCdf(z(bigWorse), est.df),
    interval_95: [est.estimate - q * est.se, est.estimate + q * est.se],
    big_worse_threshold: bigWorse
  };
  const finite = [out.p_improve, out.p_worse, out.p_big_worse, out.interval_95[0], out.interval_95[1]].every(Number.isFinite) &&
    [out.p_improve, out.p_worse, out.p_big_worse].every((p) => p >= 0 && p <= 1);
  return finite ? out : null;
}

export function judge(input, thresholds, options) {
  const decide = prepareDecision(input, thresholds, options);
  return decide(input.experiment.risk);
}

/** 同じデータを3区分で評価するときは、品質の確認と推定を1回だけ行う。 */
export function judgeAllRisks(input, thresholds, options) {
  const decide = prepareDecision(input, thresholds, options);
  return Object.fromEntries(['LOW', 'MID', 'HIGH'].map((risk) => [risk, decide(risk)]));
}

function prepareDecision(input, thresholds, { bootstrapInterval = true } = {}) {
  const t = thresholds === undefined ? loadThresholds() : validateThresholds(thresholds);   // 渡された基準値も確かめる
  const h = checkHeader(input);
  const e = input.experiment;
  const counts = countUnits(input, h);
  const gr = guardrails(input, t.guardrail);

  const base = {
    experiment_id: e.id,
    stage: input.stage,
    judged_on: input.judged_on,
    metric: e.metric,
    unit: e.unit,
    effect_unit: e.metric === 'VIEWS' ? 'LOG1P_VIEWS_DIFF' : 'FOLLOWS_PER_DAY_DIFF',
    reason_codes: [],
    estimate: null, interval_95: null, p_improve: null, p_worse: null, p_big_worse: null, confidence: null,
    df: null, dropped_columns: [],
    n: { a: counts.nA, b: counts.nB, pairs: e.unit === 'DAY' ? counts.nPairs : null, scheduled: counts.scheduled,
      missing: counts.missing, violations: counts.violations,
      missing_rate: counts.scheduled === 0 ? 0 : counts.missing / counts.scheduled },
    period: { start: e.start_date, end: e.end_date },
    median: null, bootstrap_95: null, bootstrap_reason: null,
    guardrail: gr.items,
    valid_until: null, recheck_on: null,
    thresholds_version: t.version, thresholds_validated: t.validated
  };

  const finish = (outcome, extra) => {
    const rec = Object.assign({}, base, extra || {}, { outcome });
    if (outcome === 'ADOPTED' || outcome === 'EXPIRED') {
      let days = t.validity_days[outcome];
      if (t.validation_attempt !== null && t.validation_attempt >= 2) { days = Math.floor(days / 2); }   // 7.7.4
      rec.valid_until = addDays(input.judged_on, days);
      rec.recheck_on = rec.valid_until;
    }
    if (outcome === 'ADOPTED') { rec.confidence = rec.p_improve; }
    if (outcome === 'REJECTED_WORSE' && rec.p_worse !== null && rec.reason_codes.indexOf('STATS_P_WORSE') !== -1) {
      rec.confidence = rec.p_worse;
    }
    return { outcome, record: rec };
  };

  // 1 品質
  const qcodes = [];
  if (!input.quality.ok) { qcodes.push('QUALITY_FAILED'); }
  if (counts.scheduled > 0 && counts.missing / counts.scheduled > t.missing_rate_max) { qcodes.push('MISSING_RATE'); }
  if (counts.violations > 0) { qcodes.push('ASSIGNMENT_VIOLATION'); }
  if (qcodes.length) { return () => finish('UNDECIDABLE_QUALITY', { reason_codes: qcodes }); }

  // 2 ガードレール
  if (gr.violated.length) { return () => finish('REJECTED_WORSE', { reason_codes: gr.violated.slice() }); }

  // 推定（中間・最終の共通）
  const est = estimate(input, counts, t);
  let stat = null;
  let extra = {};

  if (est.ok) {
    const post = posterior(est, e.metric, e.margin);
    if (post) {
      stat = post;
      const clusters = clustersOf(input, counts);
      const mc = medianCheck(clusters, e.metric);
      // シミュレーションは判定と理由だけを集計する。中央値の向きは常に計算する。
      const bs = bootstrapInterval ? bootstrap(clusters, e.metric, seedOf(e.id + ':' + input.stage + ':' + input.judged_on),
        t.bootstrap.reps, t.bootstrap.min_valid_ratio) : null;
      extra = {
        estimate: est.estimate, interval_95: post.interval_95, p_improve: post.p_improve, p_worse: post.p_worse,
        p_big_worse: post.p_big_worse, df: est.df, dropped_columns: est.dropped, median: mc,
        bootstrap_95: bs?.interval ?? null, bootstrap_reason: bs?.reason ?? null
      };
    }
  }

  const notEstimable = !est.ok ? est.code : (stat === null ? 'NONFINITE' : null);

  // 3 中間
  if (input.stage === 'INTERIM') {
    if (notEstimable) { return () => ({ outcome: 'CONTINUE', record: null }); }
    if (stat.p_worse >= t.interim_reject_p_worse) {
      return () => finish('REJECTED_WORSE', Object.assign({}, extra, { reason_codes: ['STATS_P_WORSE', 'INTERIM'] }));
    }
    return () => ({ outcome: 'CONTINUE', record: null });
  }

  // 4 件数
  if (counts.nA < e.min_units || counts.nB < e.min_units || (notEstimable && SAMPLE_CODES.indexOf(notEstimable) !== -1)) {
    const rc = ['SAMPLE_SIZE'];
    if (notEstimable) { rc.push('STATS_NOT_ESTIMABLE', notEstimable); }
    return () => finish('UNDECIDABLE_SAMPLE', { reason_codes: rc });   // 判定不能：推定値・確率は null（件数が足りない推定は記録しない）
  }

  // 4b 推定不能（件数以外）
  if (notEstimable) {
    return () => finish('UNDECIDABLE_QUALITY', { reason_codes: ['STATS_NOT_ESTIMABLE', notEstimable] });
  }

  return (risk) => {
    // 5 採用
    const r = t.risk[risk];
    const clearsThresholds = stat.p_improve >= r.improve && stat.p_big_worse <= r.big_worse;
    if (clearsThresholds && extra.median && extra.median.direction === '+') {
      return finish('ADOPTED', Object.assign({}, extra, { reason_codes: ['STATS_ADOPT'] }));
    }

    // 6 棄却
    if (stat.p_worse >= t.reject_p_worse) {
      return finish('REJECTED_WORSE', Object.assign({}, extra, { reason_codes: ['STATS_P_WORSE'] }));
    }

    // 7 検証期限終了
    const why = clearsThresholds ? ['MEDIAN_DIRECTION_MISMATCH'] : ['NO_CLEAR_EFFECT'];
    return finish('EXPIRED', Object.assign({}, extra, { reason_codes: why }));
  };
}

export { fail };
