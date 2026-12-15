import { Router } from 'express';
import { publicUser, requireAdmin, requireAuth } from '../auth.js';
import { createUser, deleteUser, findUserByEmail, listUsers, updateUser } from '../db.js';

const router = Router();
router.use(requireAuth, requireAdmin);

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ''));
}

router.get('/users', (req, res) => {
  res.json({ users: listUsers().map(publicUser) });
});

router.post('/users', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const role = req.body?.role === 'admin' ? 'admin' : 'user';

  if (!validEmail(email)) {
    return res.status(400).json({ error: { code: 'BAD_EMAIL', message: 'Email invalide' } });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: { code: 'WEAK_PASSWORD', message: '8 caractères minimum' } });
  }
  if (findUserByEmail(email)) {
    return res.status(409).json({ error: { code: 'EXISTS', message: 'Cet email existe déjà' } });
  }

  const user = await createUser(email, password, role);
  return res.status(201).json({ user: publicUser(user) });
});

router.patch('/users/:id', async (req, res) => {
  const id = Number(req.params.id);
  const values = {};
  if (req.body?.active !== undefined) values.active = Boolean(req.body.active);
  if (req.body?.role !== undefined) values.role = req.body.role === 'admin' ? 'admin' : 'user';
  if (req.body?.password !== undefined) {
    if (String(req.body.password).length < 8) {
      return res.status(400).json({ error: { code: 'WEAK_PASSWORD', message: '8 caractères minimum' } });
    }
    values.password = String(req.body.password);
  }
  if (req.body?.email !== undefined) {
    const email = String(req.body.email).trim().toLowerCase();
    if (!validEmail(email)) {
      return res.status(400).json({ error: { code: 'BAD_EMAIL', message: 'Email invalide' } });
    }
    const existing = findUserByEmail(email);
    if (existing && existing.id !== id) {
      return res.status(409).json({ error: { code: 'EXISTS', message: 'Cet email existe déjà' } });
    }
    values.email = email;
  }

  const user = await updateUser(id, values);
  if (!user) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Utilisateur introuvable' } });
  return res.json({ user: publicUser(user) });
});

router.delete('/users/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) {
    return res.status(400).json({ error: { code: 'SELF', message: 'Impossible de supprimer son propre compte' } });
  }
  if (!(await deleteUser(id))) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Utilisateur introuvable' } });
  }
  return res.json({ ok: true });
});

export default router;
