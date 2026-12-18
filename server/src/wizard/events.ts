import type { Response } from 'express';
import cluster from 'node:cluster';

/**
 * Lightweight pub/sub for pushing realtime status updates to the UI via
 * Server-Sent Events (SSE). A single global bus is shared by the wizard app so
 * that config reloads and status changes can reach every connected browser.
 *
 * In cluster mode, `broadcast()` on a worker forwards the event to the primary
 * over IPC; the primary re-broadcasts to every worker, which each write the
 * event to their locally-connected SSE clients. This keeps all dashboard
 * clients in sync regardless of which worker they are connected to.
 */
export type StatusEventType = 'reload' | 'heartbeat' | 'status' | 'deploy' | 'build-log' | 'build-done' | 'request';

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

/** Write an event to every locally-connected client (no IPC). */
function emitLocal(event: StatusEvent): void {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of clients) {
    try {
      client.res.write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

/** Broadcast an event to every connected client across all cluster workers. */
export function broadcast(event: StatusEvent): void {
  if (cluster.isWorker) {
    // Forward to the primary, which fans out to all workers (including us).
    process.send?.({ type: 'servix:broadcast', event });
    return;
  }
  // Primary: emit locally and re-broadcast to every worker.
  emitLocal(event);
  for (const id in cluster.workers) {
    cluster.workers[id]?.send({ type: 'servix:broadcast', event });
  }
}

/**
 * Handle an IPC message from the primary/worker. Called by the server entry to
 * wire cluster message routing. Returns true when the message was handled.
 */
export function handleClusterMessage(msg: any): boolean {
  if (!msg || typeof msg.type !== 'string') return false;
  if (msg.type === 'servix:broadcast') {
    // A worker (or the primary re-broadcasting) writes to its local clients.
    emitLocal(msg.event as StatusEvent);
    return true;
  }
  return false;
}

/** Number of currently connected clients (useful for diagnostics). */
export function clientCount(): number {
  return clients.size;
}
