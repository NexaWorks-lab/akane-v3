import { canonicalJson } from '../security/canonical.mjs';
import { hmacHex } from '../security/bundle.mjs';

// 実機の PROD を有効にする前に、実験の記録だけを DEV で往復させる。
export function signExperimentTransfer(events, issuedAt, key) {
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key) || !Array.isArray(events)) {
    throw new Error('AKANE_EXPERIMENT_TRANSFER_INPUT');
  }
  const message = { v: 1, env: 'DEV', issued_at: issuedAt, events };
  const signature = hmacHex(key, 'AKANE_EXPERIMENT_TRANSFER_V1\n' + canonicalJson(message));
  const text = canonicalJson({ ...message, signature });
  if (Buffer.byteLength(text, 'utf8') > 46000) { throw new Error('AKANE_EXPERIMENT_TRANSFER_SIZE'); }
  return text;
}
