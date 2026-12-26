// G5 sim：実行と集計（G4 の judge() をそのまま呼ぶ）
//   node sim/run.mjs --stage TUNE|FINAL|CHECK [--attempt k] [--scale 0.01] [--types T1,T2] [--models M0,M1] [--out file] [--changes "…"]
//   CHECK：生成モデルが仮の値（PLACEHOLDER）でも動かせる、時間の計測と動作確認用（合否は記録しない）。
// - 種の番号 s：TUNE は 1〜100,000（試行回＋1）、FINAL の k 回目は 1,000,001＋(k−1)×1,000,000＋試行回（設計 6.3）。
// - リスク区分（低・中・高）は同じ模擬データで3回判定する（設計 5.3）。
// - G4 の入力不正などの例外は errors に数える（生成器の不具合。1件でもあればその実行は INVALID_RUN）。
// - シミュレーションでは thresholds の写しの bootstrap.reps を 100 にする（判定は中央値の向きだけを使い、区間は使わない。
//   100 と 2,000 で判定が一致することは sim/test.mjs で確かめる）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { judge, loadThresholds, validateThresholds } from '../stats/judge.mjs';
import { makeTrial } from './generate.mjs';
import { evaluate, expectedReps, MODELS, RISKS, OUTCOMES as OUTCOME_KEYS } from './criteria.mjs';
import { readRecords, checkFinalStart, checkRunHistory } from './history.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const OUTCOMES = OUTCOME_KEYS;
export const SIM_BOOTSTRAP_REPS = 100;
export const RECORDS_DIR = path.join(dir, 'records');

export function loadSim() {
  return { models: readJson('models.json'), scenarios: readJson('scenarios.json'), types: readJson('types.json') };
}

export function simThresholds(base) {
  const t = JSON.parse(JSON.stringify(base || loadThresholds()));
  t.bootstrap = { reps: SIM_BOOTSTRAP_REPS, min_valid_ratio: t.bootstrap.min_valid_ratio };
  return validateThresholds(t);
}

export function seedNumber(stage, attempt, rep) {
  if (stage === 'TUNE' || stage === 'CHECK') {
    if (rep >= 100000) { throw new Error('G5_TUNE_SEED_RANGE'); }
    return rep + 1;
  }
  if (stage === 'FINAL') {
    if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 3) { throw new Error('G5_ATTEMPT_INVALID'); }
    if (rep >= 1000000) { throw new Error('G5_FINAL_SEED_RANGE'); }
    return 1000001 + (attempt - 1) * 1000000 + rep;
  }
  throw new Error('G5_STAGE_INVALID');
}

function newCell() {
  const o = {};
  OUTCOMES.forEach((k) => { o[k] = 0; });
  return { n: 0, errors: 0, error_codes: {}, outcomes: o, reasons: {}, stress: false, min_units_capped: false };
}

/**
 * opts：{ stage, attempt, scale, types:[...], models:[...], sim, thresholds, onProgress }
 * 返り値：{ cells, started, finished, ms }
 */
export function runCells(opts) {
  const sim = opts.sim || loadSim();
  const t = opts.thresholds || simThresholds();
  const types = opts.types || Object.keys(sim.types.types);
  const models = opts.models || MODELS.slice();
  const scale = opts.scale === undefined ? 1 : opts.scale;
  const cells = {};
  const t0 = Date.now();

  types.forEach((typeId) => {
    const type = sim.types.types[typeId];
    if (!type) { throw new Error('G5_TYPE_UNKNOWN'); }
    cells[typeId] = {};
    models.forEach((m) => {
      cells[typeId][m] = {};
      sim.scenarios.scenarios.forEach((sc) => {
        cells[typeId][m][sc.id] = {};
        RISKS.forEach((r) => { cells[typeId][m][sc.id][r] = newCell(); });
        const reps = expectedReps(sc, scale);
        for (let rep = 0; rep < reps; rep++) {
          const s = seedNumber(opts.stage, opts.attempt, rep);
          let trial = null;
          let genError = null;
          try {
            trial = makeTrial({ s, typeId, type, modelId: m, models: sim.models, scenario: sc, effects: sim.scenarios.effects, risk: 'MID' });
          } catch (e) { genError = 'GENERATE:' + (e && e.message ? e.message : 'ERROR'); }
          RISKS.forEach((r) => {
            const c = cells[typeId][m][sc.id][r];
            c.n++;
            if (genError) { c.errors++; c.error_codes[genError] = (c.error_codes[genError] || 0) + 1; return; }
            c.stress = trial.stress;
            c.min_units_capped = trial.minUnitsCapped;
            const input = Object.assign({}, trial.input, { experiment: Object.assign({}, trial.input.experiment, { risk: r }) });
            try {
              const res = judge(input, t);
              if (res.outcome === 'CONTINUE' || OUTCOMES.indexOf(res.outcome) === -1) { throw new Error('G5_UNEXPECTED_OUTCOME'); }
              c.outcomes[res.outcome]++;
              if (res.outcome.indexOf('UNDECIDABLE') === 0) {
                const key = res.outcome + ':' + res.record.reason_codes.join('+');
                c.reasons[key] = (c.reasons[key] || 0) + 1;
              }
            } catch (e) {
              const code = 'JUDGE:' + (e && e.message ? e.message : 'ERROR') + (e && e.why ? ':' + e.why : '');
              c.errors++;
              c.error_codes[code] = (c.error_codes[code] || 0) + 1;
            }
          });
        }
        if (opts.onProgress) { opts.onProgress(typeId, m, sc.id, Date.now() - t0); }
      });
    });
  });
  return { cells, ms: Date.now() - t0 };
}

/** 設定のハッシュ：キーを並べ替えた JSON の SHA-256（小数を含むので G1 の正規化 JSON は使わない） */
export function stableJson(x) {
  if (Array.isArray(x)) { return '[' + x.map(stableJson).join(',') + ']'; }
  if (x !== null && typeof x === 'object') { return '{' + Object.keys(x).sort().map((k) => JSON.stringify(k) + ':' + stableJson(x[k])).join(',') + '}'; }
  return JSON.stringify(x);
}

export function sha(obj) {
  return crypto.createHash('sha256').update(stableJson(obj), 'utf8').digest('hex');
}

/** 記録（設計 6.1）。最終検証は合否を問わず、この形で sim/records/ に追記する。 */
export function buildRecord(opts, run, verdict) {
  const sim = opts.sim || loadSim();
  const thresholds = loadThresholds();
  const scale = opts.scale === undefined ? 1 : opts.scale;
  const lastRep = Math.max(...sim.scenarios.scenarios.map((scenario) => expectedReps(scenario, scale))) - 1;
  return {
    kind: 'G5_' + opts.stage,
    attempt: opts.stage === 'FINAL' ? opts.attempt : null,
    changes_since_previous: opts.changes || null,
    executed_at: new Date().toISOString(),
    duration_ms: run.ms,
    commit: process.env.GITHUB_SHA || 'local',
    run_id: process.env.GITHUB_RUN_ID || null,
    run_attempt: process.env.GITHUB_RUN_ATTEMPT || null,
    seed_range: [seedNumber(opts.stage, opts.attempt, 0), seedNumber(opts.stage, opts.attempt, lastRep)],
    scale,
    hashes: { thresholds: sha(thresholds), models: sha(sim.models), scenarios: sha(sim.scenarios), types: sha(sim.types) },
    settings: { types: sim.types.types, thresholds_version: thresholds.version, risk: thresholds.risk, guardrail: thresholds.guardrail,
      missing_rate_max: thresholds.missing_rate_max, params_source: sim.models.params_source, params_meta: sim.models.params_meta || null,
      sim_bootstrap_reps: SIM_BOOTSTRAP_REPS },
    history: opts.history || null,
    verdict,
    d2_mid: verdict ? Object.fromEntries(Object.keys(verdict).map((t) => [t, verdict[t].MID.status])) : null,
    cells: run.cells
  };
}

/** 実行の条件の確認（設計 2.3・6.2）。 */
export function validateRunArgs(o) {
  const sim = o.sim;
  if (['TUNE', 'FINAL', 'CHECK'].indexOf(o.stage) === -1) { throw new Error('G5_STAGE_INVALID'); }
  if (o.stage !== 'CHECK' && sim.models.params_source === 'PLACEHOLDER') { throw new Error('G5_PARAMS_PLACEHOLDER'); }
  if (!(o.scale > 0 && o.scale <= 1)) { throw new Error('G5_SCALE_INVALID'); }
  if (o.types.some((t) => !sim.types.types[t]) || o.models.some((m) => MODELS.indexOf(m) === -1) ||
      new Set(o.types).size !== o.types.length || new Set(o.models).size !== o.models.length || o.types.length === 0 || o.models.length === 0) {
    throw new Error('G5_SELECTION_INVALID');   // 未知・重複・空
  }
  if (o.stage !== 'CHECK') {
    // 生成モデルの出どころの記録（推奨3）：期間・方法・版
    const meta = sim.models.params_meta;
    if (!meta || ['source', 'period_from', 'period_to', 'method', 'model_version', 'aggregated_on'].some((k) => typeof meta[k] !== 'string' || meta[k] === '')) {
      throw new Error('G5_PARAMS_META_MISSING');
    }
  }
  if (o.stage === 'TUNE' && o.models.some((m) => m !== 'M0')) { throw new Error('G5_TUNE_USES_M0_ONLY'); }   // M1〜M3 は調整で使わない
  if (o.stage === 'FINAL') {
    if (!Number.isSafeInteger(o.attempt) || o.attempt < 1 || o.attempt > 3) { throw new Error('G5_ATTEMPT_INVALID'); }
    const all = Object.keys(sim.types.types).sort();
    if (o.scale !== 1 || o.models.slice().sort().join() !== MODELS.slice().sort().join() || o.types.slice().sort().join() !== all.join()) {
      throw new Error('G5_FINAL_MUST_BE_FULL');
    }
    // 2回目以降は、前回の不合格を受けて変えた点を必ず記録する（7.7.4）
    if (o.attempt >= 2 && !(typeof o.changes === 'string' && o.changes.trim() !== '')) { throw new Error('G5_CHANGES_REQUIRED'); }
  }
  return true;
}

/** 記録は追記だけ（同じファイル名には書かない）。 */
export function writeRecord(out, record) {
  if (fs.existsSync(out)) { throw new Error('G5_RECORD_EXISTS'); }
  fs.writeFileSync(out, JSON.stringify(record, null, 1) + '\n', { flag: 'wx' });
}

async function main() {
  const args = process.argv.slice(2);
  const get = (k) => { const i = args.indexOf('--' + k); return i === -1 ? undefined : args[i + 1]; };
  const stage = get('stage');
  const attempt = get('attempt') === undefined ? null : Number(get('attempt'));
  const scale = get('scale') === undefined ? 1 : Number(get('scale'));
  const sim = loadSim();
  const types = get('types') ? get('types').split(',') : Object.keys(sim.types.types);
  const selectedModels = get('models');
  const defaultModels = stage === 'TUNE' ? ['M0'] : MODELS.slice();
  const models = selectedModels ? selectedModels.split(',') : defaultModels;

  // 最終検証は Actions でだけ実行する（実行 ID で正式な記録を特定するため）。ほかの確認より先に止める。
  if (stage === 'FINAL' && (!process.env.GITHUB_RUN_ID || !process.env.GITHUB_RUN_ATTEMPT)) { throw new Error('G5_FINAL_NOT_IN_ACTIONS'); }
  validateRunArgs({ stage, attempt, scale, types, models, sim, changes: get('changes') });
  let history = null;
  if (stage === 'FINAL') {
    history = checkFinalStart(readRecords(RECORDS_DIR), attempt, Object.keys(sim.types.types));   // 記録の履歴（7.7.4）
    let runs = null;
    try { runs = JSON.parse(fs.readFileSync(process.env.G5_RUN_HISTORY_FILE || '', 'utf8')); } catch (e) { runs = null; }
    checkRunHistory(runs, attempt, process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT);   // 実行の履歴（未コミットの成功も止める）
  }

  const opts = { stage, attempt, scale, types, models, sim, changes: get('changes'), history };
  const run = runCells(Object.assign({}, opts, { onProgress: (ty, m, sc, ms) => console.log('進行：' + ty + ' ' + m + ' 場面' + sc + ' ' + Math.round(ms / 1000) + '秒') }));
  const verdict = stage === 'CHECK' ? null : evaluate(run.cells, { types, models, scenarios: sim.scenarios.scenarios, scale });
  const record = buildRecord(opts, run, verdict);
  const out = get('out');
  if (out) { writeRecord(out, record); }
  const lines = ['## G5 シミュレーション（' + stage + (attempt ? ' ' + attempt + '回目' : '') + '）', '',
    '**ワークフローの成功は、D2 の合格を意味しない。合否は下の表（中リスクが D2）。**', '',
    '所要時間：' + Math.round(run.ms / 1000) + '秒、scale=' + scale + '、bootstrap.reps=' + SIM_BOOTSTRAP_REPS, ''];
  if (verdict) {
    lines.push('| 型 | 低 | 中 | 高 |', '|---|---|---|---|');
    Object.keys(verdict).forEach((ty) => { lines.push('| ' + ty + ' | ' + RISKS.map((r) => verdict[ty][r].status).join(' | ') + ' |'); });
  }
  const text = lines.join('\n');
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n'); }
  // INVALID_RUN を含む結果は、ワークフローを失敗で終える（成功にしない＝同じ回をやり直せる。記録は成果物に残る）
  if (verdict && Object.keys(verdict).some((t) => RISKS.some((r) => verdict[t][r].status === 'INVALID_RUN'))) {
    console.log('G5：INVALID_RUN を含む（G5_INVALID_RUN）');
    process.exitCode = 1;
  }
}

if (process.argv[1] && process.argv[1].endsWith(path.join('sim', 'run.mjs'))) {
  main().catch((e) => { console.log('G5：失敗（' + (e && /^G5_[A-Z0-9_]+$/.test(e.message) ? e.message : 'G5_FAILED') + '）'); process.exitCode = 1; });
}
