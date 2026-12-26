// G4 stats：投稿単位の推定（最小二乗法＋日を集団とする CR2 標準誤差）。VIEWS だけ。
//
// y = log(1 + 閲覧)。説明変数：切片・B（0/1）・役割のダミー（データにある役割のうち、名前順で最初の役割を基準にする）。
// 1. 元の設計行列で B の識別可能性を確かめる（rank(X) − rank(X から B を除く) = 1）。満たさなければ DELTA_NOT_IDENTIFIED。
// 2. B が識別できるときだけ、B に関係しない役割の列の重複を後ろから落とす（ランクが下がらない列だけ）。
// 3. β = (X'X)^-1 X'y、CR2：A_g = (I − H_gg)^(−1/2)、V = B M B。自由度 = 日の数 − 1。
// 推定できないときは { ok:false, code }（値は返さない）。

import { gram, matMul, transpose, rank, eigSym, invSym, invSqrtSym, dropColumn, identity } from './linalg.mjs';

export function postDesign(rows) {
  const roles = Array.from(new Set(rows.map((r) => r.role))).sort();
  const cols = ['(intercept)', 'B'].concat(roles.slice(1).map((r) => 'role:' + r));
  const X = rows.map((r) => [1, r.applied === 'B' ? 1 : 0].concat(roles.slice(1).map((ro) => (r.role === ro ? 1 : 0))));
  return { X, cols };
}

/**
 * rows：有効な投稿 [{ date, role, applied: 'A'|'B', y }]
 * tol：{ rank, cr2 }（thresholds.json）
 * 返り値：{ ok:true, estimate, se, df, clusters, dropped } か { ok:false, code }
 */
export function estimatePost(rows, tol) {
  const nA = rows.filter((r) => r.applied === 'A').length;
  const nB = rows.filter((r) => r.applied === 'B').length;
  const byDay = new Map();
  rows.forEach((r, i) => {
    if (!byDay.has(r.date)) { byDay.set(r.date, []); }
    byDay.get(r.date).push(i);
  });
  const days = Array.from(byDay.keys()).sort();

  if (days.length < 2) { return { ok: false, code: 'NOT_ENOUGH_CLUSTERS' }; }
  if (nA === 0 || nB === 0) { return { ok: false, code: 'NO_CONTRAST' }; }

  const design = postDesign(rows);
  let X = design.X;
  let cols = design.cols.slice();
  const fullRank = rank(X, tol.rank);

  if (fullRank - rank(dropColumn(X, 1), tol.rank) !== 1) {
    return { ok: false, code: 'DELTA_NOT_IDENTIFIED' };
  }

  // 役割の列の重複を後ろから落とす（B・切片は落とさない）
  const dropped = [];
  for (let j = cols.length - 1; j >= 2; j--) {
    if (rank(X, tol.rank) === cols.length) { break; }
    const without = dropColumn(X, j);
    if (rank(without, tol.rank) === rank(X, tol.rank)) {
      dropped.unshift(cols[j]);
      X = without;
      cols = cols.filter((_, k) => k !== j);
    }
  }

  const XtX = gram(X);
  const ev = eigSym(XtX).values;
  const maxEv = Math.max(...ev);
  const minEv = Math.min(...ev);

  if (!(maxEv > 0) || !(minEv > tol.rank * maxEv)) { return { ok: false, code: 'SINGULAR' }; }

  const bread = invSym(XtX);
  const y = rows.map((r) => [r.y]);
  const beta = matMul(bread, matMul(transpose(X), y)).map((r) => r[0]);
  const resid = rows.map((r, i) => r.y - X[i].reduce((s, x, k) => s + x * beta[k], 0));

  const p = cols.length;
  const meat = Array.from({ length: p }, () => new Array(p).fill(0));
  const adjustments = new Map();

  for (const d of days) {
    const idx = byDay.get(d);
    const Xg = idx.map((i) => X[i]);
    const eg = idx.map((i) => [resid[i]]);
    // Xg の行は 0/1。bread はこの推定内で共通なので、同じ役割・条件の並びは同じ調整行列になる。
    const key = idx.length <= 6 ? Xg.map((row) => row.join('')).join('|') : null;
    let adjustment = adjustments.get(key);
    if (!adjustment) {
      const Xgt = transpose(Xg);
      const Hgg = matMul(matMul(Xg, bread), Xgt);
      const M = identity(idx.length).map((row, a) => row.map((v, b) => v - Hgg[a][b]));
      const mev = eigSym(M).values;
      if (!(Math.min(...mev) > tol.cr2)) { return { ok: false, code: 'CR2_ADJUST_FAILED' }; }
      adjustment = { Xgt, Ag: invSqrtSym(M) };
      if (key !== null && adjustments.size < 64) { adjustments.set(key, adjustment); }
    }

    const u = matMul(adjustment.Xgt, matMul(adjustment.Ag, eg));   // p×1
    for (let a = 0; a < p; a++) { for (let b = 0; b < p; b++) { meat[a][b] += u[a][0] * u[b][0]; } }
  }

  const V = matMul(matMul(bread, meat), bread);
  const se = Math.sqrt(V[1][1]);
  const estimate = beta[1];
  const df = days.length - 1;

  if (!Number.isFinite(estimate) || !Number.isFinite(se) || !(se > 0) || !(df >= 1)) {
    return { ok: false, code: 'NONFINITE' };
  }

  return { ok: true, estimate, se, df, clusters: days.length, dropped };
}
