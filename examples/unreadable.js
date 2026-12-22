// Valid JavaScript that Stalker's function finder cannot read: it takes the `/` after `)` for a
// division, and then the quote starts a string that never ends.
export function hasQuote(text) {
  let found = false;
  if (text) /"/.test(text) && (found = true);
  return found;
}
