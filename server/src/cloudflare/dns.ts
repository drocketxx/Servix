import { CloudflareClient } from './client.ts';

/**
 * DNS-01 challenge implementation via Cloudflare.
 * Used for wildcard SSL certificates (Let's Encrypt).
 */
export async function createDns01Challenge(
  client: CloudflareClient,
  zoneId: string,
  domain: string,
  token: string,
): Promise<string> {
  const name = `_acme-challenge.${domain}`;
  return client.createDnsTxtRecord(zoneId, name, token);
}

export async function cleanupDns01Challenge(
  client: CloudflareClient,
  zoneId: string,
  recordId: string,
): Promise<void> {
  await client.deleteDnsRecord(zoneId, recordId);
}
