// G4 stats：種つきの擬似乱数（決定的）。mulberry32（32ビット）。Python の参照実装と同じ列を出す。
import crypto from 'node:crypto';

/** 種（32ビット符号なし整数）から乱数の関数を作る。next() は [0, 1) の数、int(n) は 0..n-1 の整数。 */
export function makeRng(seed) {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) { throw new Error('AKANE_STATS_SEED_INVALID'); }
  let a = seed >>> 0;
  const nextU32 = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    nextU32,
    next: () => nextU32() / 4294967296,
    int: (n) => Math.floor((nextU32() / 4294967296) * n)
  };
}

/** 文字列から種を決める：SHA-256 の先頭32ビット。 */
export function seedOf(text) {
  return parseInt(crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 8), 16);
}
