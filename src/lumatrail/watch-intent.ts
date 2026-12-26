// Watch tool-choice guard (.27 live failure): a small local model
// (qwen3:8b) answered "continue" on a shopping task by proposing a
// price watch the user never asked for. Creating/updating a watch is
// only allowed when the user's own words explicitly ask to
// watch/monitor/alert — never inferred from shopping, comparing,
// "continue", or page content.
const EXPLICIT_WATCH =
  /\b(watch|monitor|track(?:ing)? (?:this|the|its|price)|alert me|notify me|tell me when|let me know when|price (?:drop|alert|watch)|keep an eye)\b|av[ií]same cuando|alertame cuando|notif[ií]came cuando/i;
// Negation / noun uses are not intent (.28 B, .30 P1): "do not watch",
// "do not create a price alert", "no alerts please", "find a watch",
// "compare monitor prices", "watch the video". Negation may sit several
// words before the watch/alert noun ("do not create a price alert").
const NEGATED =
  /\b(do not|don't|dont|never|no need to|stop|cancel|without)\b[^.!?]{0,40}\b(watch|monitor|track|alert|notify|price alert)\b|\bno\s+(price\s+)?(alerts?|watch|monitoring|notifications?)\b/i;
const NOUN_USE =
  /\b(find|buy|compare|search|show|get|best|cheap)\b[^.]{0,40}\b(watch|monitor)s?\b|\b(watch|monitor)\s+(video|videos|movie|film|trailer)\b|\bwatch the\b[^.]{0,30}\b(video|movie|film|trailer)\b/i;

export function hasExplicitWatchIntent(userText: string): boolean {
  if (NEGATED.test(userText)) return false;
  if (!EXPLICIT_WATCH.test(userText)) return false;
  // A price-alert phrase is explicit even beside a noun; plain noun use is not.
  if (
    /alert me|notify me|tell me when|let me know when|price (?:drop|alert|watch)|av[ií]same|alertame|notif[ií]came/i.test(
      userText,
    )
  )
    return true;
  // "Watch prices for this item" / "monitor the price" is verb intent (.30).
  if (/\b(watch|monitor|track)\s+(the\s+)?prices?\b/i.test(userText) && !NOUN_USE.test(userText)) return true;
  if (NOUN_USE.test(userText) && !/\b(watch|monitor|track)\s+(this|the price|it|for)\b/i.test(userText)) return false;
  return true;
}

export function watchIntentRefusal(userText: string, action: unknown): string | null {
  if (action !== 'create' && action !== 'update') return null;
  if (hasExplicitWatchIntent(userText)) return null;
  return (
    'refused: the user did not ask for a watch/monitor/alert in this conversation. ' +
    'Never infer a watch from a shopping/compare/continue task. Continue the task the user actually asked for; ' +
    'only create a watch when they explicitly say watch/monitor/alert/notify.'
  );
}
