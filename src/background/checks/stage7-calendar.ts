// Calendar connector check: synthetic Google endpoints only (mock fetch +
// mock identity), real PKCE/vault/freebusy code paths. No real account.
import { defineCheck } from './registry';
import { connectGoogleCalendar, disconnectGoogleCalendar, queryFreeBusy } from '@src/extension/google-calendar';
import { calendarConnected } from '@src/store/google-calendar';
import { createVault, eraseVault, readVaultRecord } from '@src/store/vault';

defineCheck({
  name: 'stage7-calendar',
  title: 'Google Calendar free/busy connector (synthetic endpoints)',
  description: 'PKCE connect, vault tokens, busy-only query, revoke/disconnect.',
  async run() {
    const report: Record<string, boolean> = {};
    await eraseVault().catch(() => undefined);
    await createVault('synthetic-passphrase');
    const calls: string[] = [];
    const deps = {
      redirectUri: () => 'https://synthetic.chromiumapp.org/',
      launchAuth: async (url: string) => {
        const state = new URL(url).searchParams.get('state');
        report.pkce = new URL(url).searchParams.get('code_challenge_method') === 'S256';
        return `https://synthetic.chromiumapp.org/?code=synthetic-code&state=${state}`;
      },
      fetchFn: (async (input: string) => {
        calls.push(String(input));
        if (String(input).includes('/token'))
          return Response.json({
            access_token: 'synthetic-access',
            refresh_token: 'synthetic-refresh',
            expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/calendar.freebusy',
          });
        if (String(input).includes('freeBusy'))
          return Response.json({
            calendars: { primary: { busy: [{ start: '2026-12-26T10:00:00Z', end: '2026-12-26T11:00:00Z' }] } },
          });
        if (String(input).includes('/revoke')) return new Response(null, { status: 200 });
        return new Response(null, { status: 404 });
      }) as typeof fetch,
    };
    await connectGoogleCalendar('123-synthetic.apps.googleusercontent.com', deps);
    report.connected = await calendarConnected();
    const record = await readVaultRecord();
    report.tokensVaultOnly = !!record && !JSON.stringify(record).includes('synthetic-access');
    const out = await queryFreeBusy('2026-12-26T09:00:00Z', '2026-12-26T12:00:00Z', deps);
    report.busyOnly = out.includes('busy 2026-12-26T10:00') && !out.includes('synthetic-access');
    await disconnectGoogleCalendar(deps);
    report.revoked = calls.some(c => c.includes('/revoke'));
    report.disconnected = !(await calendarConnected());
    await eraseVault().catch(() => undefined);
    const failed = Object.entries(report).filter(([, v]) => !v);
    if (failed.length) throw new Error(JSON.stringify(report));
    return report;
  },
});
