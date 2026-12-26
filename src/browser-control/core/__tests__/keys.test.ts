import { describe, expect, it } from 'vitest';
import {
  dispatchedKey,
  isCartIntent,
  isSiteShortcut,
  keyMode,
  releaseActivates,
  splitChord,
  typedKey,
  typedMode,
} from '../interaction/keys';

const text = { tag: 'input', type: 'text' };
const button = { tag: 'button', type: 'submit' };
const link = { tag: 'a', type: '' };
const checkbox = { tag: 'input', type: 'checkbox' };
const textarea = { tag: 'textarea', type: 'textarea' };
const editable = { tag: 'div', type: '', contentEditable: true };

describe('keys the gate classifies', () => {
  it('splits a chord as the page port presses it', () => {
    expect(splitChord('Control+A')).toEqual({ modifiers: ['Control'], key: 'A' });
    expect(splitChord(' Shift + Enter ')).toEqual({ modifiers: ['Shift'], key: 'Enter' });
    expect(splitChord(' Enter')).toEqual({ modifiers: [], key: 'Enter' });
  });

  it('follows the key Puppeteer dispatches, not the name written', () => {
    for (const k of ['Enter', 'NumpadEnter', '\r', '\n']) expect(dispatchedKey(k)).toBe('Enter');
    for (const k of [' ', 'Space']) expect(dispatchedKey(k)).toBe('Space');
    expect(dispatchedKey('Escape')).toBe('Escape');
  });

  it('knows which key activates when it is released', () => {
    for (const k of [' ', 'Space']) expect(releaseActivates(k)).toBe(true);
    for (const k of ['Enter', 'NumpadEnter', '\n', 'Shift', 'a']) expect(releaseActivates(k)).toBe(false);
  });

  it('classifies a pressed key by the element it goes to', () => {
    expect(keyMode('NumpadEnter', text)).toBe('enter');
    expect(keyMode('Enter', textarea)).toBe('enter');
    expect(keyMode('Enter', { tag: 'select', type: 'select-one' })).toBe('enter');
    // Enter in a checkbox submits its form implicitly; Space toggles it.
    expect(keyMode('Enter', checkbox)).toBe('enter');
    expect(keyMode('Space', checkbox)).toBe('activate');
    expect(keyMode('NumpadEnter', button)).toBe('activate');
    expect(keyMode('Space', link)).toBe('activate');
    expect(keyMode('Space', text)).toBe('none');
    expect(keyMode('Escape', button)).toBe('none');
  });

  it('treats typed newlines and spaces as Enter and Space', () => {
    expect(typedKey('a\nb')).toBe('Enter');
    expect(typedKey('a\r')).toBe('Enter');
    expect(typedKey('hello world')).toBe('Space');
    expect(typedKey('hello')).toBeNull();
    expect(typedMode('4111\n', false, text)).toBe('enter');
    expect(typedMode(' ', false, button)).toBe('activate');
    expect(typedMode('hello world', false, text)).toBe('none');
    expect(typedMode('hello', false, text)).toBe('none');
    expect(typedMode('hello', true, text)).toBe('enter');
  });

  it('lets typed keys edit a textarea or contenteditable, but not submit:true', () => {
    expect(typedMode('line one\nline two', false, textarea)).toBe('none');
    expect(typedMode('a b\n', false, editable)).toBe('none');
    expect(typedMode('done', true, textarea)).toBe('enter');
  });

  it('takes the stronger mode when typed keys and submit differ', () => {
    expect(typedMode(' ', true, checkbox)).toBe('enter');
    expect(typedMode(' ', false, checkbox)).toBe('activate');
  });
});

describe('site keyboard shortcuts (gate bypass audit)', () => {
  const body = { tag: 'body', type: '' };
  it('classifies Amazon-style chords and single-key shortcuts as writes to gate', () => {
    expect(isSiteShortcut('Shift+Alt+K', body)).toBe(true);
    expect(isSiteShortcut('Alt+K', body)).toBe(true);
    expect(isSiteShortcut('Control+Shift+P', body)).toBe(true);
    expect(isSiteShortcut('e', body)).toBe(true); // Gmail archive
    expect(isSiteShortcut('?', body)).toBe(true);
    expect(isSiteShortcut('Delete', body)).toBe(true);
  });
  it('leaves safe navigation and editing keys ungated', () => {
    for (const k of ['Escape', 'Tab', 'Shift+Tab', 'ArrowDown', 'PageDown', 'Alt+ArrowLeft', 'Enter', 'Space'])
      expect(isSiteShortcut(k, body)).toBe(false);
    expect(isSiteShortcut('a', text)).toBe(false);
    expect(isSiteShortcut('Control+A', text)).toBe(false);
    expect(isSiteShortcut('Control+V', textarea)).toBe(false);
    expect(isSiteShortcut('Control+F', body)).toBe(false);
  });
});

describe('cart intent exemption', () => {
  it('allows add-to-cart intent only, never checkout/order/payment', () => {
    expect(isCartIntent('Add the earbuds to the cart')).toBe(true);
    expect(isCartIntent('Add to cart')).toBe(true);
    expect(isCartIntent('Place the order')).toBe(false);
    expect(isCartIntent('Add to cart and checkout')).toBe(false);
    expect(isCartIntent('Archive this thread')).toBe(false);
    expect(isCartIntent(undefined)).toBe(false);
  });
});
