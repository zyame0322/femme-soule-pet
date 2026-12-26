'use strict';

// V8 can keep a short slice, or a concatenation containing it, backed by the
// entire response. Only detach small durable fields from much larger inputs.
// A UTF-16 round trip preserves every code unit, including surrogate pairs.
function boundedText(value, originalLength) {
  if (originalLength <= 1024 || !value.length || value.length > 2000 || value.length * 2 >= originalLength) return value;
  return Buffer.from(value, 'utf16le').toString('utf16le');
}

module.exports = { boundedText };
