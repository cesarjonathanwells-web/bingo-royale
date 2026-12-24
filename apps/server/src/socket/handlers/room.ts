// ============================================================
// Bingo Royale - Room Socket Handlers
// ============================================================

import { randomUUID } from 'crypto';
import type { Server } from 'socket.io';
import type { Room, Player, BingoVariant, WinPattern } from '@bingo/shared';
import {
  DEFAULT_PLAYER_LIMIT,
  MAX_PLAYERS,
  MAX_CUSTOM_PATTERNS,
  MIN_PATTERN_CELLS,
  MAX_PATTERN_NAME_LENGTH,
  SPEED_PRESETS,
  WIN_PATTERNS,
  getLetterForNumber,
} from '@bingo/shared';
import type { AuthenticatedSocket } from '../../services/auth.js';
import * as roomStore from '../../redis/room-store.js';
import { CallerManager } from '../../services/caller.js';
import { withRoomLock } from '../../services/room-lock.js';
import { sendPowerUpState } from '../../services/powerups.js';
import { replaceMissingHost } from '../../services/hosts.js';

async function restoreGame(socket: AuthenticatedSocket, room: Room, io: Server): Promise<void> {
  if (room.state !== 'in_progress') return;
  const caller = await roomStore.getCallerState(room.code);
  if (!caller) return;
  socket.emit('game:started', { variant: room.variant, speed: room.speed, patterns: room.patterns, startedAt: room.createdAt });
  const number = caller.called.at(-1);
  if (number !== undefined) socket.emit('game:number_called', {
    number, calledNumbers: caller.called, remaining: caller.pool.length,
    ...(room.variant === '75' ? { letter: getLetterForNumber(number) } : {}),
  });
  if (caller.paused) socket.emit('game:paused', {});
  await sendPowerUpState(room.code, socket.data.user.id, io);
}

/**
 * Generate a 6-character alphanumeric room code.
 */
function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Exclude confusing chars
  let code = '';
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  for (let i = 0; i < 6; i++) {
    code += chars[bytes[i]! % chars.length];
  }
  return code;
}

function normalizeRoomCode(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\s-]/g, '').toUpperCase() : '';
}

function rejectRoomRequest(socket: AuthenticatedSocket, callback: unknown, error: string): void {
  if (typeof callback === 'function') callback({ success: false, error });
  // Older clients do not supply acknowledgements. They still need a terminal
  // error event to leave their joining state instead of waiting indefinitely.
  else socket.emit('error', { message: error });
}

const defaultPatterns = (variant: BingoVariant): string[] => variant === '90'
  ? ['one_line', 'two_lines', 'full_house']
  : ['top_row', 'middle_row', 'bottom_row', 'diagonal_down', 'diagonal_up', 'four_corners', 'blackout'];

function newRoom(code: string, host: { id: string; name: string }, options: Partial<Pick<Room, 'variant' | 'speed' | 'patterns' | 'playerLimit'>> = {}): Room {
  const variant = options.variant ?? '75';
  return {
    code,
    hostId: host.id,
    variant,
    state: 'lobby',
    speed: options.speed ?? SPEED_PRESETS[1]!.ms, // Default to 'normal'
    patterns: options.patterns ?? defaultPatterns(variant),
    customPatterns: [],
    playerLimit: options.playerLimit ?? DEFAULT_PLAYER_LIMIT,
    players: [{ id: host.id, name: host.name, isHost: true, connected: true, isSpectator: false }],
    createdAt: Date.now(),
  };
}

/** Validate that a value is a well-formed custom WinPattern. */
function isValidCustomPattern(p: unknown): p is WinPattern {
  if (!p || typeof p !== 'object') return false;
  const { id, name, nameEs, cells } = p as Record<string, unknown>;
  if (typeof id !== 'string' || !id.startsWith('custom_')) return false;
  if (typeof name !== 'string' || name.length < 1 || name.length > MAX_PATTERN_NAME_LENGTH) return false;
  if (typeof nameEs !== 'string' || nameEs.length < 1 || nameEs.length > MAX_PATTERN_NAME_LENGTH) return false;
  if (!Array.isArray(cells) || cells.length < MIN_PATTERN_CELLS || cells.length > 25) return false;
  const cellSet = new Set<number>();
  for (const c of cells) {
    if (typeof c !== 'number' || !Number.isInteger(c) || c < 0 || c > 24) return false;
    cellSet.add(c);
  }
  if (cellSet.size !== cells.length) return false; // duplicates
  return true;
}

export function registerRoomHandlers(
  socket: AuthenticatedSocket,
  io: Server,
): void {
  const user = socket.data.user;
  const on = (event: string, handler: (...args: any[]) => Promise<void>) => {
    socket.on(event, (...args: any[]) => {
      const currentCode = socket.data.roomCode;
      const code = event === 'room:join' ? normalizeRoomCode(args[0]?.code) || currentCode || socket.id : currentCode ?? socket.id;
      return withRoomLock(code, () => {
        if (socket.data.roomCode !== currentCode) {
          const callback = args.find((argument) => typeof argument === 'function');
          rejectRoomRequest(socket, callback, 'Room changed');
          return Promise.resolve();
        }
        return handler(...args);
      });
    });
  };

  // --------------- room:create ---------------

  on('room:create', async (data, callback) => {
    try {
      // Validate variant is '75' or '90'
      if (data?.variant !== undefined && data.variant !== '75' && data.variant !== '90') {
        if (typeof callback === 'function')
          callback({ success: false, error: 'Invalid variant: must be "75" or "90"' });
        return;
      }
      const variant: BingoVariant = data?.variant === '90' ? '90' : '75';
      const playerLimit =
        typeof data?.playerLimit === 'number'
          ? Math.min(Math.max(data.playerLimit, 2), MAX_PLAYERS)
          : DEFAULT_PLAYER_LIMIT;

      const code = generateRoomCode();
      const room = newRoom(code, user, {
        variant,
        playerLimit,
        ...(typeof data?.speed === 'number' ? { speed: data.speed } : {}),
        // Default patterns: rows + diagonals + blackout if none specified
        ...(Array.isArray(data?.patterns) && data.patterns.length > 0 ? { patterns: data.patterns } : {}),
      });

      await roomStore.createRoom(room);

      // Join the socket to the room channel
      await socket.join(code);
      socket.data.roomCode = code;

      // Respond with room state
      const response = {
        success: true,
        room,
      };

      if (typeof callback === 'function') {
        callback(response);
      }

      socket.emit('room:state', room);
    } catch (err) {
      console.error('[Room] Error creating room:', err);
      const errorMsg =
        err instanceof Error ? err.message : 'Failed to create room';
      if (typeof callback === 'function') {
        callback({ success: false, error: errorMsg });
      }
      socket.emit('error', { message: errorMsg });
    }
  });

  // --------------- room:join ---------------

  on('room:join', async (data, callback) => {
    try {
      const code = normalizeRoomCode(data?.code);
      if (!data?.code || (typeof data.code === 'string' && !code)) {
        const msg = 'Room code is required';
        rejectRoomRequest(socket, callback, msg);
        return;
      }

      // Validate code is a string, exactly 6 characters, alphanumeric
      if (code.length !== 6 || !/^[A-Z0-9]{6}$/.test(code)) {
        const msg = 'Invalid room code: must be 6 alphanumeric characters';
        rejectRoomRequest(socket, callback, msg);
        return;
      }

      let room = await roomStore.getRoom(code);
      // A table from Quiubo opens with whoever sits down first, so its card in a chat never goes stale.
      const abandoned = room && room.state !== 'lobby' && !room.players.some((p) => p.connected || p.id === user.id);
      if (user.table === code && (!room || abandoned)) {
        CallerManager.stopCalling(code);
        await roomStore.deleteRoom(code);
        room = newRoom(code, user);
        await roomStore.createRoom(room);
      }
      if (!room) {
        const msg = 'Room not found';
        rejectRoomRequest(socket, callback, msg);
        return;
      }

      // Check if player is already in the room (reconnecting)
      const existingPlayer = room.players.find((p) => p.id === user.id);

      if (existingPlayer) {
        // Reconnecting - update connection status
        existingPlayer.connected = true;
        await roomStore.addPlayer(code, existingPlayer);
        await socket.join(code);
        socket.data.roomCode = code;
        if (user.table === code) await replaceMissingHost(code, io, user.id);

        const updatedRoom = await roomStore.getRoom(code);

        if (typeof callback === 'function') {
          callback({ success: true, room: updatedRoom });
        }
        socket.emit('room:state', updatedRoom);
        if (updatedRoom) await restoreGame(socket, updatedRoom, io);
        io.to(code).emit('room:player_updated', {
          playerId: user.id,
          connected: true,
        });
        return;
      }

      // Check room state - new players can only join in lobby
      const isSpectator = room.state !== 'lobby';

      // Check player limit (spectators don't count)
      if (!isSpectator) {
        const activePlayers = room.players.filter((p) => !p.isSpectator);
        if (activePlayers.length >= room.playerLimit) {
          const msg = 'Room is full';
          rejectRoomRequest(socket, callback, msg);
          return;
        }
      }

      const newPlayer: Player = {
        id: user.id,
        name: user.name,
        isHost: false,
        connected: true,
        isSpectator,
      };

      await roomStore.addPlayer(code, newPlayer);
      await socket.join(code);
      socket.data.roomCode = code;
      if (user.table === code) await replaceMissingHost(code, io, user.id);

      const updatedRoom = await roomStore.getRoom(code);

      // Notify others
      socket.to(code).emit('room:player_joined', {
        player: newPlayer,
      });

      // Send state to joiner
      if (typeof callback === 'function') {
        callback({ success: true, room: updatedRoom });
      }
      socket.emit('room:state', updatedRoom);
      if (updatedRoom) await restoreGame(socket, updatedRoom, io);
    } catch (err) {
      console.error('[Room] Error joining room:', err);
      const errorMsg =
        err instanceof Error ? err.message : 'Failed to join room';
      rejectRoomRequest(socket, callback, errorMsg);
    }
  });

  // --------------- room:leave ---------------

  on('room:leave', async (_, callback) => {
    try {
      const code = socket.data.roomCode;
      if (!code) {
        if (typeof callback === 'function') callback({ success: true });
        return;
      }

      const room = await roomStore.getRoom(code);
      if (!room) {
        socket.data.roomCode = undefined;
        if (typeof callback === 'function') callback({ success: true });
        return;
      }

      await roomStore.removePlayer(code, user.id);
      await socket.leave(code);
      socket.data.roomCode = undefined;

      // Notify room
      io.to(code).emit('room:player_left', {
        playerId: user.id,
        playerName: user.name,
        reason: 'left',
      });

      // Check remaining players
      const remaining = await roomStore.getPlayers(code);

      if (remaining.length === 0) {
        // Room is empty - delete it
        CallerManager.stopCalling(code);
        await roomStore.deleteRoom(code);
      } else if (room.hostId === user.id) {
        // Host left - transfer host to next player
        const newHost = remaining.find((p) => !p.isSpectator) ?? remaining[0]!;
        newHost.isHost = true;
        await roomStore.addPlayer(code, newHost);
        await roomStore.updateRoom(code, { hostId: newHost.id });

        io.to(code).emit('room:host_changed', {
          newHostId: newHost.id,
          newHostName: newHost.name,
        });
      }

      if (typeof callback === 'function') callback({ success: true });
    } catch (err) {
      console.error('[Room] Error leaving room:', err);
      const errorMsg =
        err instanceof Error ? err.message : 'Failed to leave room';
      if (typeof callback === 'function') {
        callback({ success: false, error: errorMsg });
      }
      socket.emit('error', { message: errorMsg });
    }
  });

  // --------------- room:update_settings ---------------

  on('room:update_settings', async (data, callback) => {
    try {
      const code = socket.data.roomCode;
      if (!code) {
        if (typeof callback === 'function')
          callback({ success: false, error: 'Not in a room' });
        return;
      }

      const room = await roomStore.getRoom(code);
      if (!room) {
        if (typeof callback === 'function')
          callback({ success: false, error: 'Room not found' });
        return;
      }

      if (room.hostId !== user.id) {
        if (typeof callback === 'function')
          callback({ success: false, error: 'Only the host can update settings' });
        return;
      }

      if (room.state !== 'lobby') {
        if (typeof callback === 'function')
          callback({ success: false, error: 'Cannot update settings while game is in progress' });
        return;
      }

      const validSpeeds = SPEED_PRESETS.map((p) => p.ms);
      const validPatternIds = new Set([
        ...WIN_PATTERNS.map((p) => p.id),
        'one_line',
        'two_lines',
        'full_house',
      ]);

      // Existing custom patterns on the room are valid IDs
      for (const cp of room.customPatterns ?? []) {
        validPatternIds.add(cp.id);
      }

      const updates: Partial<Room> = {};
      if (typeof data?.speed === 'number' && validSpeeds.includes(data.speed)) {
        updates.speed = data.speed;
      }

      // Handle custom patterns update (must be processed before patterns)
      if (Array.isArray(data?.customPatterns)) {
        const validated: WinPattern[] = [];
        for (const cp of data.customPatterns) {
          if (isValidCustomPattern(cp) && validated.length < MAX_CUSTOM_PATTERNS) {
            validated.push({ id: cp.id, name: cp.name, nameEs: cp.nameEs, cells: cp.cells });
          }
        }
        updates.customPatterns = validated;
        // Add new custom IDs so they pass the patterns filter below
        for (const cp of validated) {
          validPatternIds.add(cp.id);
        }
      }

      if (Array.isArray(data?.patterns)) {
        const filtered = data.patterns.filter(
          (id: string) => typeof id === 'string' && validPatternIds.has(id),
        );
        if (filtered.length > 0) updates.patterns = filtered;
      }
      if (typeof data?.playerLimit === 'number') {
        updates.playerLimit = Math.min(
          Math.max(data.playerLimit, 2),
          MAX_PLAYERS,
        );
      }
      if (data?.variant === '75' || data?.variant === '90') {
        updates.variant = data.variant;
        // The figures of one variant mean nothing in the other.
        if (data.variant !== room.variant && !updates.patterns) updates.patterns = defaultPatterns(data.variant);
      }

      await roomStore.updateRoom(code, updates);

      const updatedRoom = await roomStore.getRoom(code);
      io.to(code).emit('room:state', updatedRoom);

      if (typeof callback === 'function') callback({ success: true });
    } catch (err) {
      console.error('[Room] Error updating settings:', err);
      const errorMsg =
        err instanceof Error ? err.message : 'Failed to update settings';
      if (typeof callback === 'function') {
        callback({ success: false, error: errorMsg });
      }
      socket.emit('error', { message: errorMsg });
    }
  });
}

