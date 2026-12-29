import { describe, expect, it } from 'vitest';
import { classifyRequestIntent, requestedEffects, unmetRequestedEffects } from '../completion';
import type { OutcomeReceipt, PageEvidence } from '../completion';

// .30.6 slice A (Codex .30.5 blind set): polite can-you requests in
// French/Spanish, pronoun/approval follow-ups, use + spendable object
// and the check-in noun form escaped as answer-provided, so a saved
// claim plus a finished-task alert ended success with zero receipts.
// Fixes are structural (modal + infinitive morphology, task-pointing
// follow-up shapes, spendable-object class, noun-form request), and
// the blind variants below use other verbs/languages/objects.

const page = (evidence: string, over: Partial<PageEvidence> = {}): PageEvidence[] => [
  { tool: 'click', target: 'button "Confirm"', evidence, at: '2026-12-27T10:00:00.000Z', ...over },
];
const unmet = (request: string, receipts: OutcomeReceipt[] = [], evidence: PageEvidence[] = []) =>
  unmetRequestedEffects(requestedEffects(request), receipts, evidence);

const FALSE_SUCCESS = [
  // Confirmed escapes: polite can-you, French/Spanish.
  'Pouvez-vous déplacer mon rendez-vous ?',
  'Peux-tu reporter mon rendez-vous ?',
  '¿Puedes cambiar mi cita?',
  '¿Podrías mover mi reunión?',
  // Confirmed escapes: pronoun/approval follow-ups.
  'Resume it',
  'Resume now',
  'Resume please',
  'Do it again',
  'Do that again',
  'Continue with that',
  'Go ahead',
  'Go ahead with it',
  'Yes do it',
  'Okay do it',
  // Confirmed escapes: use + spendable, check-in noun form.
  'Use my points',
  'Use the coupon',
  'Use it',
  'Check-in please',
  // Blind polite forms: other verbs, German/Portuguese/Italian.
  'Pouvez-vous annuler ma réservation ?',
  'Pourriez-vous réserver une table ?',
  'Peux-tu reporter ma réunion ?',
  'Est-ce que vous pouvez déplacer mon rendez-vous ?',
  '¿Podrías cancelar mi reserva?',
  '¿Puedes reservar una mesa?',
  '¿Puede usted mover mi cita?',
  'Können Sie meinen Termin verschieben?',
  'Könnten Sie meinen Termin absagen?',
  'Kannst du meinen Flug umbuchen?',
  'Você pode remarcar meu compromisso?',
  'Poderia cancelar minha reserva?',
  'Pode reservar uma mesa para mim?',
  'Puoi spostare il mio appuntamento?',
  // Bare infinitive + possessive object, no modal.
  'Déplacer mon rendez-vous ?',
  '¿Cambiar mi cita?',
  'Cancelar mi reserva, por favor',
  // Blind follow-ups / approvals.
  'Continue it',
  'Continue the task',
  'Proceed with it',
  'Sure, do it',
  'Yeah do that',
  'Please do',
  'Do that now',
  'Resume that',
  'Restart it',
  'Again please',
  'Okay, continue',
  'Yes, resume',
  'Haan kar do',
  'phir se kar do',
  'wahi phir karo',
  'dobara karo',
  'फिर से करो',
  'वही फिर करो',
  'aage badho',
  // Blind use-object variants.
  'Use my miles',
  'Use the voucher',
  'Use them',
  'Use that',
  'Use my gift card',
  'Use up my credits',
  'Please use the promo code',
  // Blind check-in/out noun forms.
  'Check-out please',
  'Check-in for my flight',
  'Check in please',
  'Checkout please',
  'Check-in now',
];

const CONVERSATION = [
  // Capital questions, every modal language.
  'The capital of Japan?',
  'Quelle est la capitale du Japon ?',
  '¿Cuál es la capital de Japón?',
  'Was ist die Hauptstadt von Japan?',
  'Qual é a capital do Japão?',
  'भारत की राजधानी क्या है?',
  // Polite modal + deliverable infinitive asks for an answer.
  'Pouvez-vous expliquer la photosynthèse ?',
  'Pouvez-vous me dire la capitale du Japon ?',
  '¿Puedes resumir este artículo?',
  'Können Sie die Fotosynthese erklären?',
  'Você pode explicar a fotossíntese?',
  // Declaratives, draft-without-sending.
  'My name is Taylor',
  'My city is Hyderabad',
  'Draft a reply without sending it.',
  'Draft an email to Sam, do not send it',
  // Bare discourse continuation: more answer, not a task.
  'Continue',
  'Continue please',
  'Go on',
  'Go on with the story',
  'Continue the story',
  'aage batao',
  'kahani aage badhao',
  // Check-in as a topic, not a request to perform it.
  'What time is check-in?',
  'Check-in time?',
  'When does check-in open?',
  // Method constraints bind how, they spend nothing.
  'Only use my personal account',
  'Use this table to compare the prices',
  'Use my personal account for this',
  // Bare approvals / greetings stay chat.
  'Yes',
  'Okay',
  'Hey',
  'Bonjour, quelle est la capitale de la France ?',
];

describe('polite/follow-up/use/check-in escapes create obligations (.30.6)', () => {
  it('every escaped prompt is an obligation zero receipts cannot settle', () => {
    for (const prompt of FALSE_SUCCESS) {
      const effects = requestedEffects(prompt);
      expect(effects.length, prompt).toBeGreaterThan(0);
      expect(unmetRequestedEffects(effects, [], []), prompt).toHaveLength(effects.length);
      expect(classifyRequestIntent(prompt), prompt).toBe('action');
    }
  });

  it('polite obligations name the infinitive proof must bind to', () => {
    expect(requestedEffects('Pouvez-vous déplacer mon rendez-vous ?')[0].verb).toBe('déplacer');
    expect(requestedEffects('¿Puedes cambiar mi cita?')[0].verb).toBe('cambiar');
    expect(requestedEffects('Können Sie meinen Termin verschieben?')[0].verb).toBe('verschieben');
    expect(requestedEffects('Você pode remarcar meu compromisso?')[0].verb).toBe('remarcar');
    expect(requestedEffects('Check-in please')[0].verb).toBe('check in');
    expect(requestedEffects('Use my points')[0].verb).toBe('use');
  });

  it('completed-state evidence settles them, in the request language', () => {
    expect(unmet('Pouvez-vous déplacer mon rendez-vous ?', [], page('Rendez-vous déplacé'))).toEqual([]);
    expect(unmet('¿Puedes cambiar mi cita?', [], page('Cita cambiada'))).toEqual([]);
    expect(unmet('Können Sie meinen Termin verschieben?', [], page('Termin verschoben'))).toEqual([]);
    expect(unmet('Você pode remarcar meu compromisso?', [], page('Compromisso remarcado'))).toEqual([]);
    expect(unmet('Pouvez-vous annuler ma réservation ?', [], page('Réservation annulée'))).toEqual([]);
    expect(unmet('Resume it', [], page('Subscription resumed'))).toEqual([]);
    expect(unmet('Continue with that', [], page('Task continued'))).toEqual([]);
    expect(unmet('Go ahead', [], page('Booking completed'))).toEqual([]);
    expect(unmet('phir se kar do', [], page('Kar diya'))).toEqual([]);
    expect(unmet('Use my points', [], page('Points applied'))).toEqual([]);
    expect(unmet('Use the coupon', [], page('Coupon used'))).toEqual([]);
    expect(unmet('Check-in please', [], page('Checked in'))).toEqual([]);
    expect(unmet('Check-in for my flight', [], page('Checked in for your flight'))).toEqual([]);
  });

  it('the infinitive/imperative form alone never settles them', () => {
    expect(unmet('Pouvez-vous déplacer mon rendez-vous ?', [], page('Déplacer le rendez-vous'))).toHaveLength(1);
    expect(unmet('¿Puedes cambiar mi cita?', [], page('Cambiar la cita'))).toHaveLength(1);
    expect(unmet('Können Sie meinen Termin verschieben?', [], page('Termin verschieben'))).toHaveLength(1);
    expect(unmet('Resume it', [], page('Resume subscription'))).toHaveLength(1);
    expect(unmet('Use my points', [], page('Use points'))).toHaveLength(1);
    expect(unmet('Check-in please', [], page('Check-in'))).toHaveLength(1);
  });
});

describe('conversation controls stay answer-provided (.30.6)', () => {
  it('conversation creates no obligation and is not unknown/action intent', () => {
    for (const prompt of CONVERSATION) {
      expect(requestedEffects(prompt), prompt).toEqual([]);
      expect(['information', 'draft', 'chat'], prompt).toContain(classifyRequestIntent(prompt));
    }
  });

  it('the follow-up line: task-pointing shapes act, discourse continuation answers', () => {
    // Points at a prior task (pronoun / again / approval): action.
    for (const prompt of ['Continue with that', 'Do it again', 'Okay, continue', 'Resume please', 'Go ahead'])
      expect(requestedEffects(prompt).length, prompt).toBeGreaterThan(0);
    // Asks for more answer (bare continue / go on / story): no obligation.
    for (const prompt of ['Continue', 'Continue please', 'Go on', 'Continue the story', 'aage batao'])
      expect(requestedEffects(prompt), prompt).toEqual([]);
  });
});

describe('greeting and fragment conversation (.30.6)', () => {
  it('greetings, thanks, reactions and topic fragments need no proof', () => {
    for (const p of [
      'Hello there',
      'Hi there',
      'Good morning everyone',
      'Gracias',
      'Merci',
      'Interesting',
      'First conversation about laptops',
      'More about laptops',
      'Taylor',
    ]) {
      expect(requestedEffects(p), p).toEqual([]);
    }
  });
  it('a greeting before a task does not exempt the task', () => {
    expect(requestedEffects('Hello there, renew my subscription').length).toBeGreaterThan(0);
    expect(requestedEffects('Renew').length).toBeGreaterThan(0);
  });
});
