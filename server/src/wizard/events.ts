import type { Response } from 'express';

/**
 * Lightweight pub/sub for pushing realtime status updates to the UI via
 * Server-Sent Events (SSE). A single global bus is shared by the wizard app so
 * that config reloads and status changes can reach every connected browser.
 */
export type StatusEventType = 'reload' | 'heartbeat' | 'status' | 'deploy' | 'build-log' | 'build-done';

export interface StatusEvent {
  type: StatusEventType;
  data?: unknown;
}

type Client = { res: Response; id: number };

let nextId = 1;
const clients = new Set<Client>();

/** Subscribe a response stream to the bus (caller must set SSE headers first). */
export function subscribeClient(res: Response): () => void {
  const client: Client = { res, id: nextId++ };
  clients.add(client);
  return () => {
    clients.delete(client);
  };
}

/** Broadcast an event to every connected client. */
export function broadcast(event: StatusEvent): void {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of clients) {
    try {
      client.res.write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

/** Number of currently connected clients (useful for diagnostics). */
export function clientCount(): number {
  return clients.size;
}
