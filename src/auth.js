import { SignJWT, jwtVerify } from 'jose';
import { config } from './config.js';
import { findUserByEmail, findUserById } from './db.js';
import { verifyPassword } from './password.js';

const secretKey = () => new TextEncoder().encode(config.jwtSecret || 'dev-only-change-me');

export function publicUser(user) {
  return { id: user.id, email: user.email, role: user.role, active: Boolean(user.active) };
}

export async function authenticate(email, password) {
  const user = findUserByEmail(email);
  if (!user || !user.active || !verifyPassword(password, user.password_hash)) return null;
  return user;
}

export async function issueToken(user) {
  return new SignJWT({ role: user.role, email: user.email })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(String(user.id))
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(secretKey());
}

export async function requireAuth(req, res, next) {
  try {
    const header = req.header('authorization') || '';
    const token = header.replace(/^Bearer\s+/i, '').trim();
    if (!token) throw new Error('Token manquant');

    const { payload } = await jwtVerify(token, secretKey());
    const user = findUserById(Number(payload.sub));
    if (!user || !user.active) throw new Error('Compte invalide');

    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Session expirée, reconnectez-vous' } });
  }
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Réservé à l’administrateur' } });
  }
  next();
}
