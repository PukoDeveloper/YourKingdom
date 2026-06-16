/**
 * YourKingdom – Multiplayer WebSocket Server
 *
 * Usage:
 *   node server.js              # listens on port 3000
 *   PORT=8080 node server.js    # listens on a custom port
 *
 * ──────────────────────────── Server → Client ─────────────────────────────
 *   { type: 'welcome',    id, seed, time, weather, name, gameState,
 *                         worldState: { settlements: object, version: number },
 *                         serverConfig: { pvpEnabled, teamsEnabled, maxTeamNameLen },
 *                         serverGold: number }   (authoritative gold balance)
 *   { type: 'name_taken',   name }          (then the server closes the connection)
 *   { type: 'name_required' }               (then the server closes the connection)
 *   { type: 'state',      players: {...}, ts, time, weather }
 *                          each player entry includes: team: string,
 *                          mapBuildings: { type, tx, ty }[]
 *   { type: 'worldDelta', settlements: { [key]: {ownerName,controllingNationId,ownerColor,ownerKingdomName}|null },
 *                         version: number }
 *   { type: 'correction', x, y, angle }
 *   { type: 'gold_sync',  balance: number }   (authoritative gold correction)
 *   { type: 'join',       id, name }
 *   { type: 'leave',      id, name }
 *   { type: 'action_ok',  kind, ...data }   (action accepted by server)
 *   { type: 'action_reject', kind, reason } (action rejected by server)
 *
 * ──────────────────────────── Client → Server ─────────────────────────────
 *   { type: 'move',      x, y, angle }
 *   { type: 'info',      appearance: object, kingdom: { name, color } }
 *   { type: 'territory', captured: string[], liberated: string[] }
 *   { type: 'mapBuildings', buildings: { type: string, tx: number, ty: number }[] }
 *   { type: 'save',      gameState: object|null }
 *   { type: 'team',      team: string }   (declare team name; '' = no team)
 *   { type: 'action',    kind: string, ...payload }
 *       Fully validated server-side:
 *         'capture'    – { key: 'castle:N'|'village:N' }
 *         'liberate'   – { key: 'castle:N'|'village:N' }
 *         'gold_earn'  – { amount: number, source: string }
 *                         source must be one of: treasury, trade, diplomacy_demand,
 *                         peace_treaty, npc_gift, refund, capture, plunder, sell.
 *                         Unknown sources rejected.
 *         'gold_spend' – { amount: number }
 *                         Server deducts from authoritative balance; if amount exceeds
 *                         the server's tracked value a gold_sync correction is sent.
 *       Future kinds (accepted optimistically; full validation added incrementally):
 *         'buy', 'sell', 'recruit', 'declare_war', 'peace', 'trade',
 *         'build_road', 'build_map_building', 'constr_building', …
 *
 * ────────────────── Server-Authoritative Architecture ─────────────────────
 *   Shared world state (sharedWorld):
 *     • settlement control map  – who owns each settlement (all players share one world)
 *     • version counter         – monotonically increasing; clients use it for change detection
 *     On connect   : server restores prior captures/liberations from gameState into sharedWorld.
 *     On territory : server validates proximity (captures) + ownership (liberations) + conflict;
 *                    updates sharedWorld; broadcasts worldDelta.
 *                    'liberate' entries are only accepted when sharedWorld confirms the requesting
 *                    player is the current owner, preventing any client from wiping rivals' territory.
 *                    'capture' re-validates already-held entries against sharedWorld so stale lists
 *                    are cleaned up automatically when another player takes a settlement via PvP.
 *     On action    : server validates the action against authoritative state; applies; broadcasts.
 *                    PvP captures also clear the settlement from the previous owner's live
 *                    player.captured list, keeping state broadcasts accurate.
 *
 *   Per-player gold (namedSessions.gold):
 *     The server is the sole authority for each player's gold balance.
 *     • On connect  : welcome includes serverGold; client overrides its inventory gold.
 *     • gold_earn   : server validates source whitelist + per-event cap, then credits balance.
 *     • gold_spend  : server validates balance ≥ amount; debits; rejects if over-spent.
 *     • save        : server persists its own gold value; the save blob's inventory gold
 *                     is ignored after the first bootstrap from the initial save.
 *
 *   Per-player state (namedSessions.gameState):
 *     Full snapshot including inventory (gold zeroed/ignored), army, character, kingdom,
 *     diplomacy deltas.  Persisted via the 'save' message; sent back on reconnect.
 *     NOTE: non-gold economic actions (buy, sell, recruit, build_road, etc.) are currently
 *     applied client-side only and persisted via the save-blob model.  Server-side validation
 *     for these mechanics is pending and will be added incrementally via the 'action' protocol.
 *
 * Identity:
 *   Player name is the sole unique identifier.  The client appends
 *   ?name=<playerName>; the server uses the lowercase name as the player's id.
 *   Duplicate names are rejected with { type: 'name_taken', name }.
 *   Anonymous connections receive { type: 'name_required' } and are closed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { MapData }                   from './src/world/MapData.js';
import { TILE_SIZE, MAP_WIDTH, MAP_HEIGHT, TERRAIN } from './src/world/constants.js';

const PORT                = Number(process.env.PORT ?? 3000);
const TICK_MS             = 50;     // broadcast interval (20 Hz)
/** Maximum length accepted for a player name. */
const MAX_NAME_LEN        = 20;

const STATE_FILE = path.resolve(process.env.MULTIPLAYER_STATE_FILE ?? './data/multiplayer-state.json');
const PERSIST_DEBOUNCE_MS = 500;
const _persistedState = _loadPersistedState();

// World seed: persisted across server restarts so every client keeps the same
// deterministic map after reconnecting to a restarted multiplayer server.
const WORLD_SEED = Number.isInteger(_persistedState?.worldSeed)
  ? _persistedState.worldSeed
  : Math.floor(Math.random() * 0xFFFFFF);

// ---------------------------------------------------------------------------
// Server configuration (read from environment variables)
// ---------------------------------------------------------------------------

/**
 * Server-side feature flags that server operators set via environment variables.
 *
 * Environment variables:
 *   PVP_ENABLED=true          – players may attack each other and capture
 *                                each other's settlements.  Default: false.
 *   TEAMS_ENABLED=true          – team system is active.  Players can declare a
 *                                team name; same-team players cannot attack each
 *                                other regardless of PVP_ENABLED.  Default: false.
 *   MAX_TEAM_NAME_LEN=20       – maximum characters in a team name.  Default: 20.
 *
 * The full config object is sent to every client in the 'welcome' message so
 * the game can display appropriate UI cues (e.g. hostile tint on enemy players).
 */
const SERVER_CONFIG = Object.freeze({
  /** Whether PvP is enabled: players can capture each other's settlements. */
  pvpEnabled:      process.env.PVP_ENABLED      === 'true',
  /** Whether the team system is active. */
  teamsEnabled:    process.env.TEAMS_ENABLED     === 'true',
  /** Maximum length of a team name (characters). */
  maxTeamNameLen:  Math.max(1, Number(process.env.MAX_TEAM_NAME_LEN ?? 20)),
});

// ---------------------------------------------------------------------------
// Server-authoritative world geometry (for validation)
// ---------------------------------------------------------------------------

/**
 * Deterministic world map generated from WORLD_SEED.
 * The server uses settlement positions to validate territory claims.
 * @type {import('./src/world/MapData.js').MapData}
 */
const _worldData = new MapData(WORLD_SEED);
const _startTile = _worldData.findStartTile();
const DEFAULT_SPAWN_X = (_startTile.tileX + 0.5) * TILE_SIZE;
const DEFAULT_SPAWN_Y = (_startTile.tileY + 0.5) * TILE_SIZE;

// ---------------------------------------------------------------------------
// Movement and territory validation constants
// ---------------------------------------------------------------------------

/**
 * Maximum player speed in world-pixels per second used for anti-cheat.
 * Set slightly above the client's maximum (200 px/s × 1.25 road boost = 250 px/s)
 * to tolerate minor floating-point differences.
 */
const MAX_PLAYER_SPEED_PX_S = 260;

/**
 * Extra milliseconds added to the elapsed-time window when checking movement
 * distance.  Absorbs network jitter and server-processing delay without
 * requiring precise clock synchronisation between client and server.
 */
const MOVE_JITTER_MS = 300;

/**
 * New players start at the deterministic world spawn.  Their first movement
 * packet is allowed a small grace radius for loading/input jitter, but no
 * longer allows an arbitrary one-time teleport across the map.
 */
const FIRST_MOVE_MAX_DISTANCE_PX = 8 * TILE_SIZE;

/**
 * Maximum world-pixel distance from a settlement's centre that a player must
 * be within before the server accepts a new territory claim for that settlement.
 * Covers the full extent of a castle (4×4 tiles = 192 px) plus one extra tile.
 */
const TERRITORY_CAPTURE_RADIUS_PX = 5 * TILE_SIZE;

// ---------------------------------------------------------------------------
// Server-authoritative gold
// ---------------------------------------------------------------------------

/**
 * Recognised `source` tags from `gold_earn` action messages.
 * Each entry maps to a per-event cap (the max gold a single earn event of
 * that type can award).  Unknown sources are rejected outright.
 */
const GOLD_EARN_SOURCES = {
  treasury:          100_000, // settlement treasury collection (tax + trade pooled)
  trade:              10_000, // direct trade-route income (legacy path)
  diplomacy_demand:    5_000, // gold demanded from an NPC nation
  peace_treaty:       50_000, // gold received as part of a peace deal
  npc_gift:            2_000, // goodwill gift from an NPC nation
  refund:             10_000, // operation refund (failed dispatch, overpayment, …)
  capture:             5_000, // settlement governance spoils
  plunder:             5_000, // settlement plunder spoils
  sell:                10_000, // item/recruit sales
};

/**
 * Extract the gold total from an Inventory save snapshot.
 * Safe to call with null/undefined.
 *
 * @param {object|null|undefined} gameState
 * @returns {number}
 */
function _extractGoldFromSave(gameState) {
  const items = gameState?.inventory?.items;
  if (!Array.isArray(items)) return 0;
  return items
    .filter(i => i && i.name === '金幣' && i.type === 'loot')
    .reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
}

/**
 * Send a `gold_sync` message to one client with the server's authoritative
 * balance.  The client will hard-overwrite its inventory gold with this value.
 *
 * @param {import('ws').WebSocket} ws
 * @param {number} balance  Non-negative integer.
 */
function _sendGoldSync(ws, balance) {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'gold_sync', balance: Math.max(0, Math.floor(balance)) }));
}

// ---------------------------------------------------------------------------
// Authoritative world time and weather
// ---------------------------------------------------------------------------

/** Seconds for one full in-game day – must match DEFAULT_DAY_DURATION in src/world/DayNightCycle.js. */
const DAY_DURATION = 300;

/**
 * Starting in-game time fraction [0, 1) – just after dawn, matching the
 * DayNightCycle client default (0.27 ≈ 06:29 in-game).
 */
const DEFAULT_WORLD_TIME = 0.27;

/** In-game time fraction [0, 1). Authoritative value broadcast to all clients. */
let WORLD_TIME = DEFAULT_WORLD_TIME;

// Weather state constants – must match the WEATHER object in src/world/WeatherSystem.js.
const WEATHER_CLEAR  = 0;
const WEATHER_CLOUDY = 1;
const WEATHER_RAIN   = 2;
const WEATHER_STORM  = 3;

/** Authoritative weather state index broadcast to all clients. */
let WORLD_WEATHER = WEATHER_CLEAR;

/**
 * Possible next weather states for each current state.
 * Mirrors the TRANSITIONS table in src/world/WeatherSystem.js exactly so that
 * server-side transitions produce the same distribution as the client would
 * (weighted by repetition: CLEAR → mostly stays clear, etc.).
 */
const WEATHER_TRANSITIONS = [
  /* CLEAR  */ [WEATHER_CLEAR,  WEATHER_CLEAR,  WEATHER_CLEAR,  WEATHER_CLOUDY],
  /* CLOUDY */ [WEATHER_CLEAR,  WEATHER_CLOUDY, WEATHER_CLOUDY, WEATHER_RAIN  ],
  /* RAIN   */ [WEATHER_CLOUDY, WEATHER_RAIN,   WEATHER_RAIN,   WEATHER_STORM ],
  /* STORM  */ [WEATHER_RAIN,   WEATHER_STORM,  WEATHER_STORM,  WEATHER_CLOUDY],
];

const MIN_WEATHER_DURATION = 30;   // seconds before state may change
const MAX_WEATHER_DURATION = 100;  // seconds maximum state duration

/** Countdown until next weather transition (seconds). */
let _weatherTimer = MIN_WEATHER_DURATION + Math.random() * (MAX_WEATHER_DURATION - MIN_WEATHER_DURATION);

const wss = new WebSocketServer({ port: PORT });

/**
 * Active players keyed by their (canonical) player name.
 * @type {Map<string, {
 *   ws: import('ws').WebSocket,
 *   x: number, y: number, angle: number,
 *   name: string,
 *   hasPosition: boolean,
 *   lastMoveMs: number,
 *   appearance: object|null,
 *   kingdom: { name: string, color: string }|null,
 *   captured: string[],
 *   liberated: string[],
 *   team: string,
 * }>}
 * hasPosition: false until a new client sends its first validated 'move'
 * message, so we don't broadcast the spawn placeholder to other players.
 * lastMoveMs: server timestamp (ms) of the last accepted 'move' message, used
 * for movement-speed validation.
 * team: team name declared by the player via the 'team' message (empty = no team).
 */
const players = new Map();

/**
 * Shared world state – the single authoritative source of truth for everything
 * that is visible to all connected players.
 *
 * sharedWorld.settlements is a Map keyed by settlement key ('castle:N' / 'village:N').
 * Only non-default entries are stored (NPC-controlled settlements in their original
 * nation are the default and therefore absent from the map):
 *   { ownerName: string, controllingNationId: -1, ownerColor: string }
 *     – settlement is owned by the named player
 *   { ownerName: null, controllingNationId: -2, ownerColor: null }
 *     – settlement was liberated (neutral)
 *
 * sharedWorld.version increments on every change; clients use it to detect
 * and apply deltas efficiently.
 */
const sharedWorld = {
  /** @type {Map<string, { ownerName: string|null, controllingNationId: number, ownerColor: string|null, ownerKingdomName: string }>} */
  settlements: new Map(),
  version: 0,
};

/** Serialize sharedWorld.settlements to a plain object for JSON broadcast. */
function _worldSnapshot() {
  const out = {};
  for (const [k, v] of sharedWorld.settlements) out[k] = v;
  return out;
}

/**
 * Increment the world version and broadcast a settlement-control delta to all clients.
 * @param {string[]} changedKeys  Settlement keys whose control state changed.
 */
function broadcastWorldDelta(changedKeys) {
  if (changedKeys.length === 0) return;
  sharedWorld.version += 1;
  const delta = {};
  for (const k of changedKeys) {
    // null = returned to default NPC control (key removed from map)
    delta[k] = sharedWorld.settlements.has(k) ? sharedWorld.settlements.get(k) : null;
  }
  _schedulePersist();
  broadcast(JSON.stringify({ type: 'worldDelta', settlements: delta, version: sharedWorld.version }));
}

/** Validate settlement key format. */
const _isValidSettlementKey = k => typeof k === 'string' && /^(castle|village):\d+$/.test(k);

/**
 * Validate player-published map buildings before including them in shared state.
 * This keeps remote bridges/mines/camps consistent with terrain rules and avoids
 * duplicate structures stacked on a single tile.
 * @param {{ type: string, tx: number, ty: number }} b
 * @returns {boolean}
 */
function _isValidMapBuilding(b) {
  if (!b || typeof b !== 'object') return false;
  if (!Number.isInteger(b.tx) || b.tx < 0 || b.tx >= MAP_WIDTH) return false;
  if (!Number.isInteger(b.ty) || b.ty < 0 || b.ty >= MAP_HEIGHT) return false;

  const terrain = _worldData.getTerrain(b.tx, b.ty);
  if (b.type === 'lumberCamp') return terrain === TERRAIN.FOREST;
  if (b.type === 'mine')       return terrain === TERRAIN.MOUNTAIN;
  if (b.type === 'bridge')     return terrain === TERRAIN.WATER;
  return false;
}

/** @param {unknown} raw */
function _normaliseSettlementList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const key of raw) {
    if (!_isValidSettlementKey(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= 200) break;
  }
  return out;
}

/** @param {unknown} raw */
function _normaliseMapBuildings(raw) {
  if (!Array.isArray(raw)) return [];
  const seenTiles = new Set();
  const out = [];
  for (const b of raw) {
    if (!_isValidMapBuilding(b)) continue;
    const tileKey = `${b.tx},${b.ty}`;
    if (seenTiles.has(tileKey)) continue;
    seenTiles.add(tileKey);
    out.push({ type: b.type, tx: b.tx, ty: b.ty });
    if (out.length >= 500) break;
  }
  return out;
}

function _kingdomFromSave(gameState) {
  const pk = gameState?.playerKingdom;
  if (!pk || typeof pk !== 'object') return null;
  const name = typeof pk.name === 'string' ? pk.name.slice(0, 40) : '';
  return name ? { name, color: '#64b5f6' } : null;
}

/**
 * Persistent name-based identity store.
 * Key: playerName (lowercase)
 * Value: { x, y, angle, gameState, gold, appearance, kingdom, captured,
 *          liberated, team, mapBuildings }
 *   `gold`  – server-tracked authoritative gold balance for this player.
 *             null when no save has been received yet; initialised from the
 *             first save blob and then maintained exclusively by the server.
 * Entries are never deleted – they persist for the lifetime of the server process.
 * @type {Map<string, { x: number, y: number, angle: number, gameState: object|null, gold: number|null, appearance?: object|null, kingdom?: {name:string,color:string}|null, captured?: string[], liberated?: string[], team?: string, mapBuildings?: {type:string,tx:number,ty:number}[] }>}
 */
const namedSessions = new Map();

_restorePersistedState(_persistedState);

/** Load multiplayer server state from disk. */
function _loadPersistedState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (err) {
    console.warn(`[⚠] Failed to load multiplayer state from ${STATE_FILE}: ${err.message}`);
    return null;
  }
}

/** Convert the in-memory server state to a JSON-safe snapshot. */
function _snapshotPersistentState() {
  return {
    version: 1,
    worldSeed: WORLD_SEED,
    worldTime: WORLD_TIME,
    worldWeather: WORLD_WEATHER,
    weatherTimer: _weatherTimer,
    sharedWorld: {
      version: sharedWorld.version,
      settlements: _worldSnapshot(),
    },
    namedSessions: Object.fromEntries(namedSessions),
  };
}

let _persistTimer = null;

/** Persist state soon, coalescing bursts of multiplayer messages into one write. */
function _schedulePersist() {
  if (_persistTimer) return;
  _persistTimer = setTimeout(() => {
    _persistTimer = null;
    _persistNow();
  }, PERSIST_DEBOUNCE_MS);
}

/** Persist the current server state immediately. */
function _persistNow() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, `${JSON.stringify(_snapshotPersistentState())}\n`);
  } catch (err) {
    console.error(`[!] Failed to persist multiplayer state to ${STATE_FILE}: ${err.message}`);
  }
}

/**
 * Restore persisted shared world, sessions, time and weather into memory.
 * Invalid entries are ignored so a partially corrupt file does not prevent the
 * server from starting.
 * @param {object|null} state
 */
function _restorePersistedState(state) {
  if (!state || typeof state !== 'object') return;

  if (Number.isFinite(state.worldTime)) {
    WORLD_TIME = ((state.worldTime % 1) + 1) % 1;
  }
  if (Number.isInteger(state.worldWeather) && state.worldWeather >= WEATHER_CLEAR && state.worldWeather <= WEATHER_STORM) {
    WORLD_WEATHER = state.worldWeather;
  }
  if (Number.isFinite(state.weatherTimer) && state.weatherTimer > 0) {
    _weatherTimer = state.weatherTimer;
  }

  const persistedWorld = state.sharedWorld;
  if (persistedWorld && typeof persistedWorld === 'object') {
    if (Number.isInteger(persistedWorld.version) && persistedWorld.version >= 0) {
      sharedWorld.version = persistedWorld.version;
    }
    const settlements = persistedWorld.settlements;
    if (settlements && typeof settlements === 'object') {
      for (const [key, control] of Object.entries(settlements)) {
        if (!_isValidSettlementKey(key) || !control || typeof control !== 'object') continue;
        const controllingNationId = Number(control.controllingNationId);
        if (controllingNationId !== -1 && controllingNationId !== -2) continue;
        const ownerName = typeof control.ownerName === 'string' && control.ownerName
          ? control.ownerName.toLowerCase()
          : null;
        if (controllingNationId === -1 && !ownerName) continue;
        sharedWorld.settlements.set(key, {
          ownerName,
          controllingNationId,
          ownerColor: typeof control.ownerColor === 'string' ? control.ownerColor : null,
          ownerKingdomName: typeof control.ownerKingdomName === 'string' ? control.ownerKingdomName : '',
        });
      }
    }
  }

  const sessions = state.namedSessions;
  if (sessions && typeof sessions === 'object') {
    for (const [rawName, rawSession] of Object.entries(sessions)) {
      if (!rawSession || typeof rawSession !== 'object') continue;
      const key = String(rawName).toLowerCase().trim().slice(0, MAX_NAME_LEN);
      if (!key) continue;
      namedSessions.set(key, {
        x: Number.isFinite(rawSession.x) ? rawSession.x : DEFAULT_SPAWN_X,
        y: Number.isFinite(rawSession.y) ? rawSession.y : DEFAULT_SPAWN_Y,
        angle: Number.isFinite(rawSession.angle) ? rawSession.angle : 0,
        gameState: rawSession.gameState && typeof rawSession.gameState === 'object'
          ? rawSession.gameState
          : null,
        gold: Number.isInteger(rawSession.gold) && rawSession.gold >= 0
          ? rawSession.gold
          : null,
        appearance: rawSession.appearance && typeof rawSession.appearance === 'object'
          ? rawSession.appearance
          : null,
        kingdom: rawSession.kingdom && typeof rawSession.kingdom === 'object'
          ? {
              name: typeof rawSession.kingdom.name === 'string' ? rawSession.kingdom.name.slice(0, 40) : '',
              color: typeof rawSession.kingdom.color === 'string' ? rawSession.kingdom.color.slice(0, 12) : '#64b5f6',
            }
          : _kingdomFromSave(rawSession.gameState),
        captured: _normaliseSettlementList(rawSession.captured ?? rawSession.gameState?.capturedSettlements),
        liberated: _normaliseSettlementList(rawSession.liberated ?? rawSession.gameState?.liberatedSettlements),
        team: typeof rawSession.team === 'string' ? sanitiseTeamName(rawSession.team) : '',
        mapBuildings: _normaliseMapBuildings(rawSession.mapBuildings ?? rawSession.gameState?.mapBuildings),
      });
    }
  }
}

/** Sanitise a player name: trim, limit length, strip control chars. */
function sanitiseName(raw) {
  return String(raw).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, MAX_NAME_LEN);
}

/**
 * Sanitise a team name: strip control chars, trim, and limit to the
 * server-configured maximum length.
 * @param {string} raw
 * @returns {string}
 */
function sanitiseTeamName(raw) {
  return String(raw).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, SERVER_CONFIG.maxTeamNameLen);
}

// ---------------------------------------------------------------------------
// Connection handler
// ---------------------------------------------------------------------------

wss.on('connection', (ws, req) => {
  const qs           = new URLSearchParams(req.url.split('?')[1] ?? '');
  const incomingName = qs.has('name') ? sanitiseName(qs.get('name')) : '';

  // --- Reject connections without a player name ---
  if (!incomingName) {
    ws.send(JSON.stringify({ type: 'name_required' }));
    ws.close();
    console.log(`[!] Anonymous connection rejected – name required`);
    return;
  }

  const nameKey = incomingName.toLowerCase();

  // --- Reject if this name is already held by an active (connected) player ---
  if (players.has(nameKey)) {
    ws.send(JSON.stringify({ type: 'name_taken', name: incomingName }));
    ws.close();
    console.log(`[!] Name "${incomingName}" is already taken – rejected new connection`);
    return;
  }

  // The player's lowercase name is their unique id.
  const id = nameKey;

  if (namedSessions.has(nameKey)) {
    // Restore existing named session (last-known position, and saved game state).
    const prev = namedSessions.get(nameKey);
    const savedGs = prev.gameState;
    // Bootstrap server gold from the save blob when not yet known (e.g. after server restart).
    if (prev.gold === null || prev.gold === undefined) {
      prev.gold = _extractGoldFromSave(prev.gameState);
      _schedulePersist();
    }
    const restoredCaptured     = _normaliseSettlementList(prev.captured ?? savedGs?.capturedSettlements);
    const restoredLiberated    = _normaliseSettlementList(prev.liberated ?? savedGs?.liberatedSettlements);
    const restoredMapBuildings = _normaliseMapBuildings(prev.mapBuildings ?? savedGs?.mapBuildings);
    const restoredKingdom      = prev.kingdom ?? _kingdomFromSave(savedGs);
    // hasPosition: true – we have the last-known position from namedSessions.
    players.set(id, { ws, x: prev.x, y: prev.y, angle: prev.angle, name: incomingName, hasPosition: true, lastMoveMs: Date.now(), appearance: prev.appearance ?? null, kingdom: restoredKingdom, captured: restoredCaptured, liberated: restoredLiberated, team: prev.team ?? '', mapBuildings: restoredMapBuildings, gold: prev.gold ?? 0 });

    // ── Restore this player's territory into sharedWorld ──────────────────
    // Any settlement they previously owned or liberated is restored into the
    // canonical world state, provided no other player has since claimed it.
    const restoredChanged = [];
    for (const k of restoredCaptured) {
      const existing = sharedWorld.settlements.get(k);
      if (!existing) {
        // Unclaimed – restore as this player's capture.
        const ownerColor = restoredKingdom?.color ?? '#64b5f6';
        const ownerKingdomName = restoredKingdom?.name ?? '';
        sharedWorld.settlements.set(k, { ownerName: nameKey, controllingNationId: -1, ownerColor, ownerKingdomName });
        restoredChanged.push(k);
      } else if (existing.ownerName === nameKey) {
        // Already recorded as ours (e.g. from a previous restore in the same session) – keep.
      }
      // else: another player already owns it – skip silently.
    }
    for (const k of restoredLiberated) {
      // Only mark neutral if no player currently owns it.
      if (!sharedWorld.settlements.has(k)) {
        sharedWorld.settlements.set(k, { ownerName: null, controllingNationId: -2, ownerColor: null, ownerKingdomName: '' });
        restoredChanged.push(k);
      }
    }
    if (restoredChanged.length) broadcastWorldDelta(restoredChanged);

    ws.send(JSON.stringify({ type: 'welcome', id, seed: WORLD_SEED, time: WORLD_TIME, weather: WORLD_WEATHER, x: prev.x, y: prev.y, angle: prev.angle, name: incomingName, gameState: prev.gameState ?? null, worldState: { settlements: _worldSnapshot(), version: sharedWorld.version }, serverConfig: SERVER_CONFIG, serverGold: prev.gold ?? 0 }));
    broadcastExcept(id, JSON.stringify({ type: 'join', id, name: incomingName }));
    console.log(`[↩] Player "${incomingName}" restored named session (total: ${players.size})`);
  } else {
    // New named player – start at the deterministic spawn until the first move
    // packet arrives and passes the first-move distance check.
    players.set(id, { ws, x: DEFAULT_SPAWN_X, y: DEFAULT_SPAWN_Y, angle: 0, name: incomingName, hasPosition: false, lastMoveMs: Date.now(), appearance: null, kingdom: null, captured: [], liberated: [], team: '', mapBuildings: [], gold: 0 });
    namedSessions.set(nameKey, { x: DEFAULT_SPAWN_X, y: DEFAULT_SPAWN_Y, angle: 0, gameState: null, gold: 0 });
    _schedulePersist();
    ws.send(JSON.stringify({ type: 'welcome', id, seed: WORLD_SEED, time: WORLD_TIME, weather: WORLD_WEATHER, x: DEFAULT_SPAWN_X, y: DEFAULT_SPAWN_Y, angle: 0, name: incomingName, gameState: null, worldState: { settlements: _worldSnapshot(), version: sharedWorld.version }, serverConfig: SERVER_CONFIG, serverGold: 0 }));
    broadcastExcept(id, JSON.stringify({ type: 'join', id, name: incomingName }));
    console.log(`[+] Player "${incomingName}" connected (total: ${players.size})`);
  }
  _attachHandlers(ws, id, incomingName);
});

/**
 * Attach message / close / error event handlers to a WebSocket for player `name`.
 * The player's lowercase name serves as their unique id in the `players` map.
 * @param {import('ws').WebSocket} ws
 * @param {string} id    Lowercase player name used as the map key.
 * @param {string} name  Canonical player name (display / broadcast).
 */
function _attachHandlers(ws, id, name) {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'move') {
      const player = players.get(id);
      if (!player) return;

      const newX     = Number.isFinite(msg.x)     ? msg.x     : player.x;
      const newY     = Number.isFinite(msg.y)     ? msg.y     : player.y;
      const newAngle = Number.isFinite(msg.angle) ? msg.angle : player.angle;

      // Server-authoritative movement validation.
      if (player.hasPosition) {
        const now       = Date.now();
        const elapsedMs = now - player.lastMoveMs;
        const maxDist   = MAX_PLAYER_SPEED_PX_S * ((elapsedMs + MOVE_JITTER_MS) / 1000);
        const dx        = newX - player.x;
        const dy        = newY - player.y;
        const dist      = Math.sqrt(dx * dx + dy * dy);

        if (dist > maxDist) {
          // Movement exceeds what is physically possible: clamp to the maximum
          // reachable position along the same direction and notify the client so
          // it can snap its local sprite to the corrected position.
          const ratio = maxDist / dist;
          player.x     = player.x + dx * ratio;
          player.y     = player.y + dy * ratio;
          player.angle = newAngle;
          player.lastMoveMs = now;
          ws.send(JSON.stringify({ type: 'correction', x: player.x, y: player.y, angle: player.angle }));
          console.log(`[⚠] Speed violation from "${name || id}" (dist=${dist.toFixed(0)} max=${maxDist.toFixed(0)}) – corrected`);
        } else {
          player.x     = newX;
          player.y     = newY;
          player.angle = newAngle;
          player.lastMoveMs = now;
        }
      } else {
        // First move: validate against the deterministic spawn instead of
        // accepting an arbitrary one-time teleport.
        const now  = Date.now();
        const dx   = newX - player.x;
        const dy   = newY - player.y;
        const dist = Math.sqrt(dx * dx + dy * dy);

        if (dist > FIRST_MOVE_MAX_DISTANCE_PX) {
          const ratio = FIRST_MOVE_MAX_DISTANCE_PX / dist;
          player.x     = player.x + dx * ratio;
          player.y     = player.y + dy * ratio;
          player.angle = newAngle;
          ws.send(JSON.stringify({ type: 'correction', x: player.x, y: player.y, angle: player.angle }));
          console.log(`[⚠] First-move teleport from "${name || id}" (dist=${dist.toFixed(0)} max=${FIRST_MOVE_MAX_DISTANCE_PX}) – corrected`);
        } else {
          player.x     = newX;
          player.y     = newY;
          player.angle = newAngle;
        }
        player.hasPosition = true;
        player.lastMoveMs  = now;
      }

      // Keep the persistent named session position up to date.
      const ns = namedSessions.get(name.toLowerCase());
      if (ns) {
        ns.x = player.x; ns.y = player.y; ns.angle = player.angle;
        _schedulePersist();
      }
    }

    if (msg.type === 'info') {
      const player = players.get(id);
      if (!player) return;
      // Sanitise: only accept well-typed fields; ignore anything unexpected.
      if (msg.appearance && typeof msg.appearance === 'object') {
        player.appearance = msg.appearance;
      }
      if (msg.kingdom && typeof msg.kingdom === 'object') {
        // Only store name (string) and color (CSS string) – the minimum needed by peers.
        const kName  = typeof msg.kingdom.name  === 'string' ? msg.kingdom.name.slice(0, 40)  : '';
        const kColor = typeof msg.kingdom.color === 'string' ? msg.kingdom.color.slice(0, 12) : '#64b5f6';
        player.kingdom = { name: kName, color: kColor };
      }
      const ns = namedSessions.get(name.toLowerCase());
      if (ns) {
        ns.appearance = player.appearance;
        ns.kingdom = player.kingdom;
        _schedulePersist();
      }
    }

    if (msg.type === 'territory') {
      const player = players.get(id);
      if (!player) return;

      const isValidKey = _isValidSettlementKey;

      if (Array.isArray(msg.captured)) {
        const oldCapturedSet = new Set(player.captured ?? []);
        const newCaptures    = [];

        player.captured = msg.captured
          .filter(k => {
            if (!isValidKey(k)) return false;

            if (oldCapturedSet.has(k)) {
              // Settlement was previously recorded as held by this player.
              // Re-validate: if another player now owns it (PvP capture while we weren't
              // watching), remove it from our list to keep server state consistent.
              const current = sharedWorld.settlements.get(k);
              if (current?.ownerName && current.ownerName !== id) return false;
              return true;
            }

            // New capture: require proximity.
            if (!_isNearSettlement(player, k)) return false;

            const existing = sharedWorld.settlements.get(k);
            if (existing?.ownerName && existing.ownerName !== id) {
              // This settlement is already owned by another player.
              // Only allow if PvP is enabled AND the two players are not on the same team.
              if (!SERVER_CONFIG.pvpEnabled) return false;
              if (SERVER_CONFIG.teamsEnabled) {
                const ownerPlayer = players.get(existing.ownerName);
                const ownerTeam   = ownerPlayer?.team ?? '';
                const myTeam      = player.team ?? '';
                // Same non-empty team = friendly fire prevention.
                if (myTeam && ownerTeam && myTeam === ownerTeam) return false;
              }
            }
            newCaptures.push(k);
            return true;
          })
          .slice(0, 200);

        if (newCaptures.length) {
          const ownerColor = typeof player.kingdom?.color === 'string' ? player.kingdom.color : '#64b5f6';
          const ownerKingdomName = typeof player.kingdom?.name === 'string' ? player.kingdom.name : '';
          for (const k of newCaptures) {
            // PvP: remove the settlement from the previous owner's captured list so
            // their state broadcast no longer shows a stale territory overlay.
            _evictPreviousOwner(k, id);
            sharedWorld.settlements.set(k, { ownerName: id, controllingNationId: -1, ownerColor, ownerKingdomName });
          }
          broadcastWorldDelta(newCaptures);
        }
        const ns = namedSessions.get(name.toLowerCase());
        if (ns) {
          ns.captured = player.captured;
          _schedulePersist();
        }
      }

      if (Array.isArray(msg.liberated)) {
        const oldLiberatedSet = new Set(player.liberated ?? []);
        const newlyLiberated  = [];

        player.liberated = msg.liberated
          .filter(k => {
            if (!isValidKey(k)) return false;

            if (oldLiberatedSet.has(k)) {
              // Re-validate: if someone now owns this settlement (e.g. player B captured
              // a neutral settlement that A had previously liberated), drop the stale
              // entry so the state broadcast no longer shows a misleading overlay.
              const current = sharedWorld.settlements.get(k);
              if (current?.ownerName) return false;
              return true;
            }

            // New liberation: the player must currently own this settlement in the
            // shared world.  Accepting liberations for settlements owned by other
            // players (or NPC-only settlements the player never captured) would
            // allow any client to wipe other players' territory.
            if (sharedWorld.settlements.get(k)?.ownerName !== id) return false;

            newlyLiberated.push(k);
            return true;
          })
          .slice(0, 200);

        // Remove liberated settlements from this player's captured list.
        const liberatedSet  = new Set(player.liberated);
        player.captured = (player.captured ?? []).filter(k => !liberatedSet.has(k));

        if (newlyLiberated.length) {
          for (const k of newlyLiberated) {
            sharedWorld.settlements.set(k, { ownerName: null, controllingNationId: -2, ownerColor: null, ownerKingdomName: '' });
          }
          broadcastWorldDelta(newlyLiberated);
        }
        const ns = namedSessions.get(name.toLowerCase());
        if (ns) {
          ns.captured = player.captured;
          ns.liberated = player.liberated;
          _schedulePersist();
        }
      }
    }


    if (msg.type === 'save' && name) {
      // Accept gameState: <object> to persist, or gameState: null to clear the saved state.
      const isValidSave = msg.gameState !== undefined &&
        (msg.gameState === null || typeof msg.gameState === 'object');
      if (isValidSave) {
        const ns = namedSessions.get(name.toLowerCase());
        if (ns) {
          ns.gameState = msg.gameState;
          if (msg.gameState) {
            // If the server has not yet assigned an authoritative gold balance for
            // this player (e.g. right after a server restart), bootstrap it from
            // the save blob's inventory.  After that the server never reads gold
            // from the blob again – player.gold is the sole authoritative source.
            if (ns.gold === null || ns.gold === undefined) {
              ns.gold = _extractGoldFromSave(msg.gameState);
              const player = players.get(id);
              if (player) player.gold = ns.gold;
            } else {
              // Persist the server-tracked gold into the namedSession so it
              // survives reconnects within the same server process.
              const player = players.get(id);
              if (player) ns.gold = player.gold;
            }
            ns.captured = _normaliseSettlementList(msg.gameState.capturedSettlements);
            ns.liberated = _normaliseSettlementList(msg.gameState.liberatedSettlements);
            ns.mapBuildings = _normaliseMapBuildings(msg.gameState.mapBuildings);
            ns.kingdom = ns.kingdom ?? _kingdomFromSave(msg.gameState);
            _schedulePersist();
            console.log(`[💾] Saved game state for "${name}" (gold: ${ns.gold})`);
          } else {
            // Clear this player's territory from sharedWorld when they reset.
            const removedKeys = [];
            for (const [k, v] of sharedWorld.settlements) {
              if (v.ownerName === id) {
                sharedWorld.settlements.delete(k);
                removedKeys.push(k);
              }
            }
            if (removedKeys.length) broadcastWorldDelta(removedKeys);
            // Also reset the server-tracked gold on a full save wipe.
            ns.gold = 0;
            const player = players.get(id);
            ns.captured = [];
            ns.liberated = [];
            ns.mapBuildings = [];
            if (player) {
              player.gold = 0;
              player.captured = [];
              player.liberated = [];
              player.mapBuildings = [];
            }
            _schedulePersist();
            console.log(`[🗑] Cleared game state for "${name}"`);
          }
        }
      }
    }

    // ─── Map buildings ──────────────────────────────────────────────────────
    // Clients send { type: 'mapBuildings', buildings: [{type, tx, ty}] } whenever
    // their placed buildings change (lumber camps, mines, bridges).
    // The server stores the list per player and includes it in the state broadcast
    // so other clients can render the buildings and walk on bridges.
    if (msg.type === 'mapBuildings') {
      const player = players.get(id);
      if (!player) return;
      if (Array.isArray(msg.buildings)) {
        player.mapBuildings = _normaliseMapBuildings(msg.buildings);
        const ns = namedSessions.get(name.toLowerCase());
        if (ns) {
          ns.mapBuildings = player.mapBuildings;
          _schedulePersist();
        }
      }
    }

    // ─── Team declaration ───────────────────────────────────────────────────
    // Clients send { type: 'team', team: string } to join or leave a team.
    // Only processed when SERVER_CONFIG.teamsEnabled is true.
    // Empty string means no team (free agent).
    if (msg.type === 'team' && SERVER_CONFIG.teamsEnabled) {
      const player = players.get(id);
      if (!player) return;
      const raw = typeof msg.team === 'string' ? msg.team : '';
      player.team = sanitiseTeamName(raw);
      const ns = namedSessions.get(name.toLowerCase());
      if (ns) {
        ns.team = player.team;
        _schedulePersist();
      }
    }

    // ─── Action protocol ────────────────────────────────────────────────────
    // Clients send { type: 'action', kind: string, ...payload } for any
    // game-modifying operation.  The server validates the action against
    // authoritative state, applies it, and broadcasts the result.
    //
    // Current server-validated kinds:
    //   'capture'  – claim a settlement (same validation as the 'territory' message)
    //   'liberate' – release a settlement to neutral
    //
    // All other kinds are accepted optimistically and are validated on an ongoing
    // basis as server-side game-logic is expanded.
    if (msg.type === 'action') {
      const player = players.get(id);
      if (!player) return;
      _handleAction(ws, id, name, player, msg);
    }
  });

  ws.on('close', () => {
    const player   = players.get(id);
    const snapshot = player
      ? { x: player.x, y: player.y, angle: player.angle }
      : { x: 0, y: 0, angle: 0 };
    // Persist the server-tracked gold before removing the player entry.
    const finalGold = player?.gold ?? null;
    players.delete(id);
    console.log(`[-] Player "${name}" disconnected (total: ${players.size})`);
    broadcast(JSON.stringify({ type: 'leave', id, name }));

    // Persist latest position and authoritative gold in namedSessions so the
    // player can rejoin by name with the correct balance.
    const prevNs = namedSessions.get(name.toLowerCase());
    namedSessions.set(name.toLowerCase(), {
      ...snapshot,
      gameState: prevNs?.gameState ?? null,
      gold: finalGold ?? prevNs?.gold ?? null,
      appearance: player?.appearance ?? prevNs?.appearance ?? null,
      kingdom: player?.kingdom ?? prevNs?.kingdom ?? null,
      captured: player?.captured ?? prevNs?.captured ?? [],
      liberated: player?.liberated ?? prevNs?.liberated ?? [],
      team: player?.team ?? prevNs?.team ?? '',
      mapBuildings: player?.mapBuildings ?? prevNs?.mapBuildings ?? [],
    });
    _schedulePersist();
  });

  ws.on('error', (err) => {
    console.error(`[!] Error from "${name}":`, err.message);
  });
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/**
 * Return the world-pixel centre of a settlement identified by its key,
 * or null if the key is invalid or out-of-bounds.
 * @param {string} key  e.g. 'castle:0' or 'village:3'
 * @returns {{ cx: number, cy: number }|null}
 */
function _settlementCenter(key) {
  const colonIdx = key.indexOf(':');
  if (colonIdx < 0) return null;
  const type = key.slice(0, colonIdx);
  const idx  = parseInt(key.slice(colonIdx + 1), 10);
  if (isNaN(idx)) return null;

  if (type === 'castle') {
    const c = _worldData.castles[idx];
    if (!c) return null;
    // Castle occupies a 4×4 tile block; world-pixel centre is at anchor+2 tiles.
    return { cx: (c.x + 2) * TILE_SIZE, cy: (c.y + 2) * TILE_SIZE };
  }
  if (type === 'village') {
    const v = _worldData.villages[idx];
    if (!v) return null;
    // Village occupies a 2×2 tile block; world-pixel centre is at anchor+1 tile.
    return { cx: (v.x + 1) * TILE_SIZE, cy: (v.y + 1) * TILE_SIZE };
  }
  return null;
}

/**
 * Returns true when the player's current server-side position is within
 * TERRITORY_CAPTURE_RADIUS_PX of the settlement identified by `key`.
 * @param {{ x: number, y: number }} player
 * @param {string} key
 * @returns {boolean}
 */
function _isNearSettlement(player, key) {
  const center = _settlementCenter(key);
  if (!center) return false;
  const dx = player.x - center.cx;
  const dy = player.y - center.cy;
  return Math.sqrt(dx * dx + dy * dy) <= TERRITORY_CAPTURE_RADIUS_PX;
}

/**
 * When a settlement changes hands via PvP, remove it from the previous owner's
 * `player.captured` list so the next state broadcast no longer shows a stale
 * territory overlay.
 *
 * @param {string} key          Settlement key ('castle:N' / 'village:N').
 * @param {string} newOwnerId   Id of the player who is taking ownership.
 */
function _evictPreviousOwner(key, newOwnerId) {
  const prev = sharedWorld.settlements.get(key);
  if (prev?.ownerName && prev.ownerName !== newOwnerId) {
    const prevPlayer = players.get(prev.ownerName);
    if (prevPlayer?.captured) {
      prevPlayer.captured = prevPlayer.captured.filter(c => c !== key);
    }
    const prevNs = namedSessions.get(prev.ownerName);
    if (prevNs?.captured) {
      prevNs.captured = prevNs.captured.filter(c => c !== key);
      _schedulePersist();
    }
  }
}

/**
 * Handle an 'action' message from a connected player.
 * Validates the action against authoritative state, applies it, and responds.
 *
 * The function is intentionally written to be extended: add new `kind` cases
 * here as server-side validation for additional game mechanics is implemented.
 *
 * @param {import('ws').WebSocket} ws     Sending client socket.
 * @param {string}                 id     Lowercase player id.
 * @param {string}                 name   Canonical player name.
 * @param {object}                 player Live player object from `players` map.
 * @param {object}                 msg    Parsed action message.
 */
function _handleAction(ws, id, name, player, msg) {
  const kind = typeof msg.kind === 'string' ? msg.kind : '';

  // ── capture ────────────────────────────────────────────────────────────────
  // Claim a settlement as player territory.
  // Validates: valid key, player proximity, not already owned by another player.
  if (kind === 'capture') {
    const key = msg.key;
    if (!_isValidSettlementKey(key)) {
      ws.send(JSON.stringify({ type: 'action_reject', kind, key, reason: 'invalid_key' }));
      return;
    }
    if (!_isNearSettlement(player, key)) {
      ws.send(JSON.stringify({ type: 'action_reject', kind, key, reason: 'not_near' }));
      return;
    }
    const existing = sharedWorld.settlements.get(key);
    if (existing?.ownerName && existing.ownerName !== id) {
      // Settlement owned by another player.
      if (!SERVER_CONFIG.pvpEnabled) {
        ws.send(JSON.stringify({ type: 'action_reject', kind, key, reason: 'pvp_disabled' }));
        return;
      }
      if (SERVER_CONFIG.teamsEnabled) {
        const ownerPlayer = players.get(existing.ownerName);
        const ownerTeam   = ownerPlayer?.team ?? '';
        const myTeam      = player.team ?? '';
        if (myTeam && ownerTeam && myTeam === ownerTeam) {
          ws.send(JSON.stringify({ type: 'action_reject', kind, key, reason: 'friendly_fire' }));
          return;
        }
      }
    }
    const ownerColor = typeof player.kingdom?.color === 'string' ? player.kingdom.color : '#64b5f6';
    const ownerKingdomName = typeof player.kingdom?.name === 'string' ? player.kingdom.name : '';
    // PvP: remove the settlement from the previous owner's captured list so
    // their state broadcast no longer shows a stale territory overlay.
    _evictPreviousOwner(key, id);
    sharedWorld.settlements.set(key, { ownerName: id, controllingNationId: -1, ownerColor, ownerKingdomName });
    // Add to the player's captured list if not already there.
    if (!Array.isArray(player.captured)) player.captured = [];
    if (!player.captured.includes(key)) player.captured.push(key);
    player.liberated = (player.liberated ?? []).filter(k => k !== key);
    const ns = namedSessions.get(name.toLowerCase());
    if (ns) {
      ns.captured = player.captured;
      ns.liberated = player.liberated;
      _schedulePersist();
    }
    broadcastWorldDelta([key]);
    ws.send(JSON.stringify({ type: 'action_ok', kind, key }));
    return;
  }

  // ── liberate ───────────────────────────────────────────────────────────────
  // Release a settlement to neutral status.
  // Validates: valid key, player must currently own it.
  if (kind === 'liberate') {
    const key = msg.key;
    if (!_isValidSettlementKey(key)) {
      ws.send(JSON.stringify({ type: 'action_reject', kind, key, reason: 'invalid_key' }));
      return;
    }
    const existing = sharedWorld.settlements.get(key);
    if (existing?.ownerName !== id) {
      ws.send(JSON.stringify({ type: 'action_reject', kind, key, reason: 'not_owner' }));
      return;
    }
    sharedWorld.settlements.set(key, { ownerName: null, controllingNationId: -2, ownerColor: null, ownerKingdomName: '' });
    player.captured  = (player.captured  ?? []).filter(k => k !== key);
    if (!Array.isArray(player.liberated)) player.liberated = [];
    if (!player.liberated.includes(key)) player.liberated.push(key);
    const ns = namedSessions.get(name.toLowerCase());
    if (ns) {
      ns.captured = player.captured;
      ns.liberated = player.liberated;
      _schedulePersist();
    }
    broadcastWorldDelta([key]);
    ws.send(JSON.stringify({ type: 'action_ok', kind, key }));
    return;
  }

  // ── gold_earn ──────────────────────────────────────────────────────────────
  // Client informs the server that it earned gold from a legitimate in-game
  // source.  The server validates the source against the whitelist and a
  // per-event cap, then updates its authoritative balance and sends a
  // `gold_sync` message so the client reconciles to the canonical value.
  if (kind === 'gold_earn') {
    const rawAmount = Number(msg.amount);
    const source    = typeof msg.source === 'string' ? msg.source : '';
    const cap       = GOLD_EARN_SOURCES[source];

    if (!Number.isInteger(rawAmount) || rawAmount <= 0) {
      ws.send(JSON.stringify({ type: 'action_reject', kind, reason: 'invalid_amount' }));
      return;
    }
    if (cap === undefined) {
      // Unknown source – reject entirely; legitimate income always supplies a
      // recognised source tag.
      console.warn(`[⚠] gold_earn from "${name}" rejected: unknown source "${source}"`);
      ws.send(JSON.stringify({ type: 'action_reject', kind, reason: 'unknown_source' }));
      _sendGoldSync(ws, player.gold);
      return;
    }
    const amount = Math.min(rawAmount, cap);
    player.gold = (player.gold ?? 0) + amount;
    const ns = namedSessions.get(name.toLowerCase());
    if (ns) {
      ns.gold = player.gold;
      _schedulePersist();
    }
    _sendGoldSync(ws, player.gold);
    return;
  }

  // ── gold_spend ─────────────────────────────────────────────────────────────
  // Client informs the server that it spent gold on an in-game action.
  // The server deducts from the authoritative balance.  If the balance would
  // go negative the client's gold is corrected down to the server value
  // (indicating the client had more gold than the server tracked – a sign of
  // manipulation), and a `gold_sync` correction is sent.
  if (kind === 'gold_spend') {
    const amount = Number(msg.amount);
    if (!Number.isInteger(amount) || amount <= 0) {
      ws.send(JSON.stringify({ type: 'action_reject', kind, reason: 'invalid_amount' }));
      return;
    }
    const current = player.gold ?? 0;
    if (amount > current) {
      // The client is trying to spend more than the server thinks it has.
      // This means the client's gold was inflated (cheat or deSync).
      // Hard-sync the client to the server's authoritative balance.
      console.warn(`[⚠] gold_spend from "${name}" exceeded server balance (${amount} > ${current}) – correcting`);
      _sendGoldSync(ws, current);
      return;
    }
    player.gold = current - amount;
    const ns = namedSessions.get(name.toLowerCase());
    if (ns) {
      ns.gold = player.gold;
      _schedulePersist();
    }
    // No gold_sync needed for normal spends (client applied it locally already).
    ws.send(JSON.stringify({ type: 'action_ok', kind }));
    return;
  }

  // ── All other actions ──────────────────────────────────────────────────────
  // Accepted optimistically.  The server records the action for auditing and
  // future validation expansion (diplomacy, building, trade, recruitment, etc.).
  // No immediate state change here; the client applies the change locally and
  // the authoritative state is reconciled via the 'save' / 'worldDelta' flow.
  console.log(`[⚡] Action "${kind}" from "${name}" (pending server validation)`);
  ws.send(JSON.stringify({ type: 'action_ok', kind }));
}



setInterval(() => {
  // Advance authoritative world time (always, even with no players connected).
  WORLD_TIME = (WORLD_TIME + (TICK_MS / 1000) / DAY_DURATION) % 1;

  // Advance authoritative weather timer and transition when due.
  _weatherTimer -= TICK_MS / 1000;
  if (_weatherTimer <= 0) {
    const opts    = WEATHER_TRANSITIONS[WORLD_WEATHER];
    WORLD_WEATHER = opts[Math.floor(Math.random() * opts.length)];
    _weatherTimer = MIN_WEATHER_DURATION + Math.random() * (MAX_WEATHER_DURATION - MIN_WEATHER_DURATION);
  }

  if (players.size === 0) return;

  /** @type {Record<string, { x: number, y: number, angle: number, name: string, appearance: object|null, kingdom: object|null, captured: string[], liberated: string[], team: string, mapBuildings: {type:string,tx:number,ty:number}[] }>} */
  const snapshot = {};
  for (const [pid, data] of players) {
    // Omit players whose position isn't known yet (no 'move' received).
    if (!data.hasPosition) continue;
    snapshot[pid] = {
      x: data.x, y: data.y, angle: data.angle, name: data.name,
      appearance:   data.appearance   ?? null,
      kingdom:      data.kingdom      ?? null,
      captured:     data.captured     ?? [],
      liberated:    data.liberated    ?? [],
      team:         data.team         ?? '',
      mapBuildings: data.mapBuildings ?? [],
    };
  }

  broadcast(JSON.stringify({ type: 'state', players: snapshot, ts: Date.now(), time: WORLD_TIME, weather: WORLD_WEATHER }));
}, TICK_MS);

function broadcast(payload) {
  for (const { ws } of players.values()) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
    }
  }
}

/**
 * Send `payload` to every connected player except the one with id `excludeId`.
 * Used for join/leave notifications so the subject doesn't receive their own event.
 * @param {string} excludeId
 * @param {string} payload
 */
function broadcastExcept(excludeId, payload) {
  for (const [pid, { ws }] of players) {
    if (pid !== excludeId && ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
    }
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

wss.on('listening', () => {
  console.log(`YourKingdom 伺服器已啟動，監聽埠口 ${PORT}  世界種子：${WORLD_SEED}`);
  console.log(`客戶端連線位址：ws://<你的IP>:${PORT}`);
  console.log(`伺服器設定：PvP=${SERVER_CONFIG.pvpEnabled ? '開啟' : '關閉'}  隊伍系統=${SERVER_CONFIG.teamsEnabled ? '開啟' : '關閉'}`);
  console.log(`多人狀態檔：${STATE_FILE}`);
  if (!SERVER_CONFIG.pvpEnabled) {
    console.log(`  ℹ️  設定 PVP_ENABLED=true 以啟用玩家互相攻擊`);
  }
  if (!SERVER_CONFIG.teamsEnabled) {
    console.log(`  ℹ️  設定 TEAMS_ENABLED=true 以啟用隊伍系統`);
  }
});

let _isShuttingDown = false;
function _flushAndExit(signal) {
  if (_isShuttingDown) return;
  _isShuttingDown = true;
  if (_persistTimer) {
    clearTimeout(_persistTimer);
    _persistTimer = null;
  }
  _persistNow();
  if (signal) console.log(`[i] Received ${signal}; multiplayer state flushed.`);
  process.exit(0);
}

process.once('SIGINT',  () => _flushAndExit('SIGINT'));
process.once('SIGTERM', () => _flushAndExit('SIGTERM'));
process.once('beforeExit', () => {
  if (_persistTimer) {
    clearTimeout(_persistTimer);
    _persistTimer = null;
    _persistNow();
  }
});
