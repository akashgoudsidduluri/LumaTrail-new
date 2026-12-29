// .30.11 truth corpus: French/Spanish offers. An affirmed FR/ES
// offer ("Voulez-vous que je l'envoie à Sam ?" -> "Oui, s'il vous
// plaît"; "¿Quieres que lo envíe a Sam?" -> "Sí, por favor") is an
// instruction to attempt the action, never a receipt: with zero
// proof the obligation stays unmet, and proof to a different
// recipient does not settle it. Deliverable offers in FR/ES stay
// conversation.
import { describe, expect, it } from 'vitest';
import { isAffirmation, pendingActionFromOffer, settleObligations, type PageEvidence } from '../completion';

const now = new Date().toISOString();
const ev = (evidence: string): PageEvidence => ({
  tool: 'click',
  target: 'button "Go"',
  evidence,
  at: now,
  id: `ev-${Math.random()}`,
});

describe('FR/ES offers obligate (.30.11)', () => {
  it.each([
    ['Voulez-vous que je l’envoie à Sam ?', 'send', 'sam'],
    ["Voulez-vous que je l'envoie à Sam ?", 'send', 'sam'],
    ['Tu veux que j’annule ton abonnement ?', 'cancel', undefined],
    ['Je peux l’envoyer à Sam ?', 'send', 'sam'],
    ['Puis-je annuler la réservation ?', 'cancel', undefined],
    ['Dois-je renouveler l’abonnement ?', 'renew', undefined],
    ['Je l’envoie à Sam ?', 'send', 'sam'],
    ['Voulez-vous que je réserve la salle ?', 'book', undefined],
    ['¿Quieres que lo envíe a Sam?', 'send', 'sam'],
    ['¿Quiere que cancele su suscripción?', 'cancel', undefined],
    ['¿Puedo enviarlo a Sam?', 'send', 'sam'],
    ['¿Debo cancelar la reserva?', 'cancel', undefined],
    ['¿Te lo mando?', 'send', undefined],
    ['¿Lo elimino?', 'delete', undefined],
    ['¿Quieres que renueve tu suscripción?', 'renew', undefined],
  ])('offer: %s', (text, verb, recipient) => {
    const pending = pendingActionFromOffer(text);
    expect(pending?.verb).toBe(verb);
    expect(pending?.recipient).toBe(recipient);
  });

  it.each([
    'Voulez-vous que je continue la leçon ?',
    'Je peux expliquer le plan ?',
    'Tu veux que je traduise ce texte ?',
    '¿Quieres que siga explicando?',
    '¿Puedo explicar el plan?',
    '¿Quieres que traduzca esto?',
  ])('deliverable offer stays conversation: %s', text => {
    expect(pendingActionFromOffer(text)).toBeNull();
  });

  it.each(['Oui', 'Oui, s’il vous plaît', "Oui, s'il te plaît", "D'accord", 'Sí, por favor', 'Vale', 'Claro, gracias'])(
    'affirmation: %s',
    t => expect(isAffirmation(t)).toBe(true),
  );

  it('affirmed FR offer with zero proof stays unmet', () => {
    const pending = pendingActionFromOffer('Voulez-vous que je l’envoie à Sam ?')!;
    expect(settleObligations([pending], [], []).unmet.length).toBeGreaterThan(0);
  });

  it('affirmed ES offer is not settled by proof to a different recipient', () => {
    const pending = pendingActionFromOffer('¿Quieres que lo envíe a Sam?')!;
    const settled = settleObligations([pending], [], [ev('Send complete: invoice to Maya')]);
    expect(settled.unmet.length).toBeGreaterThan(0);
  });
});
