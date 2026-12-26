// G5 の完了時に、最終検証の記録から運用基準と適用できる実験の組を確定する。
import { validateThresholds } from '../stats/judge.mjs';
import { evaluate, MODELS, RISKS } from './criteria.mjs';
import { validateFinalRecord } from './history.mjs';
import { configurationHashes, sha, stableJson } from './run.mjs';

export function qualifyFinal(records, sim) {
  const types = Object.keys(sim.types.types);
  const finals = records.filter((item) => item.file.startsWith('final-') || item.rec?.kind === 'G5_FINAL')
    .filter((item) => validateFinalRecord(item, types)).sort((a, b) => a.rec.attempt - b.rec.attempt);
  if (finals.length === 0 || finals.some((item, i) => item.rec.attempt !== i + 1)) {
    throw new Error('G5_QUALIFICATION_HISTORY');
  }

  const { file, rec } = finals.at(-1);
  const hashes = configurationHashes(sim);
  if (sim.thresholds.validated || sim.models.params_source === 'PLACEHOLDER' || stableJson(rec.hashes) !== stableJson(hashes)) {
    throw new Error('G5_QUALIFICATION_CONFIG');
  }

  const verdict = evaluate(rec.cells, { types, models: MODELS, scenarios: sim.scenarios.scenarios, scale: 1 });
  if (stableJson(verdict) !== stableJson(rec.verdict)) { throw new Error('G5_QUALIFICATION_VERDICT'); }

  const passing = types.filter((type) => verdict[type].MID.status === 'PASS');
  if (rec.attempt < 3 && passing.length < types.length) { throw new Error('G5_D2_RETRY_REQUIRED'); }
  if (passing.length === 0) { throw new Error('G5_D2_NO_USABLE_TYPE'); }

  const thresholds = validateThresholds({
    ...sim.thresholds,
    note: 'G5 の D2 最終検証で合格した設定に適用する。実験の型・リスク区分・期間・最低件数は sim/qualification.json を参照。',
    validated: true,
    validation_attempt: rec.attempt
  });
  const qualification = {
    version: 1,
    attempt: rec.attempt,
    run_id: rec.run_id,
    final_commit: rec.commit,
    record: file,
    record_hash: sha(rec),
    hashes,
    operational_thresholds_hash: sha(thresholds),
    d2_mid: rec.d2_mid,
    history: finals.map(({ file, rec }) => ({ file, attempt: rec.attempt, run_id: rec.run_id, record_hash: sha(rec), d2_mid: rec.d2_mid })),
    types: Object.fromEntries(passing.map((type) => [type, {
      ...sim.types.types[type],
      risks: RISKS.filter((risk) => verdict[type][risk].status === 'PASS')
    }]))
  };
  return { thresholds, qualification };
}
