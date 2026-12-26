// G5 sim：実行と集計（G4 の judge() をそのまま呼ぶ）
//   node sim/run.mjs --stage TUNE|FINAL|CHECK [--attempt k] [--scale 0.01] [--types T1,T2] [--models M0,M1] [--out file] [--changes "…"]
//   CHECK：生成モデルが仮の値（PLACEHOLDER）でも動かせる、時間の計測と動作確認用（合否は記録しない）。
// - 種の番号 s：TUNE は 1〜100,000（試行回＋1）、FINAL の k 回目は 1,000,001＋(k−1)×1,000,000＋試行回（設計 6.3）。
// - リスク区分（低・中・高）は同じ模擬データで3回判定する（設計 5.3）。
// - G4 の入力不正などの例外は errors に数える（生成器の不具合。1件でもあればその実行は INVALID_RUN）。
// - シミュレーションは判定と理由だけを集計するため、参考用のブートストラップ区間は計算しない。
//   省略しても 100 回・2,000 回のときと判定が一致することを sim/test.mjs で確かめる。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { judgeAllRisks, loadThresholds, validateThresholds } from '../stats/judge.mjs';
import { makeTrial } from './generate.mjs';
import { evaluate, expectedReps, MODELS, RISKS, OUTCOMES as OUTCOME_KEYS } from './criteria.mjs';
import { readRecords, checkFinalStart, checkRunHistory } from './history.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const OUTCOMES = OUTCOME_KEYS;
export const SIM_BOOTSTRAP_REPS = 100;
export const RECORDS_DIR = path.join(dir, 'records');

export function loadSim() {
  const candidatePath = path.join(dir, 'thresholds-candidate.json');
  const thresholds = fs.existsSync(candidatePath) ? validateThresholds(readJson('thresholds-candidate.json')) : loadThresholds();
  return { models: readJson('models.json'), scenarios: readJson('scenarios.json'), types: readJson('types.json'), thresholds };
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
  const t = opts.thresholds || simThresholds(sim.thresholds);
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
          let results;
          let judgmentError = null;
          try {
            trial = makeTrial({ s, typeId, type, modelId: m, models: sim.models, scenario: sc, effects: sim.scenarios.effects, risk: 'MID' });
          } catch (e) { genError = 'GENERATE:' + (e && e.message ? e.message : 'ERROR'); }
          if (trial) {
            try {
              results = judgeAllRisks(trial.input, t, { bootstrapInterval: false });
            } catch (e) {
              judgmentError = 'JUDGE:' + (e && e.message ? e.message : 'ERROR') + (e && e.why ? ':' + e.why : '');
            }
          }
          RISKS.forEach((r) => {
            const c = cells[typeId][m][sc.id][r];
            c.n++;
            if (genError) { c.errors++; c.error_codes[genError] = (c.error_codes[genError] || 0) + 1; return; }
            c.stress = trial.stress;
            c.min_units_capped = trial.minUnitsCapped;
            const res = results?.[r];
            if (!res || OUTCOMES.indexOf(res.outcome) === -1) {
              const code = judgmentError || 'JUDGE:G5_UNEXPECTED_OUTCOME';
              c.errors++;
              c.error_codes[code] = (c.error_codes[code] || 0) + 1;
              return;
            }
            c.outcomes[res.outcome]++;
            if (res.outcome.indexOf('UNDECIDABLE') === 0) {
              const key = res.outcome + ':' + res.record.reason_codes.join('+');
              c.reasons[key] = (c.reasons[key] || 0) + 1;
            }
          });
        }
        if (opts.onProgress) { opts.onProgress(typeId, m, sc.id, Date.now() - t0); }
      });
    });
  });
  return { cells, ms: Date.now() - t0 };
}

/** 同じ標準ランナーの中でモデル単位に実行し、セルは指定された順序でまとめる。 */
async function runModels(opts, onProgress) {
  if (opts.models.length === 1) { return runCells({ ...opts, onProgress }); }
  const started = Date.now();
  const workers = opts.models.map((model) => new Worker(new URL(import.meta.url), { workerData: { ...opts, models: [model] } }));
  let results;
  try {
    results = await Promise.all(workers.map((worker) => new Promise((resolve, reject) => {
      let cells;
      worker.on('message', (message) => {
        if (message.progress) { onProgress(...message.progress); }
        else { cells = message.cells; }
      });
      worker.once('error', reject);
      worker.once('exit', (code) => {
        if (code === 0 && cells) { resolve(cells); }
        else { reject(new Error('G5_SIM_WORKER_EXIT')); }
      });
    })));
  } finally {
    await Promise.allSettled(workers.map((worker) => worker.terminate()));
  }
  const cells = Object.fromEntries(opts.types.map((type) => [type, Object.fromEntries(
    opts.models.map((model, i) => [model, results[i][type][model]])
  )]));
  return { cells, ms: Date.now() - started };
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

export function configurationHashes(sim) {
  return { thresholds: sha(sim.thresholds), models: sha(sim.models), scenarios: sha(sim.scenarios), types: sha(sim.types) };
}

/** main にコミットした要求から FINAL を起動するとき、実行名と固定済みの条件を照合する。 */
export function validateFinalRequest(request, sim, runTitle) {
  if (!request || ![1, 2, 3].includes(request.attempt) || typeof request.changes !== 'string' ||
      runTitle !== 'simulation FINAL attempt ' + request.attempt) {
    throw new Error('G5_FINAL_REQUEST_INVALID');
  }
  if (stableJson(request.hashes) !== stableJson(configurationHashes(sim))) {
    throw new Error('G5_FINAL_REQUEST_CONFIG_CHANGED');
  }
  return request;
}

/** 記録（設計 6.1）。最終検証は合否を問わず、この形で sim/records/ に追記する。 */
export function buildRecord(opts, run, verdict) {
  const sim = opts.sim || loadSim();
  const thresholds = sim.thresholds;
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
    hashes: configurationHashes(sim),
    settings: { types: sim.types.types, thresholds_version: thresholds.version, risk: thresholds.risk, guardrail: thresholds.guardrail,
      missing_rate_max: thresholds.missing_rate_max, params_source: sim.models.params_source, params_meta: sim.models.params_meta || null,
      sim_bootstrap_reps: SIM_BOOTSTRAP_REPS, sim_bootstrap_interval: false },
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
  const requestPath = get('request');
  const stage = requestPath === undefined ? get('stage') : 'FINAL';
  // 実行 ID と正式な記録を対応づけるため、FINAL は Actions でだけ実行する。
  if (stage === 'FINAL' && (!process.env.GITHUB_RUN_ID || !process.env.GITHUB_RUN_ATTEMPT)) { throw new Error('G5_FINAL_NOT_IN_ACTIONS'); }
  const sim = loadSim();
  let request = null;
  if (requestPath !== undefined) {
    if (process.env.GITHUB_EVENT_NAME !== 'push' || process.env.GITHUB_REF !== 'refs/heads/main') { throw new Error('G5_FINAL_REQUEST_INVALID'); }
    let raw;
    try { raw = JSON.parse(fs.readFileSync(requestPath, 'utf8')); } catch { throw new Error('G5_FINAL_REQUEST_INVALID'); }
    request = validateFinalRequest(raw, sim, process.env.G5_FINAL_REQUEST_TITLE);
  }
  const attempt = request ? request.attempt : (get('attempt') === undefined ? null : Number(get('attempt')));
  const changes = request ? request.changes : get('changes');
  const scale = get('scale') === undefined ? 1 : Number(get('scale'));
  const types = get('types') ? get('types').split(',') : Object.keys(sim.types.types);
  const selectedModels = get('models');
  const defaultModels = stage === 'TUNE' ? ['M0'] : MODELS.slice();
  const models = selectedModels ? selectedModels.split(',') : defaultModels;

  validateRunArgs({ stage, attempt, scale, types, models, sim, changes });
  let history = null;
  if (stage === 'FINAL') {
    history = checkFinalStart(readRecords(RECORDS_DIR), attempt, Object.keys(sim.types.types));   // 記録の履歴（7.7.4）
    let runs = null;
    try { runs = JSON.parse(fs.readFileSync(process.env.G5_RUN_HISTORY_FILE || '', 'utf8')); } catch (e) { runs = null; }
    checkRunHistory(runs, attempt, process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT);   // 実行の履歴（未コミットの成功も止める）
  }

  const opts = { stage, attempt, scale, types, models, sim, changes, history };
  const run = await runModels(opts, (ty, m, sc, ms) => console.log('進行：' + ty + ' ' + m + ' 場面' + sc + ' ' + Math.round(ms / 1000) + '秒'));
  const verdict = stage === 'CHECK' ? null : evaluate(run.cells, { types, models, scenarios: sim.scenarios.scenarios, scale });
  const record = buildRecord(opts, run, verdict);
  const out = get('out');
  if (out) { writeRecord(out, record); }
  const lines = ['## G5 シミュレーション（' + stage + (attempt ? ' ' + attempt + '回目' : '') + '）', '',
    '**ワークフローの成功は、D2 の合格を意味しない。合否は下の表（中リスクが D2）。**', '',
    '所要時間：' + Math.round(run.ms / 1000) + '秒、scale=' + scale, ''];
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

if (!isMainThread && workerData?.stage) {
  const result = runCells({ ...workerData, onProgress: (...progress) => parentPort.postMessage({ progress }) });
  parentPort.postMessage({ cells: result.cells });
} else if (process.argv[1] && process.argv[1].endsWith(path.join('sim', 'run.mjs'))) {
  main().catch((e) => { console.log('G5：失敗（' + (e && /^G5_[A-Z0-9_]+$/.test(e.message) ? e.message : 'G5_FAILED') + '）'); process.exitCode = 1; });
}
