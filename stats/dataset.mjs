// G4 stats：分析用データの確認と数え（純粋関数）
// - 入力の形・型・期間・min_units の整合を確かめる（不正なら AKANE_STATS_INPUT_INVALID）。
// - 割り当て違反・欠損・欠損率（分母＝予定された単位）・有効な単位・日単位の有効な組を数える。
// - ガードレール（同じ枠は1回だけ数える）。
// 分析用データの形は G4 設計案 v0.3 の 2章（仮置き。G6 で確定）。

import { median } from './robust.mjs';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DAY_MS = 86400000;

export function fail(why) {
  const e = new Error('AKANE_STATS_INPUT_INVALID');
  e.why = why;   // 試験用（コードだけ。値は入れない）
  throw e;
}

function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }

export function dayIndex(date) {
  if (typeof date !== 'string' || !DATE_RE.test(date)) { return NaN; }
  const ms = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));
  const back = new Date(ms).toISOString().slice(0, 10);
  return back === date ? ms / DAY_MS : NaN;
}

export function addDays(date, n) {
  return new Date((dayIndex(date) + n) * DAY_MS).toISOString().slice(0, 10);
}

/** 実験カード・判定回・判定日の確認。返り値：{ D, startIdx, endIdx, judgedIdx } */
export function checkHeader(input) {
  if (!isObj(input) || !isObj(input.experiment)) { fail('SHAPE'); }
  const e = input.experiment;

  if (typeof e.id !== 'string' || !ID_RE.test(e.id)) { fail('ID'); }
  if (e.unit !== 'POST' && e.unit !== 'DAY') { fail('UNIT'); }
  if (e.metric !== 'VIEWS' && e.metric !== 'FOLLOWS') { fail('METRIC'); }
  if (e.unit === 'POST' && e.metric === 'FOLLOWS') { fail('POST_FOLLOWS'); }
  if (['LOW', 'MID', 'HIGH'].indexOf(e.risk) === -1) { fail('RISK'); }
  if (typeof e.margin !== 'number' || !Number.isFinite(e.margin)) { fail('MARGIN'); }
  if (e.metric === 'VIEWS' && !(e.margin > 0 && e.margin < 1)) { fail('MARGIN'); }
  if (e.metric === 'FOLLOWS' && !(e.margin > 0)) { fail('MARGIN'); }
  if (!Number.isSafeInteger(e.min_units) || e.min_units < 2) { fail('MIN_UNITS'); }

  const startIdx = dayIndex(e.start_date);
  const endIdx = dayIndex(e.end_date);
  const judgedIdx = dayIndex(input.judged_on);

  if (!Number.isFinite(startIdx) || !Number.isFinite(endIdx) || !Number.isFinite(judgedIdx) || endIdx < startIdx) { fail('DATES'); }

  const D = endIdx - startIdx + 1;

  if (e.unit === 'DAY') {
    if (D % 14 !== 0) { fail('DAY_PERIOD'); }
    if (e.min_units > (D / 14) * 7) { fail('DAY_MIN_UNITS'); }
  }

  // 中間：最長期間の半分を過ぎた日から最終日の前日まで。最終：最終日以降
  if (input.stage === 'INTERIM') {
    if (judgedIdx < startIdx + Math.floor(D / 2) || judgedIdx >= endIdx) { fail('INTERIM_TIMING'); }
  } else if (input.stage === 'FINAL') {
    if (judgedIdx < endIdx) { fail('FINAL_TIMING'); }
  } else {
    fail('STAGE');
  }

  if (!isObj(input.quality) || typeof input.quality.ok !== 'boolean' || !Array.isArray(input.quality.codes)) { fail('QUALITY'); }

  return { D, startIdx, endIdx, judgedIdx };
}

function checkUnit(u, e, h, keys) {
  if (!isObj(u) || typeof u.unit_key !== 'string' || u.unit_key === '' || keys.has(u.unit_key)) { fail('UNIT_KEY'); }
  keys.add(u.unit_key);
  const di = dayIndex(u.date);
  if (!Number.isFinite(di) || di < h.startIdx || di > h.endIdx || di > h.judgedIdx) { fail('UNIT_DATE'); }
  if (u.assigned !== 'A' && u.assigned !== 'B') { fail('ASSIGNED'); }
  if (!(u.applied === 'A' || u.applied === 'B' || u.applied === null)) { fail('APPLIED'); }

  if (e.unit === 'POST') {
    if (typeof u.slot !== 'string' || u.slot === '') { fail('SLOT_NAME'); }
    if (typeof u.role !== 'string' || u.role === '') { fail('ROLE'); }
    if (!(u.value === null || (typeof u.value === 'number' && Number.isFinite(u.value) && u.value >= 0))) { fail('VALUE'); }
  } else {
    if (!Number.isSafeInteger(u.block) || u.block < 0 || !Number.isSafeInteger(u.weekday) || u.weekday < 0 || u.weekday > 6) { fail('BLOCK'); }
    // 日付からブロックと曜日（開始日からの位置）を検算する（レビュー 必須2）
    const o = di - h.startIdx;
    if (u.block !== Math.floor(o / 14) || u.weekday !== o % 7) { fail('DAY_POSITION'); }
    if (e.metric === 'VIEWS') {
      if (!(u.posts === null || (Array.isArray(u.posts) && u.posts.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)))) {
        fail('POSTS');
      }
    } else if (!(u.value === null || (typeof u.value === 'number' && Number.isFinite(u.value)))) {
      fail('VALUE');
    }
  }
}

/**
 * 単位の数え。返り値：
 * { scheduled, missing, violations, valid: [...], pairs: [...], nA, nB, nPairs }
 *   POST：valid = [{ date, role, applied, y, raw }]
 *   DAY ：pairs = [{ key, a: { y, raw }, b: { y, raw } }]（有効な組だけ）
 */
export function countUnits(input, h) {
  const e = input.experiment;
  if (!Array.isArray(input.units)) { fail('UNITS'); }
  const keys = new Set();
  input.units.forEach((u) => checkUnit(u, e, h, keys));

  let considered = input.units;

  if (e.unit === 'POST') {
    // 予定の完全性（レビュー 必須1）：G6 が割り当て表から、判定日までに予定された投稿の数を渡す。
    // 入力の単位の数がそれと違えば（予定の枠が丸ごと抜けている等）入力不正。同じ日・同じ枠の重複も入力不正。
    if (!Number.isSafeInteger(input.scheduled_units) || input.scheduled_units < 0) { fail('SCHEDULED_UNITS'); }
    if (input.units.length !== input.scheduled_units) { fail('SCHEDULE_INCOMPLETE'); }
    const slots = new Set();
    input.units.forEach((u) => {
      const k = u.date + '|' + u.slot;
      if (slots.has(k)) { fail('SLOT_DUPLICATE'); }
      slots.add(k);
    });
  }

  if (e.unit === 'DAY') {
    // 日単位は予定を期間から導けるので、G4 が自分で照合する（scheduled_units は使わない）
    if (input.scheduled_units !== undefined) { fail('SCHEDULED_UNITS'); }
    const days = new Set();
    const groups = new Map();
    input.units.forEach((u) => {
      if (days.has(u.date)) { fail('DAY_DUPLICATE'); }   // 1日に1単位（A日と B日が同じ日付になることもここで止まる）
      days.add(u.date);
      const k = u.block + ':' + u.weekday;
      if (!groups.has(k)) { groups.set(k, { A: [], B: [] }); }
      groups.get(k)[u.assigned].push(u);
    });
    groups.forEach((g) => {
      if (g.A.length > 1 || g.B.length > 1) { fail('PAIR_DUPLICATE'); }
    });

    // 予定の組（期間から決まる）と照合する：両方の予定日が判定日までに来た組は、A日・B日の両方がそろっていること
    considered = [];
    for (let b = 0; b < h.D / 14; b++) {
      for (let w = 0; w < 7; w++) {
        const second = h.startIdx + b * 14 + 7 + w;   // 組の後ろの日
        const g = groups.get(b + ':' + w);
        if (second <= h.judgedIdx) {
          if (!g || g.A.length !== 1 || g.B.length !== 1) { fail(input.stage === 'FINAL' ? 'PAIR_INCOMPLETE' : 'SCHEDULE_INCOMPLETE'); }
          considered.push(g.A[0], g.B[0]);
        }
        // 後ろの日がまだ来ていない組（中間だけ）は、推定にも欠損率の分母にも入れない
      }
    }
  }

  const isViolation = (u) => u.applied !== null && u.applied !== u.assigned;
  const dayValue = (u) => {
    if (e.metric === 'FOLLOWS') { return u.value === null ? null : { y: u.value, raw: u.value }; }
    if (!Array.isArray(u.posts) || u.posts.length === 0) { return null; }
    const y = u.posts.reduce((s, v) => s + Math.log1p(v), 0) / u.posts.length;
    const raw = u.posts.reduce((s, v) => s + v, 0) / u.posts.length;
    return { y, raw };
  };
  const isMissing = (u) => u.applied === null || (e.unit === 'POST' ? u.value === null : dayValue(u) === null);

  let missing = 0;
  let violations = 0;
  considered.forEach((u) => {
    if (isViolation(u)) { violations++; } else if (isMissing(u)) { missing++; }
  });

  const out = { scheduled: considered.length, missing, violations, valid: [], pairs: [], nA: 0, nB: 0, nPairs: 0 };
  const ok = (u) => !isViolation(u) && !isMissing(u);

  if (e.unit === 'POST') {
    considered.filter(ok).forEach((u) => {
      out.valid.push({ date: u.date, role: u.role, applied: u.applied, y: Math.log1p(u.value), raw: u.value });
    });
    out.nA = out.valid.filter((r) => r.applied === 'A').length;
    out.nB = out.valid.filter((r) => r.applied === 'B').length;
  } else {
    const groups = new Map();
    considered.forEach((u) => {
      const k = u.block + ':' + u.weekday;
      if (!groups.has(k)) { groups.set(k, {}); }
      groups.get(k)[u.assigned] = u;
    });
    Array.from(groups.keys()).sort((x, y) => {
      const [xb, xw] = x.split(':').map(Number);
      const [yb, yw] = y.split(':').map(Number);
      return xb - yb || xw - yw;
    }).forEach((k) => {
      const g = groups.get(k);
      if (ok(g.A) && ok(g.B)) { out.pairs.push({ key: k, a: dayValue(g.A), b: dayValue(g.B) }); }
    });
    out.nPairs = out.pairs.length;
    out.nA = out.nPairs;
    out.nB = out.nPairs;
  }

  return out;
}

/** ガードレール（同じ枠は1回だけ数える）。返り値：{ violated: [...codes], items: {...} } */
export function guardrails(input, g) {
  const gr = input.guardrail;
  if (!isObj(gr) || !Array.isArray(gr.slots) || !isObj(gr.views) || !Array.isArray(gr.views.A) || !Array.isArray(gr.views.B)) {
    fail('GUARDRAIL');
  }

  const slots = new Map();
  gr.slots.forEach((s) => {
    if (!isObj(s) || typeof s.slot_key !== 'string' || s.slot_key === '' || (s.assigned !== 'A' && s.assigned !== 'B') ||
        ['gate_final_fail', 'attempted', 'post_failed'].some((k) => typeof s[k] !== 'boolean')) {
      fail('SLOT');
    }
    const cur = slots.get(s.slot_key);
    if (cur) {
      if (cur.assigned !== s.assigned) { fail('SLOT_ASSIGNED'); }
      cur.gate_final_fail = cur.gate_final_fail || s.gate_final_fail;
      cur.attempted = cur.attempted || s.attempted;
      cur.post_failed = cur.post_failed || s.post_failed;
    } else {
      slots.set(s.slot_key, { assigned: s.assigned, gate_final_fail: s.gate_final_fail, attempted: s.attempted, post_failed: s.post_failed });
    }
  });
  [gr.views.A, gr.views.B].forEach((xs) => {
    if (!xs.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) { fail('VIEWS'); }
  });

  const cnt = { A: { gate: 0, attempted: 0, failed: 0 }, B: { gate: 0, attempted: 0, failed: 0 } };
  slots.forEach((s) => {
    const c = cnt[s.assigned];
    if (s.gate_final_fail) { c.gate++; }
    if (s.attempted) { c.attempted++; if (s.post_failed) { c.failed++; } }
  });

  const violated = [];

  // 内容ゲート：B で作り直しのあとも不合格で見送った枠が gate_fail_min 以上
  const gateViol = cnt.B.gate >= g.gate_fail_min;
  if (gateViol) { violated.push('GUARDRAIL_CONTENT_GATE'); }

  // 投稿の失敗率：A・B とも分母が最低件数以上のときだけ。差の比較は 1e-12 の余裕をとる（0.3−0.2 などの小数の誤差で境界が外れないように）
  const failJudged = cnt.A.attempted >= g.fail_min_attempts && cnt.B.attempted >= g.fail_min_attempts;
  let failViol = false;
  if (failJudged) {
    const nA = cnt.A.attempted;
    const nB = cnt.B.attempted;
    const rateB = cnt.B.failed / nB;
    const rateA = cnt.A.failed / nA;
    failViol = rateB > g.fail_rate_max && (rateB - rateA) >= g.fail_rate_gap - 1e-12;
    if (failViol) { violated.push('GUARDRAIL_POST_FAILURE'); }
  }

  // 閲覧の中央値：A・B とも median_min_n 件以上、かつ 中央値_A > 0 のときだけ
  const medA = median(gr.views.A);
  const medB = median(gr.views.B);
  const medJudged = gr.views.A.length >= g.median_min_n && gr.views.B.length >= g.median_min_n && medA > 0;
  const medViol = medJudged && medB <= g.median_ratio_max * medA;
  if (medViol) { violated.push('GUARDRAIL_VIEWS_MEDIAN'); }

  return {
    violated,
    items: {
      content_gate: { a: cnt.A.gate, b: cnt.B.gate, judged: true, violated: gateViol },
      post_failure: { a_failed: cnt.A.failed, a_attempted: cnt.A.attempted, b_failed: cnt.B.failed, b_attempted: cnt.B.attempted,
        judged: failJudged, violated: failViol },
      views_median: { a: medA, b: medB, n_a: gr.views.A.length, n_b: gr.views.B.length, judged: medJudged, violated: medViol }
    }
  };
}
