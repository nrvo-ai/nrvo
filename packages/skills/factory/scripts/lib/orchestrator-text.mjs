// Text helpers for the factory program: a lead's feature name from a card title, and GitHub text
// made safe to print on a terminal.

const MAX_FEATURE = 41;
const MAX_PRINTED = 300;

// The orchestrate skill's naming rule: lowercase; each run of characters outside [a-z0-9] becomes
// one `-`; no leading or trailing `-`; at most 41 characters, cut at a `-` when there is one; else
// `card-` and the card id's last 6 characters. The launcher adds -2, -3… on a clash.
export function featureName(title, cardId) {
  const trim = (s) => s.replace(/^-+|-+$/g, '');
  let name = trim(
    String(title ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-'),
  );
  if (name.length > MAX_FEATURE) {
    const cut = name.slice(0, MAX_FEATURE);
    const dash = cut.lastIndexOf('-');
    name = trim(dash > 0 ? cut.slice(0, dash) : cut);
  }
  if (name) return name;
  const tail = String(cardId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(-6);
  return `card-${tail || '000000'}`;
}

// GitHub text (titles, bodies, urls) without control characters, so it can't move the cursor,
// recolour the terminal or forge a log line: tabs and line breaks become a space, other C0, DEL
// and C1 characters are dropped. Capped at 300 characters.
export function clean(text) {
  const out = String(text)
    .replace(/[\t\n\r]/g, ' ')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  return out.length > MAX_PRINTED ? `${out.slice(0, MAX_PRINTED - 1)}…` : out;
}
