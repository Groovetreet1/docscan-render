import { Router } from 'express';
import { authenticate, issueToken, publicUser, requireAuth } from '../auth.js';
import { findUserById, updateUser } from '../db.js';
import { verifyPassword } from '../password.js';

const router = Router();

router.post('/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) {
    return res.status(400).json({ error: { code: 'MISSING_FIELDS', message: 'Email et mot de passe requis' } });
  }

  const user = await authenticate(email, password);
  if (!user) {
    return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Identifiants incorrects' } });
  }

  const token = await issueToken(user);
  return res.json({ token, user: publicUser(user) });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

router.post('/change-password', requireAuth, async (req, res) => {
  const current = String(req.body?.currentPassword || '');
  const next = String(req.body?.newPassword || '');
  if (!verifyPassword(current, req.user.password_hash)) {
    return res.status(400).json({ error: { code: 'BAD_PASSWORD', message: 'Mot de passe actuel incorrect' } });
  }
  if (next.length < 8) {
    return res.status(400).json({ error: { code: 'WEAK_PASSWORD', message: '8 caractères minimum' } });
  }
  await updateUser(req.user.id, { password: next });
  return res.json({ ok: true });
});

export default router;
