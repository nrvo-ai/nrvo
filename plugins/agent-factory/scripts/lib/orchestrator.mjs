// What the orchestrator's own scripts share (orchestrator-register, orchestrator-state, orc-call).
// They read and write the orchestrator's key so that the model never has to: the key is never
// printed, and these helpers mask it in anything that is.

// The state file's fields with the key left out, and `has_key` saying whether there is one.
export function publicView(data) {
  const { key, ...rest } = data ?? {};
  return key ? { ...rest, has_key: true } : rest;
}

// `text` with every secret in `secrets` replaced by `[key]`.
export function mask(text, secrets) {
  let out = String(text);
  for (const s of secrets)
    if (typeof s === 'string' && s.length >= 4) out = out.split(s).join('[key]');
  return out;
}

// Parses argv into { flags, multi, positional }: `--name value` for each name in `withValue`
// (repeatable ones in `repeat` collect into arrays). Returns null on an unknown or valueless flag.
export function parseArgs(argv, withValue, repeat = []) {
  const flags = {};
  const multi = Object.fromEntries(repeat.map((n) => [n, []]));
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const name = a.slice(2);
    if (!withValue.includes(name) && !repeat.includes(name)) return null;
    const v = argv[++i];
    if (v === undefined) return null;
    if (repeat.includes(name)) multi[name].push(v);
    else flags[name] = v;
  }
  return { flags, multi, positional };
}
