// Stage 6 check (fixture): relay policy — remote chat/stop only, approvals
// panel-only, LAN-only URL, redacted audit, needs-panel forwarding.
import { defineCheck } from './registry';
import { relayAuditLine, relayEventFromPanel, validateRelayCommand, validateRelayUrl } from '@src/lumatrail/relay';

defineCheck({
  name: 'stage6-relay',
  title: 'Stage 6: desktop relay policy (fixture)',
  description: 'Remote chat/stop only; approvals refused; LAN URL; redacted audit.',
  async run() {
    const report: Record<string, boolean> = {};
    report.chatOk = validateRelayCommand({ type: 'chat', id: 'a1', text: 'hi' }).ok;
    report.stopOk = validateRelayCommand({ type: 'stop', id: 'a1' }).ok;
    report.approveRefused = !validateRelayCommand({ type: 'approve', id: 'a1', text: 'yes' }).ok;
    report.consentRefused = !validateRelayCommand({ type: 'consent', id: 'a1' }).ok;
    report.cloudRefused = !validateRelayUrl('https://relay.example.com').ok;
    report.lanOk = validateRelayUrl('http://192.168.1.5:8799').ok;
    report.auditRedacted = !relayAuditLine('chat', 'a1', 'akash@example.com').includes('akash@example.com');
    report.promptNeedsPanel = relayEventFromPanel('a1', { type: 'prompt' })?.type === 'needs-panel';
    const failed = Object.entries(report).filter(([, v]) => !v);
    if (failed.length) throw new Error(JSON.stringify(report));
    return report;
  },
});
