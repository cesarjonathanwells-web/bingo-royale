// ============================================================
// Bingo Royale - Friends arriving from Quiubo
// ============================================================

import { createPublicKey } from 'crypto';
import jwt from 'jsonwebtoken';
import { and, desc, eq, gt, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { GuestUser } from '@bingo/shared';
import { config } from '../config.js';
import { getDb, schema } from '../db/index.js';
import { generateToken } from './auth.js';

const key = createPublicKey({ key: Buffer.from(config.QUIUBO_PUBLIC_KEY, 'base64'), format: 'der', type: 'spki' });
const RESULTS_FOR = 2 * 60 * 60 * 1000;
const FREE_CELL_75 = 12;

const room = z.string().regex(/^[A-HJ-NP-Z2-9]{6}$/);
const seatPass = z.object({
  sub: z.string().uuid(),
  name: z.string().trim().min(1),
  locale: z.enum(['en', 'es']),
  room,
});
const resultsPass = z.object({ room });

/** A pass lasts a minute and opens one thing: a seat never reads results, and results never open a seat. */
function read<T>(pass: unknown, audience: 'bingo-seat' | 'bingo-results', shape: z.ZodType<T>): T | null {
  if (typeof pass !== 'string') return null;
  try {
    const claims = jwt.verify(pass, key, {
      algorithms: ['ES256'], issuer: 'quiubo', audience, maxAge: '60s', clockTolerance: 15,
    });
    return shape.safeParse(claims).data ?? null;
  } catch {
    return null;
  }
}

export async function enterFromQuiubo(pass: unknown) {
  const friend = read(pass, 'bingo-seat', seatPass);
  if (!friend) return null;
  const name = [...friend.name].slice(0, 30).join('');
  const { sub: id, locale } = friend;
  const user: GuestUser = { id, name, isGuest: true, locale };

  const db = getDb();
  if (db) {
    try {
      await db.insert(schema.users).values({ id, displayName: name, isGuest: true, locale })
        .onConflictDoUpdate({ target: schema.users.id, set: { displayName: name, locale, lastSeenAt: new Date() } });
    } catch (err) {
      // Like any guest, they can still play. Only the result of the game is not kept.
      console.error('[Quiubo] Could not save player:', err instanceof Error ? err.message : err);
    }
  }
  const token = generateToken({ id, name, isGuest: true, locale, table: friend.room }, '12h');
  return { user, token, room: friend.room };
}

export interface TableResult {
  id: string;
  players: { id: string; played: boolean; won: boolean }[];
}

/** The last games of one table: who marked at least one number, and who won. */
export async function resultsForQuiubo(pass: unknown): Promise<TableResult[] | null> {
  const asked = read(pass, 'bingo-results', resultsPass);
  if (!asked) return null;
  const db = getDb();
  if (!db) return [];
  const games = await db.select({ id: schema.games.id, variant: schema.games.variant }).from(schema.games)
    .where(and(eq(schema.games.roomCode, asked.room), gt(schema.games.finishedAt, new Date(Date.now() - RESULTS_FOR))))
    .orderBy(desc(schema.games.finishedAt)).limit(20);
  if (!games.length) return [];
  const players = await db.select().from(schema.gamePlayers).where(inArray(schema.gamePlayers.gameId, games.map((g) => g.id)));
  return games.map(({ id, variant }) => ({
    id,
    players: players.filter((p) => p.gameId === id).map((p) => ({
      id: p.userId,
      played: Array.isArray(p.dabState) && p.dabState.flat().some((cell) => variant === '90' || cell !== FREE_CELL_75),
      won: p.isWinner,
    })),
  }));
}
