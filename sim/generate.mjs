// G5 sim：模擬データの生成（G4 の分析用データの形で出す。種つきで決定的）
//
// - G4 の入力契約を守る（G5 設計案 v0.3 の 3.2）：単位を消さない。欠損は value=null（測れなかった）と
//   applied=null（見送り）を半々。POST は scheduled_units＝単位の数、日付と枠は重複しない。DAY は期間が14日の倍数で、
//   全部の組がそろい、日付から block・weekday が決まる。
// - 割り当ては仕様 7.2：POST は役割ごとに連続する日をまとめ、投稿数が2以上の偶数になったら1ブロック（14日の区切りを
//   またがない）。ブロック内で A・B 同数を乱数の順に。区切りの手前の余り1本は乱数。DAY は14日ブロック×曜日で、
//   どちらの週を A にするかを曜日ごとに乱数で決める。
// - 乱数：mulberry32( SHA-256("G5:"+s+":"+型+":"+モデル+":"+場面) の先頭32ビット )（設計 6.3）。

import { makeRng, seedOf } from '../stats/rng.mjs';

const START = '2027-01-04';   // 模擬の開始日（固定。曜日の差は開始日からの位置で与える）
const DAY_MS = 86400000;
const MAX_VIEWS = Number.MAX_SAFE_INTEGER;

function dateOf(i) {
  const ms = Date.UTC(Number(START.slice(0, 4)), Number(START.slice(5, 7)) - 1, Number(START.slice(8, 10))) + i * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

export function trialSeed(s, type, model, scenario) {
  return seedOf('G5:' + s + ':' + type + ':' + model + ':' + scenario);
}

function sampler(rng) {
  let spare = null;
  const normal = () => {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0;
    while (u === 0) { u = rng.next(); }
    const v = rng.next();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
  // 自由度3の t 分布を √3 で割る（分散 1。σ·t₃/√3。設計 2.2 の M1）
  const t3unit = () => {
    const z = normal();
    const c = normal() ** 2 + normal() ** 2 + normal() ** 2;
    return (z / Math.sqrt(c / 3)) / Math.sqrt(3);
  };
  return { normal, t3unit, u: () => rng.next(), coin: () => rng.next() < 0.5 };
}

/** POST の割り当て（7.2）。返り値：[[day][slot] → 'A'|'B']。役割 = slot の役割。 */
function assignPost(days, roles, rnd) {
  const out = Array.from({ length: days }, () => new Array(roles.length).fill(null));
  roles.forEach((_, slot) => {
    for (let seg = 0; seg < days; seg += 14) {
      const end = Math.min(days, seg + 14);
      let block = [];
      const flush = (all) => {
        const n = block.length;
        const labels = [];
        for (let i = 0; i < Math.floor(n / 2); i++) { labels.push('A', 'B'); }
        if (n % 2 === 1) { labels.push(rnd.coin() ? 'A' : 'B'); }   // 区切りの手前の余り（不均衡の余り）
        for (let i = labels.length - 1; i > 0; i--) { const j = Math.floor(rnd.u() * (i + 1)); [labels[i], labels[j]] = [labels[j], labels[i]]; }
        block.forEach((d, k) => { out[d][slot] = labels[k]; });
        block = [];
        return all;
      };
      for (let d = seg; d < end; d++) {
        block.push(d);
        if (block.length >= 2 && block.length % 2 === 0) { flush(); }
      }
      if (block.length) { flush(); }
    }
  });
  return out;
}

/** DAY の割り当て（7.2）。返り値：日ごとの 'A'|'B'。 */
function assignDay(days, rnd) {
  const out = new Array(days).fill(null);
  for (let b = 0; b < days / 14; b++) {
    for (let w = 0; w < 7; w++) {
      const firstIsA = rnd.coin();
      out[b * 14 + w] = firstIsA ? 'A' : 'B';
      out[b * 14 + 7 + w] = firstIsA ? 'B' : 'A';
    }
  }
  return out;
}

/**
 * 1試行の分析用データを作る。
 * opts：{ s, typeId, type, modelId, models, scenario, effects, risk, stage }
 * 返り値：{ input, stress: bool, minUnitsCapped: bool }
 */
export function makeTrial(opts) {
  const { s, typeId, type, modelId, models, scenario, effects } = opts;
  const rng = makeRng(trialSeed(s, typeId, modelId, scenario.id));
  const rnd = sampler(rng);
  const v = models.variants[modelId];
  if (!v) { throw new Error('G5_MODEL_UNKNOWN'); }

  const period = scenario.small ? type.period_days / 2 : type.period_days;
  let minUnits = type.min_units;
  let minUnitsCapped = false;
  if (type.unit === 'DAY' && minUnits > (period / 14) * 7) { minUnits = (period / 14) * 7; minUnitsCapped = true; }   // ストレス試験の別設定（3.3）

  const vw = models.M0.views;
  const fw = models.M0.follows;
  const dayMult = (v.sigma_day_mult || 1) * (scenario.day_sd_mult || 1);
  const roleMult = v.role_diff_mult === undefined ? 1 : v.role_diff_mult;
  const eps = v.eps === 't3' ? rnd.t3unit : rnd.normal;
  const effect = scenario.effect === 'ZERO' ? 0 : effects[type.metric === 'FOLLOWS' ? 'follows' : 'views'][scenario.effect];

  const dayU = [];
  for (let d = 0; d < period; d++) {
    dayU.push(rnd.normal() * (type.metric === 'FOLLOWS' ? fw.sigma_day : vw.sigma_day) * dayMult);
  }

  const postViews = (role, d, cond) => {
    const roleShift = v.role_shift?.[role] ?? 0;
    const y = vw.mu + (vw.role_diff[role] || 0) * roleMult + roleShift + vw.weekday_diff[d % 7] + dayU[d] + vw.sigma * eps() + (cond === 'B' ? effect : 0);
    let views = Math.max(0, Math.round(Math.expm1(y)));
    if (scenario.outlier > 0 && rnd.u() < scenario.outlier) { views *= 50; }
    // 厚い裾で指数変換が桁あふれしても、閲覧数は表現できる整数の範囲に収める。
    return Math.min(views, MAX_VIEWS);
  };

  // 欠損：割合 p で、半々に「測れなかった（value null）」と「見送り（applied null）」
  const missingKind = (cond) => {
    if (scenario.missing > 0 && rnd.u() < scenario.missing) { return rnd.coin() ? 'VALUE' : 'APPLIED'; }
    if (scenario.imbalance > 0 && cond === 'B' && rnd.u() < scenario.imbalance) { return 'APPLIED'; }   // 場面10：ブロックの一部欠け
    return null;
  };

  const experiment = {
    id: ('SIM_' + s + '_' + typeId + '_' + modelId + '_S' + scenario.id + '_' + opts.risk).slice(0, 64),
    unit: type.unit, metric: type.metric, risk: opts.risk, margin: type.margin, min_units: minUnits,
    start_date: START, end_date: dateOf(period - 1)
  };
  const units = [];
  const views = { A: [], B: [] };

  if (type.unit === 'POST') {
    const asg = assignPost(period, type.roles, rnd);
    for (let d = 0; d < period; d++) {
      type.roles.forEach((role, slot) => {
        const cond = asg[d][slot];
        const mk = missingKind(cond);
        const val = postViews(role, d, cond);
        const u = { unit_key: 'u' + d + '_' + slot, date: dateOf(d), slot: 'S' + slot, role, assigned: cond,
          applied: mk === 'APPLIED' ? null : cond, value: mk ? null : val };
        if (mk === null) { views[cond].push(val); }
        units.push(u);
      });
    }
  } else {
    const asg = assignDay(period, rnd);
    for (let d = 0; d < period; d++) {
      const cond = asg[d];
      const mk = missingKind(cond);
      const u = { unit_key: 'd' + d, date: dateOf(d), block: Math.floor(d / 14), weekday: d % 7, assigned: cond, applied: mk === 'APPLIED' ? null : cond };
      if (type.metric === 'VIEWS') {
        const ps = type.roles.map((role) => postViews(role, d, cond));
        u.posts = mk ? null : ps;
        if (mk === null) { ps.forEach((x) => views[cond].push(x)); }
      } else {
        let val = Math.round(fw.lambda + fw.weekday_diff[d % 7] + dayU[d] + fw.noise_sd * eps() + (cond === 'B' ? effect : 0));
        if (scenario.outlier > 0 && rnd.u() < scenario.outlier) { val += (rnd.coin() ? 1 : -1) * Math.round(10 * fw.noise_sd); }   // 急な跳ね
        u.value = mk ? null : val;
      }
      units.push(u);
    }
  }

  const input = {
    experiment, stage: 'FINAL', judged_on: dateOf(period + 3), units,
    quality: { ok: true, codes: [] },
    guardrail: { slots: [], views }
  };
  if (type.unit === 'POST') { input.scheduled_units = units.length; }
  return { input, stress: scenario.stress === true, minUnitsCapped };
}
