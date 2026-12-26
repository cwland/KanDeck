/**
 * KanDeck MCP server — lets any app that speaks the Model Context Protocol
 * (an AI assistant, an automation) read and manage boards, cards and the
 * Inbox. See README → "MCP server".
 *
 * On/off and what connected apps may do are set in App settings → MCP server
 * (src/mcp/settings.js). Off by default. Tools an app isn't allowed to use
 * aren't offered, and each call is checked again before it runs.
 *
 * It listens on its OWN port (MCP_PORT, default 8081) and serves only
 * POST /mcp and GET /health, so that one port can be published to the
 * internet without exposing the web app or the rest of the API.
 *
 * Auth: KanDeck's API key (App Settings → API, or API_KEY), sent as
 * `Authorization: Bearer <key>`, `X-API-Key: <key>`, or `?key=<key>` on the
 * address (for clients that only take a URL). Wrong keys are rate-limited
 * per address.
 *
 * Every tool runs one of KanDeck's REST routes with the caller's key, so the
 * same validation, routing tags and live UI updates apply as for the API.
 * Stateless: a fresh MCP server and transport per request. No tool deletes.
 */
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import config from '../config.js';
import { isValidApiKey } from '../auth.js';
import { getMcpSettings, mcpHardOff } from './settings.js';

export const DEFAULT_MCP_PORT = 8081;

/** Whether the MCP port is opened at all (MCP_ENABLED=false keeps it closed) and which port. */
export function mcpListen(env = process.env) {
  const enabled = !mcpHardOff();
  const raw = String(env.MCP_PORT ?? '').trim();
  const port = raw ? Number(raw) : DEFAULT_MCP_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`MCP_PORT must be a port number (1-65535), not "${raw}"`);
  return { enabled, port };
}

const NEEDS_KEY = 'A KanDeck API key is needed (App Settings → API): Authorization: Bearer <key>, X-API-Key: <key>, or ?key=<key> on the address';

/** The key as sent: X-API-Key, else Authorization: Bearer, else ?key=. */
function keyFrom(req) {
  const x = req.get('x-api-key');
  if (x && x.trim()) return x.trim();
  const m = (req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim() || null;
  const q = req.query?.key;
  return typeof q === 'string' && q.trim() ? q.trim() : null;
}

// ---- wrong-key limiter: 10 wrong keys per address per 10 minutes ----------
const WRONG_MAX = 10;
const WRONG_WINDOW_MS = 10 * 60 * 1000;
const wrong = new Map(); // ip -> { count, since }
function wrongKeyOver(ip, now = Date.now()) {
  const w = wrong.get(ip);
  if (!w || now - w.since > WRONG_WINDOW_MS) return 0;
  return w.count >= WRONG_MAX ? Math.ceil((w.since + WRONG_WINDOW_MS - now) / 1000) : 0;
}
function noteWrongKey(ip, now = Date.now()) {
  const w = wrong.get(ip);
  if (!w || now - w.since > WRONG_WINDOW_MS) wrong.set(ip, { count: 1, since: now });
  else w.count++;
  if (wrong.size > 5000) for (const [k, v] of wrong) if (now - v.since > WRONG_WINDOW_MS) wrong.delete(k);
}

// ---- calling KanDeck's own REST API ---------------------------------------
const WILDCARD = ['', '0.0.0.0', '::', '[::]'];
function apiBase() {
  const host = WILDCARD.includes(String(config.host || '')) ? '127.0.0.1' : config.host;
  return `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${config.port}/api`;
}

async function callApi(key, method, path, { query, body } = {}) {
  const url = new URL(apiBase() + path);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  const r = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) {
    const msg = (data && data.error) || `KanDeck answered HTTP ${r.status}`;
    const e = new Error(msg); e.status = r.status; throw e;
  }
  return data;
}

// ---- helpers used by several tools ----------------------------------------
async function listBoards(key) {
  return (await callApi(key, 'GET', '/boards')).boards || [];
}

/** A board by id or (case-insensitive) name; exact name first, then "contains". */
async function resolveBoard(key, ref) {
  const all = await listBoards(key);
  const r = String(ref).trim().toLowerCase();
  const hit = all.find((b) => b.id === ref) || all.find((b) => b.name.toLowerCase() === r)
    || all.filter((b) => b.name.toLowerCase().includes(r));
  if (Array.isArray(hit)) {
    if (hit.length === 1) return hit[0];
    if (!hit.length) throw new Error(`No board matches "${ref}". Boards: ${all.map((b) => b.name).join(', ')}`);
    throw new Error(`"${ref}" matches several boards: ${hit.map((b) => b.name).join(', ')}. Use the exact name or id.`);
  }
  return hit;
}

/** A lane (column) of a full board by id or name; "done" means the board's done lane (the last one). */
function resolveLane(board, ref) {
  const cols = board.columns || [];
  const r = String(ref).trim().toLowerCase();
  if (['done', 'complete', 'completed'].includes(r) && cols.length && !cols.some((c) => c.name.toLowerCase() === r)) return cols[cols.length - 1];
  const hit = cols.find((c) => c.id === ref) || cols.find((c) => c.name.toLowerCase() === r)
    || cols.find((c) => c.name.toLowerCase().includes(r));
  if (!hit) throw new Error(`Board "${board.name}" has no lane "${ref}". Lanes: ${cols.map((c) => c.name).join(', ')}`);
  return hit;
}

async function findCard(key, cardId) {
  const res = await callApi(key, 'GET', '/tasks/query', { query: { status: 'all', limit: 1000 } });
  const t = (res.tasks || []).find((x) => x.cardId === cardId);
  if (!t) throw new Error(`No card with id ${cardId} (archived open cards can't be found this way)`);
  return t;
}

const slimCard = (c) => ({
  id: c.id, subject: c.subject,
  description: c.description || undefined,
  dueDate: c.dueDate || null, alarm: c.alarm || null,
  priority: c.priority || 'none', tags: c.tags || [],
  link: c.email || null, source: c.source || null,
  complete: !!c.complete, completedAt: c.completedAt || null,
});

// ---- tool inputs, in the words the assistant sees --------------------------
const boardRef = z.string().min(1).describe('A board name (e.g. "Personal") or board id, from list_boards');
const laneRef = z.string().min(1).describe('A lane name (e.g. "In Progress") or lane id, from get_board. "Done" means the board\'s done lane (the last one).');
const cardId = z.string().min(1).describe('The card id (cardId from query_tasks / search_cards, or id from get_board)');
const dueDate = z.string().regex(/^\d{4}-\d{2}-\d{2}(T.*)?$/).describe('Due date, YYYY-MM-DD (or a full ISO date-time)');
const alarm = z.string().describe('Reminder date-time, ISO 8601, e.g. 2027-01-05T09:00 (server time zone) or with an offset');
const priority = z.string().describe('A category id from list_categories, e.g. urgent, high, medium, low or none');
const tags = z.array(z.string().min(1).max(60)).max(20).describe('Tags. A tag that matches a board\'s routing tag sends a new task (with no board given) to that board');
const link = z.string().max(2000).describe('A link (URL) or email address to attach to the card');

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 1) }] });
const fail = (err) => ({ content: [{ type: 'text', text: `Error: ${err.message || err}` }], isError: true });

class NotAllowed extends Error {}
const PERM_LABEL = {
  readBoards: 'read boards', readCards: 'read cards', readInbox: 'read the Inbox', readTags: 'read tags & categories',
  search: 'search', addCards: 'add cards', editCards: 'edit cards', moveCards: 'move cards', completeCards: 'mark cards done',
  archiveCards: 'archive cards', editTags: 'add & remove tags', fileInbox: 'file & edit Inbox items',
  deleteCards: 'delete cards', deleteInbox: 'delete Inbox items', deleteTags: 'delete tags',
};

/** One MCP server bound to the caller's key and the current permissions. */
function buildServer(key, perms) {
  const can = (id) => !!perms[id];
  const need = (...ids) => { for (const id of ids) if (!can(id)) throw new NotAllowed(`Not allowed: "${PERM_LABEL[id] || id}" is turned off in KanDeck (App settings → MCP server).`); };
  const deleting = can('deleteCards') || can('deleteInbox') || can('deleteTags');
  const server = new McpServer({ name: 'kandeck', version: config.version || '0' }, {
    instructions:
      'KanDeck is a self-hosted Kanban app. Boards have lanes (columns); the LAST lane of every board is its done lane. ' +
      'New tasks with no board go to the Inbox, unless a tag matches a board\'s routing tag. ' +
      'Use query_tasks to find open/overdue/due-today work across boards, get_board for one board\'s lanes and cards. ' +
      'Dates are YYYY-MM-DD in the server\'s time zone. Only the tools listed are allowed by the owner. ' +
      (deleting ? 'Deleting is permanent: confirm with the user before you delete anything. ' : 'Nothing here deletes; archive a card with update_task (archived: true) if that is allowed. '),
  });
  /** Register a tool only if every permission in `perm` is on; `run` re-checks via need(). */
  const tool = (name, perm, title, description, input, run, annotations = {}) => {
    if (![].concat(perm).every(can)) return;
    server.registerTool(name, { title, description, inputSchema: input, annotations: { title, ...annotations } }, async (args) => {
      try { need(...[].concat(perm)); return ok(await run(args || {})); } catch (e) { return fail(e); }
    });
  };
  const READ = { readOnlyHint: true, openWorldHint: false };
  const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const DESTROY = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

  // ---- read ----
  tool('list_boards', 'readBoards', 'List boards',
    'Every active board with its id, open/total card counts and routing tags.', {},
    async () => (await listBoards(key)).map((b) => ({
      id: b.id, name: b.name, description: b.description || undefined,
      openCards: b.openCount, totalCards: b.cardCount, routingTags: can('readTags') ? (b.routeTags || []) : undefined,
    })), READ);

  tool('get_board', 'readBoards', 'Read a board',
    can('readCards') ? 'One board\'s lanes in order (the last is the done lane) with their cards. Archived cards are left out; done cards only when include_done is true.'
      : 'One board\'s lanes in order (the last is the done lane) with card counts. (Reading cards is turned off.)',
    { board: boardRef, include_done: z.boolean().optional().describe('Also list cards in the done lane (default false)') },
    async ({ board, include_done }) => {
      const b = await callApi(key, 'GET', `/boards/${encodeURIComponent((await resolveBoard(key, board)).id)}`);
      const last = b.columns.length - 1;
      return {
        id: b.id, name: b.name, description: b.description || undefined,
        lanes: b.columns.map((c, i) => {
          const cards = c.cards.filter((k) => !k.archived);
          const isDone = i === last;
          return {
            id: c.id, name: c.name, isDoneLane: isDone, cardCount: cards.length,
            cards: !can('readCards') || (isDone && !include_done) ? undefined : cards.map(slimCard),
          };
        }),
      };
    }, READ);

  tool('query_tasks', 'readCards', 'Find tasks',
    'Cards across all boards, filtered on the server. Open tasks are sorted by due date (soonest first). Good for "what\'s due today", "what\'s overdue", "what did I finish this week".',
    {
      due: z.enum(['any', 'today', 'tomorrow', 'week', 'overdue', 'none']).optional().describe('today, tomorrow, week (next 7 days), overdue, none (no due date) or any (default)'),
      status: z.enum(['open', 'complete', 'all']).optional().describe('open (default), complete or all'),
      board: z.string().optional().describe('Only boards whose name contains this (or a board id)'),
      priority: z.string().optional().describe('Only this category id (see list_categories)'),
      q: z.string().optional().describe('Only cards whose title, description or tags contain this'),
      completed_within: z.number().int().min(0).max(3650).optional().describe('Only cards completed within this many days (implies status complete)'),
      limit: z.number().int().min(1).max(1000).optional().describe('Most cards to return (default 200)'),
    },
    async (a) => callApi(key, 'GET', '/tasks/query', { query: {
      due: a.due, status: a.status, board: a.board, priority: a.priority, q: a.q, completedWithin: a.completed_within, limit: a.limit,
    } }), READ);

  tool('search_cards', ['search', 'readCards'], 'Search cards', 'Search every board\'s cards by text (title, description, tags).',
    { q: z.string().min(1).describe('What to search for') },
    async ({ q }) => callApi(key, 'GET', '/search', { query: { q } }), READ);

  tool('list_inbox', 'readInbox', 'Read the Inbox', 'Items waiting in the Inbox (not yet filed onto a board).', {},
    async () => ((await callApi(key, 'GET', '/inbox')).items || []).map((i) => ({
      id: i.id, subject: i.subject, description: i.description || undefined, dueDate: i.dueDate || null,
      alarm: i.alarm || null, priority: i.priority || 'none', tags: i.tags || [], link: i.email || null,
      source: i.source || null, createdAt: i.createdAt || null,
    })), READ);

  tool('list_categories', 'readTags', 'List categories', 'The priority categories cards can have (id and name), e.g. urgent, high, medium, low, none.', {},
    async () => ((await callApi(key, 'GET', '/settings')).priorities || []).map((p) => ({ id: p.id, name: p.name })), READ);

  tool('list_tags', 'readTags', 'List tags', 'Every tag in use on cards and Inbox items, with how many use it.', {},
    async () => (await tagUsage(key)).map(({ tag, cards, inbox }) => ({ tag, cards: cards.length, inboxItems: inbox.length })), READ);

  // ---- write ----
  tool('add_task', 'addCards', 'Add a task',
    'Create a card. With a board it goes to that board (first lane, or the lane given). Without one it goes to the board whose routing tag matches its tags, otherwise to the Inbox.',
    {
      subject: z.string().min(1).max(300).describe('The card title'),
      description: z.string().max(20000).optional().describe('Details (Markdown)'),
      due_date: dueDate.optional(), alarm: alarm.optional(), priority: priority.optional(),
      tags: tags.optional(), link: link.optional(),
      board: boardRef.optional(), lane: laneRef.optional().describe('Lane on that board (needs board)'),
    },
    async (a) => {
      const body = {
        subject: a.subject, description: a.description, dueDate: a.due_date, alarm: a.alarm,
        priority: a.priority, tags: a.tags, email: a.link, source: 'mcp',
      };
      let meta = null;
      if (a.board) {
        meta = await resolveBoard(key, a.board);
        body.boardId = meta.id;
        if (a.lane) body.columnId = resolveLane(await callApi(key, 'GET', `/boards/${encodeURIComponent(meta.id)}`), a.lane).id;
      } else if (a.lane) throw new Error('lane needs a board');
      if (a.tags && a.tags.length) need('editTags');
      const r = await callApi(key, 'POST', '/tasks', { body });
      return { addedTo: r.target === 'inbox' ? 'Inbox' : (r.boardName || meta?.name || r.boardId), routedBy: r.routedBy || undefined, card: slimCard(r.card || r.item) };
    }, WRITE);

  if (['editCards', 'editTags', 'archiveCards', 'moveCards'].some(can)) tool('update_task', [], 'Change a task',
    'Edit a card\'s fields, move it to another lane, or move it to another board. Only the fields given change. Pass null for due_date, alarm or link to clear them.',
    {
      card_id: cardId,
      subject: z.string().min(1).max(300).optional(), description: z.string().max(20000).optional(),
      due_date: dueDate.nullable().optional(), alarm: alarm.nullable().optional(), priority: priority.optional(),
      tags: tags.optional().describe('Replaces all of the card\'s tags'), link: link.nullable().optional(),
      archived: z.boolean().optional().describe('true archives the card (hides it); false restores it'),
      board: boardRef.optional().describe('Move to this board (lands in its first lane unless lane is given)'),
      lane: laneRef.optional().describe('Move to this lane ("Done" completes it)'),
    },
    async (a) => {
      if (['subject', 'description', 'due_date', 'alarm', 'priority', 'link'].some((k) => a[k] !== undefined)) need('editCards');
      if (a.tags !== undefined) need('editTags');
      if (a.archived !== undefined) need('archiveCards');
      if (a.board !== undefined || a.lane !== undefined) need('moveCards');
      const where = await findCard(key, a.card_id);
      const body = {};
      if (a.subject !== undefined) body.subject = a.subject;
      if (a.description !== undefined) body.description = a.description;
      if (a.due_date !== undefined) body.dueDate = a.due_date;
      if (a.alarm !== undefined) body.alarm = a.alarm;
      if (a.priority !== undefined) body.priority = a.priority;
      if (a.tags !== undefined) body.tags = a.tags;
      if (a.link !== undefined) body.email = a.link;
      if (a.archived !== undefined) body.archived = a.archived;
      let targetBoardId = where.boardId;
      if (a.board) { targetBoardId = (await resolveBoard(key, a.board)).id; if (targetBoardId !== where.boardId) body.boardId = targetBoardId; }
      if (a.lane) body.columnId = resolveLane(await callApi(key, 'GET', `/boards/${encodeURIComponent(targetBoardId)}`), a.lane).id;
      if (!Object.keys(body).length) throw new Error('Nothing to change');
      const r = await callApi(key, 'PUT', `/tasks/${encodeURIComponent(a.card_id)}`, { body });
      return { boardId: r.boardId, card: slimCard(r.card) };
    }, WRITE);

  tool('complete_task', 'completeCards', 'Mark a task done', 'Move a card to its board\'s done lane (the last lane).',
    { card_id: cardId },
    async ({ card_id }) => {
      const where = await findCard(key, card_id);
      if (where.complete) return { alreadyDone: true, boardName: where.boardName, subject: where.subject };
      const b = await callApi(key, 'GET', `/boards/${encodeURIComponent(where.boardId)}`);
      const done = b.columns[b.columns.length - 1];
      const r = await callApi(key, 'PUT', `/tasks/${encodeURIComponent(card_id)}`, { body: { columnId: done.id } });
      return { boardName: b.name, lane: done.name, card: slimCard(r.card) };
    }, WRITE);

  tool('file_inbox_item', 'fileInbox', 'File an Inbox item', 'Move an Inbox item onto a board (its first lane, or the lane given).',
    { item_id: z.string().min(1).describe('The Inbox item id, from list_inbox'), board: boardRef, lane: laneRef.optional() },
    async ({ item_id, board, lane }) => {
      const meta = await resolveBoard(key, board);
      const body = { boardId: meta.id };
      if (lane) body.columnId = resolveLane(await callApi(key, 'GET', `/boards/${encodeURIComponent(meta.id)}`), lane).id;
      const r = await callApi(key, 'POST', `/inbox/${encodeURIComponent(item_id)}/move`, { body });
      return { boardName: meta.name, card: r.card ? slimCard(r.card) : undefined };
    }, WRITE);

  tool('update_inbox_item', 'fileInbox', 'Change an Inbox item', 'Edit an Inbox item\'s fields before filing it. Only the fields given change.',
    {
      item_id: z.string().min(1).describe('The Inbox item id, from list_inbox'),
      subject: z.string().min(1).max(300).optional(), description: z.string().max(20000).optional(),
      due_date: dueDate.nullable().optional(), alarm: alarm.nullable().optional(), priority: priority.optional(),
      tags: tags.optional(), link: link.nullable().optional(),
    },
    async (a) => {
      const body = {};
      for (const [from, to] of [['subject', 'subject'], ['description', 'description'], ['due_date', 'dueDate'], ['alarm', 'alarm'], ['priority', 'priority'], ['tags', 'tags'], ['link', 'email']])
        if (a[from] !== undefined) body[to] = a[from];
      if (body.tags !== undefined) need('editTags');
      if (!Object.keys(body).length) throw new Error('Nothing to change');
      return callApi(key, 'PUT', `/inbox/${encodeURIComponent(a.item_id)}`, { body });
    }, WRITE);

  // ---- delete (each off unless allowed in App settings → MCP server) ----
  tool('delete_task', 'deleteCards', 'Delete a task',
    'Permanently delete a card. There is no undo: confirm with the user first. (To hide it instead, archive it with update_task.)',
    { card_id: cardId },
    async ({ card_id }) => {
      const where = await findCard(key, card_id);
      await callApi(key, 'DELETE', `/boards/${encodeURIComponent(where.boardId)}/cards/${encodeURIComponent(card_id)}`);
      return { deleted: true, boardName: where.boardName, subject: where.subject };
    }, DESTROY);

  tool('delete_inbox_item', 'deleteInbox', 'Delete an Inbox item', 'Permanently delete an Inbox item. There is no undo: confirm with the user first.',
    { item_id: z.string().min(1).describe('The Inbox item id, from list_inbox') },
    async ({ item_id }) => {
      await callApi(key, 'DELETE', `/inbox/${encodeURIComponent(item_id)}`);
      return { deleted: true, item_id };
    }, DESTROY);

  tool('delete_tag', 'deleteTags', 'Delete a tag everywhere',
    'Remove a tag from every card and Inbox item that has it (case-insensitive). The cards themselves stay. Confirm with the user first.',
    { tag: z.string().min(1).max(60).describe('The tag to remove, e.g. "errands"') },
    async ({ tag }) => {
      const hit = (await tagUsage(key)).find((t) => t.tag.toLowerCase() === tag.trim().toLowerCase());
      if (!hit) return { removed: false, note: `No card or Inbox item has the tag "${tag}"` };
      const drop = (tags) => (tags || []).filter((t) => t.toLowerCase() !== hit.tag.toLowerCase());
      for (const c of hit.cards) await callApi(key, 'PUT', `/tasks/${encodeURIComponent(c.cardId)}`, { body: { tags: drop(c.tags) } });
      for (const i of hit.inbox) await callApi(key, 'PUT', `/inbox/${encodeURIComponent(i.id)}`, { body: { tags: drop(i.tags) } });
      return { removed: true, tag: hit.tag, cards: hit.cards.length, inboxItems: hit.inbox.length };
    }, DESTROY);

  return server;
}

/** Every tag in use, with the cards (all boards, done and archived too) and Inbox items carrying it. */
async function tagUsage(key) {
  const tasks = (await callApi(key, 'GET', '/tasks/query', { query: { status: 'all', limit: 1000 } })).tasks || [];
  const items = (await callApi(key, 'GET', '/inbox')).items || [];
  const by = new Map();
  const slot = (t) => { const k = t.toLowerCase(); if (!by.has(k)) by.set(k, { tag: t, cards: [], inbox: [] }); return by.get(k); };
  for (const c of tasks) for (const t of c.tags || []) slot(t).cards.push(c);
  for (const i of items) for (const t of i.tags || []) slot(t).inbox.push(i);
  return [...by.values()].sort((a, b) => (b.cards.length + b.inbox.length) - (a.cards.length + a.inbox.length) || a.tag.localeCompare(b.tag));
}

/** The MCP app: POST /mcp and GET /health only. */
export function buildMcpApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' }); next(); });

  app.get('/health', async (req, res) => {
    const { enabled } = await getMcpSettings().catch(() => ({ enabled: false }));
    res.json({ ok: true, version: config.version, enabled });
  });

  const rpcError = (res, status, message) => res.status(status).json({ jsonrpc: '2.0', error: { code: -32001, message }, id: null });

  app.post('/mcp', express.json({ limit: '1mb' }), async (req, res) => {
    const ip = req.ip;
    const wait = wrongKeyOver(ip);
    const key = keyFrom(req);
    if (!key || !(await isValidApiKey(key))) {
      if (wait) return rpcError(res, 429, `Too many wrong keys. Wait ${wait} seconds and try again.`);
      if (key) { noteWrongKey(ip); console.warn(`[mcp] refused a wrong API key from ${ip}`); }
      res.set('WWW-Authenticate', 'Bearer realm="KanDeck"');
      return rpcError(res, 401, NEEDS_KEY);
    }
    const settings = await getMcpSettings();
    if (!settings.enabled) return rpcError(res, 503, 'The MCP server is turned off in KanDeck (App settings → MCP server).');
    const server = buildServer(key, settings.perms);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp] request failed:', err);
      if (!res.headersSent) rpcError(res, 500, 'Internal error');
    }
  });

  const notUsed = (req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this server is stateless, use POST' }, id: null });
  app.get('/mcp', notUsed);
  app.delete('/mcp', notUsed);
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  return app;
}

/** Start the MCP port if enabled (called from server.js after the main app listens). */
export function startMcpServer() {
  const { enabled, port } = mcpListen();
  if (!enabled) { console.log('  MCP server is off (MCP_ENABLED=false: the port stays closed)'); return null; }
  if (port === config.port) throw new Error(`MCP_PORT (${port}) must differ from PORT`);
  return buildMcpApp().listen(port, config.host, async () => {
    const { enabled: on } = await getMcpSettings().catch(() => ({ enabled: false }));
    console.log(`  🤖 MCP server → http://localhost:${port}/mcp (${on ? 'on' : 'off — turn it on in App settings → MCP server'})`);
  });
}
