import { describe, expect, it } from 'vitest';
import type { FormFacts } from '../../probe';
import { classify, enterSubmits } from '../interaction/classify';
import { basisOf } from '../interaction/gate';

const plain: FormFacts = {
  tag: 'button',
  type: 'button',
  classes: '',
  isLink: false,
  submitter: false,
  field: false,
  form: null,
  money: '',
  textEntry: false,
  searchField: false,
};
const form = (over: Partial<NonNullable<FormFacts['form']>> = {}): NonNullable<FormFacts['form']> => ({
  method: 'post',
  action: 'https://shop.test/order',
  search: false,
  fields: 2,
  blockingFields: 2,
  hasSubmitButton: true,
  defaultButton: { name: 'Save', disabled: false },
  ...over,
});
const activate = (name: string, facts: Partial<FormFacts> = {}) =>
  classify({ mode: 'activate', name, role: 'button', facts: { ...plain, ...facts } }).category;
const enter = (facts: Partial<FormFacts>) =>
  classify({
    mode: 'enter',
    name: 'Field',
    role: 'textbox',
    facts: { ...plain, tag: 'input', type: 'text', field: true, ...facts },
  }).category;

describe('sensitivity classifier', () => {
  it('classifies payment, deletion and submission vocabulary, pay first', () => {
    expect(activate('Pay now')).toBe('pay');
    expect(activate('Place order')).toBe('pay');
    expect(activate('Checkout')).toBe('submit'); // checkout navigation: approval, not handover
    expect(activate('立即购买')).toBe('pay');
    expect(activate('结账')).toBe('pay');
    expect(activate('Top up')).toBe('pay');
    expect(activate('Delete')).toBe('delete');
    expect(activate('Cancel subscription')).toBe('delete');
    expect(activate('Remove item')).toBe('delete');
    expect(activate('Publish')).toBe('submit');
    expect(activate('Send message')).toBe('submit');
    expect(activate('Show details')).toBeNull();
    // Add-to-cart is reversible: no approval in Ask, even as a form submitter. Checkout/order stays pay.
    expect(activate('Add to cart')).toBeNull();
    expect(activate('Add to basket')).toBeNull();
    expect(activate('Add to cart', { submitter: true, form: form() })).toBeNull();
    expect(activate('Buy now')).toBe('pay');
    expect(activate('Cancel')).toBeNull();
    // Cart selection is reversible even when the label says checkout; Proceed asks, Place order is pay.
    const sel = (name: string) =>
      classify({ mode: 'activate', name, role: 'checkbox', facts: { ...plain, tag: 'input', type: 'checkbox' } })
        .category;
    expect(sel('Select SPARX sneakers for checkout')).toBeNull();
    // Regression (.24 P0): a selection control whose label is the
    // consequence is not reversible — declining must leave it untouched,
    // so it goes through the approval gate like a button would.
    expect(sel('Delete account')).toBe('delete');
    expect(sel('Remove payment method')).toBe('delete');
    expect(sel('Cancel subscription')).toBe('delete');
    expect(sel('Allow access to my files')).toBe('grant');
    expect(sel('Change password')).toBe('submit');
    expect(
      classify({
        mode: 'activate',
        name: 'Confirm',
        role: 'switch',
        facts: { ...plain, tag: 'input', type: 'checkbox', classes: 'toggle delete-account' },
      }).category,
    ).toBe('delete');
    expect(
      classify({ mode: 'activate', name: 'Delete everything', role: 'radio', facts: { ...plain, type: 'radio' } })
        .category,
    ).toBe('delete');
    // Plain selection and quantity steppers stay ungated.
    expect(sel('Email notifications')).toBeNull();
    expect(activate('Remove one quantity')).toBeNull();
    expect(sel('Select all items for checkout')).toBeNull();
    expect(activate('Proceed to Buy')).toBe('submit');
    expect(activate('Proceed to checkout')).toBe('submit');
    expect(activate('Checkout')).toBe('submit');
    expect(activate('Place order')).toBe('pay');
    expect(activate('Increase quantity')).toBeNull();
  });

  it('treats a generic confirm label next to a money amount as pay', () => {
    expect(activate('Confirm', { money: '$49.00' })).toBe('pay');
    expect(activate('Confirm')).toBe('submit');
    expect(activate('OK', { money: '¥1,280' })).toBe('pay');
  });

  it('classifies by class or test ID when the name is neutral', () => {
    expect(activate('', { classes: 'btn btn-delete' })).toBe('delete');
    expect(activate('🗑', { classes: 'icon trash-button' })).toBe('delete');
    expect(activate('Edit', { classes: 'deleted-items-link' })).toBeNull();
  });

  it('counts a submit button only with a form owner, and not for a search form', () => {
    expect(activate('Continue', { submitter: true, form: form() })).toBe('submit');
    // A typeless <button> outside any form: no form owner, so not submit by type alone.
    expect(activate('Continue', { submitter: false, form: null })).toBeNull();
    expect(activate('Go', { submitter: true, form: form({ search: true }) })).toBeNull();
  });

  it('follows implicit submission for Enter in a field', () => {
    // A default button that is not disabled submits, and its name decides the category.
    expect(enter({ form: form({ defaultButton: { name: 'Place order', disabled: false } }) })).toBe('pay');
    expect(enter({ form: form({ defaultButton: { name: 'Delete account', disabled: false } }) })).toBe('delete');
    expect(enter({ form: form() })).toBe('submit');
    // A disabled default button: Enter does not submit.
    expect(enter({ form: form({ defaultButton: { name: 'Save', disabled: true } }) })).toBeNull();
    // No submit button and one blocking field: Enter submits; two blocking fields: it does not.
    expect(enter({ form: form({ hasSubmitButton: false, defaultButton: null, blockingFields: 1, fields: 1 }) })).toBe(
      'submit',
    );
    expect(enter({ form: form({ hasSubmitButton: false, defaultButton: null, blockingFields: 2 }) })).toBeNull();
    // A single-field POST form is not a search form; a search form is exempt from submit only.
    expect(
      enter({
        form: form({ hasSubmitButton: false, defaultButton: null, blockingFields: 1, fields: 1, method: 'post' }),
      }),
    ).toBe('submit');
    expect(enter({ form: form({ search: true }) })).toBeNull();
    expect(enter({ form: form({ search: true, defaultButton: { name: 'Pay now', disabled: false } }) })).toBe('pay');
    expect(enter({ form: form({ search: true, defaultButton: { name: 'Delete all', disabled: false } }) })).toBe(
      'delete',
    );
    expect(
      enter({ money: '$15.00', form: form({ search: true, defaultButton: { name: 'Confirm', disabled: false } }) }),
    ).toBe('pay');
    // The accessible name (aria-labelledby) counts as well as the probe's approximation of it.
    expect(
      enter({
        form: form({ search: true, defaultButton: { name: 'Continue', accessibleName: 'Pay now', disabled: false } }),
      }),
    ).toBe('pay');
    expect(
      enter({ form: form({ defaultButton: { name: 'Delete', accessibleName: 'Continue', disabled: false } }) }),
    ).toBe('delete');
    expect(enter({ form: null })).toBeNull();
  });

  it('exposes the implicit-submission rule', () => {
    expect(
      enterSubmits({ ...plain, form: form({ hasSubmitButton: false, defaultButton: null, blockingFields: 0 }) }),
    ).toBe(true);
    expect(enterSubmits({ ...plain, form: null })).toBe(false);
  });
});

describe('enrichments', () => {
  const field: FormFacts = { ...plain, tag: 'textarea', type: 'textarea', textEntry: true };

  it('item 3: access vocabulary is grant, and an affirmative label on a consent page', () => {
    expect(classify({ mode: 'activate', name: 'Authorize', role: 'button', facts: plain }).category).toBe('grant');
    expect(classify({ mode: 'activate', name: '授权', role: 'button', facts: plain }).category).toBe('grant');
    expect(
      classify({
        mode: 'activate',
        name: 'Allow',
        role: 'button',
        facts: plain,
        url: 'https://acct.example/oauth/consent?x',
      }).category,
    ).toBe('grant');
    // A cookie banner's "Allow" elsewhere is not.
    expect(
      classify({ mode: 'activate', name: 'Allow', role: 'button', facts: plain, url: 'https://shop.example/' })
        .category,
    ).toBe(null);
  });

  it('item 3: a consent form submit button is grant, before submit', () => {
    const facts = { ...plain, submitter: true, form: form() };
    expect(
      classify({ mode: 'activate', name: 'Continue', role: 'button', facts, url: 'https://id.example/authorize' })
        .category,
    ).toBe('grant');
  });

  it('item 6: Enter in a text field with no form sends, unless it is a search field', () => {
    expect(classify({ mode: 'enter', name: 'Message', role: 'textbox', facts: field }).category).toBe('submit');
    expect(
      classify({ mode: 'enter', name: 'Search', role: 'searchbox', facts: { ...field, searchField: true } }).category,
    ).toBe(null);
    expect(classify({ mode: 'enter', name: 'Price', role: 'slider', facts: plain }).category).toBe(null);
  });

  it('item 7: "save" and "update" are submission vocabulary', () => {
    expect(classify({ mode: 'activate', name: 'Save changes', role: 'button', facts: plain }).category).toBe('submit');
    expect(classify({ mode: 'activate', name: 'Update profile', role: 'button', facts: plain }).category).toBe(
      'submit',
    );
    expect(classify({ mode: 'activate', name: '保存', role: 'button', facts: plain }).category).toBe('submit');
  });

  it('"create", "approve" and "reject" are submission vocabulary', () => {
    expect(activate('Create')).toBe('submit');
    expect(activate('Create issue')).toBe('submit');
    expect(activate('Approve')).toBe('submit');
    expect(activate('Reject')).toBe('submit');
    expect(activate('Reject all changes')).toBe('submit');
    expect(activate('创建')).toBe('submit');
    expect(activate('批准')).toBe('submit');
    expect(activate('驳回')).toBe('submit');
    expect(activate('Recreate')).toBeNull();
    // On a consent page, "Approve" is still a grant.
    expect(
      classify({ mode: 'activate', name: 'Approve', role: 'button', facts: plain, url: 'https://id.example/oauth' })
        .category,
    ).toBe('grant');
  });

  it("a cookie banner's refusal is not a write", () => {
    expect(activate('Reject all')).toBeNull();
    expect(activate('Reject All')).toBeNull();
    expect(activate('Reject cookies')).toBeNull();
    expect(activate('Reject non-essential cookies')).toBeNull();
    expect(activate('拒绝所有')).toBeNull();
    expect(activate('拒绝 Cookie')).toBeNull();
    // Only the word list is set aside: a refusal that submits its form still asks.
    expect(activate('Reject all', { submitter: true, form: form() })).toBe('submit');
  });

  it('account changes ask by default (mouse, toggle and Enter); cart/selection do not', () => {
    expect(activate('Change email')).toBe('submit');
    expect(activate('Change password')).toBe('submit');
    expect(activate('Save profile')).toBe('submit');
    expect(activate('Account settings')).toBe('submit');
    // A 2FA switch is a selection role but an account change: still gated.
    expect(
      classify({
        mode: 'activate',
        name: 'Two-factor authentication',
        role: 'switch',
        facts: { ...plain, tag: 'input', type: 'checkbox' },
      }).category,
    ).toBe('submit');
    // Enter submitting through an account-change default button is gated.
    expect(enter({ form: form({ defaultButton: { name: 'Change email', disabled: false } }) })).toBe('submit');
    // Cart add + cart selection remain ungated (compromise rule).
    expect(activate('Add to cart')).toBeNull();
  });

  it('Enter in a form whose default button is "Create" submits it', () => {
    expect(enter({ form: form({ defaultButton: { name: 'Create', disabled: false } }) })).toBe('submit');
  });
});

describe('P1-06: approval binds to material form values', () => {
  const facts = (amount: string): FormFacts => ({
    tag: 'button',
    type: 'submit',
    classes: '',
    isLink: false,
    submitter: true,
    field: false,
    money: '',
    textEntry: false,
    searchField: false,
    form: {
      method: 'post',
      action: 'https://shop.test/pay',
      search: false,
      fields: 2,
      blockingFields: 2,
      hasSubmitButton: true,
      defaultButton: { name: 'Pay', disabled: false },
      material: [
        { label: 'Recipient', value: 'Sam' },
        { label: 'Amount', value: amount },
        { label: 'Variant', value: '256 GB' },
      ],
    },
  });
  it('basis changes when the amount changes under the same button', () => {
    const judged = { category: 'pay' as const, reason: 'button "Pay"' };
    expect(basisOf(judged, 'activate', facts('50'))).not.toBe(basisOf(judged, 'activate', facts('500')));
    expect(basisOf(judged, 'activate', facts('50'))).toContain('Recipient=Sam');
    expect(basisOf(judged, 'activate', facts('50'))).toBe(basisOf(judged, 'activate', facts('50')));
  });
});
