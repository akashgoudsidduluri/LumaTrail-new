// Volatile text (countdown timers, clocks) must not change a control's identity: a cart row re-rendering
// "Ends in 02:14:33" every second is the same record. Strip time-shaped fragments before digest/name compare.
const VOLATILE = [
  // Countdown context only (.30.2 eval): a bare "10:30" is an
  // appointment slot and "2h 30m" a flight/battery duration — both are
  // identity, and stripping them merged distinct records.
  /\b(?:ends?|expires?|left|remaining|hurry|closes?|only)[^.]{0,30}?\b\d{1,3}(?::\d{2}){1,2}\b/gi,
  /\b\d{1,3}:\d{2}:\d{2}\b/g,
  /\b\d+\s*(?:h|hr|hrs|hours?)\s*\d*\s*(?:m|min|mins|minutes?)?\s*(?:left|remaining)\b/gi,
  /\b\d+\s*(?:m|min|mins|minutes?)\s*\d*\s*(?:s|sec|secs|seconds?)?\s*(?:left|remaining)\b/gi,
  /\b(?:ends?|expires?|closes?)\s+in\s+\d+\s*(?:h|hr|hours?|m|min|minutes?|s|sec|seconds?)\b/gi,
];
export function stripVolatile(text: string): string {
  let out = text;
  for (const re of VOLATILE) out = out.replace(re, ' ');
  return out.replace(/\s+/g, ' ').trim();
}
