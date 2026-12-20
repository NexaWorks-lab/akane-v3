// G4 stats：頑健性の確認（中央値）とブートストラップ区間（参考。判定には向きだけを使う）
//
// 向き：中央値_B − 中央値_A の符号（'+'・'-'・'0'）。VIEWS は生の比（中央値_A>0 のとき）、FOLLOWS は差を記録する。
// ブートストラップ：集団（投稿単位は日、日単位は組）を単位に復元抽出。A か B が 0 件の回、VIEWS で中央値_A=0 の回は捨てる。
// 数えた回が reps × minValidRatio 未満なら区間は null。順位は ceil(q × 回数)（1 から数える）。

import { makeRng } from './rng.mjs';

export function median(xs) {
  if (xs.length === 0) { return null; }
  const s = xs.slice().sort((a, b) => a - b);
  const n = s.length;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** clusters：[{ A: [数...], B: [数...] }]（集団ごとの値）。metric：'VIEWS'|'FOLLOWS' */
export function medianCheck(clusters, metric) {
  const a = [];
  const b = [];
  clusters.forEach((c) => { c.A.forEach((x) => a.push(x)); c.B.forEach((x) => b.push(x)); });
  const ma = median(a);
  const mb = median(b);

  if (ma === null || mb === null) { return null; }

  const diff = mb - ma;
  return {
    median_a: ma,
    median_b: mb,
    median_diff: diff,
    median_ratio_raw: metric === 'VIEWS' ? (ma > 0 ? mb / ma : null) : null,
    direction: diff > 0 ? '+' : (diff < 0 ? '-' : '0'),
    ratio_reason: metric === 'VIEWS' && !(ma > 0) ? 'MEDIAN_A_ZERO' : null
  };
}

export function bootstrap(clusters, metric, seed, reps, minValidRatio) {
  const rng = makeRng(seed);
  const n = clusters.length;
  const vals = [];

  if (n === 0) { return { interval: null, valid: 0, reason: 'BOOTSTRAP_INSUFFICIENT' }; }

  for (let r = 0; r < reps; r++) {
    const a = [];
    const b = [];
    for (let i = 0; i < n; i++) {
      const c = clusters[rng.int(n)];
      c.A.forEach((x) => a.push(x));
      c.B.forEach((x) => b.push(x));
    }
    if (a.length === 0 || b.length === 0) { continue; }
    const ma = median(a);
    const mb = median(b);
    if (metric === 'VIEWS') {
      if (!(ma > 0)) { continue; }
      vals.push(mb / ma);
    } else {
      vals.push(mb - ma);
    }
  }

  if (vals.length < reps * minValidRatio) {
    return { interval: null, valid: vals.length, reason: 'BOOTSTRAP_INSUFFICIENT' };
  }

  vals.sort((x, y) => x - y);
  const at = (q) => vals[Math.max(1, Math.ceil(q * vals.length)) - 1];
  return { interval: [at(0.025), at(0.975)], valid: vals.length, reason: null };
}
