import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Application, ServixConfig } from '../config/types.ts';
import type { DeployManager } from '../deploy/manager.ts';

export interface WebhookResult {
  status: number;
  body: Record<string, any>;
}

/** The subset of a GitHub push payload this receiver cares about. */
export interface PushPayload {
  ref?: string;
  repository?: { full_name?: string; default_branch?: string };
  /** true when the push created the branch (no previous commit) */
  created?: boolean;
  /** true when the push deleted the branch */
  deleted?: boolean;
}

export interface WebhookDeps {
  getConfig: () => ServixConfig;
  getDeployManager: () => DeployManager | undefined;
  /** Optional hook so the UI can refresh when a deploy is triggered. */
  onTriggered?: (appId: string) => void;
}

const EVENT_HEADER = 'x-github-event';
const SIGNATURE_HEADER = 'x-hub-signature-256';

/** Constant-time comparison of two buffers of equal length. */
function safeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Verify `sha256=<hex>` against the raw body using the shared secret. */
export function verifySignature(raw: Buffer, header: string | undefined, secret: string): boolean {
  if (!header || !secret) return false;
  const prefix = 'sha256=';
  if (!header.startsWith(prefix)) return false;
  const provided = header.slice(prefix.length).trim();
  if (!/^[a-f0-9]{64}$/i.test(provided)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return safeEqual(Buffer.from(provided, 'hex'), expected);
}

/** Normalise a repo identifier to `owner/name` (lowercase). */
export function normalizeRepo(value: string | undefined): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '');
}

/**
 * Pick the applications a push event should redeploy.
 *
 * An application only deploys for pushes to its own configured branch, so a
 * push to any other branch is always ignored.
 */
export function selectAppsForPush(apps: Application[], payload: PushPayload): Application[] {
  const repo = normalizeRepo(payload.repository?.full_name);
  if (!repo) return [];
  const branch = String(payload.ref ?? '').replace(/^refs\/heads\//, '');
  if (!branch) return [];

  return apps.filter((app) => {
    if (normalizeRepo(app.repo) !== repo) return false;
    if (app.branch && app.branch !== branch) return false;
    return true;
  });
}

/**
 * Handles incoming GitHub webhooks: verifies the HMAC signature, parses the
 * push payload and triggers a deploy for every matching application.
 */
export class WebhookHandler {
  private deps: WebhookDeps;

  constructor(deps: WebhookDeps) {
    this.deps = deps;
  }

  handle(raw: Buffer, headers: Record<string, any>): WebhookResult {
    const cfg = this.deps.getConfig();
    const wh = cfg.webhook;
    if (!wh?.enabled) {
      return { status: 404, body: { error: 'Webhook is disabled' } };
    }
    const secret = typeof wh.secret === 'string' ? wh.secret : '';
    if (!secret) {
      return { status: 500, body: { error: 'Webhook secret is not configured' } };
    }

    const signature = headers[SIGNATURE_HEADER];
    if (!verifySignature(raw, Array.isArray(signature) ? signature[0] : signature, secret)) {
      return { status: 401, body: { error: 'Invalid signature' } };
    }

    const event = String(headers[EVENT_HEADER] ?? '').toLowerCase();
    if (event === 'ping') {
      return { status: 200, body: { ok: true, message: 'pong' } };
    }
    if (event !== 'push') {
      // Acknowledge other events so GitHub does not mark the delivery failed.
      return { status: 200, body: { ok: true, ignored: `event:${event || 'unknown'}` } };
    }

    let payload: PushPayload;
    try {
      payload = JSON.parse(raw.toString('utf-8')) as PushPayload;
    } catch {
      return { status: 400, body: { error: 'Invalid JSON payload' } };
    }

    if (payload.deleted) {
      return { status: 200, body: { ok: true, ignored: 'branch deleted' } };
    }

    const apps = selectAppsForPush(cfg.applications ?? [], payload);
    if (apps.length === 0) {
      return { status: 200, body: { ok: true, deployed: [], message: 'No matching application' } };
    }

    const manager = this.deps.getDeployManager();
    if (!manager) {
      return { status: 503, body: { error: 'Deploy manager is not available' } };
    }

    const branch = String(payload.ref ?? '').replace(/^refs\/heads\//, '');
    const deployed: string[] = [];
    for (const app of apps) {
      // Fire-and-forget: deploys take minutes and GitHub expects a fast 2xx.
      void manager.deploy({ ...app }).catch((e: any) => {
        console.error(`[servix] webhook deploy failed for ${app.name}:`, e?.message);
      });
      deployed.push(app.id);
      this.deps.onTriggered?.(app.id);
      console.log(`[servix] webhook: deploy triggered for ${app.name} (${normalizeRepo(app.repo)}@${branch})`);
    }

    return { status: 202, body: { ok: true, deployed, branch } };
  }
}
