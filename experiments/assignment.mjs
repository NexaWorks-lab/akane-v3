// 7.2。日付・枠・役割・条件を確定し、GAS のセルに収まる形式にする。
import { SLOTS } from '../data/quality.mjs';
import { validDateKey } from '../data/events.mjs';
import { addDays, dayIndex } from '../stats/dataset.mjs';
import { makeRng } from '../stats/rng.mjs';
import { fail, hash, periodOf, validateCardShape } from './card.mjs';

const ROLE_CODES = Object.freeze({ '1': 'R1', '2': 'R2', '3': 'R3', P: 'P' });
const SLOTS_PER_DAY = SLOTS.length;

function assignedDay(arms, d, arm) {
  arms[d] = Array(SLOTS_PER_DAY).fill(arm);
}

function layoutsFor(card, arms) {
  return arms.map((row, d) => {
    const product = card.type === 'E5' && row[0] === 'B' ? card.change.to : card.product_slot;
    const layout = card.role_cycle[d % 3].split('');
    layout.splice(SLOTS.findIndex((slot) => slot.id === product), 0, 'P');
    return layout;
  });
}

export function makeAssignment(registration) {
  const { card, card_hash } = registration;
  validateCardShape(card);
  if (registration.v !== 1 || hash(card) !== card_hash) { fail('CARD_HASH'); }
  const { seed } = card;
  const rng = makeRng(seed);
  const days = periodOf(card);
  const arms = Array.from({ length: days }, () => Array(SLOTS_PER_DAY).fill('-'));
  const remainders = [];

  if (card.unit === 'DAY') {
    for (let d = 0; d < days; d += 14) {
      for (let w = 0; w < 7; w++) {
        const first = rng.int(2) === 0;
        assignedDay(arms, d + w, first ? 'A' : 'B');
        assignedDay(arms, d + 7 + w, first ? 'B' : 'A');
      }
    }
  }

  const layouts = layoutsFor(card, arms);
  if (card.unit === 'POST') {
    const roles = card.type === 'E6' ? ['P'] : ['1', '2', '3'];
    for (let start = 0; start < days; start += 14) {
      const stop = Math.min(start + 14, days);
      for (const role of roles) {
        // 当日の同じ役割の枠まで数えてから、偶数になった地点で区切る。
        let pending = [];
        for (let d = start; d < stop; d++) {
          const indexes = layouts[d].flatMap((r, i) => r === role ? [i] : []);
          pending.push(...indexes.map((slot) => [d, slot]));
          if (pending.length === 0 || pending.length % 2 !== 0) { continue; }
          const labels = pending.map((_, i) => i % 2 === 0 ? 'A' : 'B');
          for (let i = labels.length - 1; i > 0; i--) {
            const j = rng.int(i + 1);
            [labels[i], labels[j]] = [labels[j], labels[i]];
          }
          pending.forEach(([date, slot], i) => { arms[date][slot] = labels[i]; });
          pending = [];
        }
        if (pending.length === 1) {
          const [d, slot] = pending[0];
          arms[d][slot] = rng.int(2) === 0 ? 'A' : 'B';
          remainders.push(addDays(card.start_date, d) + ':' + SLOTS[slot].id);
        } else if (pending.length !== 0) { fail('SCHEDULE_INVALID'); }
      }
    }
    for (const arm of ['A', 'B']) {
      const n = arms.reduce((sum, row) => sum + row.filter((a) => a === arm).length, 0);
      if (n < card.min_units) { fail('SCHEDULE_TOO_SMALL'); }
    }
  }

  const body = {
    v: 1, experiment_id: card.id, card_hash, seed,
    roles: layouts.map((row) => row.join('')).join(''),
    arms: arms.map((row) => card.unit === 'DAY' ? row[0] : row.join('')).join(''),
    remainders: remainders.sort()
  };
  return { ...body, assignment_hash: hash(body) };
}

export function verifyAssignment(registration, assignment) {
  if (!assignment || registration.assignment_hash !== assignment.assignment_hash || hash(makeAssignment(registration)) !== hash(assignment)) {
    fail('ASSIGNMENT_CHANGED');
  }
  return assignment;
}

/** 登録と割り当てを検証した後に、1枠ずつ読む。 */
export function assignedSlot(card, assignment, date, slot) {
  const index = SLOTS.findIndex((s) => s.id === slot);
  if (index < 0 || !validDateKey(date)) { fail('SLOT_INVALID'); }
  if (date < card.start_date || date > card.end_date) { return null; }
  const offset = dayIndex(date) - dayIndex(card.start_date);
  const i = offset * SLOTS_PER_DAY + index;
  const assigned = assignment.arms[card.unit === 'DAY' ? offset : i];
  if (assigned === '-') { return null; }
  const role = ROLE_CODES[assignment.roles[i]];
  if (!role || (assigned !== 'A' && assigned !== 'B')) { fail('SCHEDULE_INVALID'); }
  return { date, slot, slot_key: date + ':' + slot, role, assigned, block: Math.floor(offset / 14), weekday: offset % 7 };
}

/** 02 が保存する実際の適用情報。呼び出し元で対象実験の有効性を確認してから使う。 */
export function slotTreatment(registration, assignment, date, slot, operationParams) {
  const { card, card_hash } = registration;
  const planned = assignedSlot(card, assignment, date, slot);
  if (!planned) { return null; }
  if (hash(operationParams) !== card.baseline_hash) { fail('CONTROL_CHANGED'); }
  const { param, to } = card.change;
  const params = { ...operationParams };
  if (planned.assigned === 'B') { params[param] = to; }
  const params_hash = hash(params);
  if (params_hash !== (planned.assigned === 'B' ? card.variation_hash : card.baseline_hash)) { fail('CONTROL_CHANGED'); }
  return { params, evidence: {
    experiment_id: card.id, card_hash, assignment_hash: assignment.assignment_hash,
    slot_key: planned.slot_key, role: planned.role, assigned: planned.assigned, applied: planned.assigned,
    params_hash
  } };
}
