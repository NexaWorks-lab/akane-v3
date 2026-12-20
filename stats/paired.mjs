// G4 stats：日単位の推定（同じ14日ブロック・同じ曜日の A日と B日の組の差）。
// pairs：[{ a, b }]（日の値。有効な組だけ）。d = b − a。平均・標準偏差・自由度＝組の数 − 1。

export function estimatePaired(pairs) {
  const k = pairs.length;

  if (k < 2) { return { ok: false, code: 'NOT_ENOUGH_CLUSTERS' }; }

  const d = pairs.map((p) => p.b - p.a);
  const mean = d.reduce((s, x) => s + x, 0) / k;
  const ss = d.reduce((s, x) => s + (x - mean) * (x - mean), 0);
  const sd = Math.sqrt(ss / (k - 1));

  if (!(sd > 0)) { return { ok: false, code: 'ZERO_VARIANCE' }; }

  const se = sd / Math.sqrt(k);

  if (!Number.isFinite(mean) || !Number.isFinite(se) || !(se > 0)) { return { ok: false, code: 'NONFINITE' }; }

  return { ok: true, estimate: mean, se, df: k - 1, clusters: k, dropped: [] };
}
