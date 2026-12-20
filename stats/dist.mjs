// G4 stats：分布（純粋関数）。t 分布の累積分布関数・分位点、Wilson 区間（G5 用）
// 不完全ベータ関数は連分数（Lentz 法）。精度の目安：絶対誤差 1e-13 程度（試験で Python・scipy と比べる）。

const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7
];

export function lgamma(x) {
  if (!(x > 0) || !Number.isFinite(x)) { return NaN; }
  if (x < 0.5) { return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x); }
  const z = x - 1;
  let a = LANCZOS[0];
  const t = z + 7.5;
  for (let i = 1; i < 9; i++) { a += LANCZOS[i] / (z + i); }
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

function betacf(a, b, x) {
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - qab * x / qap;
  if (Math.abs(d) < FPMIN) { d = FPMIN; }
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 1000; m++) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) { d = FPMIN; }
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) { c = FPMIN; }
    d = 1 / d; h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) { d = FPMIN; }
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) { c = FPMIN; }
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-16) { return h; }
  }
  return NaN;   // 収束しない（呼び出し側で NONFINITE）
}

/** 正則化された不完全ベータ関数 I_x(a, b)。 */
export function betainc(a, b, x) {
  if (!(a > 0) || !(b > 0) || !(x >= 0) || !(x <= 1)) { return NaN; }
  if (x === 0) { return 0; }
  if (x === 1) { return 1; }
  const lbt = lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  const bt = Math.exp(lbt);
  if (x < (a + 1) / (a + b + 2)) { return bt * betacf(a, b, x) / a; }
  return 1 - bt * betacf(b, a, 1 - x) / b;
}

/** t 分布（自由度 df）の累積分布関数 P(T ≤ t)。 */
export function tCdf(t, df) {
  if (!Number.isFinite(df) || !(df > 0) || Number.isNaN(t)) { return NaN; }
  if (t === Infinity) { return 1; }
  if (t === -Infinity) { return 0; }
  const x = df / (df + t * t);
  const tail = 0.5 * betainc(df / 2, 0.5, x);   // P(T > |t|)
  return t >= 0 ? 1 - tail : tail;
}

/** t 分布の分位点（0 < p < 1）。二分法（単調）。 */
export function tQuantile(p, df) {
  if (!(p > 0 && p < 1) || !Number.isFinite(df) || !(df > 0)) { return NaN; }
  if (p === 0.5) { return 0; }
  let lo = -1;
  let hi = 1;
  while (tCdf(lo, df) > p) { lo *= 2; if (lo < -1e12) { return NaN; } }
  while (tCdf(hi, df) < p) { hi *= 2; if (hi > 1e12) { return NaN; } }
  for (let i = 0; i < 400; i++) {
    const mid = (lo + hi) / 2;
    if (mid === lo || mid === hi) { break; }
    if (tCdf(mid, df) < p) { lo = mid; } else { hi = mid; }
  }
  return (lo + hi) / 2;
}

/** Wilson 区間（成功 k・試行 n、信頼係数の z）。G5 の誤採用率・検出力の判定に使う。 */
export function wilson(k, n, z) {
  if (!Number.isSafeInteger(k) || !Number.isSafeInteger(n) || n <= 0 || k < 0 || k > n || !(z > 0)) {
    return null;
  }
  const p = k / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / den;
  const half = z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n)) / den;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}
