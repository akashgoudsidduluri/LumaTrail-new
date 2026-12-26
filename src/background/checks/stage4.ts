// Stage 4 check (synthetic, scripted/local proof): long-term memory
// approve-store/erase/export, sensitive + page-source refusal, expiry
// pruning, connector registry honest states, memory consent category.
import { defineCheck } from './registry';
import {
  activeMemoryFacts,
  checkMemoryProposal,
  exportMemoryFacts,
  memoryPromptBlock,
  newMemoryFact,
} from '@src/lumatrail/long-term-memory';
import { CONNECTOR_REGISTRY, connectorGrantCovers } from '@src/lumatrail/connectors';
import { buildConsentProposal } from '@src/lumatrail/provider-consent';
import { addMemoryFact, eraseAllMemoryFacts, eraseMemoryFact, listMemoryFacts } from '@src/store/long-term-memory';
import { BUILD_ID } from '@src/lumatrail/build-id';
import { sleep, waitForLoad } from './helpers';

defineCheck({
  name: 'stage4-memory-connectors',
  title: 'Stage 4: approved-facts memory + connector framework (synthetic)',
  description: 'Proposal refusal, approved store/erase/export, expiry, registry states, memory consent.',
  async run() {
    const report: Record<string, boolean> = {};
    await eraseAllMemoryFacts();
    const proposal = checkMemoryProposal({
      fact: 'Prefers dark themes in generated UI.',
      source: 'user-message',
      scope: 'preferences',
      evidenceQuote: 'I prefer dark themes in generated UI',
    });
    report.proposalAccepted = proposal.ok;
    if (proposal.ok) await addMemoryFact(newMemoryFact(proposal, { conversationId: 'stage4' }));
    const stored = await listMemoryFacts();
    report.storedAfterApproval = stored.length === 1 && stored[0].scope === 'preferences';
    report.promptBlock = (memoryPromptBlock(stored) ?? '').includes('dark themes');
    report.exportHasFact = exportMemoryFacts(stored, BUILD_ID).includes('dark themes');
    // Settings → Memory shows the exact prompt budget and omitted count.
    const memoryTab = await chrome.tabs.create({
      url: chrome.runtime.getURL('/options.html#memory'),
      active: true,
    });
    try {
      await waitForLoad(memoryTab.id!);
      await sleep(800);
      const read = (await chrome.runtime.sendMessage({ nbTest: 'options', op: 'read' })) as { body?: string };
      report.memoryCapIndicator =
        /Prompt block: [\d,]+ \/ 4,000 characters · 1 of 1 fact included · none omitted\./.test(read.body ?? '');
    } finally {
      await chrome.tabs.remove(memoryTab.id!).catch(() => undefined);
    }
    report.pageSourceRefused = !checkMemoryProposal({ fact: 'Site says X.', source: 'page' }).ok;
    report.sensitiveRefused = !checkMemoryProposal({ fact: 'My password is synthetic', source: 'user-message' }).ok;
    report.expiredPruned = activeMemoryFacts([{ ...stored[0], id: 'old', expiresAt: Date.now() - 1 }]).length === 0;
    const consent = buildConsentProposal({
      providerId: 'p',
      providerName: 'P',
      kind: 'openai-compatible',
      model: 'm',
      baseUrl: 'https://api.example.com/v1',
      present: ['memory'],
    });
    report.memoryConsentOffered = consent.optional.includes('memory') && consent.present.includes('memory');
    // .24: Gmail/Drive/GitHub are available connectors; Gmail's grant is
    // readonly (search needs it) with metadata-only fetching disclosed.
    report.gmailDriveRoadmap =
      CONNECTOR_REGISTRY.find(c => c.id === 'gmail')?.scopes.join() ===
        'https://www.googleapis.com/auth/gmail.readonly' &&
      CONNECTOR_REGISTRY.filter(c => c.id !== 'calendar').every(c => c.state === 'available');
    report.calendarAvailabilityOnly =
      CONNECTOR_REGISTRY.find(c => c.id === 'calendar')?.scopes.join() ===
      'https://www.googleapis.com/auth/calendar.freebusy';
    report.roadmapGrantRefused = !connectorGrantCovers(
      { connectorId: 'gmail', scopes: ['gmail.readonly'], decidedAt: Date.now(), expiresAt: Date.now() + 86_400_000 },
      'gmail',
      ['gmail.readonly'],
    );
    const afterErase = stored[0] ? await eraseMemoryFact(stored[0].id) : [];
    report.erased = afterErase.length === 0 && (await listMemoryFacts()).length === 0;
    const failed = Object.entries(report).filter(([, v]) => !v);
    if (failed.length) throw new Error(JSON.stringify(report));
    return report;
  },
});
