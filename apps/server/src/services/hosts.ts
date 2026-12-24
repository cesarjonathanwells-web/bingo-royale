import type { Server } from 'socket.io';
import * as roomStore from '../redis/room-store.js';

/** How long a table from Quiubo waits for a host who closed the app before someone else takes over. */
export const HOST_GRACE = 20_000;

/**
 * Hands the table to someone who is there, if its host is not. Run it inside the room lock.
 * `first` is preferred, for example whoever just sat down.
 */
export async function replaceMissingHost(code: string, io: Server, first?: string): Promise<void> {
  const room = await roomStore.getRoom(code);
  if (!room || room.players.find((p) => p.id === room.hostId)?.connected) return;
  const here = room.players.filter((p) => p.connected);
  const next = here.find((p) => p.id === first) ?? here.find((p) => !p.isSpectator) ?? here[0];
  if (!next) return;
  for (const player of room.players) {
    const isHost = player.id === next.id;
    if (player.isHost !== isHost) await roomStore.addPlayer(code, { ...player, isHost });
  }
  await roomStore.updateRoom(code, { hostId: next.id });
  io.to(code).emit('room:host_changed', { newHostId: next.id, newHostName: next.name });
}
