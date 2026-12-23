// The budget-end final answer: when a run stops because its turn, tool or
// time budget is spent, the user still gets an answer built from what was
// already observed — labelled partial, with what was verified kept apart
// from what was not — instead of a silent stop mid-task.
//
// The loop first tries one last model call (tools reduced to `done`) so the
// answer can use everything in context. This module is the deterministic
// floor under that call: it labels the model's summary, appends the observed
// facts, and writes the whole answer itself when the model call fails or
// would itself overrun the wall clock. Pure, so it is unit-tested directly.

/** One thing the run actually saw, as a tool result reported it. */
export interface Observation {
  tool: string;
  ok: boolean;
  /** Page title the result carried, when it carried one. */
  title?: string;
  /** Site (hostname) the result came from, when known. */
  site?: string;
  /** Receipt target/effect or error code: what came of the call. */
  detail?: string;
}

export interface PartialSummaryInput {
  /** Why the run is stopping, in words: "the run reached its turn limit…". */
  reason: string;
  observations: Observation[];
  /** Actions whose outcome was never seen (verification debt lines). */
  unverified?: string[];
  turns: number;
  toolCalls: number;
}

const MAX_LISTED = 8;

function observationLine(o: Observation): string {
  const where = o.title ? ` on «${o.title}»${o.site ? ` (${o.site})` : ''}` : o.site ? ` on ${o.site}` : '';
  const detail = o.detail ? ` — ${o.detail}` : '';
  return `${o.tool}${where}: ${o.ok ? 'ok' : 'failed'}${detail}`;
}

/** The observed-facts appendix: verified by tool results vs not verified. */
export function observedAppendix(input: PartialSummaryInput): string {
  const lines: string[] = [];
  if (input.observations.length) {
    const listed = input.observations.slice(-MAX_LISTED);
    const earlier = input.observations.length - listed.length;
    lines.push('**Observed before stopping** (from tool results, not re-checked since):');
    if (earlier > 0) lines.push(`- …and ${earlier} earlier step${earlier === 1 ? '' : 's'}`);
    for (const o of listed) lines.push(`- ${observationLine(o)}`);
  } else {
    lines.push('**Observed before stopping:** nothing was verified — no tool result was seen in this run.');
  }
  lines.push('', '**Not verified:**');
  for (const u of input.unverified ?? []) lines.push(`- ${u}`);
  lines.push('- Whether the task as a whole is complete; the run stopped before that could be checked.');
  return lines.join('\n');
}

/**
 * The whole final answer, written without the model. Used when the synthesis
 * call fails, returns no `done`, or would itself exceed the time budget —
 * and it says so, rather than dressing a guess up as an answer.
 */
export function deterministicPartialSummary(input: PartialSummaryInput): string {
  return [
    `**Partial result — ${input.reason}.**`,
    '',
    `The run stopped after ${input.turns} turn${input.turns === 1 ? '' : 's'} and ${input.toolCalls} tool call${input.toolCalls === 1 ? '' : 's'}, before the task was finished. What follows is only what was already observed; nothing beyond it is claimed.`,
    '',
    observedAppendix(input),
    '',
    'Say "continue" and I will pick the task up from here.',
  ].join('\n');
}

/**
 * The model's synthesis summary, made honest by construction: a partial
 * label up front (unless the model already labelled it) and the observed
 * appendix at the end (unless the model already separated verified from
 * not-verified itself).
 */
export function labelPartialSummary(summary: string, input: PartialSummaryInput): string {
  const text = summary.trim();
  const labelled =
    /^\*\*?(partial|stopped|incomplete)\b/i.test(text) || /^partial\b/i.test(text)
      ? text
      : `**Partial result — ${input.reason}.**\n\n${text}`;
  const separates = /not verified/i.test(labelled) && /(observed|verified)/i.test(labelled);
  return separates ? labelled : `${labelled}\n\n${observedAppendix(input)}`;
}
