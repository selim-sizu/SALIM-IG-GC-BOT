
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { IgApiClient } = require('instagram-private-api');
const { withRealtime } = require('instagram_mqtt');

const config = require('../config');
const logger = require('../utils/logger');

const THREAD_CACHE_MS = 5 * 60 * 1000;
const SEND_GAP_MS = 1000;
const MAX_TEXT_LENGTH = 900;
const STALE_MESSAGE_MS = 5 * 60 * 1000;

class SessionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionError';
  }
}

const SESSION_ERROR_NAMES = new Set([
  'SessionError',
  'IgLoginRequiredError',
  'IgUserHasLoggedOutError',
  'IgCheckpointError',
  'IgCookieNotFoundError',
  'IgUserIdNotFoundError',
]);

function isSessionError(err) {
  if (!err) return false;
  if (SESSION_ERROR_NAMES.has(err.name)) return true;

  const text = String(err.message || '').toLowerCase();
  return (
    text.includes('login_required') ||
    text.includes('checkpoint_required') ||
    text.includes('challenge_required')
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Instagram timestamps may be in seconds, milliseconds or microseconds.
function toMillis(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1e17) return n / 1e6;
  if (n >= 1e14) return n / 1e3;
  if (n >= 1e11) return n;
  return n * 1000;
}

function threadIdFromPath(value) {
  const match = String(value || '').match(/\/direct_v2\/threads\/([^/]+)/);
  return match ? match[1] : '';
}

function splitText(text, max) {
  const value = String(text);
  if (value.length <= max) return [value];

  const parts = [];
  let current = '';

  for (const line of value.split('\n')) {
    let rest = line;

    while (rest.length > max) {
      if (current) {
        parts.push(current);
        current = '';
      }
      parts.push(rest.slice(0, max));
      rest = rest.slice(max);
    }

    const candidate = current ? `${current}\n${rest}` : rest;
    if (candidate.length > max) {
      parts.push(current);
      current = rest;
    } else {
      current = candidate;
    }
  }

  if (current) parts.push(current);
  return parts;
}

// ---------------------------------------------------------------------
// Session loading
// Accepted formats (environment variable IG_SESSION, or session.json):
//  1. Cookie-Editor / EditThisCookie export (JSON list of cookies)
//  2. A saved library state (from ig.state.serialize())
//  3. A tough-cookie jar JSON (from ig.state.serializeCookieJar())
//  4. A cookie header text: sessionid=...; csrftoken=...; ds_user_id=...
//  5. Only the sessionid value
// ---------------------------------------------------------------------

function readSession() {
  const envName = config.instagram.sessionEnvName;
  const fromEnv = process.env[envName];
  if (fromEnv && fromEnv.trim()) {
    return {
      text: fromEnv.replace(/^\uFEFF/, '').trim(),
      source: `environment variable ${envName}`,
    };
  }

  const fileName = config.instagram.sessionFile;
  const candidates = [
    path.resolve(process.cwd(), fileName),
    path.join('/etc/secrets', path.basename(fileName)),
  ];

  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
      if (text) return { text, source: `file ${file}` };
    } catch (err) {
      logger.warn(`Could not read ${file}: ${err.message}`);
    }
  }

  return null;
}

function toCookieList(list) {
  return list.map((c) => ({
    name: c && (c.name || c.key),
    value: c && c.value,
  }));
}

function parseSession(text) {
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (err) {
    data = null;
  }

  if (Array.isArray(data)) {
    return { kind: 'cookies', cookies: toCookieList(data) };
  }

  if (data && typeof data === 'object') {
    if (typeof data.cookies === 'string' && data.constants) {
      return { kind: 'state', state: data };
    }
    if (Array.isArray(data.cookies)) {
      return { kind: 'cookies', cookies: toCookieList(data.cookies) };
    }
    return {
      kind: 'cookies',
      cookies: Object.entries(data).map(([name, value]) => ({
        name,
        value: typeof value === 'string' || typeof value === 'number' ? value : '',
      })),
    };
  }

  if (text.includes('=')) {
    return {
      kind: 'cookies',
      cookies: text.split(';').map((part) => {
        const index = part.indexOf('=');
        if (index === -1) return { name: '', value: '' };
        return {
          name: part.slice(0, index).trim(),
          value: part.slice(index + 1).trim(),
        };
      }),
    };
  }

  return { kind: 'cookies', cookies: [{ name: 'sessionid', value: text }] };
}

function cleanCookies(list) {
  const result = new Map();

  for (const item of list) {
    if (!item) continue;

    const name = String(item.name || '').trim();
    const value = String(
      item.value === undefined || item.value === null ? '' : item.value
    )
      .trim()
      .replace(/^"|"$/g, '');

    if (!name || !value) continue;
    if (/[\s;,=]/.test(name) || /[;\r\n]/.test(value)) continue;

    result.set(name, value);
  }

  return result;
}

function userIdFromSessionId(sessionId) {
  try {
    const first = decodeURIComponent(sessionId).split(':')[0];
    return /^\d+$/.test(first) ? first : null;
  } catch (err) {
    return null;
  }
}

async function createClient() {
  const found = readSession();
  if (!found) {
    throw new SessionError(
      'No Instagram session found. Add "session.json" to the project root or set the IG_SESSION environment variable.'
    );
  }

  const parsed = parseSession(found.text);
  const ig = withRealtime(new IgApiClient());

  if (parsed.kind === 'state') {
    try {
      await ig.state.deserialize(parsed.state);
    } catch (err) {
      throw new SessionError(`The saved session state could not be read: ${err.message}`);
    }
  } else {
    const cookies = cleanCookies(parsed.cookies);

    if (!cookies.has('sessionid')) {
      throw new SessionError('The session has no "sessionid" cookie. Export the cookies again.');
    }

    const userId = cookies.get('ds_user_id') || userIdFromSessionId(cookies.get('sessionid'));
    if (!cookies.has('ds_user_id') && userId) {
      cookies.set('ds_user_id', userId);
    }

      ig.state.generateDevice(process.env.IG_USERNAME || userId || config.bot.name);

    if (!userId) {
      throw new SessionError('Could not find the user id in the session. Export the cookies again.');
    }

    // The app-style login header, built from the browser session cookie.
    ig.state.authorization = `Bearer IGT:2:${Buffer.from(
      JSON.stringify({
        ds_user_id: userId,
        sessionid: cookies.get('sessionid'),
        should_use_header_over_cookies: true,
      })
    ).toString('base64')}`;

    for (const [name, value] of cookies) {
      try {
        ig.state.cookieJar.setCookie(
          `${name}=${value}; Domain=.instagram.com; Path=/; Secure`,
          'https://i.instagram.com/'
        );
      } catch (err) {
        logger.warn(`Could not apply the "${name}" cookie`);
      }
    }
  }

  logger.info(`Instagram session loaded from ${found.source}`);
  return ig;
}

// ---------------------------------------------------------------------
// Connection
// Events: 'ready', 'message', 'memberJoin', 'fatal'
// ---------------------------------------------------------------------

class InstagramConnection extends EventEmitter {
  constructor() {
    super();
    this.ig = null;
    this.me = null;
    this.connected = false;
    this.stopped = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.threads = new Map();
    this.members = new Map();
    this.seen = new Set();
    this.seenOrder = [];
    this.sendChain = Promise.resolve();
    this.lastSendAt = 0;
  }

  async start() {
    this.stopped = false;

    try {
      await this.connect();
    } catch (err) {
      if (isSessionError(err)) {
        this.stopped = true;
        throw err;
      }
      logger.error('Could not connect to Instagram:', err.message);
      this.scheduleReconnect('first connection failed', null);
    }
  }

  async connect() {
    const ig = await createClient();

    let me;
    try {
      me = await ig.account.currentUser();
    } catch (err) {
      if (isSessionError(err)) {
        throw new SessionError(
          `Instagram rejected the session (expired or invalid). Create a new session and update it. Details: ${err.message}`
        );
      }
      throw err;
    }

    this.ig = ig;
    this.me = { id: String(me.pk), username: String(me.username || '').toLowerCase() };
    logger.info(`Logged in as @${this.me.username}`);

    this.attachListeners(ig);

    try {
      const inbox = await ig.feed.directInbox().request();
      this.seedThreads(inbox);
      await ig.realtime.connect({ irisData: inbox });
    } catch (err) {
      this.dropClient(ig);
      throw err;
    }

    this.connected = true;
    this.reconnectAttempts = 0;
    logger.info('Realtime connection is ready. The bot is listening for messages.');
    this.emit('ready', this.me);
  }

  attachListeners(ig) {
    ig.realtime.on('message', (data) => {
      this.handleRealtimeMessage(ig, data).catch((err) => {
        logger.error('Could not process a message:', err.message);
      });
    });

    ig.realtime.on('error', (err) => {
      logger.error('Realtime error:', err && err.message ? err.message : err);
      this.scheduleReconnect('realtime error', ig);
    });

    ig.realtime.on('close', () => {
      logger.warn('Realtime connection closed');
      this.scheduleReconnect('connection closed', ig);
    });
  }

  dropClient(ig) {
    if (this.ig === ig) {
      this.ig = null;
      this.connected = false;
    }

    try {
      if (ig && ig.realtime && typeof ig.realtime.disconnect === 'function') {
        const result = ig.realtime.disconnect();
        if (result && typeof result.catch === 'function') {
          result.catch(() => {});
        }
      }
    } catch (err) {
      // ignore
    }
  }

  scheduleReconnect(reason, ig) {
    if (this.stopped) return;
    if (ig && this.ig !== ig) return;
    if (this.reconnectTimer) return;

    if (ig) this.dropClient(ig);

    const max = config.instagram.maxReconnectAttempts;
    if (this.reconnectAttempts >= max) {
      this.stopped = true;
      logger.error(`Stopped after ${max} failed reconnect attempts.`);
      this.emit('fatal', new Error('Too many failed reconnect attempts'));
      return;
    }

    this.reconnectAttempts += 1;
    const delay =
      config.instagram.reconnectDelaySeconds * 1000 * Math.min(this.reconnectAttempts, 5);

    logger.warn(
      `Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempts}/${max}). Reason: ${reason}`
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err) => this.handleConnectFailure(err));
    }, delay);
  }

  handleConnectFailure(err) {
    if (isSessionError(err)) {
      this.stopped = true;
      logger.error('Session problem:', err.message);
      this.emit('fatal', err);
      return;
    }

    logger.error('Reconnect failed:', err.message);
    this.scheduleReconnect('connection failed', null);
  }

  alreadySeen(id) {
    if (this.seen.has(id)) return true;

    this.seen.add(id);
    this.seenOrder.push(id);

    const limit = config.instagram.duplicateCacheSize;
    while (this.seenOrder.length > limit) {
      this.seen.delete(this.seenOrder.shift());
    }
    return false;
  }

  normalizeThread(raw) {
    if (!raw || !raw.thread_id) return null;

    return {
      id: String(raw.thread_id),
      title: String(raw.thread_title || ''),
      isGroup: Boolean(raw.is_group),
      users: (Array.isArray(raw.users) ? raw.users : []).map((u) => ({
        id: String(u.pk),
        username: String(u.username || '').toLowerCase(),
        fullName: String(u.full_name || ''),
      })),
      adminIds: (Array.isArray(raw.admin_user_ids) ? raw.admin_user_ids : []).map(String),
      fetchedAt: Date.now(),
    };
  }

  seedThreads(inbox) {
    const threads = inbox && inbox.inbox && inbox.inbox.threads;
    if (!Array.isArray(threads)) return;

    for (const raw of threads) {
      const info = this.normalizeThread(raw);
      if (!info) continue;
      this.threads.set(info.id, info);
      this.members.set(info.id, new Set(info.users.map((u) => u.id)));
    }
  }

  async getThread(threadId, force = false) {
    const cached = this.threads.get(threadId);
    if (cached && !force && Date.now() - cached.fetchedAt < THREAD_CACHE_MS) {
      return cached;
    }
    if (!this.ig) return cached || null;

    try {
      const response = await this.ig.feed.directThread({ thread_id: threadId }).request();
      const info = this.normalizeThread(response && response.thread);
      if (info) {
        this.threads.set(threadId, info);
        return info;
      }
    } catch (err) {
      logger.warn(`Could not load thread ${threadId}: ${err.message}`);
    }

    return cached || null;
  }

  // Called when the group changes (someone joined, left, title changed...).
  async checkMembers(threadId) {
    const known = this.members.get(threadId);
    const fresh = await this.getThread(threadId, true);
    if (!fresh) return;

    const currentIds = new Set(fresh.users.map((u) => u.id));
    this.members.set(threadId, currentIds);

    if (!known || !fresh.isGroup) return;

    const added = fresh.users.filter((u) => !known.has(u.id));
    if (added.length > 0) {
      this.emit('memberJoin', { thread: fresh, members: added });
    }
  }

  async handleRealtimeMessage(ig, data) {
    if (this.ig !== ig || !this.me) return;

    const message = data && data.message;
    if (!message) return;
    if (message.op && message.op !== 'add') return;

    const itemId = String(message.item_id || '');
    if (itemId && this.alreadySeen(itemId)) return;

    const senderId = String(message.user_id || '');
    if (!senderId || senderId === this.me.id) return;

    const threadId = String(message.thread_id || threadIdFromPath(message.path) || '');
    if (!threadId) return;

    const sentAt = toMillis(message.timestamp);
    if (sentAt && Date.now() - sentAt > STALE_MESSAGE_MS) {
      logger.debug('Ignoring an old message');
      return;
    }

    if (message.item_type === 'action_log') {
      await this.checkMembers(threadId);
      return;
    }

    if (message.item_type !== 'text' || typeof message.text !== 'string') return;

    let thread = await this.getThread(threadId);
    if (!thread) return;

    if (!this.members.has(threadId)) {
      this.members.set(threadId, new Set(thread.users.map((u) => u.id)));
    }

    let user = thread.users.find((u) => u.id === senderId);
    if (!user) {
      const fresh = await this.getThread(threadId, true);
      if (fresh) {
        thread = fresh;
        user = fresh.users.find((u) => u.id === senderId);
      }
    }

    this.emit('message', {
      messageId: itemId,
      text: message.text,
      timestamp: sentAt || Date.now(),
      sender: {
        id: senderId,
        username: user ? user.username : '',
        fullName: user ? user.fullName : '',
      },
      thread: {
        id: thread.id,
        title: thread.title,
        isGroup: thread.isGroup,
        users: thread.users,
        adminIds: thread.adminIds,
      },
      reply: (text) => this.sendText(threadId, text),
      replyPhoto: (buffer) => this.sendPhoto(threadId, buffer),
    });
  }

  enqueue(task) {
    const run = this.sendChain.then(async () => {
      const wait = this.lastSendAt + SEND_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);

      try {
        return await task();
      } finally {
        this.lastSendAt = Date.now();
      }
    });

    this.sendChain = run.catch(() => {});
    return run;
  }

  sendText(threadId, text) {
    const value = String(text === undefined || text === null ? '' : text);
    if (!value.trim()) return Promise.resolve();

    const parts = splitText(value, MAX_TEXT_LENGTH);

    return this.enqueue(async () => {
      if (!this.ig) throw new Error('Not connected to Instagram');

      for (let i = 0; i < parts.length; i += 1) {
        if (i > 0) await sleep(SEND_GAP_MS);
        await this.ig.entity.directThread(String(threadId)).broadcastText(parts[i]);
      }
    });
  }

  sendPhoto(threadId, buffer) {
    return this.enqueue(async () => {
      if (!this.ig) throw new Error('Not connected to Instagram');
      await this.ig.entity.directThread(String(threadId)).broadcastPhoto({ file: buffer });
    });
  }

  getStatus() {
    return {
      connected: this.connected,
      username: this.me ? this.me.username : '',
      reconnectAttempts: this.reconnectAttempts,
      cachedThreads: this.threads.size,
    };
  }

  async stop() {
    this.stopped = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ig) this.dropClient(this.ig);
  }
}

const connection = new InstagramConnection();
connection.SessionError = SessionError;

module.exports = connection;
