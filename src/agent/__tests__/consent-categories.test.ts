import { describe, expect, it } from 'vitest';
import { classifyBranch, presentOptional, SUMMARY_CATEGORIES } from '../consent-categories';
import { toModelMessages } from '../context';
import type { Entry } from '@src/store/types';

let seq = 0;
function entry(role: 'user' | 'assistant' | 'tool', parts: unknown[], extra: object = {}): Entry {
  return {
    id: `e${++seq}`,
    type: 'message',
    at: '',
    parentId: null,
    message: { role, parts },
    ...extra,
  } as unknown as Entry;
}

const SECRET_FILE = 'private-notes.txt';
const SECRET_TEXT = 'attached file content marker';

function branch(): Entry[] {
  seq = 0;
  return [
    entry('user', [{ type: 'text', text: 'earlier question' }]),
    entry('assistant', [{ type: 'text', text: 'earlier answer' }]),
    entry('user', [
      { type: 'text', text: 'do the task' },
      { type: 'attachment', id: 'f1', name: SECRET_FILE, mimeType: 'text/plain', size: 10, inlined: true },
      {
        type: 'text',
        text: SECRET_TEXT,
        attached: { kind: 'file', label: `${SECRET_FILE} · id f1` },
      },
      { type: 'image', data: 'AAAA', mediaType: 'image/png', note: 'attached image' },
    ]),
    entry('assistant', [{ type: 'tool-call', toolCallId: 't1', toolName: 'snapshot', input: {} }]),
    entry('tool', [
      { type: 'tool-result', toolCallId: 't1', toolName: 'snapshot', text: 'page outline', isError: false },
      { type: 'image', data: 'BBBB', mediaType: 'image/png', note: 'screenshot' },
    ]),
    entry('tool', [
      { type: 'tool-result', toolCallId: 't2', toolName: 'click', text: 'error: no such ref', isError: true },
    ]),
  ];
}

describe('classifyBranch: categories from the actual payload (§C2)', () => {
  it('names goal, messages, prior history, observations, tool errors, attachments, screenshots', () => {
    const entries = branch();
    const since = entries[2].id;
    const categories = classifyBranch(entries, { sinceEntryId: since });
    expect(new Set(categories)).toEqual(
      new Set(['goal', 'messages', 'prior-history', 'observations', 'tool-errors', 'attachments', 'screenshots']),
    );
    expect(presentOptional(entries, since)).toEqual(['prior-history', 'attachments', 'screenshots']);
  });

  it('a fresh conversation has no optional categories present', () => {
    seq = 0;
    const entries = [entry('user', [{ type: 'text', text: 'hello' }])];
    expect(presentOptional(entries, entries[0].id)).toEqual([]);
    expect(classifyBranch(entries, { sinceEntryId: entries[0].id })).toEqual(
      expect.arrayContaining(['goal', 'messages']),
    );
  });

  it('excluded categories are not reported as carried', () => {
    const entries = branch();
    const categories = classifyBranch(entries, {
      sinceEntryId: entries[2].id,
      exclude: new Set(['prior-history', 'attachments', 'screenshots']),
    });
    expect(categories).not.toContain('prior-history');
    expect(categories).not.toContain('attachments');
    expect(categories).not.toContain('screenshots');
  });

  it('a compaction summary call carries prior history and observations, never images', () => {
    expect(SUMMARY_CATEGORIES).toContain('prior-history');
    expect(SUMMARY_CATEGORIES).not.toContain('screenshots');
    expect(SUMMARY_CATEGORIES).not.toContain('attachments');
  });
});

describe('toModelMessages: unapproved categories left out of the request', () => {
  it('attachments excluded: neither content nor file name reaches the request', () => {
    const entries = branch();
    const messages = toModelMessages(entries, {
      vision: true,
      exclude: new Set(['attachments']),
      sinceEntryId: entries[2].id,
    });
    const wire = JSON.stringify(messages);
    expect(wire).not.toContain(SECRET_TEXT);
    expect(wire).not.toContain(SECRET_FILE);
    expect(wire).toContain('do the task');
  });

  it('prior history excluded: the request starts at this run', () => {
    const entries = branch();
    const messages = toModelMessages(entries, {
      vision: true,
      exclude: new Set(['prior-history']),
      sinceEntryId: entries[2].id,
    });
    const wire = JSON.stringify(messages);
    expect(wire).not.toContain('earlier question');
    expect(wire).not.toContain('earlier answer');
    expect(wire).toContain('do the task');
  });

  it('screenshots excluded: tool images dropped, observations kept', () => {
    const entries = branch();
    const messages = toModelMessages(entries, { vision: true, exclude: new Set(['screenshots']) });
    const wire = JSON.stringify(messages);
    expect(wire).not.toContain('BBBB');
    expect(wire).toContain('page outline');
  });

  it('approved scope sends everything (positive control)', () => {
    const entries = branch();
    const messages = toModelMessages(entries, { vision: true });
    const wire = JSON.stringify(messages);
    expect(wire).toContain(SECRET_TEXT);
    expect(wire).toContain('earlier question');
    expect(wire).toContain('BBBB');
  });
});

describe('memory UX: history stays opt-in, plain earlier text included', () => {
  it('earlier plain chat text makes prior-history present for the card', () => {
    seq = 0;
    const entries = [
      entry('user', [{ type: 'text', text: 'this is Akash' }]),
      entry('assistant', [{ type: 'text', text: 'Hello Akash' }]),
      entry('user', [{ type: 'text', text: 'what is my name' }]),
    ];
    expect(presentOptional(entries, entries[2].id)).toEqual(['prior-history']);
  });

  it('history off: earlier name is not sent; history on: it is, with no attachments/screenshots', () => {
    seq = 0;
    const entries = [
      entry('user', [{ type: 'text', text: 'this is Akash' }]),
      entry('assistant', [{ type: 'text', text: 'Hello Akash' }]),
      entry('user', [{ type: 'text', text: 'what is my name' }]),
    ];
    const off = JSON.stringify(
      toModelMessages(entries, { vision: true, exclude: new Set(['prior-history']), sinceEntryId: entries[2].id }),
    );
    expect(off).not.toContain('Akash');
    expect(off).toContain('what is my name');
    const on = JSON.stringify(toModelMessages(entries, { vision: true, sinceEntryId: entries[2].id }));
    expect(on).toContain('this is Akash');
    const categories = classifyBranch(entries, { sinceEntryId: entries[2].id });
    expect(categories).toContain('prior-history');
    expect(categories).not.toContain('attachments');
    expect(categories).not.toContain('screenshots');
  });
});
