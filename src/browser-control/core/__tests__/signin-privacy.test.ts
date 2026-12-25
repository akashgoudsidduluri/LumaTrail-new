// C1 sign-in observation privacy: a detected sensitive sign-in view (password / one-time-code field present)
// must not leak the prefilled identity values around it — email, username — into any observation surface:
// outline body/header/entries (snapshot, initial outline, find), read content, diffs, or the result filter
// that scrubs tool errors. Labels and a harmless visible phrase (positive control) must survive.
// Screenshot capture of such a view is refused before any image is captured, even when screenshots are on.
import { describe, expect, it, vi } from 'vitest';
import { RefRegistry } from '../refs';
import type { Capture, FrameCapture } from '../perception/capture';
import type { AXNode } from '../perception/ax';
import { buildObservation } from '../perception/observe';
import { renderContent } from '../perception/read';
import { diffLines, renderDiff } from '../perception/diff';
import { maskSecrets, rememberSecret } from '../redact';
import { MASK } from '../perception/masking';
import { screenshot } from '../tools/observe';
import type { ToolContext } from '../controller';

const EMAIL = 'lt-email-marker-7f3@example.test';
const USERNAME = 'lt-username-marker-7f3';
const PASSWORD = 'lt-password-marker-7f3';
const OTP = '731905';
const CONTROL = 'Harmless visible phrase about quarterly picnics';
const MARKERS = [EMAIL, USERNAME, PASSWORD, OTP];

const ax = (id: string, role: string, name: string, extra: Partial<AXNode> = {}): AXNode => ({
  nodeId: id,
  ignored: false,
  role: { type: 'role', value: role },
  name: { type: 'computedString', value: name },
  ...extra,
});
const field = (id: string, backend: number, label: string, value: string): AXNode =>
  ax(id, 'textbox', label, {
    parentId: 'form',
    backendDOMNodeId: backend,
    value: { type: 'string', value },
    childIds: [`${id}-t`],
  });

function signinCapture(extraText = ''): Capture {
  const frame = {
    frameId: 'F',
    sessionId: undefined,
    loaderId: 'L',
    url: 'https://signin.example.test/login',
    ownerBackendNodeId: null,
    status: 'captured',
    nodes: [
      ax('r', 'RootWebArea', 'Sign in', { backendDOMNodeId: 1, childIds: ['h', 'form', 'ctl', 'who'] }),
      ax('h', 'heading', 'Sign in', { parentId: 'r', backendDOMNodeId: 2, childIds: ['h-t'] }),
      ax('h-t', 'StaticText', 'Sign in', { parentId: 'h' }),
      ax('form', 'form', '', {
        parentId: 'r',
        backendDOMNodeId: 3,
        childIds: ['email', 'user', 'pw', 'otp', 'btn'],
      }),
      field('email', 10, 'Email', EMAIL),
      ax('email-t', 'StaticText', EMAIL, { parentId: 'email' }),
      field('user', 11, 'Username', USERNAME),
      ax('user-t', 'StaticText', USERNAME, { parentId: 'user' }),
      // Chrome reports a password value as bullets; a capture that somehow carried the raw value must mask too.
      field('pw', 12, 'Password', PASSWORD),
      ax('pw-t', 'StaticText', PASSWORD, { parentId: 'pw' }),
      field('otp', 13, 'One-time code', OTP),
      ax('otp-t', 'StaticText', OTP, { parentId: 'otp' }),
      ax('btn', 'button', 'Sign in', { parentId: 'form', backendDOMNodeId: 14, childIds: ['btn-t'] }),
      ax('btn-t', 'StaticText', 'Sign in', { parentId: 'btn' }),
      ax('ctl', 'paragraph', '', { parentId: 'r', backendDOMNodeId: 15, childIds: ['ctl-t'] }),
      ax('ctl-t', 'StaticText', CONTROL + extraText, { parentId: 'ctl' }),
      // The account repeated as page text, as "signed in as …" lines do.
      ax('who', 'paragraph', '', { parentId: 'r', backendDOMNodeId: 16, childIds: ['who-t'] }),
      ax('who-t', 'StaticText', `Continuing as ${EMAIL}`, { parentId: 'who' }),
    ],
    fields: {
      '10': { tag: 'input', type: 'email', autocomplete: 'username', name: 'email', id: 'email' },
      '11': { tag: 'input', type: 'text', autocomplete: 'username', name: 'username', id: 'username' },
      '12': { tag: 'input', type: 'password', autocomplete: 'current-password', name: 'password', id: 'password' },
      '13': { tag: 'input', type: 'text', autocomplete: 'one-time-code', name: 'otp', id: 'otp' },
    },
  } as unknown as FrameCapture;
  return {
    tabId: 1,
    url: 'https://signin.example.test/login',
    title: 'Sign in',
    frames: [frame],
    viewport: null,
    ms: 1,
  };
}

const observe = (capture: Capture) => buildObservation(capture, new RefRegistry('e'), { mode: 'all', budget: 30_000 });

describe('C1 sign-in observation privacy', () => {
  it('masks email, username, password and OTP values in the outline; labels and positive control survive', () => {
    const o = observe(signinCapture());
    for (const marker of MARKERS) {
      expect(o.body, `marker in outline body: ${marker}`).not.toContain(marker);
      expect(o.header).not.toContain(marker);
      expect(JSON.stringify(o.entries)).not.toContain(marker);
    }
    expect(o.body).toContain('textbox "Email"');
    expect(o.body).toContain('textbox "Username"');
    expect(o.body).toContain('textbox "Password"');
    expect(o.body).toContain(CONTROL);
    expect(o.sensitiveSignIn).toBe(true);
  });

  it('masks the same values in read content and in snapshot diffs', () => {
    const before = observe(signinCapture());
    const after = observe(signinCapture(' updated'));
    const read = renderContent(after.tree, 'markdown');
    for (const marker of MARKERS) expect(read, `marker in read: ${marker}`).not.toContain(marker);
    expect(read).toContain(CONTROL);
    const ops = diffLines(before.body.split('\n'), after.body.split('\n'));
    expect(ops).not.toBeNull();
    const diff = renderDiff(ops!, 1).text;
    for (const marker of MARKERS) expect(diff, `marker in diff: ${marker}`).not.toContain(marker);
  });

  it('registers the identity values with the result filter so tool errors are scrubbed', () => {
    const o = observe(signinCapture());
    const secrets = new Set<string>();
    for (const secret of o.secrets) rememberSecret(secrets, secret);
    const error = maskSecrets(`target changed: textbox "Email" = "${EMAIL}" for ${USERNAME}`, secrets, MASK);
    expect(error).not.toContain(EMAIL);
    expect(error).not.toContain(USERNAME);
  });

  it('refuses screenshot capture of a sensitive sign-in view before capturing any image', async () => {
    const capture = signinCapture();
    const captureImage = vi.fn(async () => ({ base64: 'AAAA', width: 800, height: 600 }));
    const attrs: Record<number, string[]> = {
      10: ['type', 'email', 'autocomplete', 'username', 'name', 'email'],
      11: ['type', 'text', 'autocomplete', 'username', 'name', 'username'],
      12: ['type', 'password', 'autocomplete', 'current-password', 'name', 'password'],
      13: ['type', 'text', 'autocomplete', 'one-time-code', 'name', 'otp'],
    };
    const tab = {
      tabId: 1,
      actionSeq: 0,
      attachment: {},
      capture: { enabledSessions: new Set<string>() },
      secrets: new Set<string>(),
      probe: { callGlobal: async () => ({ width: 800 }) },
    };
    const ctx = {
      attach: async () => ({
        cdp: {
          send: async (_session: unknown, method: string, params?: { backendNodeId?: number }) => {
            if (method === 'Accessibility.getFullAXTree') return { nodes: capture.frames[0].nodes };
            if (method === 'DOM.describeNode')
              return { node: { nodeName: 'INPUT', attributes: attrs[params?.backendNodeId ?? 0] ?? [] } };
            if (method === 'Page.getLayoutMetrics')
              return {
                cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
                cssContentSize: { width: 800, height: 600 },
              };
            if (method === 'DOMSnapshot.captureSnapshot') throw new Error('no layout in this fake');
            return {};
          },
        },
        topology: {
          frames: async () => [
            {
              frameId: 'F',
              sessionId: undefined,
              loaderId: 'L',
              url: 'https://signin.example.test/login',
              depth: 0,
              adFrame: false,
            },
          ],
        },
        page: { screenshot: captureImage },
      }),
      tab: () => tab,
      controller: { registry: new RefRegistry('e') },
      session: { known: { add: () => undefined }, config: { budget: 30_000 } },
    } as unknown as ToolContext;
    await expect(screenshot(ctx, {})).rejects.toMatchObject({ code: 'CAPTURE_FAILED' });
    expect(captureImage).not.toHaveBeenCalled();
  });

  it('ordinary public reading is preserved: a non-sign-in page keeps its visible text and field values', () => {
    const capture = signinCapture();
    // Same page without the secret fields: not a sign-in view.
    const frame = capture.frames[0];
    frame.nodes = frame.nodes.filter(n => !['pw', 'pw-t', 'otp', 'otp-t'].includes(n.nodeId));
    frame.nodes.find(n => n.nodeId === 'form')!.childIds = ['email', 'user', 'btn'];
    const o = observe(capture);
    expect(o.sensitiveSignIn).toBe(false);
    expect(o.body).toContain(CONTROL);
    expect(o.body).toContain('textbox "Email"');
  });
});
