import { parseJson } from '../security/canonical.mjs';

const MAX_RESPONSE_BYTES = 8192;

function invalid() { throw new Error('AKANE_STRATEGY_PROPOSAL_FORMAT'); }

// JSON.parse は同名キーを上書きするため、構文が正しいことを確かめた後で名前も検査する。
function checkUniqueKeys(source) {
  const tokens = source.match(/"(?:[^"\\]|\\[\s\S])*"|[{}:]/g) ?? [];
  const objects = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '{') {
      objects.push(new Set());
    } else if (token === '}') {
      objects.pop();
    } else if (token.startsWith('"') && tokens[i + 1] === ':') {
      const key = JSON.parse(token);
      const seen = objects.at(-1);
      if (seen.has(key)) { invalid(); }
      seen.add(key);
    }
  }
}

export function parseProposals(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) { invalid(); }
  let parsed;
  try { parsed = parseJson(text); } catch { invalid(); }
  checkUniqueKeys(text);
  if (!parsed || typeof parsed !== 'object' || Object.keys(parsed).join(',') !== 'proposals' ||
      !Array.isArray(parsed.proposals) || parsed.proposals.length > 3) { invalid(); }
  for (const p of parsed.proposals) {
    if (!p || typeof p !== 'object' || Object.keys(p).sort().join(',') !== 'hypothesis,param,type,value' ||
        typeof p.type !== 'string' || !/^E[1-9][0-9]?$/.test(p.type) || typeof p.param !== 'string' ||
        !/^[A-Z][A-Z0-9_]{0,63}$/.test(p.param) ||
        !(Number.isSafeInteger(p.value) || (typeof p.value === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(p.value))) ||
        typeof p.hypothesis !== 'string' || !p.hypothesis.trim() || p.hypothesis.length > 160 ||
        /[\u0000-\u001f\u007f-\u009f]|https?:|www\.|@/i.test(p.hypothesis)) { invalid(); }
  }
  return parsed.proposals;
}

export function geminiPrompt(summary, allowed) {
  const first = allowed[0];
  return [
    'あかね ver.3 の通常投稿と商品投稿に関する実験を、下の集計と許可された値だけから提案してください。',
    '一つの実験につき一項目だけ変えます。主指標は72時間閲覧です。クリックは参考情報で、収益は未計測です。',
    '外部Web・個人情報・投稿本文は使いません。商品投稿の本数と憲法は保ちます。',
    '返すのは次の形のJSONだけです。提案は最大3件で、妥当な案がなければ空配列を返してください。',
    JSON.stringify({ proposals: [{ type: first.type, param: first.param, value: first.values[0], hypothesis: '閲覧への効果を確かめる' }] }),
    JSON.stringify({ summary, allowed })
  ].join('\n');
}
