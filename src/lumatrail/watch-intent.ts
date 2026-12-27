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
// Media uses (.30.1 P1-4): "watch this movie trailer", "watch the trailer",
// "play the film" are viewing, not monitoring — however the title sits
// between the verb and the media noun.
const MEDIA_USE =
  /\b(watch|play|stream|view)\b[^.!?]{0,40}\b(video|videos|movie|movies|film|films|trailer|trailers|episode|episodes|clip|clips|series|show)\b/i;
const NOUN_USE =
  /\b(find|buy|compare|search|show|get|best|cheap)\b[^.]{0,40}\b(watch|monitor)s?\b|\b(watch|monitor)\s+(video|videos|movie|film|trailer)\b|\bwatch the\b[^.]{0,30}\b(video|movie|film|trailer)\b/i;
// Help / explanation (.30.1 P1-4): "How do I set a price alert?", "What is
// a price alert?", "Explain how alerts work" ask for an explanation, not
// a watch. A direct request in question form ("Can you watch this price?")
// stays eligible: it has no how-to/what-is/explain framing.
const HELP_USE =
  /\b(how (?:do|can|would|to)|what (?:is|are|does)|why (?:do|does|would)|where (?:do|can))\b[^.!?]{0,60}\b(alert|alerts|watch|monitor|notify|notification)\b|\b(explain|describe|tell me how|show me how|help me understand)\b[^.!?]{0,60}\b(alert|alerts|watch|monitor|notify|notification)\b/i;
// Browsing existing watches is not creating one: "show my price alerts",
// "list my watches". (A create verb in the same breath still counts.)
const BROWSE_USE =
  /\b(show|list|view|see|check|open)\b[^.!?]{0,30}\b(my|the|all|existing)\b[^.!?]{0,20}\b(price\s+)?(alerts?|watches|watch)\b/i;
// Editing an existing watch is update intent, not create intent:
// "change my price alert to every hour" must not mint a second watch.
const EDIT_USE =
  /\b(edit|change|update|modify|delete|remove|pause|resume|stop)\b[^.!?]{0,40}\b(price\s+)?(alerts?|watches|watch|monitoring)\b/i;
const CREATE_USE =
  /\b(create|set up|setup|add|new|start|begin)\b[^.!?]{0,30}\b(price\s+)?(alerts?|watch|monitoring)\b|\b(watch|monitor|track)\s+(the\s+)?prices?\b|\b(alert|notify) me\b/i;

export function hasExplicitWatchIntent(userText: string, action?: unknown): boolean {
  if (NEGATED.test(userText)) return false;
  if (HELP_USE.test(userText)) return false;
  if (!EXPLICIT_WATCH.test(userText)) return false;
  // Browsing/editing existing watches, with no create request beside it,
  // is not eligibility to create. Editing stays eligible for update.
  if (BROWSE_USE.test(userText) && !CREATE_USE.test(userText)) return false;
  if (action === 'create' && EDIT_USE.test(userText) && !CREATE_USE.test(userText)) return false;
  // A price-alert phrase is explicit even beside a noun; plain noun use is not.
  if (
    /alert me|notify me|tell me when|let me know when|price (?:drop|alert|watch)|av[ií]same|alertame|notif[ií]came/i.test(
      userText,
    )
  )
    return true;
  // Viewing a movie/trailer/video is not monitoring (.30.1).
  if (MEDIA_USE.test(userText)) return false;
  // "Watch prices for this item" / "monitor the price" is verb intent (.30).
  if (/\b(watch|monitor|track)\s+(the\s+)?prices?\b/i.test(userText) && !NOUN_USE.test(userText)) return true;
  if (NOUN_USE.test(userText) && !/\b(watch|monitor|track)\s+(this|the price|it|for)\b/i.test(userText)) return false;
  return true;
}

export function watchIntentRefusal(userText: string, action: unknown): string | null {
  if (action !== 'create' && action !== 'update') return null;
  if (hasExplicitWatchIntent(userText, action)) return null;
  return (
    'refused: the user did not ask for a watch/monitor/alert in this conversation. ' +
    'Never infer a watch from a shopping/compare/continue task. Continue the task the user actually asked for; ' +
    'only create a watch when they explicitly say watch/monitor/alert/notify.'
  );
}
