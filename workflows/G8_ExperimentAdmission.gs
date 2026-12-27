// DEV の E1（MID）登録・割り当てを受け入れるための検証。
// 呼び出し元は12のロック内で、現在の運用設定と安全状態を読み取って渡す。
function akane_g8CanRegisterE1_(registration, assignment, operation, safetyOk, now) {
  try {
    if (safetyOk !== true || !operation || operation.env !== 'DEV' || operation.status !== 'ACTIVE' ||
        akane_bundlesTimeMs_(operation.expires_at) === null || akane_bundlesTimeMs_(now) === null ||
        !registration || Object.keys(registration).sort().join(',') !== 'assignment_hash,card,card_hash,v' ||
        registration.v !== 1) { return false; }

    var card = registration.card;
    var keys = 'baseline_hash,change,end_date,env,hypothesis,id,margin_bps,metric,min_units,product_slot,qualification_hash,risk,role_cycle,seed,start_date,thresholds_version,type,unit,v,variation_hash';
    if (!card || Object.keys(card).sort().join(',') !== keys || card.v !== 1 ||
        card.env !== 'DEV' || card.type !== 'E1' || card.unit !== 'POST' || card.metric !== 'VIEWS' ||
        card.risk !== 'MID' || card.thresholds_version !== 2 ||
        card.qualification_hash !== '6f580f3750e2998b14e9dd871c5c793b374bd8d0670cd65301cc57c5b8fc9dda' ||
        card.min_units !== 655 || card.margin_bps !== 2000 || !Number.isSafeInteger(card.seed) ||
        card.seed < 0 || card.seed > 0xffffffff || typeof card.id !== 'string' || !/^EXP_[A-Za-z0-9_-]{1,60}$/.test(card.id) ||
        typeof card.hypothesis !== 'string' || !card.hypothesis.trim() || card.hypothesis.length > 280 ||
        /[\u0000-\u001f\u007f]|https?:\/\//i.test(card.hypothesis) ||
        !akane_g8E1RoleCycle_(card.role_cycle)) { return false; }

    var start = akane_g8ExperimentDay_(card.start_date);
    var end = akane_g8ExperimentDay_(card.end_date);
    var firstDayEnd = (start + 1) * 86400000 - 9 * 3600000;
    if (end - start + 1 !== 672 || card.start_date <= now.slice(0, 10) ||
        akane_bundlesTimeMs_(operation.expires_at) < firstDayEnd ||
        registration.card_hash !== akane_g8AdmissionHash_(card)) { return false; }

    var baseline = operation.params;
    var change = card.change;
    if (!change || Object.keys(change).sort().join(',') !== 'from,param,to' || change.param !== 'B_BULLET_PCT' ||
        !Number.isSafeInteger(change.from) || !Number.isSafeInteger(change.to) || change.from === change.to ||
        !baseline || change.from !== baseline.B_BULLET_PCT || card.product_slot !== baseline.PRODUCT_SLOT ||
        (card.product_slot !== 'S3' && card.product_slot !== 'S4') ||
        card.baseline_hash !== akane_g8AdmissionHash_(baseline)) { return false; }

    var variation = Object.assign({}, baseline, { B_BULLET_PCT: change.to });
    if (card.variation_hash !== akane_g8AdmissionHash_(variation) ||
        !akane_bundlesCheckOperationBody_({ schema: 1, params: variation }, baseline, false).ok) { return false; }

    var expected = akane_g8E1Assignment_(card, registration.card_hash, end - start + 1);
    return registration.assignment_hash === expected.assignment_hash &&
      akane_utilsCanonicalJson_(assignment) === akane_utilsCanonicalJson_(expected);
  } catch (e) {
    return false;
  }
}

function akane_g8AdmissionHash_(value) {
  return akane_utilsSha256_(akane_utilsCanonicalJson_(value));
}

function akane_g8E1RoleCycle_(cycle) {
  return Array.isArray(cycle) && cycle.length === 3 &&
    cycle.every(function(row) { return typeof row === 'string' && /^[123]{3}$/.test(row) && new Set(row).size === 3; }) &&
    [0, 1, 2].every(function(i) { return new Set(cycle.map(function(row) { return row[i]; })).size === 3; });
}

// G6 の POST の割り当てを、各日1枠ずつの3役割と14日単位の E1 について再現する。
function akane_g8E1Assignment_(card, cardHash, days) {
  var state = card.seed >>> 0;
  function firstIsA() {
    state = (state + 0x6D2B79F5) >>> 0;
    var t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    // G6 は各ペアの [A, B] を int(2) === 0 で交換する。
    return ((t ^ (t >>> 14)) >>> 0) >= 0x80000000;
  }

  var layouts = [];
  var arms = [];
  for (var d = 0; d < days; d++) {
    var layout = card.role_cycle[d % 3].split('');
    layout.splice(Number(card.product_slot[1]) - 1, 0, 'P');
    layouts.push(layout.join(''));
    arms.push(['-', '-', '-', '-']);
  }
  for (var block = 0; block < days; block += 14) {
    ['1', '2', '3'].forEach(function(role) {
      for (var day = block; day < block + 14; day += 2) {
        var a = firstIsA();
        arms[day][layouts[day].indexOf(role)] = a ? 'A' : 'B';
        arms[day + 1][layouts[day + 1].indexOf(role)] = a ? 'B' : 'A';
      }
    });
  }
  var body = { v: 1, experiment_id: card.id, card_hash: cardHash, seed: card.seed, roles: layouts.join(''),
    arms: arms.map(function(row) { return row.join(''); }).join(''), remainders: [] };
  return Object.assign({}, body, { assignment_hash: akane_g8AdmissionHash_(body) });
}

// 判定は既存の登録と割り当てに紐づける。G4 の計算は署名する側で行う。
function akane_g8CanRecordE1Decision_(rows, event, env, now) {
  try {
    if (env !== 'DEV' || event.event_type !== 'DECISION' || akane_bundlesTimeMs_(now) === null ||
        akane_bundlesTimeMs_(event.observed_at) === null || event.observed_at > now) { return false; }

    var replay = akane_g8ReplayExperiments_(rows, env, now);
    if (!replay) { return false; }

    var d = event.payload;
    var id = d.experiment_id;
    if (typeof id !== 'string' || !/^EXP_[A-Za-z0-9_-]{1,60}$/.test(id) || event.subject_key !== 'DECISION:' + id ||
        replay.subjects[event.subject_key] || d.v !== 1 ||
        Object.keys(d).sort().join(',') !== 'card_hash,experiment_id,judged_on,outcome,recheck_on,record_json,stage,thresholds_version,v' ||
        ['ADOPTED', 'REJECTED_WORSE', 'EXPIRED', 'UNDECIDABLE_QUALITY', 'UNDECIDABLE_SAMPLE'].indexOf(d.outcome) < 0 ||
        d.judged_on !== event.observed_at.slice(0, 10) || typeof d.record_json !== 'string') { return false; }

    var registered = replay.subjects['EXPERIMENT_REGISTERED:' + id];
    var assigned = replay.subjects['ASSIGNMENT_ISSUED:' + id];
    if (!registered || !assigned || registered.corrected || assigned.corrected ||
        registered.adopted.source !== 'GAS-' + env || assigned.adopted.source !== 'GAS-' + env ||
        registered.adopted.observed_at > assigned.adopted.observed_at ||
        assigned.adopted.observed_at > event.observed_at) { return false; }

    var registration = registered.value;
    var card = registration.card;
    var start = akane_g8ExperimentDay_(card.start_date);
    var end = akane_g8ExperimentDay_(card.end_date);
    var judged = akane_g8ExperimentDay_(d.judged_on);
    if (registration.v !== 1 || card.v !== 1 || card.id !== id || card.env !== env ||
        card.type !== 'E1' || card.risk !== 'MID' || card.unit !== 'POST' || card.metric !== 'VIEWS' ||
        card.thresholds_version !== 2 || card.thresholds_version !== d.thresholds_version ||
        end - start + 1 !== 672 || registration.card_hash !== d.card_hash ||
        registration.card_hash !== akane_g8AdmissionHash_(card) ||
        !akane_g8E1RoleCycle_(card.role_cycle) || !Number.isSafeInteger(card.seed) || card.seed < 0 ||
        card.seed > 0xffffffff || (card.product_slot !== 'S3' && card.product_slot !== 'S4') ||
        assigned.adopted.observed_at.slice(0, 10) >= card.start_date) { return false; }

    var expected = akane_g8E1Assignment_(card, d.card_hash, end - start + 1);
    if (registration.assignment_hash !== expected.assignment_hash ||
        akane_utilsCanonicalJson_(assigned.value) !== akane_utilsCanonicalJson_(expected)) { return false; }

    if (d.stage === 'FINAL') {
      if (judged < end + 5) { return false; }
    } else if (d.stage !== 'INTERIM' || judged < start + Math.floor((end - start + 1) / 2) || judged >= end ||
        event.observed_at.slice(11, 16) < '22:00' ||
        ['UNDECIDABLE_QUALITY', 'REJECTED_WORSE'].indexOf(d.outcome) < 0) { return false; }

    var record = JSON.parse(d.record_json);
    if (!record || record.thresholds_validated !== true || record.metric !== card.metric || record.unit !== card.unit ||
        record.effect_unit !== 'LOG1P_VIEWS_DIFF' || !record.period ||
        record.period.start !== card.start_date || record.period.end !== card.end_date ||
        !['experiment_id', 'stage', 'judged_on', 'outcome', 'thresholds_version', 'recheck_on'].every(function(key) {
          return record[key] === d[key];
        })) { return false; }
    if (d.outcome === 'ADOPTED' || d.outcome === 'EXPIRED') {
      var days = d.outcome === 'ADOPTED' ? 30 : 45;
      return d.recheck_on === record.valid_until && akane_g8ExperimentDay_(d.recheck_on) === judged + days;
    }
    return d.recheck_on === null && record.valid_until === null;
  } catch (e) {
    return false;
  }
}

// 別環境と未来の記録は判定に使わない。この環境の実験の隔離・訂正は拒否する。
function akane_g8ReplayExperiments_(rows, env, now) {
  var records = [];
  for (var i = 0; i < rows.length; i++) {
    if (Array.isArray(rows[i]) && rows[i].every(function(cell) { return cell === ''; })) { continue; }
    var parsed = akane_eventsRowToRecord_(rows[i]);
    if (!parsed) { return null; }
    if (parsed.env === env && parsed.observed_at <= now && parsed.recorded_at <= now) { records.push(parsed); }
  }
  var replay = akane_eventsReconstruct_(records);
  var experimentSubject = /^(EXPERIMENT_REGISTERED|ASSIGNMENT_ISSUED|DECISION):/;
  if (replay.quarantined.some(function(key) { return experimentSubject.test(key); }) ||
      replay.anomalies.some(function(a) { return experimentSubject.test(a.subject_key); })) { return null; }
  var keys = Object.keys(replay.subjects).filter(function(key) { return experimentSubject.test(key); });
  if (keys.some(function(key) {
    var e = replay.subjects[key];
    if (e.corrected || e.adopted.source !== 'GAS-' + env) { return true; }
    var separator = key.indexOf(':');
    var type = key.slice(0, separator);
    var id = key.slice(separator + 1);
    if (!/^EXP_[A-Za-z0-9_-]{1,60}$/.test(id)) { return true; }
    if (type === 'EXPERIMENT_REGISTERED') { return !e.value || !e.value.card || e.value.card.id !== id; }
    var reg = replay.subjects['EXPERIMENT_REGISTERED:' + id];
    return !reg || !e.value || e.value.experiment_id !== id || e.value.card_hash !== reg.value.card_hash ||
      (type === 'DECISION' && !replay.subjects['ASSIGNMENT_ISSUED:' + id]);
  })) { return null; }
  return replay;
}

function akane_g8CanOpenE1_(before, registration, now) {
  var replay = akane_g8ReplayExperiments_(before, 'DEV', now);
  if (!replay) { return false; }

  var card = registration.card;
  var prefix = 'EXPERIMENT_REGISTERED:';
  return Object.keys(replay.subjects).filter(function(key) { return key.indexOf(prefix) === 0; }).every(function(key) {
    var prior = replay.subjects[key].value;
    var id = key.slice(prefix.length);
    if (id === card.id) {
      return prior.card_hash === registration.card_hash && prior.assignment_hash === registration.assignment_hash &&
        !replay.subjects['DECISION:' + id];
    }
    var decided = replay.subjects['DECISION:' + id];
    if (!decided || !prior.card || !replay.subjects['ASSIGNMENT_ISSUED:' + id] ||
        decided.value.card_hash !== prior.card_hash) { return false; }
    if (decided.value.stage === 'FINAL' && card.start_date <= prior.card.end_date && prior.card.start_date <= card.end_date) {
      return false;
    }
    var sameChange = card.type === prior.card.type && card.metric === prior.card.metric &&
      akane_g8AdmissionHash_(card.change) === akane_g8AdmissionHash_(prior.card.change);
    return !sameChange || (typeof decided.value.recheck_on === 'string' && now.slice(0, 10) >= decided.value.recheck_on);
  });
}

function akane_g8ExperimentDay_(date) {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= '1970-01-01') {
    var ms = Date.parse(date + 'T00:00:00Z');
    if (Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date) { return ms / 86400000; }
  }
  throw new Error('AKANE_G8_DATE_INVALID');
}
