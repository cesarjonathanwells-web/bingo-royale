import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { builtinModules, createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import jwt from 'jsonwebtoken';
import ts from 'typescript';

// Friends who arrive from Quiubo: their passes, and a table that is always open to them.
// Runs the real sign-in, room and game handlers. Only Redis and stored results are local.
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const stranger = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
process.env.QUIUBO_PUBLIC_KEY = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
delete process.env.DATABASE_URL;

const repository = fileURLToPath(new URL('../../../', import.meta.url));
const temporary = await mkdtemp(path.join(tmpdir(), 'bingo-quiubo-'));
await writeFile(path.join(temporary, 'package.json'), '{"type":"module"}');
const compiled = new Map();
async function loadSource(relative) {
  const original = path.join(repository, relative);
  if (compiled.has(original)) return compiled.get(original);
  const destination = path.join(temporary, relative.replace(/\.ts$/, '.js'));
  compiled.set(original, destination);
  await mkdir(path.dirname(destination), { recursive: true });
  if (relative === 'apps/server/src/redis/index.ts') {
    await writeFile(destination, 'export const getRedis = () => null;');
    return destination;
  }
  if (relative === 'apps/server/src/services/game-persistence.ts') {
    await writeFile(destination, 'export async function persistGameResult() {}');
    return destination;
  }
  let javascript = ts.transpileModule(await readFile(original, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const match of [...javascript.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)]) {
    const specifier = match[1];
    let resolved;
    if (specifier === '@bingo/shared') {
      resolved = pathToFileURL(await loadSource('packages/shared/src/index.ts')).href;
    } else if (specifier.startsWith('.')) {
      const source = path.resolve(path.dirname(original), specifier).replace(/\.js$/, '.ts');
      resolved = pathToFileURL(await loadSource(path.relative(repository, source))).href;
    } else if (specifier.startsWith('node:') || builtinModules.includes(specifier)) {
      continue;
    } else {
      resolved = pathToFileURL(createRequire(original).resolve(specifier)).href;
    }
    javascript = javascript.replaceAll(`'${specifier}'`, JSON.stringify(resolved))
      .replaceAll(`"${specifier}"`, JSON.stringify(resolved));
  }
  await writeFile(destination, javascript);
  return destination;
}
const importSource = async relative => import(pathToFileURL(await loadSource(relative)).href);
const store = await importSource('apps/server/src/redis/room-store.ts');
const { registerRoomHandlers } = await importSource('apps/server/src/socket/handlers/room.ts');
const { registerGameHandlers } = await importSource('apps/server/src/socket/handlers/game.ts');
const { CallerManager } = await importSource('apps/server/src/services/caller.ts');
const { replaceMissingHost } = await importSource('apps/server/src/services/hosts.ts');
const { enterFromQuiubo, resultsForQuiubo } = await importSource('apps/server/src/services/quiubo.ts');
const { verifyToken } = await importSource('apps/server/src/services/auth.ts');

const TABLE = 'CASA22';
const clear = async () => { CallerManager.stopCalling(TABLE); await store.deleteRoom(TABLE); };
afterEach(clear);
after(async () => { await rm(temporary, { recursive: true, force: true }); });

const pass = (claims = {}, { key = privateKey, audience = 'bingo-seat', issuer = 'quiubo', ...options } = {}) => jwt.sign(
  { sub: randomUUID(), name: 'Camila', locale: 'es', room: TABLE, ...claims }, key, { algorithm: 'ES256', audience, issuer, ...options });

test('a friend sits down with their own name, language and id', async () => {
  const id = randomUUID();
  const seat = await enterFromQuiubo(pass({ sub: id }));
  assert.deepEqual(seat.user, { id, name: 'Camila', isGuest: true, locale: 'es' });
  assert.equal(seat.room, TABLE);
  const token = verifyToken(seat.token);
  assert.equal(token.id, id);
  assert.equal(token.table, TABLE);
  assert.equal(token.exp - token.iat, 12 * 60 * 60);
});

test('a long name is cut without breaking an emoji', async () => {
  const seat = await enterFromQuiubo(pass({ name: '🦜'.repeat(40) }));
  assert.equal(seat.user.name, '🦜'.repeat(30));
});

test('old, altered, foreign and misused passes are refused', async () => {
  const old = Math.floor(Date.now() / 1000) - 120;
  const [head, body, signature] = pass().split('.');
  const altered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), room: 'OTRA22' })).toString('base64url');
  const unsigned = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${body}.`;
  const shared = jwt.sign({ sub: randomUUID(), name: 'X', locale: 'es', room: TABLE }, process.env.QUIUBO_PUBLIC_KEY, { algorithm: 'HS256', audience: 'bingo-seat', issuer: 'quiubo' });
  for (const bad of [undefined, '', 7, 'x.y.z', unsigned, shared, `${head}.${altered}.${signature}`,
    pass({ iat: old }), pass({}, { key: stranger }), pass({}, { issuer: 'otro' }), pass({}, { audience: 'bingo-results' }),
    pass({ sub: 'camila' }), pass({ name: ' ' }), pass({ locale: 'fr' }), pass({ room: 'casa22' }), pass({ room: 'CASA2' })]) {
    assert.equal(await enterFromQuiubo(bad), null);
  }
});

test('results answer only to a results pass', async () => {
  assert.equal(await resultsForQuiubo(pass()), null);
  assert.equal(await resultsForQuiubo(undefined), null);
  assert.equal(await resultsForQuiubo(pass({}, { key: stranger, audience: 'bingo-results' })), null);
  assert.deepEqual(await resultsForQuiubo(pass({}, { audience: 'bingo-results' })), []);
});

let serial = 0;
function world() {
  const sockets = [];
  const broadcast = (target, event, data, excluded) => {
    for (const socket of sockets) if (socket !== excluded && (socket.id === target || socket.channels.has(target))) socket.emit(event, data);
  };
  const io = {
    to(target) { return { emit(event, data) { broadcast(target, event, data); } }; },
    in(target) { return { fetchSockets: async () => sockets.filter(s => s.channels.has(target)) }; },
  };
  const arrive = (name, table = TABLE) => {
    const socket = {
      id: `quiubo-${++serial}`, data: { user: { id: name, name, ...(table ? { table } : {}) } },
      handlers: new Map(), channels: new Set(), events: [],
      on(event, handler) { this.handlers.set(event, handler); },
      emit(event, data) { this.events.push({ event, data: structuredClone(data) }); },
      async join(code) { this.channels.add(code); },
      async leave(code) { this.channels.delete(code); },
      to(target) { return { emit(event, data) { broadcast(target, event, data, socket); } }; },
    };
    sockets.push(socket);
    registerRoomHandlers(socket, io);
    registerGameHandlers(socket, io);
    return socket;
  };
  return { io, arrive };
}
async function act(socket, event, data) {
  let reply;
  await socket.handlers.get(event)(data, value => { reply = value; });
  return reply;
}
const sit = socket => act(socket, 'room:join', { code: TABLE });
async function closeApp(name) {
  const player = (await store.getPlayers(TABLE)).find(p => p.id === name);
  await store.addPlayer(TABLE, { ...player, connected: false });
}

test('whoever sits down first opens the table, and everyone else joins that one', async () => {
  const { arrive } = world();
  const replies = await Promise.all(['camila', 'andres', 'lucia'].map(name => sit(arrive(name))));
  assert(replies.every(r => r.success));
  const room = await store.getRoom(TABLE);
  assert.equal(room.players.length, 3);
  assert.deepEqual(room.players.filter(p => p.isHost).map(p => p.id), [room.hostId]);
});

test('only a pass for that table opens it', async () => {
  const { arrive } = world();
  assert.equal((await sit(arrive('extraño', null))).error, 'Room not found');
  assert.equal((await sit(arrive('despistado', 'OTRA22'))).error, 'Room not found');
});

test('the same card works again after everyone left', async () => {
  const { arrive } = world();
  const camila = arrive('camila');
  await sit(camila);
  await act(camila, 'room:leave');
  assert.equal(await store.getRoom(TABLE), null);
  const reply = await sit(arrive('andres'));
  assert.equal(reply.room.hostId, 'andres');
});

test('a host who closed the app does not hold the table', async () => {
  const { io, arrive } = world();
  await sit(arrive('camila'));
  const andres = arrive('andres');
  await sit(andres);
  await replaceMissingHost(TABLE, io);
  assert.equal((await store.getRoom(TABLE)).hostId, 'camila');
  await closeApp('camila');
  await replaceMissingHost(TABLE, io);
  const room = await store.getRoom(TABLE);
  assert.equal(room.hostId, 'andres');
  assert.deepEqual(room.players.filter(p => p.isHost).map(p => p.id), ['andres']);
  assert.equal(andres.events.find(e => e.event === 'room:host_changed').data.newHostId, 'andres');
  await closeApp('andres');
  assert.equal((await sit(arrive('lucia'))).room.hostId, 'lucia');
});

test('someone who arrives halfway watches, then plays the next game', async () => {
  const { arrive } = world();
  const camila = arrive('camila');
  await sit(camila);
  await act(camila, 'game:start');
  await sit(arrive('andres'));
  assert.equal((await store.getPlayers(TABLE)).find(p => p.id === 'andres').isSpectator, true);
  CallerManager.stopCalling(TABLE);
  await store.updateRoom(TABLE, { state: 'finished' });
  assert.equal((await act(camila, 'game:new_round')).success, true);
  assert.equal((await store.getPlayers(TABLE)).some(p => p.isSpectator), false);
});

test('a game nobody is at gives way to a fresh table, but waits for its own players', async () => {
  const { arrive } = world();
  const camila = arrive('camila');
  await sit(camila);
  await act(camila, 'game:start');
  await closeApp('camila');
  assert.equal((await sit(arrive('camila'))).room.state, 'in_progress');
  await closeApp('camila');
  const reply = await sit(arrive('andres'));
  assert.equal(reply.room.state, 'lobby');
  assert.deepEqual(reply.room.players.map(p => p.id), ['andres']);
  assert.equal(CallerManager.isActive(TABLE), false);
});

test('changing the variant brings its own figures', async () => {
  const { arrive } = world();
  const camila = arrive('camila');
  await sit(camila);
  await act(camila, 'room:update_settings', { variant: '90' });
  assert.deepEqual((await store.getRoom(TABLE)).patterns, ['one_line', 'two_lines', 'full_house']);
  await act(camila, 'room:update_settings', { variant: '75' });
  assert((await store.getRoom(TABLE)).patterns.includes('blackout'));
});

test('rooms outside Quiubo keep their host and their spectators', async () => {
  const { arrive } = world();
  const host = arrive('host', null);
  const { room } = await act(host, 'room:create', { variant: '75' });
  await act(host, 'game:start');
  const late = arrive('late', null);
  await store.addPlayer(room.code, { ...(await store.getPlayers(room.code))[0], connected: false });
  await act(late, 'room:join', { code: room.code });
  assert.equal((await store.getRoom(room.code)).hostId, 'host');
  CallerManager.stopCalling(room.code);
  await store.updateRoom(room.code, { state: 'finished' });
  await act(host, 'game:new_round');
  assert.equal((await store.getPlayers(room.code)).find(p => p.id === 'late').isSpectator, true);
  await store.deleteRoom(room.code);
});
