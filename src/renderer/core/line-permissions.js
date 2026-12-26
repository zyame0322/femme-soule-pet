const NICKNAME = 1;
const ROMANCE = 2;
const nickname = /亲爱的|ダーリン|darling/i;

// Only pack strings are retained. Chat, translated bubbles and dynamically
// composed lines still pass the same checks without extending the index.
export function createLineFilter({ lines = {}, drinks = [] } = {}) {
  const flags = new Map();
  function index(text) {
    if (typeof text === 'string' && !flags.has(text)) flags.set(text, nickname.test(text) ? NICKNAME : 0);
  }
  function mark(pool, indices) {
    if (!Array.isArray(pool)) return index(pool);
    for (const text of pool) index(text);
    if (!Array.isArray(indices)) return;
    for (const i of indices) flags.set(pool[i], flags.get(pool[i]) | ROMANCE);
  }
  for (const [key, pool] of Object.entries(lines)) mark(pool, lines.romanceLineIndices?.[key]);
  for (const drink of drinks) {
    index(drink.line);
    mark(drink.lines, drink.romanceLineIndices);
  }

  return (text, persona, romance = false) => {
    if (typeof text !== 'string' || !text) return false;
    const restricted = persona?.romanceAllowed === false;
    if (restricted && romance) return false;
    if (!restricted && persona?.nicknameAllowed !== false) return true;
    const mask = flags.get(text);
    if (mask === undefined) return !nickname.test(text);
    return restricted ? mask === 0 : !(mask & NICKNAME);
  };
}
