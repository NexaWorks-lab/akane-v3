// G4 stats：小さな行列の計算（純粋関数）。行列は数の配列の配列。

export function transpose(A) {
  return A[0].map((_, j) => A.map((r) => r[j]));
}

export function matMul(A, B) {
  const n = A.length;
  const m = B[0].length;
  const k = B.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const row = new Array(m).fill(0);
    for (let p = 0; p < k; p++) {
      const a = A[i][p];
      if (a === 0) { continue; }
      for (let j = 0; j < m; j++) { row[j] += a * B[p][j]; }
    }
    out.push(row);
  }
  return out;
}

export function gram(X) {   // X'X
  return matMul(transpose(X), X);
}

export function identity(n) {
  return Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
}

/** 対称行列の固有分解（巡回 Jacobi 法）。返り値 { values, vectors }（vectors の列が固有ベクトル）。 */
export function eigSym(S) {
  const n = S.length;
  const A = S.map((r) => r.slice());
  const V = identity(n);
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let i = 0; i < n; i++) { for (let j = i + 1; j < n; j++) { off += A[i][j] * A[i][j]; } }
    if (off < 1e-300) { break; }
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (A[p][q] === 0) { continue; }
        const theta = (A[q][q] - A[p][p]) / (2 * A[p][q]);
        const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = A[k][p];
          const akq = A[k][q];
          A[k][p] = c * akp - s * akq;
          A[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = A[p][k];
          const aqk = A[q][k];
          A[p][k] = c * apk - s * aqk;
          A[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = V[k][p];
          const vkq = V[k][q];
          V[k][p] = c * vkp - s * vkq;
          V[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  return { values: A.map((r, i) => r[i]), vectors: V };
}

/** 行列のランク（X'X の固有値のうち、最大の tol 倍より大きいものの数）。 */
export function rank(X, tol) {
  if (X.length === 0 || X[0].length === 0) { return 0; }
  const ev = eigSym(gram(X)).values;
  const max = Math.max(...ev.map(Math.abs));
  if (!(max > 0)) { return 0; }
  return ev.filter((v) => v > tol * max).length;
}

/** 対称正定値行列の逆行列（固有分解から）。 */
export function invSym(S) {
  const { values, vectors } = eigSym(S);
  return reconstruct(vectors, values.map((v) => 1 / v));
}

/** 対称正定値行列の −1/2 乗。 */
export function invSqrtSym(S) {
  const { values, vectors } = eigSym(S);
  return reconstruct(vectors, values.map((v) => 1 / Math.sqrt(v)));
}

function reconstruct(V, d) {
  const n = V.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const row = new Array(n).fill(0);
    for (let j = 0; j < n; j++) {
      let s = 0;
      for (let k = 0; k < n; k++) { s += V[i][k] * d[k] * V[j][k]; }
      row[j] = s;
    }
    out.push(row);
  }
  return out;
}

export function dropColumn(X, j) {
  return X.map((r) => r.filter((_, k) => k !== j));
}
