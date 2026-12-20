// G5 sim：最終検証の履歴の管理（仕様 7.7.4。レビュー必須3、再レビュー必須1・2）
//
// 記録の規則（結果を見る前に固定する）
// - 最終検証の記録は sim/records/final-<回>-<実行時刻>.json に、合否を問わず1回の実行ごとに1ファイルで追記する
//   （消さない・書き換えない）。INVALID_RUN の記録もコミットする。
// - 「有効な回」＝記録の形がすべて正しく、全部の型（T1〜T4）×全部の区分（低・中・高）の状態が PASS か FAIL の回。
//   INVALID_RUN を含む記録は残すが回数に数えない。形の不正（型・区分の欠け、未知の状態、ハッシュ・条件の不正）は、
//   履歴が壊れているとみなして次の回へ進めない（G5_HISTORY_INVALID）。
// - 正式な記録＝その回で、Actions の FINAL の実行の結論が最初に「成功」になった実行の記録（1つしか存在できない。下の
//   checkRunHistory が、同じ回の成功した実行がすでにあれば新しい実行を止める）。実行 ID（run_id）で特定する。
//   結果に INVALID_RUN を含む実行は、ワークフローを「失敗」で終える（成功にしない）ので、同じ回をやり直せる。
// - 中断・タイムアウト・取り消しも「失敗」で、記録が残らない＝回数に数えない。事実は Actions の実行履歴に残る。
// - k 回目を始めてよいのは：有効な回が 1〜k−1 にちょうど1つずつあり（重複・飛びなし）、k ≤ 3、前の回にまだ FAIL がある。

import fs from 'node:fs';
import path from 'node:path';
import { RISKS } from './criteria.mjs';

const NAME_RE = /^(final|tune|check)-[0-9A-Za-z_-]{1,80}\.json$/;
const HEX64 = /^[0-9a-f]{64}$/;
const STATUSES = ['PASS', 'FAIL', 'INVALID_RUN'];

export function readRecords(dir) {
  if (!fs.existsSync(dir)) { return []; }
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => {
    if (!NAME_RE.test(f)) { throw new Error('G5_HISTORY_NAME'); }
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { throw new Error('G5_HISTORY_INVALID'); }
    return { file: f, rec };
  });
}

const same = (a, b) => a.length === b.length && a.slice().sort().join() === b.slice().sort().join();

/** 最終検証の記録の形を完全に確かめる。不正なら例外。返り値：有効な回か（INVALID_RUN を含まないか）。 */
export function validateFinalRecord(item, expectedTypes) {
  const r = item && item.rec;
  const bad = () => { throw new Error('G5_HISTORY_INVALID'); };
  if (!r || r.kind !== 'G5_FINAL' || !Number.isSafeInteger(r.attempt) || r.attempt < 1 || r.attempt > 3) { bad(); }
  if (typeof item.file !== 'string' || !item.file.startsWith('final-' + r.attempt + '-')) { bad(); }
  if (typeof r.executed_at !== 'string' || Number.isNaN(Date.parse(r.executed_at))) { bad(); }
  if (typeof r.run_id !== 'string' || !/^[0-9]{1,20}$/.test(r.run_id) || r.run_attempt !== '1') { bad(); }   // Actions の最初の実行だけ
  if (r.scale !== 1) { bad(); }
  if (!r.hashes || !['thresholds', 'models', 'scenarios', 'types'].every((k) => typeof r.hashes[k] === 'string' && HEX64.test(r.hashes[k]))) { bad(); }
  if (!r.settings || r.settings.sim_bootstrap_reps !== 100 || r.settings.params_source === 'PLACEHOLDER' || !r.settings.params_meta) { bad(); }
  if (r.attempt >= 2 && !(typeof r.changes_since_previous === 'string' && r.changes_since_previous.trim() !== '')) { bad(); }
  if (!r.verdict || typeof r.verdict !== 'object' || Array.isArray(r.verdict) || !same(Object.keys(r.verdict), expectedTypes)) { bad(); }
  let invalid = false;
  expectedTypes.forEach((t) => {
    const v = r.verdict[t];
    if (!v || typeof v !== 'object' || !same(Object.keys(v), RISKS.slice())) { bad(); }
    RISKS.forEach((k) => {
      if (!v[k] || STATUSES.indexOf(v[k].status) === -1) { bad(); }
      if (v[k].status === 'INVALID_RUN') { invalid = true; }
    });
  });
  if (!r.d2_mid || !same(Object.keys(r.d2_mid), expectedTypes) || expectedTypes.some((t) => r.d2_mid[t] !== r.verdict[t].MID.status)) { bad(); }
  return !invalid;
}

/**
 * k 回目の最終検証を始めてよいか（記録の履歴から）。返り値：{ previousValid: [回...] }。だめなら例外（コード）。
 */
export function checkFinalStart(items, attempt, expectedTypes) {
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 3) { throw new Error('G5_ATTEMPT_INVALID'); }
  if (!Array.isArray(expectedTypes) || expectedTypes.length === 0) { throw new Error('G5_TYPES_REQUIRED'); }
  const finals = items.filter((x) => (x.rec && x.rec.kind === 'G5_FINAL') || String(x.file).startsWith('final-'));   // final- の名前なら種類も確かめる
  const valid = finals.filter((x) => validateFinalRecord(x, expectedTypes));
  const nums = valid.map((x) => x.rec.attempt).sort((a, b) => a - b);

  if (new Set(nums).size !== nums.length) { throw new Error('G5_HISTORY_DUPLICATE'); }
  if (!nums.every((n, i) => n === i + 1)) { throw new Error('G5_HISTORY_GAP'); }
  if (nums.indexOf(attempt) !== -1) { throw new Error('G5_ATTEMPT_ALREADY_DONE'); }
  if (attempt !== nums.length + 1) { throw new Error('G5_ATTEMPT_OUT_OF_ORDER'); }

  if (nums.length > 0) {
    const prev = valid.find((x) => x.rec.attempt === nums.length).rec;
    const anyFail = expectedTypes.some((t) => RISKS.some((r) => prev.verdict[t][r].status === 'FAIL'));
    if (!anyFail) { throw new Error('G5_ALREADY_PASSED'); }
  }
  return { previousValid: nums };
}

/**
 * Actions の実行履歴による重複の防止（再レビュー必須2）。記録をコミットする前でも、同じ回の FINAL は1回しか成功できない。
 * runs：gh run list の結果 [{ databaseId, displayTitle, status, conclusion }]（run-name は「simulation FINAL attempt <回>」）
 * 返り値：true。だめなら例外。
 */
export function checkRunHistory(runs, attempt, currentRunId, runAttempt) {
  if (String(runAttempt) !== '1') { throw new Error('G5_FINAL_RERUN_NOT_ALLOWED'); }   // 「Re-run」は使わない（新しく実行する）
  if (!Array.isArray(runs)) { throw new Error('G5_RUN_HISTORY_UNREADABLE'); }
  const title = 'simulation FINAL attempt ' + attempt;
  const others = runs.filter((r) => r && String(r.databaseId) !== String(currentRunId) && r.displayTitle === title);
  if (others.some((r) => r.status !== 'completed')) { throw new Error('G5_FINAL_ALREADY_RUNNING'); }
  if (others.some((r) => r.conclusion === 'success')) { throw new Error('G5_FINAL_ATTEMPT_ALREADY_SUCCEEDED'); }
  return true;
}
