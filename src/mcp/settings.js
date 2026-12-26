/**
 * MCP server settings (App settings → MCP server), stored in config.json as
 *   mcp: { enabled: boolean, perms: { <permission id>: boolean } }
 *
 * Off by default. MCP_ENABLED in the environment:
 *   false/off  → hard off: the port isn't even opened, the switch is locked.
 *   true/on    → only seeds the switch as ON when nothing has been saved yet
 *                (so installs that already ran 3.3–3.4 with MCP on stay on).
 *   empty      → off until turned on in the app.
 */
import config from '../config.js';
import { readJson, updateJson } from '../storage/store.js';

const OFF = ['false', 'no', '0', 'off'];
const ON = ['true', 'yes', '1', 'on'];
const envValue = () => String(process.env.MCP_ENABLED ?? '').trim().toLowerCase();
export const mcpHardOff = () => OFF.includes(envValue());

/** Every permission, grouped as the settings page shows them. */
export const PERMISSIONS = {
  read: ['readBoards', 'readCards', 'readInbox', 'readTags', 'search'],
  change: ['addCards', 'editCards', 'moveCards', 'completeCards', 'archiveCards', 'editTags', 'fileInbox'],
  delete: ['deleteCards', 'deleteInbox', 'deleteTags'],
};
const ALL = [...PERMISSIONS.read, ...PERMISSIONS.change, ...PERMISSIONS.delete];

/** Default when first turned on: read + add & change; nothing that deletes. */
export function defaultPerms() {
  const p = {};
  for (const id of ALL) p[id] = !PERMISSIONS.delete.includes(id);
  return p;
}

function normalize(saved) {
  const s = saved && typeof saved === 'object' ? saved : null;
  const perms = defaultPerms();
  if (s && s.perms && typeof s.perms === 'object') for (const id of ALL) if (id in s.perms) perms[id] = !!s.perms[id];
  const enabled = s && typeof s.enabled === 'boolean' ? s.enabled : ON.includes(envValue());
  return { enabled, perms };
}

/** Current settings; `enabled` is false whenever MCP_ENABLED hard-disables it. */
export async function getMcpSettings() {
  const c = await readJson(config.configFile, {});
  const s = normalize(c && c.mcp);
  return { ...s, enabled: s.enabled && !mcpHardOff(), envDisabled: mcpHardOff() };
}

/** Save `enabled` and/or `perms` (unknown permission ids are ignored). */
export async function saveMcpSettings(body = {}) {
  let out;
  await updateJson(config.configFile, (c) => {
    const cur = normalize(c && c.mcp);
    if (typeof body.enabled === 'boolean') cur.enabled = body.enabled;
    if (body.perms && typeof body.perms === 'object') for (const id of ALL) if (id in body.perms) cur.perms[id] = !!body.perms[id];
    out = cur;
    return { ...(c || {}), mcp: cur };
  }, {});
  return { ...out, enabled: out.enabled && !mcpHardOff(), envDisabled: mcpHardOff() };
}
