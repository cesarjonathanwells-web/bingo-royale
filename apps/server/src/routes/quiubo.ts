// ============================================================
// Bingo Royale - Quiubo Routes
// ============================================================

import { Router } from 'express';
import { config } from '../config.js';
import { enterFromQuiubo, resultsForQuiubo } from '../services/quiubo.js';

const router = Router();

// --------------- POST /api/quiubo/enter ---------------

router.post('/enter', async (req, res) => {
  const seat = await enterFromQuiubo(req.body?.pass);
  if (!seat) {
    res.status(401).json({ message: 'This pass is not valid' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...seat, origin: config.QUIUBO_ORIGIN });
});

// --------------- GET /api/quiubo/results ---------------

router.get('/results', async (req, res) => {
  try {
    const games = await resultsForQuiubo(req.headers.authorization?.replace(/^Bearer /, ''));
    if (!games) {
      res.status(401).json({ message: 'This pass is not valid' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ games });
  } catch (err) {
    console.error('[Quiubo] Could not read results:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

export default router;
