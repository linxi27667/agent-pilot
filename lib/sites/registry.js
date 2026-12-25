'use strict';

/**
 * Declarative site adapter registry, validator, and URL router.
 *
 * Adapter contract combines:
 * - OpenCLI (Apache-2.0, https://github.com/jackwener/OpenCLI) strategy & metadata
 *   shape (`site`, `name`, `access`, `strategy`, `domain`, `domains`, `args`, `columns`)
 * - Agent-Reach (MIT) URL matching and uniform `items` envelope
 *
 * Load precedence: built-in adapters (`lib/sites/adapters/*.js`), overlaid by
 * optional user adapters in `AGENT_PILOT_SITES_DIR` or
 * `%LOCALAPPDATA%\AgentBrowserBridge\sites` (origin tagged as `user` / `override`).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ERROR_CODES, siteFail } = require('./errors');
const { hostMatches } = require('./urlSafety');

const BUILTIN_ADAPTERS_DIR = path.resolve(__dirname, 'adapters');
const STRATEGIES = Object.freeze(['public', 'cookie', 'intercept', 'ui', 'local']);
const ACCESS_MODES = Object.freeze(['read', 'write']);
const ARG_TYPES = Object.freeze(['string', 'int', 'number', 'boolean']);

function defaultUserSitesDir() {
  if (process.env.AGENT_PILOT_SITES_DIR) {
    return path.resolve(process.env.AGENT_PILOT_SITES_DIR);
  }
  const base = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
    : path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'AgentBrowserBridge', 'sites');
}

function validateCommandDef(cmd, siteMeta = {}) {
  const errors = [];
  if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) {
    return ['command must be an object'];
  }
  const name = String(cmd.name || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
    errors.push(`invalid command name "${cmd.name}" (use lowercase a-z, 0-9, -, _)`);
  }
  const access = cmd.access || 'read';
  if (!ACCESS_MODES.includes(access)) {
    errors.push(`command "${name}" has invalid access "${access}" (expected read|write)`);
  }
  const strategy = cmd.strategy || siteMeta.strategy || 'public';
  if (!STRATEGIES.includes(strategy)) {
    errors.push(`command "${name}" has invalid strategy "${strategy}" (expected ${STRATEGIES.join('|')})`);
  }
  if (typeof cmd.run !== 'function') {
    errors.push(`command "${name}" must define a run(args, ctx) function`);
  }
  if (cmd.args !== undefined) {
    if (!Array.isArray(cmd.args)) {
      errors.push(`command "${name}" args must be an array`);
    } else {
      const seen = new Set();
      for (const arg of cmd.args) {
        if (!arg || typeof arg !== 'object') {
          errors.push(`command "${name}" contains non-object arg definition`);
          continue;
        }
        const argName = String(arg.name || '').trim();
        if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(argName)) {
          errors.push(`command "${name}" has invalid arg name "${arg.name}"`);
        } else if (seen.has(argName)) {
          errors.push(`command "${name}" has duplicate arg "${argName}"`);
        }
        seen.add(argName);
        if (arg.type && !ARG_TYPES.includes(arg.type)) {
          errors.push(`command "${name}" arg "${argName}" has invalid type "${arg.type}"`);
        }
      }
    }
  }
  return errors;
}

function validateAdapterDefinition(def) {
  const errors = [];
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    return ['adapter export must be a plain object'];
  }
  const site = String(def.site || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(site)) {
    errors.push(`invalid adapter site id "${def.site}" (use lowercase a-z, 0-9, -, _)`);
  }
  if (def.strategy && !STRATEGIES.includes(def.strategy)) {
    errors.push(`invalid adapter strategy "${def.strategy}"`);
  }
  if (def.domains !== undefined && (!Array.isArray(def.domains) || def.domains.some((d) => typeof d !== 'string' || !d.trim()))) {
    errors.push('adapter domains must be an array of non-empty hostname strings');
  }
  if (!Array.isArray(def.commands) || def.commands.length === 0) {
    errors.push('adapter must declare at least one command');
  } else {
    const seenCmds = new Set();
    for (const cmd of def.commands) {
      errors.push(...validateCommandDef(cmd, def));
      if (cmd?.name) {
        if (seenCmds.has(cmd.name)) errors.push(`duplicate command name "${cmd.name}"`);
        seenCmds.add(cmd.name);
      }
    }
  }
  if (def.canHandle !== undefined && typeof def.canHandle !== 'function') {
    errors.push('adapter canHandle must be a function');
  }
  if (def.routePriority !== undefined && !Number.isFinite(Number(def.routePriority))) {
    errors.push('adapter routePriority must be a finite number');
  }
  return errors;
}

function normalizeAdapter(def, { sourcePath, origin }) {
  const errors = validateAdapterDefinition(def);
  const domains = Array.isArray(def?.domains)
    ? def.domains.map((d) => d.trim().toLowerCase())
    : (def?.domain ? [String(def.domain).trim().toLowerCase()] : []);
  const siteStrategy = def?.strategy || 'public';
  const commands = Array.isArray(def?.commands)
    ? def.commands.map((cmd) => ({
      name: cmd.name,
      description: String(cmd.description || ''),
      access: cmd.access || 'read',
      strategy: cmd.strategy || siteStrategy,
      args: Array.isArray(cmd.args) ? cmd.args : [],
      columns: Array.isArray(cmd.columns) ? cmd.columns : ['title', 'url', 'author', 'published_at'],
      example: cmd.example || '',
      requiresBrowser: (cmd.strategy || siteStrategy) !== 'public' && (cmd.strategy || siteStrategy) !== 'local',
      run: cmd.run,
    }))
    : [];
  return {
    site: String(def?.site || path.basename(sourcePath, '.js')).trim(),
    title: String(def?.title || def?.site || '').trim(),
    description: String(def?.description || '').trim(),
    strategy: siteStrategy,
    domains,
    sourceAttribution: def?.sourceAttribution || null,
    requiresAuth: Boolean(def?.requiresAuth || siteStrategy === 'cookie'),
    routePriority: Number.isFinite(Number(def?.routePriority)) ? Number(def.routePriority) : 0,
    canHandle: typeof def?.canHandle === 'function' ? def.canHandle : null,
    handleUrl: typeof def?.handleUrl === 'function' ? def.handleUrl : null,
    commands,
    origin,
    sourcePath,
    valid: errors.length === 0,
    errors,
  };
}

function loadAdaptersFromDir(dir, origin, registryMap, loadErrors) {
  if (!dir || !fs.existsSync(dir)) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    loadErrors.push({ dir, error: err.message });
    return;
  }
  for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isFile() || !ent.name.endsWith('.js') || ent.name.startsWith('_')) continue;
    const fullPath = path.join(dir, ent.name);
    let mod;
    try {
      if (origin !== 'builtin') {
        delete require.cache[require.resolve(fullPath)];
      }
      mod = require(fullPath);
    } catch (err) {
      loadErrors.push({ file: fullPath, origin, error: `Failed to load adapter: ${err.message}` });
      continue;
    }
    const def = mod && typeof mod === 'object' && mod.adapter ? mod.adapter : mod;
    const effectiveOrigin = origin === 'user' && registryMap.has(def?.site) ? 'override' : origin;
    const normalized = normalizeAdapter(def, { sourcePath: fullPath, origin: effectiveOrigin });
    registryMap.set(normalized.site, normalized);
  }
}

function loadRegistry(options = {}) {
  const builtinDir = options.builtinDir ? path.resolve(options.builtinDir) : BUILTIN_ADAPTERS_DIR;
  const includeUserDir = options.includeUserDir !== false;
  const userDir = options.sitesDir !== undefined
    ? (options.sitesDir ? path.resolve(options.sitesDir) : null)
    : (includeUserDir ? defaultUserSitesDir() : null);

  const map = new Map();
  const loadErrors = [];
  loadAdaptersFromDir(builtinDir, 'builtin', map, loadErrors);
  if (userDir && userDir !== builtinDir) {
    loadAdaptersFromDir(userDir, 'user', map, loadErrors);
  }
  return {
    adapters: map,
    loadErrors,
    builtinDir,
    userDir,
  };
}

function serializeAdapterSummary(adapter, { includeCommands = true } = {}) {
  return {
    site: adapter.site,
    title: adapter.title,
    description: adapter.description,
    strategy: adapter.strategy,
    domains: adapter.domains,
    origin: adapter.origin,
    requiresAuth: adapter.requiresAuth,
    sourceAttribution: adapter.sourceAttribution,
    valid: adapter.valid,
    ...(adapter.errors.length ? { errors: adapter.errors } : {}),
    ...(includeCommands
      ? {
        commands: adapter.commands.map((c) => ({
          name: c.name,
          description: c.description,
          access: c.access,
          strategy: c.strategy,
          requiresBrowser: c.requiresBrowser,
          args: c.args,
          columns: c.columns,
          ...(c.example ? { example: c.example } : {}),
        })),
      }
      : { commandNames: adapter.commands.map((c) => c.name) }),
  };
}

function listAdapters(options = {}) {
  const reg = loadRegistry(options);
  const filterSite = options.site ? String(options.site).trim().toLowerCase() : '';
  const items = [...reg.adapters.values()]
    .filter((a) => !filterSite || a.site.toLowerCase() === filterSite)
    .sort((a, b) => a.site.localeCompare(b.site))
    .map((a) => serializeAdapterSummary(a, { includeCommands: options.includeCommands !== false }));
  return {
    total: items.length,
    userDir: reg.userDir,
    adapters: items,
    ...(reg.loadErrors.length ? { loadErrors: reg.loadErrors } : {}),
  };
}

function getAdapter(siteName, options = {}) {
  const reg = loadRegistry(options);
  const key = String(siteName || '').trim().toLowerCase();
  for (const adapter of reg.adapters.values()) {
    if (adapter.site.toLowerCase() === key) return adapter;
  }
  return null;
}

function checkAdapters(siteName, options = {}) {
  const reg = loadRegistry(options);
  const target = siteName ? String(siteName).trim().toLowerCase() : '';
  const list = [...reg.adapters.values()]
    .filter((a) => !target || a.site.toLowerCase() === target)
    .sort((a, b) => a.site.localeCompare(b.site));
  if (target && list.length === 0) {
    throw siteFail(ERROR_CODES.ADAPTER_NOT_FOUND, `Adapter "${siteName}" not found`);
  }
  const results = list.map((a) => ({
    site: a.site,
    origin: a.origin,
    sourcePath: a.sourcePath,
    valid: a.valid,
    commandCount: a.commands.length,
    errors: a.errors,
  }));
  const invalidCount = results.filter((r) => !r.valid).length;
  return {
    ok: invalidCount === 0 && reg.loadErrors.length === 0,
    total: results.length,
    validCount: results.length - invalidCount,
    invalidCount,
    results,
    ...(reg.loadErrors.length ? { loadErrors: reg.loadErrors } : {}),
  };
}

function resolveAdapterForUrl(rawUrl, options = {}) {
  const url = String(rawUrl || '').trim();
  const reg = loadRegistry(options);
  const candidates = [...reg.adapters.values()]
    .filter((a) => a.valid && a.handleUrl)
    .sort((a, b) => (b.routePriority - a.routePriority) || a.site.localeCompare(b.site));

  for (const adapter of candidates) {
    try {
      if (adapter.canHandle && adapter.canHandle(url)) {
        return adapter;
      }
      if (!adapter.canHandle && adapter.domains.length && hostMatches(url, ...adapter.domains)) {
        return adapter;
      }
    } catch {
      continue;
    }
  }
  return reg.adapters.get('web') || null;
}

module.exports = {
  BUILTIN_ADAPTERS_DIR,
  STRATEGIES,
  ACCESS_MODES,
  ARG_TYPES,
  defaultUserSitesDir,
  validateAdapterDefinition,
  validateCommandDef,
  loadRegistry,
  listAdapters,
  getAdapter,
  checkAdapters,
  resolveAdapterForUrl,
  serializeAdapterSummary,
};
