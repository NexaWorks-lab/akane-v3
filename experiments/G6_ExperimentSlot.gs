// 13 の有効な実験と運用設定から、02 の1枠分を読む。通信と書き込みは行わない。
function akane_g6Slot_(registration, assignment, env, date, slot, operationParams) {
  if ((env !== 'PROD' && env !== 'DEV') || typeof slot !== 'string' || !/^S[1-4]$/.test(slot)) {
    throw new Error('AKANE_EXPERIMENT_SLOT_INVALID');
  }
  var at = akane_g6Date_(date);
  var card = registration && registration.card;
  if (!card || registration.v !== 1 || card.v !== 1 || card.env !== env ||
      akane_g6Hash_(card) !== registration.card_hash || !assignment || assignment.v !== 1 ||
      assignment.experiment_id !== card.id || assignment.card_hash !== registration.card_hash || assignment.seed !== card.seed) {
    throw new Error('AKANE_EXPERIMENT_ASSIGNMENT_UNAVAILABLE');
  }

  var start = akane_g6Date_(card.start_date);
  var end = akane_g6Date_(card.end_date);
  var days = end - start + 1;
  var length = days * 4;
  var body = Object.assign({}, assignment);
  delete body.assignment_hash;
  if (length < 4 || (card.unit !== 'DAY' && card.unit !== 'POST') ||
      typeof assignment.arms !== 'string' || typeof assignment.roles !== 'string' ||
      assignment.arms.length !== (card.unit === 'DAY' ? days : length) || assignment.roles.length !== length ||
      registration.assignment_hash !== assignment.assignment_hash ||
      akane_g6Hash_(body) !== assignment.assignment_hash) {
    throw new Error('AKANE_EXPERIMENT_ASSIGNMENT_CHANGED');
  }

  if (at < start || at > end) { return null; }
  var i = (at - start) * 4 + Number(slot[1]) - 1;
  var arm = assignment.arms[card.unit === 'DAY' ? at - start : i];
  if (arm === '-') { return null; }
  var role = { '1': 'R1', '2': 'R2', '3': 'R3', P: 'P' }[assignment.roles[i]];
  if (!role || (arm !== 'A' && arm !== 'B')) { throw new Error('AKANE_EXPERIMENT_SCHEDULE_INVALID'); }

  if (akane_g6Hash_(operationParams) !== card.baseline_hash) { throw new Error('AKANE_EXPERIMENT_CONTROL_CHANGED'); }
  var params = Object.assign({}, operationParams);
  if (arm === 'B') { params[card.change.param] = card.change.to; }
  var paramsHash = akane_g6Hash_(params);
  if (paramsHash !== (arm === 'B' ? card.variation_hash : card.baseline_hash)) {
    throw new Error('AKANE_EXPERIMENT_CONTROL_CHANGED');
  }
  return { params: params, evidence: {
    experiment_id: card.id, card_hash: registration.card_hash, assignment_hash: assignment.assignment_hash,
    slot_key: date + ':' + slot, role: role, assigned: arm, applied: arm, params_hash: paramsHash
  } };
}

function akane_g6Date_(date) {
  if (typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date)) {
    var ms = Date.parse(date + 'T00:00:00Z');
    if (date >= '1970-01-01' && isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date) { return ms / 86400000; }
  }
  throw new Error('AKANE_EXPERIMENT_SLOT_INVALID');
}

function akane_g6Hash_(value) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, akane_utilsCanonicalJson_(value), Utilities.Charset.UTF_8);
  return bytes.map(function(byte) { return ('0' + (byte & 255).toString(16)).slice(-2); }).join('');
}
