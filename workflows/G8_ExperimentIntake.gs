// DEV の送信箱から、指定した1件を読み取って12に渡す。
// 物理シートの選択は呼び出し元で行う。運用設定の送信箱の処理に混ぜない。
function akane_g8IntakeExperimentWith_(sendId, deps) {
  function stop(code) { return { ok: false, code: code, written: 0 }; }

  if (!deps || deps.env !== 'DEV') { return stop('CONTEXT'); }
  if (!akane_bundlesValidSendId_(sendId)) { return stop('SEND_ID'); }
  if (!Number.isSafeInteger(deps.nowMs) || !Number.isSafeInteger(deps.deadlineMs) ||
      typeof deps.clockMs !== 'function' || typeof deps.readOutbox !== 'function') { return stop('CONTEXT'); }

  var rows;
  try {
    if (deps.clockMs() >= deps.deadlineMs) { return stop('DEADLINE'); }
    rows = deps.readOutbox();
  } catch (e) {
    return stop('OUTBOX_UNREADABLE');
  }
  if (!Array.isArray(rows) || rows.some(function(row) { return !Array.isArray(row); })) {
    return stop('OUTBOX_UNREADABLE');
  }

  var matches = rows.filter(function(row) { return row[0] === sendId; });
  if (!matches.length) { return stop('OUTBOX_MISSING'); }
  var first = matches[0];
  if (matches.some(function(row) { return row.length !== 3 || row[1] !== first[1]; })) {
    return stop('OUTBOX_CONFLICT');
  }
  if (deps.clockMs() >= deps.deadlineMs) { return stop('DEADLINE'); }

  return akane_g8AcceptExperimentRowWith_(first, Object.assign({}, deps, {
    authorize: function(before, after, inputs, now) {
      if (deps.clockMs() >= deps.deadlineMs) { return false; }
      if (inputs[0].event_type === 'EXPERIMENT_REGISTERED') {
        var status = deps.readActive();
        if (!status || status.ok !== true || status.env !== 'DEV' || status.blockNewExperiments !== false ||
            !status.operation || !status.operation.body) { return false; }
        var operation = { env: status.env, status: status.operation.status, expires_at: status.operation.expiresAt,
          params: status.operation.body.params };
        if (!akane_g8CanOpenE1_(before, inputs[0].payload, now) ||
            !akane_g8CanRegisterE1_(inputs[0].payload, inputs[1].payload, operation, deps.checkSafety() === true, now)) {
          return false;
        }
      } else if (!akane_g8CanRecordE1Decision_(before, inputs[0], deps.env, now)) { return false; }
      return typeof deps.checkJournal !== 'function' || deps.checkJournal(before, after, inputs, now) === true;
    }
  }));
}

// 02 に渡す状態を読み直す。DRY_RUN の呼び出し元は control の内容も確認する。
function akane_g8ResolveE1ForSlot_(rows, env, date, now, status, safetyOk) {
  if (env !== 'DEV' || safetyOk !== true || !status || status.ok !== true || status.env !== env ||
      status.blockNewExperiments !== false || !status.operation || status.operation.status !== 'ACTIVE' ||
      akane_bundlesTimeMs_(status.operation.expiresAt) === null || akane_bundlesTimeMs_(now) === null ||
      akane_bundlesTimeMs_(status.operation.expiresAt) <= akane_bundlesTimeMs_(now) ||
      !status.operation.body || !status.operation.body.params) { return null; }

  var replay = akane_g8ReplayExperiments_(rows, env, now);
  if (!replay) { throw new Error('AKANE_G8_JOURNAL_UNREADABLE'); }
  var prefix = 'EXPERIMENT_REGISTERED:';
  var open = Object.keys(replay.subjects).filter(function(key) {
    return key.indexOf(prefix) === 0 && !replay.subjects['DECISION:' + key.slice(prefix.length)];
  });
  if (open.length === 0) { return null; }
  if (open.length !== 1) { throw new Error('AKANE_G8_JOURNAL_CONFLICT'); }

  var key = open[0];
  var registration = replay.subjects[key].value;
  var card = registration.card;
  var id = key.slice(prefix.length);
  var a = replay.subjects['ASSIGNMENT_ISSUED:' + id];
  var params = status.operation.body.params;
  if (!card || card.id !== id || card.env !== env || card.type !== 'E1' || card.risk !== 'MID' ||
      registration.card_hash !== akane_g8AdmissionHash_(card)) { throw new Error('AKANE_G8_JOURNAL_UNREADABLE'); }
  if (date < card.start_date || date > card.end_date) { return null; }
  if (!a || !a.value || card.baseline_hash !== akane_g8AdmissionHash_(params) ||
      registration.assignment_hash !== a.value.assignment_hash) { throw new Error('AKANE_G8_SLOT_UNAVAILABLE'); }
  return { registration: registration, assignment: a.value, operationParams: params };
}

// GAS 実機で純粋関数を確認する。送信箱・イベントはメモリ上の試験データ。
function app_ownerTestG8ExperimentIntake() {
  if (!akane_systemIsOwner_(akane_systemWho_(akane_systemTriggered_(arguments)))) {
    throw new Error('AKANE_G8_TEST_OWNER_REQUIRED');
  }

  var env = 'DEV';
  var first = '2027-02-01T10:00:00+09:00';
  var key = akane_utilsSha256_(Utilities.getUuid());
  var params = akane_bundlesBaseline_();
  var variation = Object.assign({}, params, { B_BULLET_PCT: 35 });
  var begin = '2027-02-02';
  var end = new Date((akane_g8ExperimentDay_(begin) + 671) * 86400000).toISOString().slice(0, 10);
  var id = 'EXP_G8_TEST_INTAKE';
  var card = { v: 1, id: id, env: env, hypothesis: '閲覧の差を確認', type: 'E1', unit: 'POST', metric: 'VIEWS',
    risk: 'MID', min_units: 655, margin_bps: 2000, start_date: begin, end_date: end,
    change: { param: 'B_BULLET_PCT', from: 25, to: 35 }, product_slot: params.PRODUCT_SLOT,
    role_cycle: ['123', '231', '312'], seed: 42, thresholds_version: 2,
    qualification_hash: '6f580f3750e2998b14e9dd871c5c793b374bd8d0670cd65301cc57c5b8fc9dda',
    baseline_hash: akane_g8AdmissionHash_(params), variation_hash: akane_g8AdmissionHash_(variation) };
  var cardHash = akane_g8AdmissionHash_(card);
  var assignment = akane_g8E1Assignment_(card, cardHash, 672);
  var registration = { v: 1, card: card, card_hash: cardHash, assignment_hash: assignment.assignment_hash };
  var status = { ok: true, env: env, blockNewExperiments: false,
    operation: { status: 'ACTIVE', expiresAt: '2027-02-10T10:00:00+09:00', body: { params: params } } };
  var rows = [];
  var locked = false;
  var count = 0;
  function expect(value, step) {
    if (!value) { throw new Error('AKANE_G8_INTAKE_TEST_' + step); }
    count++;
  }

  function event(type, value, at) {
    var subject = type + ':' + id;
    return { event_id: akane_bundlesEvtId_(akane_g8AdmissionHash_({ env: env, subject_key: subject,
      observedAt: at, payload: value })), event_type: type, subject_key: subject, observed_at: at, payload: value };
  }

  function packet(events, at) {
    var body = { v: 1, env: env, issued_at: at, events: events };
    body.signature = akane_bundlesHmacHex_(key, 'AKANE_EXPERIMENT_TRANSFER_V1\n' + akane_utilsCanonicalJson_(body));
    var text = akane_utilsCanonicalJson_(body);
    return [akane_bundlesSendIdOf_(text), text, at];
  }

  function intake(row, at, safe) {
    var ms = Date.parse(at);
    return akane_g8IntakeExperimentWith_(row[0], {
      env: env, key: key, nowMs: ms, deadlineMs: ms + 120000,
      clockMs: function() { return ms; }, readOutbox: function() { return [row]; },
      withLock: function(fn) {
        if (locked) { throw new Error('AKANE_G8_INTAKE_TEST_LOCK'); }
        locked = true;
        try { return { acquired: true, value: fn() }; } finally { locked = false; }
      },
      readEvents: function() {
        if (!locked) { throw new Error('AKANE_G8_INTAKE_TEST_READ'); }
        return rows.slice();
      },
      appendRows: function(batch) {
        if (!locked) { throw new Error('AKANE_G8_INTAKE_TEST_WRITE'); }
        rows = rows.concat(batch);
      },
      readActive: function() { return status; }, checkSafety: function() { return safe; }
    });
  }

  var registered = packet([event('EXPERIMENT_REGISTERED', registration, first),
    event('ASSIGNMENT_ISSUED', assignment, first)], first);
  expect(intake(registered, first, false).ok === false && rows.length === 0, 'SAFETY');
  expect(intake(registered, first, true).written === 2 && rows.length === 2, 'REGISTER');
  expect(intake(registered, first, true).duplicates === 2 && rows.length === 2, 'REPLAY');
  var context = akane_g8ResolveE1ForSlot_(rows, env, begin, begin + 'T07:00:00+09:00', status, true);
  expect(context && context.assignment.assignment_hash === assignment.assignment_hash, 'SLOT');

  var judged = new Date((akane_g8ExperimentDay_(end) + 5) * 86400000).toISOString().slice(0, 10);
  var finalAt = judged + 'T22:30:00+09:00';
  var decision = { v: 1, experiment_id: id, outcome: 'UNDECIDABLE_SAMPLE', stage: 'FINAL', judged_on: judged,
    thresholds_version: 2, recheck_on: null, card_hash: cardHash };
  var record = Object.assign({}, decision, { thresholds_validated: true, metric: 'VIEWS', unit: 'POST',
    effect_unit: 'LOG1P_VIEWS_DIFF', period: { start: begin, end: end }, valid_until: null });
  decision.record_json = JSON.stringify(record);
  var invalid = Object.assign({}, decision, { record_json: JSON.stringify(Object.assign({}, record, { metric: 'FOLLOWS' })) });
  expect(intake(packet([event('DECISION', invalid, finalAt)], finalAt), finalAt, true).ok === false && rows.length === 2, 'DECISION_INVALID');
  expect(intake(packet([event('DECISION', decision, finalAt)], finalAt), finalAt, true).written === 1 &&
    rows.length === 3, 'DECISION');
  console.log('G8_EXPERIMENT_INTAKE_PASS=' + count);
  return count;
}
