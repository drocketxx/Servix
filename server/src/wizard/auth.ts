import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { ServixConfig } from '../config/types.ts';
import { getJwtSecret } from '../security/secrets.ts';

const TOKEN_TTL = '12h';

export function hashPassword(password: string): string {
  return bcrypt.hashSync(password, 12);
}

export function verifyPassword(password: string, hash: string): boolean {
  return bcrypt.compareSync(password, hash);
}

export function isPasswordSet(config: ServixConfig): boolean {
  return Boolean(config.admin?.password_hash);
}

export function signToken(): string {
  return jwt.sign({ role: 'admin' }, getJwtSecret(), { expiresIn: TOKEN_TTL });
}

export function verifyToken(token: string): boolean {
  try {
    jwt.verify(token, getJwtSecret());
    return true;
  } catch {
    return false;
  }
}

export function extractBearer(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const [scheme, token] = authorization.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return token;
}
