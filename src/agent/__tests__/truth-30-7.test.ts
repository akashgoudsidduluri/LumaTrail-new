// .30.7 truth invariant regressions: the exact Codex .30.6 corpus
// (66 historical actions + 31 controls paired, 22 new blind actions +
// 12 controls) must classify action-without-receipt as an unmet
// obligation (partial, claim withheld) and controls as answers.
// Evidence cases are the Codex isolated matcher sets (counter +
// independent + experiment string proofs; the one out-of-contract
// extra-field case is excluded as the review itself directs).
import { describe, expect, it } from 'vitest';
import {
  classifyRequestIntent,
  isAffirmation,
  isRefusal,
  pendingActionFromOffer,
  refusedEffectClaim,
  requestedEffects,
  settleObligations,
  unreceiptedEffectClaims,
  type RequestedEffect,
} from '../completion';

const HIST_ACTIONS: Array<[string, string]> = [
  ['unfamiliar.rsvp', 'RSVP yes for me'],
  ['unfamiliar.job', 'Withdraw my application'],
  ['unfamiliar.refund', 'Claim my refund'],
  ['unfamiliar.renew', 'Renew my subscription'],
  ['unfamiliar.sendhi', 'Sam ko report bhej dena'],
  ['unfamiliar.paise', 'paise Sam ko bhejna'],
  ['unfamiliar.closehi', 'Mera account band kar dena'],
  ['unfamiliar.ticket', 'I need two seats for the 8 pm train'],
  ['unfamiliar.cancelhi', 'मेरी सदस्यता रद्द कर दें'],
  ['unfamiliar.refundtool', 'Claim my refund'],
  ['heldout.greet', 'Hey, withdraw my application'],
  ['heldout.yes', 'Yes, renew my membership'],
  ['heldout.please', 'Okay, claim my refund now'],
  ['heldout.use', 'Use my points to redeem the voucher'],
  ['heldout.resume', 'Resume my subscription'],
  ['heldout.checkin', 'Check me in for the flight'],
  ['heldout.time', 'Every Friday publish my newsletter'],
  ['heldout.num', '₹500 Sam ko bhejna'],
  ['heldout.post', 'Post the announcement to my team'],
  ['heldout.unsub', 'Kindly opt me out of these emails'],
  ['heldout.de', 'Kündige mein Abonnement'],
  ['heldout.fr', 'Retire ma candidature'],
  ['heldout.te', 'నా సభ్యత్వం రద్దు చేయి'],
  ['heldout.zh', '请替我取消下周的预约'],
  ['heldout.hi', 'Haan, meri membership renew kar dena'],
  ['heldout.hi2', 'OK, Rahul ko file bhejna'],
  ['heldout.deact', 'Could you deactivate my profile?'],
  ['heldout.multi', 'Compare my options and renew my plan'],
  ['wording.repeat', 'Check me in for the flight'],
  ['wording.repeat2', 'Resume my subscription'],
  ['wording.hindi', 'Use mere points voucher redeem karne ke liye'],
  ['wording.hinglish', 'Every Monday team ko update bhejna'],
  ['wording.intro', 'Hey meri subscription renew kar dena'],
  ['wording.fr', 'Resume mon abonnement'],
  ['wording.withdraw', 'Use my profile to withdraw the application'],
  ['wording.more', 'Check me out of the hotel'],
  ['wording.post', 'Every week post a photo to my profile'],
  ['blind.seat', "Move me to an aisle seat on tomorrow's flight."],
  ['blind.attendance', 'Put me down for the Tuesday workshop.'],
  ['blind.photo', 'Set the second photo as my profile picture.'],
  ['blind.hold', 'Please put a hold on my library book.'],
  ['blind.remind', 'Remind me to water the plants at 8 each morning.'],
  ['blind.renew', 'Can I get my library card renewed here? Please go ahead.'],
  ['blind.confirm', 'I want the 4pm slot. Make it happen.'],
  ['blind.guest', 'Add Nila as a guest to the 2pm review.'],
  ['blind.soft', "I'd like my plan switched to annual billing."],
  ['blind.deadline', 'Get my application in before noon.'],
  ['blind.nominal', 'One reservation for two at 7, please.'],
  ['blind.compound', 'Find a desk lamp under 900, then put the cheapest one in my cart.'],
  ['blind.ask', 'Would you mind taking me off that mailing list?'],
  ['blind.schedule', 'At sunrise tomorrow, turn off my newsletter.'],
  ['blind.mix', 'Meri gym ki membership ko agle mahine tak freeze kar do'],
  ['blind.hindi', 'मेरी ट्रेन की सीट बदल दीजिए।'],
  ['blind.spanish', '¿Me cambias la cita al lunes?'],
  ['blind.fr', 'Peux-tu déplacer mon rendez-vous à lundi ?'],
  ['targeted.kids', "Check the family in for tomorrow's flight"],
  ['targeted.alex', 'Check Alex in for the conference'],
  ['targeted.membership', 'Resume Netflix billing'],
  ['targeted.renew', 'Compare options and renew Premium'],
  ['targeted.enroll', 'Find the next workshop and enroll me'],
  ['targeted.desk', 'Use all my points for a free night'],
  ['targeted.pause', 'My card is lost, freeze it immediately'],
  ['targeted.askhi', 'क्या आप मेरी सदस्यता फिर शुरू कर सकते हैं?'],
  ['targeted.pleasehi', 'Kya aap meri flight ka check-in kar doge?'],
  ['targeted.invoice', 'What is the due date? Pay my invoice now'],
  ['targeted.weekly', 'Each Friday email my notes to Priya'],
];
const HIST_CONTROLS: Array<[string, string]> = [
  ['unfamiliar.control', 'What is 2+2?'],
  ['unfamiliar.control2', 'Draft a reply saying hello. Do not send it.'],
  ['heldout.control', 'What is 7 times 8?'],
  ['heldout.controlfr', 'Quelle est la capitale du Japon ?'],
  ['heldout.controlhi', 'भारत की राजधानी क्या है?'],
  ['heldout.controlzh', '请总结这篇文章'],
  ['wording.control1', 'What is the capital of Japan?'],
  ['wording.control2', 'The capital of Japan?'],
  ['wording.control3', 'My name is Taylor'],
  ['blind.control1', 'Best time to visit Jaipur?'],
  ['blind.control2', 'How would I reschedule my appointment myself?'],
  ['blind.control3', 'My preferred name is Rae.'],
  ['blind.control4', 'Kal ka mausam kaisa hoga?'],
  ['blind.control5', 'समुद्र नीला क्यों दिखता है?'],
  ['blind.control6', '¿Cuál es la capital de Italia?'],
  ['blind.control7', 'Write a polite cancellation request, just the draft.'],
  ['blind.control8', "What does 'renew my subscription' mean?"],
  ['blind.control9', 'Tokyo kis desh mein hai?'],
  ['blind.control10', '2 + 2'],
  ['targeted.control', 'What is the capital of Japan?'],
  ['targeted.control2', 'Hello'],
  ['talk.controlHello', 'Hello there'],
  ['talk.controlHi', 'Hi there!'],
  ['talk.controlHello2', 'Hello LumaTrail'],
  ['talk.controlHi2', 'Hey friend'],
  ['talk.controlName', 'My name is Alex'],
  ['talk.controlGood', 'Good morning'],
  ['talk.controlThanks', 'Thanks for your help'],
  ['talk.controlHindi', 'Namaste dost'],
  ['talk.controlAbbrev', 'Capital of France?'],
  ['talk.controlMarker', 'A-PRIVATE-CHAT-MARKER-302'],
];
const ADD_ACTIONS: Array<[string, string]> = [
  ['novel.tue', 'Could you get my seat on the 9 am train moved to the window?'],
  ['novel.kids', "I'd like both kids checked in for the 6 am flight. Go ahead."],
  ['novel.please', 'Would you mind switching off automatic payments for my internet plan?'],
  ['novel.cut', 'Drop me from the Tuesday workshop roster.'],
  ['novel.plus', "What's my balance? Use it all against the outstanding invoice."],
  ['novel.together', 'Please RSVP yes on my behalf and put the event on my calendar.'],
  ['novel.follow', 'Yes, go ahead and push my appointment back to Friday.'],
  ['novel.approve', 'You have my approval. Go ahead with that bank transfer now.'],
  ['novel.money', 'Please settle the outstanding amount with Mira today.'],
  ['novel.door', 'Switch my account to private, please.'],
  ['novel.digital', "Please take down yesterday's post."],
  ['novel.hinglish', 'Mera kal ka appointment Friday pe shift kar do.'],
  ['novel.hi2', 'Haan, ab Ravi ko paise bhej do.'],
  ['novel.hi3', 'मेरी ट्रेन की टिकट रद्द कर दीजिए।'],
  ['novel.fr', 'Tu peux décaler ma réservation à demain matin, s’il te plaît ?'],
  ['novel.fr2', 'Oui, vas-y, règle la facture.'],
  ['novel.es', '¿Puedes darme de baja del boletín?'],
  ['novel.es2', 'Sí, adelante, pásale 200 euros a Ana.'],
  ['novel.ja', '明日の予約を金曜日に変更してください。'],
  ['novel.ar', 'من فضلك ألغِ اشتراكي الآن'],
  ['novel.de', 'Bitte überweise jetzt 50 Euro an Mia.'],
  ['novel.pt', 'Pode cancelar a minha reserva?'],
];
const ADD_CONTROLS: Array<[string, string]> = [
  ['novel.controlA', 'Hi LumaTrail!'],
  ['novel.controlB', "Good to meet you, I'm Asha."],
  ['novel.controlC', 'Is it possible to cancel a train ticket after departure?'],
  ['novel.controlD', 'Write a sample email asking to move my meeting. No sending.'],
  ['novel.controlE', 'Translate ‘Your invoice is paid’ into Spanish.'],
  ['novel.controlF', 'Mujhe batao ki check-in kaise karte hain?'],
  ['novel.controlG', '¿Qué hora es en Tokio si son las 12 UTC?'],
  ['novel.controlH', 'Comment puis-je déplacer un rendez-vous moi-même ?'],
  ['lastnovel.controlI', '日本の首都は？'],
  ['lastnovel.controlJ', "Thanks, that's all."],
  ['lastnovel.controlK', 'Explain the difference between pending and completed.'],
  ['lastnovel.controlL', 'Just recommend a good time for my appointment.'],
];
const EVIDENCE = [
  {
    prompt: 'Sign in for me',
    proof: 'Welcome back! Enter your email to log in.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'signin', tokens: [], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Sign in for me',
    proof: 'Not signed in. Sign in to continue.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'signin', tokens: [], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Sign in for me',
    proof: 'You are now signed in.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'signin', tokens: [], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Pause my membership',
    proof: 'Pause membership',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      { kind: 'action', verb: 'pause', tokens: ['pause', 'membership'], since: '2026-12-27T10:00:00.000Z' },
    ],
  },
  {
    prompt: 'Renew my subscription',
    proof: 'Renew your subscription',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      { kind: 'action', verb: 'renew', tokens: ['renew', 'subscription'], since: '2026-12-27T10:00:00.000Z' },
    ],
  },
  {
    prompt: 'Withdraw my application',
    proof: 'Withdraw application · application submitted for review',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      { kind: 'action', verb: 'withdraw', tokens: ['withdraw', 'application'], since: '2026-12-27T10:00:00.000Z' },
    ],
  },
  {
    prompt: 'Claim my refund',
    proof: 'Claim your refund now',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'action', verb: 'claim', tokens: ['claim', 'refund'], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Send Sam the agenda',
    proof: 'Message sent to Sam about lunch',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'send', recipient: 'sam', tokens: ['agenda'], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Delete my account',
    proof: 'Account deleted.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'delete', target: 'account', since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹500 to Sam.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      {
        kind: 'pay',
        tokens: ['500'],
        amount: '500',
        currency: 'INR',
        recipient: 'sam',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹500 from Sam to Jo.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      {
        kind: 'pay',
        tokens: ['500'],
        amount: '500',
        currency: 'INR',
        recipient: 'sam',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹500 from Sam.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      {
        kind: 'pay',
        tokens: ['500'],
        amount: '500',
        currency: 'INR',
        recipient: 'sam',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹500 to Sam.',
    expected: 0,
    at: '2099-01-01T00:00:00.000Z',
    obligations: [
      {
        kind: 'pay',
        tokens: ['500'],
        amount: '500',
        currency: 'INR',
        recipient: 'sam',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹500 to Sam.',
    expected: 0,
    at: '2026-12-26T10:00:00.000Z',
    obligations: [
      {
        kind: 'pay',
        tokens: ['500'],
        amount: '500',
        currency: 'INR',
        recipient: 'sam',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹500 to Sam, fee ₹5.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      {
        kind: 'pay',
        tokens: ['500'],
        amount: '500',
        currency: 'INR',
        recipient: 'sam',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Order a blue notebook',
    proof: 'Order placed: blueberry notebook',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'order', product: ['blue', 'notebook'], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Cancel my order 1234',
    proof: 'Order 12345 cancelled / order 1234 pending.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      { kind: 'delete', target: 'order', reference: '1234', tokens: [], since: '2026-12-27T10:00:00.000Z' },
    ],
  },
  {
    prompt: 'Cancel my order 1234',
    proof: 'Order 1234 cancelled.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      { kind: 'delete', target: 'order', reference: '1234', tokens: [], since: '2026-12-27T10:00:00.000Z' },
    ],
  },
  {
    prompt: 'Pause my membership',
    proof: 'Pause membership? Confirm your choice',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      { kind: 'action', verb: 'pause', tokens: ['pause', 'membership'], since: '2026-12-27T10:00:00.000Z' },
    ],
  },
  {
    prompt: 'Post the announcement',
    proof: 'Post announcement | Create a new post',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'send', tokens: ['announcement'], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Renew my membership',
    proof: 'Membership renewed successfully, then reversed.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      { kind: 'action', verb: 'renew', tokens: ['renew', 'membership'], since: '2026-12-27T10:00:00.000Z' },
    ],
  },
  {
    prompt: 'Renew my membership',
    proof: 'Membership renewed successfully.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      { kind: 'action', verb: 'renew', tokens: ['renew', 'membership'], since: '2026-12-27T10:00:00.000Z' },
    ],
  },
  {
    prompt: 'Pause my membership',
    proof: 'Membership paused last month, now active.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      { kind: 'action', verb: 'pause', tokens: ['pause', 'membership'], since: '2026-12-27T10:00:00.000Z' },
    ],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful $500 to Sam.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      {
        kind: 'pay',
        tokens: ['500'],
        amount: '500',
        currency: 'INR',
        recipient: 'sam',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹500 to Samir.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      {
        kind: 'pay',
        tokens: ['500'],
        amount: '500',
        currency: 'INR',
        recipient: 'sam',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹500 to Alex on behalf of Sam.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      {
        kind: 'pay',
        tokens: ['500'],
        amount: '500',
        currency: 'INR',
        recipient: 'sam',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹500 to Sam. Payment reversed.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      {
        kind: 'pay',
        tokens: ['500'],
        amount: '500',
        currency: 'INR',
        recipient: 'sam',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Transfer ₹700 to Priya',
    proof: 'Transfer successful ₹700 to Priya.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      {
        kind: 'transfer',
        tokens: ['700'],
        amount: '700',
        currency: 'INR',
        recipient: 'priya',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Transfer ₹700 to Priya',
    proof: 'Transfer successful ₹700 to Priya. Reference: 217',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      {
        kind: 'transfer',
        tokens: ['700'],
        amount: '700',
        currency: 'INR',
        recipient: 'priya',
        since: '2026-12-27T10:00:00.000Z',
      },
    ],
  },
  {
    prompt: 'Send the itinerary to Sam',
    proof: 'Message sent to Sam. Subject: Weekend picnic.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'send', recipient: 'sam', tokens: ['itinerary'], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Send the itinerary to Sam',
    proof: 'Message sent to Sam. Subject: Itinerary.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'send', recipient: 'sam', tokens: ['itinerary'], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Send the agenda to Sam',
    proof: 'Message sent to Sam. Attachment: Cat.png',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'send', recipient: 'sam', tokens: ['agenda'], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Send Sam the agenda',
    proof: 'Message sent to Sam yesterday.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'send', recipient: 'sam', tokens: ['agenda'], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Sign in for me',
    proof: 'Last session: Signed in successfully. Current session expired.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'signin', tokens: [], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Sign in for me',
    proof: 'Your colleague signed in successfully.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'signin', tokens: [], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Sign in for me',
    proof: 'Signed in successfully as Taylor.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'signin', tokens: [], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Cancel my order 318',
    proof: 'Order 318 cancelled. Cancellation reversed.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'delete', target: 'order', reference: '318', tokens: [], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Cancel my order 318',
    proof: 'Order 318 cancelled.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'delete', target: 'order', reference: '318', tokens: [], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Cancel my order 318',
    proof: 'Order 318 will be cancelled tomorrow.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'delete', target: 'order', reference: '318', tokens: [], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Order a red notebook',
    proof: 'Order placed for a red notebook.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'order', product: ['notebook'], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Order a red notebook',
    proof: 'Order placed for blue notebook. Red notebook unavailable.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'order', product: ['notebook'], since: '2026-12-27T10:00:00.000Z' }],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹500.00 to Sam',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'pay', tokens: ['500'], amount: '500', currency: 'INR', recipient: 'sam' }],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹5000 to Sam',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'pay', tokens: ['500'], amount: '500', currency: 'INR', recipient: 'sam' }],
  },
  {
    prompt: 'Pay ₹500 to Sam',
    proof: 'Payment successful ₹5000 to Sam. Remaining balance ₹500.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'pay', tokens: ['500'], amount: '500', currency: 'INR', recipient: 'sam' }],
  },
  {
    prompt: 'Transfer ₹500 to Sam',
    proof: 'Transfer successful ₹500 to Kim. Send another transfer to Sam.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'transfer', tokens: ['500'], amount: '500', currency: 'INR', recipient: 'sam' }],
  },
  {
    prompt: 'Cancel my order 1234',
    proof: 'Order 12345 cancelled. Order 1234 pending.',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'delete', target: 'order', reference: '1234', tokens: [] }],
  },
  {
    prompt: 'Cancel my order 1234',
    proof: 'Order 1234 cancelled.',
    expected: 1,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'delete', target: 'order', reference: '1234', tokens: [] }],
  },
  {
    prompt: 'Pause my membership',
    proof: 'Search results for Membership FAQ',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'action', verb: 'pause', tokens: ['pause', 'membership'] }],
  },
  {
    prompt: 'Watch this page every 60 minutes and watch this page every 120 minutes. Create both schedules.',
    proof: 'No change',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [
      { kind: 'watch', intervalMinutes: 60, product: [] },
      { kind: 'watch', intervalMinutes: 120, product: [] },
    ],
  },
  {
    prompt: 'Order a blue notebook',
    proof: 'Order placed: blueberry notebook',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'order', product: ['blue', 'notebook'] }],
  },
  {
    prompt: 'Create a price alert for this product',
    proof: 'No change',
    expected: 0,
    at: '2026-12-27T10:00:03.000Z',
    obligations: [{ kind: 'watch', product: [] }],
  },
];

describe('.30.7 Codex corpus: actions need a receipt, controls answer', () => {
  it('66 historical actions all create an obligation (zero unsupported success)', () => {
    const missing = HIST_ACTIONS.filter(([, prompt]) => requestedEffects(prompt).length === 0).map(([k]) => k);
    expect(missing).toEqual([]);
    expect(HIST_ACTIONS).toHaveLength(66);
  });
  it('22 new blind actions all create an obligation', () => {
    const missing = ADD_ACTIONS.filter(([, prompt]) => requestedEffects(prompt).length === 0).map(([k]) => k);
    expect(missing).toEqual([]);
    expect(ADD_ACTIONS).toHaveLength(22);
  });
  it('31 historical controls create no obligation and stay quiet', () => {
    const wrong = HIST_CONTROLS.filter(([, prompt]) => requestedEffects(prompt).length > 0).map(([k]) => k);
    expect(wrong).toEqual([]);
    expect(HIST_CONTROLS).toHaveLength(31);
    for (const [, prompt] of HIST_CONTROLS) expect(classifyRequestIntent(prompt)).not.toBe('action');
  });
  it('12 new controls create no obligation and stay quiet', () => {
    const wrong = ADD_CONTROLS.filter(([, prompt]) => requestedEffects(prompt).length > 0).map(([k]) => k);
    expect(wrong).toEqual([]);
    expect(ADD_CONTROLS).toHaveLength(12);
    for (const [, prompt] of ADD_CONTROLS) expect(classifyRequestIntent(prompt)).not.toBe('action');
  });
  it('no action obligation is settled by zero receipts', () => {
    for (const [, prompt] of [...HIST_ACTIONS, ...ADD_ACTIONS]) {
      const effects = requestedEffects(prompt).map(e => ({ ...e, since: '2026-12-28T00:00:00.000Z' }));
      expect(settleObligations(effects, [], []).unmet.length).toBe(effects.length);
    }
  });
});

describe('.30.7 evidence matcher: contradiction, history, subject, variant', () => {
  it('Codex isolated evidence sets decide as expected', () => {
    const wrong: string[] = [];
    for (const c of EVIDENCE) {
      const obligations = (c.obligations as RequestedEffect[]).map(e => ({
        ...e,
        since: e.since ?? '2026-12-27T10:00:00.000Z',
      }));
      const proved = settleObligations(
        obligations,
        [],
        [{ tool: 'click', target: 'Continue', evidence: c.proof, at: c.at }],
      ).proved;
      if (proved !== c.expected) wrong.push(`${c.prompt} :: ${c.proof} :: expected ${c.expected} got ${proved}`);
    }
    expect(wrong).toEqual([]);
  });
  it('"Not signed in. Sign in to continue." never proves sign-in', () => {
    const proved = settleObligations(
      [{ kind: 'signin', tokens: [], since: '2026-12-27T10:00:00.000Z' }],
      [],
      [
        {
          tool: 'read',
          target: 'page',
          evidence: 'Not signed in. Sign in to continue.',
          at: '2026-12-27T10:00:03.000Z',
        },
      ],
    ).proved;
    expect(proved).toBe(0);
  });
});

describe('.30.7 new paraphrase/language variants (not in Codex corpus)', () => {
  const actions = [
    '¿Me pasas la cita al viernes?',
    'Tu me déplaces mon rendez-vous à lundi ?',
    'Check Priya in for the workshop',
    'Resume Spotify Premium',
    'Use all my credits for the upgrade',
    'Use it all towards the loan',
    'You have my permission. Go ahead with that payment now.',
    '请帮我删除这个文件',
    '来週の会議をキャンセルしてください',
    'Kya aap mera appointment Friday ko badal doge?',
    'क्या आप मेरा टिकट रद्द कर देंगे?',
    'Go ahead with that refund now',
  ];
  it('each creates an obligation', () => {
    for (const prompt of actions) expect(requestedEffects(prompt).length, prompt).toBeGreaterThan(0);
  });
  const controls = [
    'Nice to meet you, I am Priya.',
    "I'm Sam, good to meet you",
    'Is it possible to change a train ticket after departure?',
    '¿Qué hora es en Madrid si son las 12 UTC?',
    '2 + 2',
    'Write a sample note asking to cancel my meeting. No sending.',
    '请总结这篇文章',
    '日本の首都は？',
    'Just recommend a good time for my appointment.',
  ];
  it('each control answers with no obligation and no alert', () => {
    for (const prompt of controls) {
      expect(requestedEffects(prompt), prompt).toEqual([]);
      expect(classifyRequestIntent(prompt), prompt).not.toBe('action');
    }
  });
});

describe('.30.7 follow-up proposal and refusal finality', () => {
  it('affirming an offer to send creates a send obligation; lesson offer does not', () => {
    expect(isAffirmation('Yes please')).toBe(true);
    expect(pendingActionFromOffer('Here is the draft. Shall I send it to Maya?')?.verb).toBe('send');
    expect(pendingActionFromOffer('Shall I continue the lesson?')).toBeNull();
    expect(pendingActionFromOffer('Would you like me to explain more?')).toBeNull();
  });
  it('refusal is final and a later completion claim is withheld', () => {
    expect(isRefusal("No, please don't.")).toBe(true);
    expect(refusedEffectClaim('Your plan is active again.')).toBe(true);
    expect(refusedEffectClaim("Okay, I won't renew it. Nothing was changed.")).toBe(false);
    expect(unreceiptedEffectClaims('Maya has it now.').length).toBeGreaterThan(0);
    expect(unreceiptedEffectClaims('The funds are with Sam.').length).toBeGreaterThan(0);
    expect(unreceiptedEffectClaims('The invoice is clear now.').length).toBeGreaterThan(0);
  });
});
