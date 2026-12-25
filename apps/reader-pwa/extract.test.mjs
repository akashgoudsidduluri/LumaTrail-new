import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractBlocks, answerQuestion, summarize, isFetchableUrl } from './extract.mjs';

const HTML = `<html><head><title>Project Atlas</title><style>.x{}</style></head><body>
<script>var secret="SCRIPT-CANARY";</script>
<h1>Project Atlas update</h1>
<p>The submission deadline is Friday at 16:00 UTC for all teams. for all teams.</p>
<p hidden>Hidden canary HIDDEN-CANARY-583 should not appear here at all.</p>
<form><input value="FIELD-CANARY-759"><button>Send</button></form>
<table><tr><th>Team</th><th>Score</th></tr><tr><td>Atlas</td><td>7</td></tr><tr><td>Cedar</td><td>4</td></tr></table>
<ul><li>Review the cited brief before the demo on Monday morning.</li></ul>
</body></html>`;

test('extracts title, paragraphs, rows; drops script/hidden/form values', () => {
  const d = extractBlocks(HTML);
  assert.equal(d.title, 'Project Atlas');
  const all = d.blocks.map(b => b.text).join(' ');
  assert.match(all, /deadline is Friday at 16:00 UTC for all teams./);
  assert.match(all, /Atlas \| 7/);
  assert.doesNotMatch(all, /SCRIPT-CANARY|HIDDEN-CANARY|FIELD-CANARY/);
  assert.ok(d.blocks.every((b, i) => b.id === `B${i + 1}`));
});

test('answer is extractive and cited; no match invents nothing', () => {
  const d = extractBlocks(HTML);
  const a = answerQuestion(d.blocks, 'When is the submission deadline?');
  assert.equal(a.found, true);
  assert.match(a.answer, /Friday at 16:00 UTC for all teams. \[B\d+\]/);
  const none = answerQuestion(d.blocks, 'What is the stock price of bananas?');
  assert.equal(none.found, false);
  assert.equal(none.answer, '');
});

test('plain text fallback and summary citations', () => {
  const d = extractBlocks('Cats sleep a lot during the day. Dogs bark at night sometimes.');
  assert.ok(d.blocks.length >= 1);
  assert.match(summarize(d.blocks), /\[B1\]/);
});

test('fetchable URL guard', () => {
  assert.equal(isFetchableUrl('https://example.com/a'), true);
  assert.equal(isFetchableUrl('https://user:pass@example.com/'), false);
  assert.equal(isFetchableUrl('javascript:alert(1)'), false);
  assert.equal(isFetchableUrl('not a url'), false);
});
