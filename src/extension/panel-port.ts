// The worker's end of the panel protocol. Only the extension's own panel page may connect: there is no external
// listener, and a port from anything else is closed at once.
import { PANEL_PORT_NAME } from '@src/ui/protocol';
import type { PanelCommand, PanelEvent } from '@src/ui/protocol';
import type { PanelConnection, RunManager } from './run-manager';
import { observeCommand } from './analytics';

/**
 * Commands that must not wait behind queued work (.30 P1-1): an answer to a
 * card (a queued command may be waiting for that very card), and Stop /
 * revoke-consent. A standalone `/compact` is awaited by the queue, so a
 * queued Stop reached the abort controller only after the summary had
 * already committed — Stop looked live and changed nothing. Interrupts run
 * at once; the in-flight command sees its abort signal and writes nothing.
 */
const INTERRUPTS = new Set<PanelCommand['type']>(['answer', 'stop', 'revoke-consent']);

/**
 * Queued-but-not-started commands a Stop cancels for its conversation: a
 * `/compact` that has not begun must not start after the user stopped it,
 * and Continue/Resume must not relaunch a run the user just stopped. A
 * queued `send` is kept — it is the user's message, typed before Stop, and
 * dropping it would lose their words; it runs once the stopped work unwinds.
 */
const CANCELLED_BY_STOP = new Set<PanelCommand['type']>(['compact', 'continue', 'resume']);

/**
 * One panel's command queue: commands run in order, so a send that follows
 * a subscribe sees its result, except interrupts, which jump the queue.
 * Exported for tests; `run` must not reject (the caller logs and reports).
 */
export function createPanelQueue(run: (command: PanelCommand) => Promise<void>): (command: PanelCommand) => void {
  let queue: Promise<void> = Promise.resolve();
  const waiting: Array<{ command: PanelCommand; cancelled: boolean }> = [];
  return command => {
    if (INTERRUPTS.has(command.type)) {
      if (command.type === 'stop' || command.type === 'revoke-consent') {
        for (const entry of waiting)
          if (
            CANCELLED_BY_STOP.has(entry.command.type) &&
            'conversationId' in entry.command &&
            entry.command.conversationId === command.conversationId
          )
            entry.cancelled = true;
      }
      void run(command);
      return;
    }
    const entry = { command, cancelled: false };
    waiting.push(entry);
    queue = queue.then(async () => {
      waiting.splice(waiting.indexOf(entry), 1);
      if (!entry.cancelled) await run(command);
    });
  };
}

export function listenForPanels(manager: RunManager): void {
  const panelUrl = chrome.runtime.getURL('/sidepanel.html');
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== PANEL_PORT_NAME) return;
    if (port.sender?.id !== chrome.runtime.id || !port.sender?.url?.startsWith(panelUrl)) {
      port.disconnect();
      return;
    }
    let open = true;
    const connection: PanelConnection = {
      tabId: null,
      conversationId: null,
      sink: (event: PanelEvent) => {
        if (open) port.postMessage(event);
      },
    };
    manager.connections.add(connection);
    port.onDisconnect.addListener(() => {
      open = false;
      manager.connections.delete(connection);
      connection.unsubscribe?.();
    });
    const run = (command: PanelCommand) =>
      handle(manager, connection, command).catch(error => {
        console.error('[panel] command failed', command.type, error);
        connection.sink({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
          seq: 0,
          conversationId: connection.conversationId,
        });
      });
    const enqueue = createPanelQueue(run);
    port.onMessage.addListener((command: PanelCommand) => {
      observeCommand(command);
      enqueue(command);
    });
  });
}

/** The voice count goes to analytics only; every other command to the run manager. */
async function handle(manager: RunManager, connection: PanelConnection, command: PanelCommand): Promise<void> {
  if (command.type === 'voice-used') return;
  return manager.handle(connection, command);
}
