// Google Calendar connector storage: client ID is a public identifier
// (plain storage, user-supplied, no secret exists); tokens are vault-only.
import type { CalendarTokens } from '../lumatrail/google-calendar';
import { vaultPut, vaultRemove, vaultSession, readVaultRecord } from './vault';

export const CALENDAR_CLIENT_KEY = 'lt.connector.googleCalendar.clientId';
export const CALENDAR_TOKENS_ENTRY = 'connector:google-calendar:tokens';

export async function getCalendarClientId(): Promise<string> {
  const got = await chrome.storage.local.get(CALENDAR_CLIENT_KEY);
  return typeof got[CALENDAR_CLIENT_KEY] === 'string' ? got[CALENDAR_CLIENT_KEY] : '';
}
export async function setCalendarClientId(clientId: string): Promise<void> {
  if (clientId.trim()) await chrome.storage.local.set({ [CALENDAR_CLIENT_KEY]: clientId.trim() });
  else await chrome.storage.local.remove(CALENDAR_CLIENT_KEY);
}
/** Connected = vault holds tokens (entry name only; values stay encrypted). */
export async function calendarConnected(): Promise<boolean> {
  const record = await readVaultRecord();
  return !!record?.entryNames.includes(CALENDAR_TOKENS_ENTRY);
}
export function readCalendarTokens(): CalendarTokens | null {
  const raw = vaultSession.get(CALENDAR_TOKENS_ENTRY); // throws when locked
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CalendarTokens;
  } catch {
    return null;
  }
}
export async function writeCalendarTokens(tokens: CalendarTokens): Promise<void> {
  await vaultPut(CALENDAR_TOKENS_ENTRY, JSON.stringify(tokens));
}
/** True only when tokens are actually gone. Locked vault = false:
 *  the encrypted entry remains and the connector still reads connected. */
export async function clearCalendarTokens(): Promise<boolean> {
  if (!vaultSession.unlocked) return false;
  await vaultRemove(CALENDAR_TOKENS_ENTRY);
  return !(await calendarConnected());
}
