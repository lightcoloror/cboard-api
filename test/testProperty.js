'use strict';

// Generate short traces with a replayable xorshift32 stream. On failure search
// *all* shorter subsequences by length, preserving order and assertion site.
async function property(seed, count, generate, check) {
  let state = seed;
  const pick = n => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
  };
  for (let i = 0; i < count; i++) {
    const trace = generate(pick, i);
    if (trace.length > 8) throw new Error('Trace exceeds exhaustive shrink budget');
    try {
      await check(trace);
    } catch (error) {
      const site = e => [e.name, e.stack.split('\n').find(line => /^ +at /.test(line))].join('/');
      let minimal = trace;
      search: for (let size = 0; size < trace.length; size++) {
        for (let mask = 0; mask < 1 << trace.length; mask++) {
          const candidate = trace.filter((_, j) => mask & (1 << j));
          if (candidate.length !== size) continue;
          try {
            await check(candidate);
          } catch (other) {
            if (site(other) !== site(error)) continue;
            minimal = candidate;
            break search;
          }
        }
      }
      throw new Error(JSON.stringify({ seed, index: i, trace, minimal }) + '\n' + error.stack);
    }
  }
}

module.exports = property;

// Use one independent stream per trace; the reported seed replays on its own.
module.exports.seeds = async function seeds(first, count, generate, check) {
  for (let seed = first; seed < first + count; seed++) {
    await property(seed, 1, generate, check);
  }
};
