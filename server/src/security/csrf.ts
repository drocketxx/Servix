import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { getCsrfSecret } from '../security/secrets.ts';

export const CSRF_COOKIE_NAME = 'servix_csrf';
const COOKIE_NAME = CSRF_COOKIE_NAME;
const HEADER_NAME = 'x-csrf-token';

function hmac(value: string): string {
  return createHmac('sha256', getCsrfSecret()).update(value).digest('base64');
}

/**
 * Generate a CSRF token tied to the session.
 */
export function generateCsrfToken(sessionId: string): string {
  return hmac(sessionId);
}

/**
 * Verify a CSRF token.
 */
export function verifyCsrfToken(sessionId: string, token: string | undefined): boolean {
  if (!token) return false;
  const expected = hmac(sessionId);
  const a = Buffer.from(expected);
  const b = Buffer.from(token);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Express middleware: set CSRF cookie and validate on mutations.
 * Only enforces CSRF for cookie-based auth (not Bearer token API calls),
 * since Bearer tokens are not automatically sent by browsers.
 */
export function csrfMiddleware(req: Request, res: Response, next: NextFunction): void {
  // Set cookie if not present
  if (!req.cookies?.[COOKIE_NAME]) {
    const token = randomBytes(32).toString('base64');
    res.cookie(COOKIE_NAME, token, { httpOnly: true, sameSite: 'strict' });
  }

  // Skip CSRF for Bearer-token API calls (API-first clients). The dashboard
  // session cookie is NOT exempt: it is sent automatically by the browser, so
  // it must carry the double-submit CSRF token.
  const authHeader = req.headers.authorization ?? '';
  if (authHeader.toLowerCase().startsWith('bearer ') || authHeader.toLowerCase().startsWith('apikey ')) {
    next();
    return;
  }
  if (req.headers['x-api-key']) {
    next();
    return;
  }

  // Skip CSRF for public auth endpoints (set-password, login)
  const path = req.path;
  if (path === '/api/set-password' || path === '/api/login' || path === '/api/status') {
    next();
    return;
  }

  // Skip CSRF for the GitHub webhook: GitHub authenticates with an HMAC
  // signature (X-Hub-Signature-256), not a browser cookie.
  if (path === '/api/webhook/github') {
    next();
    return;
  }

  // Validate on state-changing methods (cookie-based sessions only)
  const method = req.method.toUpperCase();
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const headerToken = req.headers[HEADER_NAME] as string | undefined;
    const cookieToken = req.cookies?.[COOKIE_NAME] as string | undefined;
    if (!headerToken || !cookieToken || headerToken !== cookieToken) {
      res.status(403).json({ error: 'Invalid CSRF token' });
      return;
    }
  }

  next();
}
