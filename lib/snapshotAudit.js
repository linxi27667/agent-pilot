'use strict';

/**
 * Pure-Offline DOM/A11y Snapshot Structural Diff & Site Contract Audit Engine (`lib/snapshotAudit.js`).
 *
 * - Runs 100% offline with zero browser/CDP/network dependencies.
 * - Parses agent-pilot SnapshotResult JSON objects, snapshot text trees, or JSON/text files.
 * - Detects added, removed, renamed, role-changed, and state-changed interactive/form elements.
 * - Computes deterministic breaking selector drift scores (`drift_score`, 0..100),
 *   evaluates explicit automation selector contracts, and generates regression advice.
 * - Compiles unified Site Adapter Conformance + Snapshot Drift reports into structured JSON
 *   and standalone zero-CDN offline HTML audit cards.
 */

const fs = require('node:fs');
const path = require('node:path');
const { runConformanceSuite } = require('./sites/conformance');
const { redactString, redactValue } = require('./trace');

const SNAPSHOT_DIFF_SCHEMA_VERSION = 'agent-pilot.snapshot-diff/v1';
const CONTRACT_AUDIT_SCHEMA_VERSION = 'agent-pilot.contract-audit/v1';

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'treeitem',
  'iframe',
]);

const FORM_AND_LANDMARK_ROLES = new Set([
  'form',
  'dialog',
  'alertdialog',
  'region',
  'navigation',
  'main',
  'table',
]);

const BUTTON_ROLES = new Set(['button', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab']);
const INPUT_ROLES = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox', 'listbox', 'slider']);
const TOGGLE_ROLES = new Set(['checkbox', 'radio', 'switch', 'option']);

const CRITICAL_ACTION_RE = /(?:submit|save|confirm|checkout|pay|login|sign\s*in|delete|remove|approve|apply|publish|send|提交|保存|确认|支付|结算|登录|删除|审核|发布|发送|下一步)/i;

function classifyRoleCategory(role) {
  const r = String(role || 'generic').toLowerCase();
  if (BUTTON_ROLES.has(r)) return 'button';
  if (INPUT_ROLES.has(r)) return 'input';
  if (TOGGLE_ROLES.has(r)) return 'toggle';
  if (r === 'link') return 'link';
  if (FORM_AND_LANDMARK_ROLES.has(r)) return 'form';
  return 'content';
}

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function isStableLocator(loc) {
  const s = String(loc || '').trim();
  return (
    s.startsWith('css:#')
    || s.startsWith('css:[data-testid=')
    || s.startsWith('css:[data-test=')
    || s.startsWith('css:[data-qa=')
    || s.startsWith('href:')
  );
}

function unquoteJsonString(raw) {
  const s = String(raw || '');
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function parseSnapshotLine(line) {
  const m = /^(\s*)-\s+([A-Za-z][A-Za-z0-9_-]*)(.*)$/.exec(line);
  if (!m) return null;
  const indent = m[1].length;
  const depth = Math.floor(indent / 2);
  const role = m[2].toLowerCase();
  let rest = m[3].trim();

  let name = '';
  if (rest.startsWith('"')) {
    let end = -1;
    let escaped = false;
    for (let i = 1; i < rest.length; i += 1) {
      const ch = rest[i];
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        end = i;
        break;
      }
    }
    if (end > 0) {
      name = normalizeText(unquoteJsonString(rest.slice(0, end + 1)));
      rest = rest.slice(end + 1).trim();
    }
  }

  let refId = null;
  let disabled = false;
  let checked = undefined;
  let value = undefined;
  let level = undefined;
  let loc = undefined;

  const attrRe = /\[([a-zA-Z0-9_-]+)(?:=(?:"((?:\\.|[^"\\])*)"|([^\]]+)))?\]/g;
  let am;
  while ((am = attrRe.exec(rest)) !== null) {
    const key = am[1].toLowerCase();
    const rawVal = am[2] !== undefined ? unquoteJsonString(`"${am[2]}"`) : (am[3] !== undefined ? am[3].trim() : true);
    if (key === 'ref' && typeof rawVal === 'string') refId = rawVal;
    else if (key === 'disabled') disabled = rawVal !== 'false';
    else if (key === 'checked') checked = rawVal !== 'false';
    else if (key === 'value' && typeof rawVal === 'string') value = rawVal;
    else if (key === 'level') level = Number(rawVal) || undefined;
    else if (key === 'loc' && typeof rawVal === 'string') loc = rawVal;
  }

  return {
    depth,
    role,
    name,
    refId,
    disabled,
    checked,
    value,
    level,
    loc,
    rawLine: line.trim(),
  };
}

function buildDefaultLocator(role, name, loc) {
  if (loc) return String(loc);
  if (role && role !== 'generic' && name) {
    return `role:${role}[name=${JSON.stringify(name)}]`;
  }
  if (name) return `text=${JSON.stringify(name)}`;
  return `role:${role || 'generic'}`;
}

/**
 * Parse a snapshot from text, JSON string, structured SnapshotResult object, or file path.
 */
function parseSnapshotInput(input, options = {}) {
  let raw = input;
  let sourceLabel = options.label || '';

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      const err = new Error('Snapshot input must not be empty');
      err.code = 'INVALID_ARGS';
      throw err;
    }
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.includes('\n') && fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
      sourceLabel = sourceLabel || path.basename(trimmed);
      raw = fs.readFileSync(trimmed, 'utf8');
    }
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        raw = JSON.parse(trimmed);
      } catch {
        // Fall through to text parser
      }
    }
  }

  let url = '';
  let title = '';
  const modals = [];
  const alerts = [];
  let textLines = [];
  let rawRefs = [];

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    // Support agent-pilot CLI envelope `{ ok: true, data: { ... } }`
    if (raw.ok === true && raw.data && typeof raw.data === 'object' && (raw.data.refs || raw.data.text || raw.data.nodes || raw.data.elements)) {
      raw = raw.data;
    }
    url = String(raw.url || '');
    title = String(raw.title || '');
    if (Array.isArray(raw.refs)) rawRefs = raw.refs;
    else if (Array.isArray(raw.elements)) rawRefs = raw.elements;
    if (typeof raw.text === 'string' && raw.text.trim()) {
      textLines = raw.text.split(/\r?\n/);
    } else if (Array.isArray(raw.nodes) && raw.nodes.every((x) => typeof x === 'string')) {
      textLines = raw.nodes;
    } else if (Array.isArray(raw.lines) && raw.lines.every((x) => typeof x === 'string')) {
      textLines = raw.lines;
    }
  } else if (Array.isArray(raw)) {
    if (raw.every((x) => typeof x === 'string')) {
      textLines = raw;
    } else {
      rawRefs = raw;
    }
  } else if (typeof raw === 'string') {
    textLines = raw.split(/\r?\n/);
  } else {
    const err = new Error('Unsupported snapshot input; expected snapshot text, JSON object, or file path');
    err.code = 'INVALID_ARGS';
    throw err;
  }

  const refById = new Map();
  for (const r of rawRefs) {
    if (r && typeof r === 'object') {
      const id = String(r.refId || r.ref || '').replace(/^@/, '').trim();
      if (id) refById.set(id, r);
    }
  }

  const elements = [];
  const contextStack = [];
  const seenRefIds = new Set();

  for (const line of textLines) {
    const trimmed = String(line || '').trim();
    if (!trimmed || trimmed === '(empty snapshot)') continue;

    const pageMatch = /^\[Page\]\s+(?:"((?:\\.|[^"\\])*)"\s+)?\(([^)]+)\)$/.exec(trimmed);
    if (pageMatch) {
      if (!title && pageMatch[1]) title = normalizeText(unquoteJsonString(`"${pageMatch[1]}"`));
      if (!url && pageMatch[2]) url = pageMatch[2].trim();
      continue;
    }
    const modalMatch = /^\[ActiveModal[^\]]*\]\s+(.*)$/.exec(trimmed);
    if (modalMatch) {
      modals.push(normalizeText(unquoteJsonString(modalMatch[1].trim())));
      continue;
    }
    const alertMatch = /^\[Alert\]\s+(.*)$/.exec(trimmed);
    if (alertMatch) {
      alerts.push(normalizeText(unquoteJsonString(alertMatch[1].trim())));
      continue;
    }
    if (trimmed.startsWith('[ModalBody]')) continue;

    const parsed = parseSnapshotLine(line);
    if (!parsed) continue;

    while (contextStack.length > 0 && contextStack[contextStack.length - 1].depth >= parsed.depth) {
      contextStack.pop();
    }
    const parentContext = contextStack.length > 0
      ? contextStack[contextStack.length - 1].label
      : 'root';

    const refMeta = parsed.refId ? refById.get(parsed.refId) : null;
    if (parsed.refId) seenRefIds.add(parsed.refId);

    const role = String(refMeta?.role || parsed.role || 'generic').toLowerCase();
    const name = normalizeText(refMeta?.name !== undefined ? refMeta.name : parsed.name);
    const loc = refMeta?.loc || parsed.loc || buildDefaultLocator(role, name, undefined);
    const selector = refMeta?.selector || (parsed.refId ? `[data-abb-ref="${parsed.refId}"]` : undefined);
    const interactive = Boolean(parsed.refId || refMeta || INTERACTIVE_ROLES.has(role));
    const category = classifyRoleCategory(role);

    elements.push({
      index: elements.length,
      refId: parsed.refId || (refMeta?.refId ? String(refMeta.refId) : null),
      role,
      name,
      category,
      interactive,
      loc,
      stableLoc: isStableLocator(loc) ? loc : null,
      selector,
      nth: Number.isInteger(refMeta?.nth) ? refMeta.nth : undefined,
      disabled: Boolean(refMeta?.disabled ?? parsed.disabled),
      checked: refMeta?.checked !== undefined ? Boolean(refMeta.checked) : parsed.checked,
      value: refMeta?.value !== undefined ? String(refMeta.value) : parsed.value,
      level: parsed.level,
      depth: parsed.depth,
      parentContext,
      rawLine: parsed.rawLine,
    });

    if (FORM_AND_LANDMARK_ROLES.has(role)) {
      contextStack.push({
        depth: parsed.depth,
        label: name ? `${role}:${name}` : role,
      });
    }
  }

  // Include any structured refs/elements not present in textLines (e.g., JSON-only snapshots)
  for (const r of rawRefs) {
    if (!r || typeof r !== 'object') continue;
    const refId = String(r.refId || r.ref || '').replace(/^@/, '').trim() || null;
    if (refId && seenRefIds.has(refId)) continue;
    const role = String(r.role || 'generic').toLowerCase();
    const name = normalizeText(r.name ?? r.label ?? r.text ?? '');
    const loc = r.loc ? String(r.loc) : buildDefaultLocator(role, name, undefined);
    const interactive = r.interactive !== undefined ? Boolean(r.interactive) : (Boolean(refId) || INTERACTIVE_ROLES.has(role));
    elements.push({
      index: elements.length,
      refId,
      role,
      name,
      category: classifyRoleCategory(role),
      interactive,
      loc,
      stableLoc: isStableLocator(loc) ? loc : null,
      selector: r.selector ? String(r.selector) : (refId ? `[data-abb-ref="${refId}"]` : undefined),
      nth: Number.isInteger(r.nth) ? r.nth : undefined,
      disabled: Boolean(r.disabled),
      checked: r.checked !== undefined ? Boolean(r.checked) : undefined,
      value: r.value !== undefined ? String(r.value) : undefined,
      level: Number.isInteger(r.level) ? r.level : undefined,
      depth: Number.isInteger(r.depth) ? r.depth : 0,
      parentContext: String(r.parentContext || r.form || 'root'),
      rawLine: `- ${role}${name ? ` ${JSON.stringify(name)}` : ''}${refId ? ` [ref=${refId}]` : ''}`,
    });
  }

  // Assign deterministic occurrence index per (role, name)
  const occCounts = new Map();
  for (const el of elements) {
    const key = `${el.role}::${el.name}`;
    const occ = occCounts.get(key) || 0;
    occCounts.set(key, occ + 1);
    el.occurrence = occ;
  }

  const interactiveElements = elements.filter((e) => e.interactive);
  const formElements = elements.filter((e) => e.category === 'form');

  return {
    label: sourceLabel,
    url: redactString(url),
    title: normalizeText(title),
    modals,
    alerts,
    elements,
    counts: {
      total: elements.length,
      interactive: interactiveElements.length,
      buttons: interactiveElements.filter((e) => e.category === 'button').length,
      inputs: interactiveElements.filter((e) => e.category === 'input').length,
      toggles: interactiveElements.filter((e) => e.category === 'toggle').length,
      links: interactiveElements.filter((e) => e.category === 'link').length,
      forms: formElements.length,
    },
  };
}

function tokenizeLabel(text) {
  const cleaned = normalizeText(text).toLowerCase();
  if (!cleaned) return new Set();
  const tokens = new Set();
  // Word tokens (ASCII) + CJK bigrams/chars for Chinese labels
  for (const word of cleaned.split(/[^a-z0-9\u4e00-\u9fff]+/i).filter(Boolean)) {
    tokens.add(word);
    if (/[\u4e00-\u9fff]/.test(word)) {
      for (let i = 0; i < word.length; i += 1) {
        tokens.add(word[i]);
        if (i + 1 < word.length) tokens.add(word.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function labelSimilarity(a, b) {
  const sa = tokenizeLabel(a);
  const sb = tokenizeLabel(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const tok of sa) {
    if (sb.has(tok)) inter += 1;
  }
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

function compatibleCategories(catA, catB) {
  if (catA === catB) return true;
  if ((catA === 'button' && catB === 'link') || (catA === 'link' && catB === 'button')) return true;
  if ((catA === 'input' && catB === 'toggle') || (catA === 'toggle' && catB === 'input')) return true;
  return false;
}

function compactElementSummary(el) {
  return {
    refId: el.refId,
    role: el.role,
    name: el.name,
    category: el.category,
    interactive: el.interactive,
    loc: el.loc,
    ...(el.stableLoc ? { stableLoc: el.stableLoc } : {}),
    disabled: el.disabled,
    ...(el.checked !== undefined ? { checked: el.checked } : {}),
    ...(el.value !== undefined ? { value: redactString(el.value, { maxStringLength: 120 }) } : {}),
    parentContext: el.parentContext,
  };
}

function parseContractSelectorSpec(raw) {
  if (typeof raw === 'string') {
    return { selector: raw.trim(), label: raw.trim(), critical: false };
  }
  if (raw && typeof raw === 'object' && typeof raw.selector === 'string') {
    return {
      selector: raw.selector.trim(),
      label: String(raw.label || raw.name || raw.selector).trim(),
      critical: Boolean(raw.critical),
    };
  }
  return null;
}

function matchSelectorInSnapshot(selectorStr, snap) {
  const sel = String(selectorStr || '').trim();
  if (!sel) return [];

  // @eN or eN ref
  const refMatch = /^@?(e\d+)$/i.exec(sel);
  if (refMatch) {
    const id = refMatch[1].toLowerCase();
    return snap.elements.filter((e) => e.refId && e.refId.toLowerCase() === id);
  }

  // role:<role>[name="..."] or role:<role>
  const roleNameMatch = /^role:([a-zA-Z0-9_-]+)(?:\[name=("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\])?$/i.exec(sel);
  if (roleNameMatch) {
    const targetRole = roleNameMatch[1].toLowerCase();
    const rawName = roleNameMatch[2];
    const targetName = rawName
      ? normalizeText(rawName.startsWith('"') ? unquoteJsonString(rawName) : rawName.slice(1, -1))
      : null;
    return snap.elements.filter((e) => e.role === targetRole && (targetName === null || e.name === targetName));
  }

  // text="..." or text='...'
  const textMatch = /^text=("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|.+)$/i.exec(sel);
  if (textMatch) {
    const rawTxt = textMatch[1].trim();
    const target = normalizeText(
      rawTxt.startsWith('"') ? unquoteJsonString(rawTxt)
        : (rawTxt.startsWith("'") && rawTxt.endsWith("'") ? rawTxt.slice(1, -1) : rawTxt),
    );
    return snap.elements.filter((e) => e.name === target || (e.name && e.name.toLowerCase().includes(target.toLowerCase())));
  }

  // loc=..., css:..., #id, [data-testid=...], href:...
  const normLoc = sel.startsWith('loc=') ? sel.slice(4) : (sel.startsWith('#') || sel.startsWith('[') ? `css:${sel}` : sel);
  return snap.elements.filter((e) => (
    e.loc === normLoc
    || e.loc === sel
    || e.stableLoc === normLoc
    || e.selector === sel
  ));
}

function evaluateContractSelectors(beforeSnap, afterSnap, matchLookup, rawSelectors) {
  if (!Array.isArray(rawSelectors) || rawSelectors.length === 0) {
    return null;
  }

  const items = [];
  let intact = 0;
  let drifted = 0;
  let broken = 0;

  for (const entry of rawSelectors) {
    const spec = parseContractSelectorSpec(entry);
    if (!spec || !spec.selector) continue;

    const beforeMatches = matchSelectorInSnapshot(spec.selector, beforeSnap);
    const afterMatches = matchSelectorInSnapshot(spec.selector, afterSnap);

    // Special check for @eN ref drift: same refId might now point to a DIFFERENT control!
    const isRefSelector = /^@?e\d+$/i.test(spec.selector);
    if (isRefSelector && beforeMatches.length === 1 && afterMatches.length === 1) {
      const bEl = beforeMatches[0];
      const aEl = afterMatches[0];
      if (bEl.role !== aEl.role || bEl.name !== aEl.name) {
        const mappedAfter = matchLookup.get(bEl.index);
        broken += 1;
        items.push({
          ...spec,
          status: 'broken',
          reason: `Ref ${spec.selector} remapped from ${bEl.role} "${bEl.name}" to ${aEl.role} "${aEl.name}"`,
          beforeCount: 1,
          afterCount: 1,
          suggestedSelector: mappedAfter ? mappedAfter.loc : null,
        });
        continue;
      }
    }

    if (afterMatches.length === 1) {
      const bEl = beforeMatches[0];
      const aEl = afterMatches[0];
      if (bEl && !bEl.disabled && aEl.disabled) {
        drifted += 1;
        items.push({
          ...spec,
          status: 'drifted',
          reason: `Target ${aEl.role} "${aEl.name}" became disabled`,
          beforeCount: beforeMatches.length,
          afterCount: 1,
          suggestedSelector: aEl.loc,
        });
      } else {
        intact += 1;
        items.push({
          ...spec,
          status: 'intact',
          reason: 'Matched uniquely in after snapshot',
          beforeCount: beforeMatches.length,
          afterCount: 1,
          suggestedSelector: null,
        });
      }
      continue;
    }

    if (afterMatches.length > 1) {
      drifted += 1;
      items.push({
        ...spec,
        status: 'drifted',
        reason: `Selector became ambiguous (${afterMatches.length} matches in after snapshot)`,
        beforeCount: beforeMatches.length,
        afterCount: afterMatches.length,
        suggestedSelector: afterMatches[0]?.stableLoc || `${spec.selector} >> nth=0`,
      });
      continue;
    }

    // 0 matches in after snapshot -> check if matched element was renamed or role-changed
    const bEl = beforeMatches[0];
    const mappedAfter = bEl ? matchLookup.get(bEl.index) : null;
    broken += 1;
    items.push({
      ...spec,
      status: 'broken',
      reason: mappedAfter
        ? `Target drifted from ${bEl.role} "${bEl.name}" to ${mappedAfter.role} "${mappedAfter.name}"`
        : (beforeMatches.length > 0
          ? `Target ${bEl.role} "${bEl.name}" was removed in after snapshot`
          : 'Selector matched 0 elements in both before and after snapshots'),
      beforeCount: beforeMatches.length,
      afterCount: 0,
      suggestedSelector: mappedAfter ? mappedAfter.loc : null,
    });
  }

  return {
    total: items.length,
    intact,
    drifted,
    broken,
    items,
  };
}

function driftLevelForScore(score) {
  if (score <= 0) return 'none';
  if (score < 20) return 'low';
  if (score < 45) return 'moderate';
  if (score < 75) return 'high';
  return 'breaking';
}

/**
 * Structurally diff two page snapshots (JSON or text) and compute selector drift score & recommendations.
 */
function diffSnapshotsStructured(beforeInput, afterInput, options = {}) {
  const beforeSnap = parseSnapshotInput(beforeInput, { label: options.beforeLabel || 'before' });
  const afterSnap = parseSnapshotInput(afterInput, { label: options.afterLabel || 'after' });

  const includeNonInteractive = Boolean(options.includeNonInteractive);
  const trackFilter = (el) => (includeNonInteractive ? true : (el.interactive || el.category === 'form'));

  const bList = beforeSnap.elements.filter(trackFilter);
  const aList = afterSnap.elements.filter(trackFilter);

  const bMatchedToA = new Map(); // bList idx -> { aIdx, matchedBy }
  const aUsed = new Set();

  // Pass 1: Exact stable explicit locator (css:#id, data-testid, href:...) + exact role
  const aByStableRole = new Map();
  for (let ai = 0; ai < aList.length; ai += 1) {
    const el = aList[ai];
    if (!el.stableLoc) continue;
    const key = `${el.stableLoc}::${el.role}`;
    if (!aByStableRole.has(key)) aByStableRole.set(key, []);
    aByStableRole.get(key).push(ai);
  }
  for (let bi = 0; bi < bList.length; bi += 1) {
    const el = bList[bi];
    if (!el.stableLoc) continue;
    const q = aByStableRole.get(`${el.stableLoc}::${el.role}`);
    if (q && q.length > 0) {
      const ai = q.shift();
      bMatchedToA.set(bi, { aIdx: ai, matchedBy: 'stable_locator' });
      aUsed.add(ai);
    }
  }

  // Pass 2: Exact (role, name, parentContext) then exact (role, name)
  const aByRoleNameCtx = new Map();
  const aByRoleName = new Map();
  for (let ai = 0; ai < aList.length; ai += 1) {
    if (aUsed.has(ai)) continue;
    const el = aList[ai];
    if (!el.name) continue;
    const ctxKey = `${el.role}::${el.name}::${el.parentContext}`;
    const rnKey = `${el.role}::${el.name}`;
    if (!aByRoleNameCtx.has(ctxKey)) aByRoleNameCtx.set(ctxKey, []);
    aByRoleNameCtx.get(ctxKey).push(ai);
    if (!aByRoleName.has(rnKey)) aByRoleName.set(rnKey, []);
    aByRoleName.get(rnKey).push(ai);
  }
  for (let bi = 0; bi < bList.length; bi += 1) {
    if (bMatchedToA.has(bi)) continue;
    const el = bList[bi];
    if (!el.name) continue;
    const qCtx = aByRoleNameCtx.get(`${el.role}::${el.name}::${el.parentContext}`);
    if (qCtx) {
      while (qCtx.length > 0 && aUsed.has(qCtx[0])) qCtx.shift();
      if (qCtx.length > 0) {
        const ai = qCtx.shift();
        bMatchedToA.set(bi, { aIdx: ai, matchedBy: 'role+name+context' });
        aUsed.add(ai);
        continue;
      }
    }
  }
  for (let bi = 0; bi < bList.length; bi += 1) {
    if (bMatchedToA.has(bi)) continue;
    const el = bList[bi];
    if (!el.name) continue;
    const q = aByRoleName.get(`${el.role}::${el.name}`);
    if (q) {
      while (q.length > 0 && aUsed.has(q[0])) q.shift();
      if (q.length > 0) {
        const ai = q.shift();
        bMatchedToA.set(bi, { aIdx: ai, matchedBy: 'role+name' });
        aUsed.add(ai);
      }
    }
  }

  // Pass 3a: Stable explicit locator with role change (e.g. css:#pay-btn changed from link to button)
  const aByStable = new Map();
  for (let ai = 0; ai < aList.length; ai += 1) {
    if (aUsed.has(ai)) continue;
    const el = aList[ai];
    if (!el.stableLoc) continue;
    if (!aByStable.has(el.stableLoc)) aByStable.set(el.stableLoc, []);
    aByStable.get(el.stableLoc).push(ai);
  }
  for (let bi = 0; bi < bList.length; bi += 1) {
    if (bMatchedToA.has(bi)) continue;
    const el = bList[bi];
    if (!el.stableLoc) continue;
    const q = aByStable.get(el.stableLoc);
    if (q) {
      while (q.length > 0 && aUsed.has(q[0])) q.shift();
      if (q.length > 0) {
        const ai = q.shift();
        bMatchedToA.set(bi, { aIdx: ai, matchedBy: 'stable_locator_role_change' });
        aUsed.add(ai);
      }
    }
  }

  // Pass 3b: Same non-empty name with compatible role change (e.g. button "Export" -> link "Export")
  const aByNameOnly = new Map();
  for (let ai = 0; ai < aList.length; ai += 1) {
    if (aUsed.has(ai)) continue;
    const el = aList[ai];
    if (!el.name) continue;
    const key = el.name.toLowerCase();
    if (!aByNameOnly.has(key)) aByNameOnly.set(key, []);
    aByNameOnly.get(key).push(ai);
  }
  for (let bi = 0; bi < bList.length; bi += 1) {
    if (bMatchedToA.has(bi)) continue;
    const el = bList[bi];
    if (!el.name) continue;
    const candidates = aByNameOnly.get(el.name.toLowerCase()) || [];
    const hit = candidates.find((ai) => !aUsed.has(ai) && compatibleCategories(el.category, aList[ai].category));
    if (hit !== undefined) {
      bMatchedToA.set(bi, { aIdx: hit, matchedBy: 'name_role_change' });
      aUsed.add(hit);
    }
  }

  // Pass 3c: Renamed interactive element heuristic (greedy best-score bipartite pairing)
  const unmatchedBeforeByRoleCtx = new Map();
  const unmatchedAfterByRoleCtx = new Map();
  for (let bi = 0; bi < bList.length; bi += 1) {
    if (bMatchedToA.has(bi)) continue;
    const k = `${bList[bi].role}::${bList[bi].parentContext}`;
    unmatchedBeforeByRoleCtx.set(k, (unmatchedBeforeByRoleCtx.get(k) || 0) + 1);
  }
  for (let ai = 0; ai < aList.length; ai += 1) {
    if (aUsed.has(ai)) continue;
    const k = `${aList[ai].role}::${aList[ai].parentContext}`;
    unmatchedAfterByRoleCtx.set(k, (unmatchedAfterByRoleCtx.get(k) || 0) + 1);
  }

  const pairCandidates = [];
  const maxLen = Math.max(1, bList.length, aList.length);
  for (let bi = 0; bi < bList.length; bi += 1) {
    if (bMatchedToA.has(bi)) continue;
    const bEl = bList[bi];
    if (!bEl.interactive && bEl.category !== 'form') continue;
    for (let ai = 0; ai < aList.length; ai += 1) {
      if (aUsed.has(ai)) continue;
      const aEl = aList[ai];
      if (!compatibleCategories(bEl.category, aEl.category)) continue;
      // Do not match two elements with conflicting stable explicit IDs
      if (bEl.stableLoc && aEl.stableLoc && bEl.stableLoc !== aEl.stableLoc) continue;

      const sim = labelSimilarity(bEl.name, aEl.name);
      const sameRole = bEl.role === aEl.role;
      const sameRef = Boolean(bEl.refId && aEl.refId && bEl.refId === aEl.refId);
      const sameCtx = bEl.parentContext === aEl.parentContext;
      const roleCtxKey = `${bEl.role}::${bEl.parentContext}`;
      const isUniqueSlotSwap = sameRole
        && sameCtx
        && unmatchedBeforeByRoleCtx.get(roleCtxKey) === 1
        && unmatchedAfterByRoleCtx.get(roleCtxKey) === 1;
      const posDist = Math.abs(bi / maxLen - ai / maxLen);
      const posScore = Math.max(0, 1 - posDist * 3) * 15;

      let score = sim * 55 + (sameRole ? 15 : 0) + (sameRef ? 18 : 0) + (sameCtx ? 15 : 0) + posScore;
      // Require either lexical overlap or a strict 1-to-1 slot swap in the same role + parent context
      if (sim < 0.2 && !isUniqueSlotSwap) score = 0;

      if (score >= 42) {
        pairCandidates.push({ bi, ai, score, sim });
      }
    }
  }
  pairCandidates.sort((x, y) => y.score - x.score || x.bi - y.bi || x.ai - y.ai);
  for (const cand of pairCandidates) {
    if (bMatchedToA.has(cand.bi) || aUsed.has(cand.ai)) continue;
    bMatchedToA.set(cand.bi, {
      aIdx: cand.ai,
      matchedBy: cand.sim >= 0.2 ? 'rename_similarity' : 'rename_slot',
    });
    aUsed.add(cand.ai);
  }

  // Classify diffs
  const added = [];
  const removed = [];
  const renamed = [];
  const roleChanged = [];
  const stateChanged = [];
  const modified = [];
  const matchLookupByElementIndex = new Map();
  let unchangedCount = 0;
  let refChurnCount = 0;
  let locatorDriftCount = 0;
  let disabledRegressions = 0;
  let removedCriticalCount = 0;

  for (let bi = 0; bi < bList.length; bi += 1) {
    const bEl = bList[bi];
    const m = bMatchedToA.get(bi);
    if (!m) {
      const isCritical = bEl.category === 'button' || bEl.category === 'input' || bEl.category === 'form' || CRITICAL_ACTION_RE.test(bEl.name);
      if (isCritical && bEl.interactive) removedCriticalCount += 1;
      removed.push({
        ...compactElementSummary(bEl),
        critical: isCritical,
      });
      continue;
    }

    const aEl = aList[m.aIdx];
    matchLookupByElementIndex.set(bEl.index, aEl);

    const changes = {};
    if (bEl.name !== aEl.name) changes.name = { before: bEl.name, after: aEl.name };
    if (bEl.role !== aEl.role) changes.role = { before: bEl.role, after: aEl.role };
    if (bEl.disabled !== aEl.disabled) {
      changes.disabled = { before: bEl.disabled, after: aEl.disabled };
      if (!bEl.disabled && aEl.disabled) disabledRegressions += 1;
    }
    if (bEl.checked !== aEl.checked) changes.checked = { before: bEl.checked, after: aEl.checked };
    if (bEl.value !== aEl.value) {
      changes.value = {
        before: bEl.value !== undefined ? redactString(bEl.value, { maxStringLength: 120 }) : undefined,
        after: aEl.value !== undefined ? redactString(aEl.value, { maxStringLength: 120 }) : undefined,
      };
    }
    if (bEl.stableLoc !== aEl.stableLoc && (bEl.stableLoc || aEl.stableLoc)) {
      changes.stableLoc = { before: bEl.stableLoc, after: aEl.stableLoc };
      locatorDriftCount += 1;
    }
    if (bEl.refId !== aEl.refId) {
      changes.refId = { before: bEl.refId, after: aEl.refId };
      refChurnCount += 1;
    }
    if (bEl.parentContext !== aEl.parentContext) {
      changes.parentContext = { before: bEl.parentContext, after: aEl.parentContext };
    }

    const changeKeys = Object.keys(changes);
    if (changeKeys.length === 0) {
      unchangedCount += 1;
      continue;
    }

    const record = {
      matchedBy: m.matchedBy,
      category: aEl.category,
      before: compactElementSummary(bEl),
      after: compactElementSummary(aEl),
      changes,
    };
    modified.push(record);
    if (changes.name) renamed.push(record);
    if (changes.role) roleChanged.push(record);
    if (changes.disabled || changes.checked || changes.value || changes.stableLoc || changes.refId || changes.parentContext) {
      stateChanged.push(record);
    }
  }

  for (let ai = 0; ai < aList.length; ai += 1) {
    if (aUsed.has(ai)) continue;
    added.push(compactElementSummary(aList[ai]));
  }

  // Form & Input specific breakdown
  const formChanges = {
    inputsAdded: added.filter((e) => e.category === 'input' || e.category === 'toggle').length,
    inputsRemoved: removed.filter((e) => e.category === 'input' || e.category === 'toggle').length,
    inputsRenamed: renamed.filter((r) => r.before.category === 'input' || r.after.category === 'input').length,
    buttonsAdded: added.filter((e) => e.category === 'button').length,
    buttonsRemoved: removed.filter((e) => e.category === 'button').length,
    buttonsRenamed: renamed.filter((r) => r.before.category === 'button' || r.after.category === 'button').length,
    formsAdded: added.filter((e) => e.category === 'form').length,
    formsRemoved: removed.filter((e) => e.category === 'form').length,
  };

  // Evaluate explicit contract selectors if supplied
  const selectorAudit = evaluateContractSelectors(beforeSnap, afterSnap, matchLookupByElementIndex, options.selectors);

  // Deterministic drift_score (0..100)
  const denom = Math.max(1, beforeSnap.counts.interactive + beforeSnap.counts.forms);
  let weightedPoints = 0;
  for (const r of removed) {
    weightedPoints += r.critical ? 1.3 : 1.0;
  }
  weightedPoints += roleChanged.length * 0.9;
  weightedPoints += renamed.length * 0.7;
  weightedPoints += locatorDriftCount * 0.6;
  weightedPoints += disabledRegressions * 0.5;
  weightedPoints += added.length * 0.15;
  weightedPoints += refChurnCount * 0.1;

  // Blend normalized ratio with bounded absolute impact so single breaking changes on large pages still surface
  const ratioComponent = Math.min(70, (weightedPoints / denom) * 65);
  const absoluteImpact = Math.min(
    45,
    removed.length * 10
      + roleChanged.length * 8
      + renamed.length * 6
      + locatorDriftCount * 6
      + disabledRegressions * 5
      + added.length * 1.5,
  );
  let selectorPenalty = 0;
  if (selectorAudit) {
    for (const item of selectorAudit.items) {
      if (item.status === 'broken') selectorPenalty += item.critical ? 24 : 16;
      else if (item.status === 'drifted') selectorPenalty += 7;
    }
  }

  const rawScore = weightedPoints === 0 && selectorPenalty === 0
    ? 0
    : Math.min(100, Math.round((ratioComponent + absoluteImpact * 0.65 + selectorPenalty) * 10) / 10);
  const driftLevel = driftLevelForScore(rawScore);
  const breaking = (
    rawScore >= 45
    || (selectorAudit ? selectorAudit.broken > 0 : false)
    || removedCriticalCount > 0
  );

  // Modal / alert delta
  const beforeModalSet = new Set(beforeSnap.modals);
  const afterModalSet = new Set(afterSnap.modals);
  const beforeAlertSet = new Set(beforeSnap.alerts);
  const afterAlertSet = new Set(afterSnap.alerts);
  const modalOrAlertChanges = {
    modalsAdded: afterSnap.modals.filter((m) => !beforeModalSet.has(m)),
    modalsRemoved: beforeSnap.modals.filter((m) => !afterModalSet.has(m)),
    alertsAdded: afterSnap.alerts.filter((a) => !beforeAlertSet.has(a)),
    alertsRemoved: beforeSnap.alerts.filter((a) => !afterAlertSet.has(a)),
  };

  // Generate concrete regression recommendations
  const recommendations = [];
  if (selectorAudit && selectorAudit.broken > 0) {
    const brokenList = selectorAudit.items.filter((i) => i.status === 'broken');
    recommendations.push({
      severity: 'critical',
      code: 'CONTRACT_SELECTORS_BROKEN',
      title: `${selectorAudit.broken} automation selector(s) broke against the updated snapshot`,
      detail: brokenList
        .slice(0, 5)
        .map((i) => `${i.selector}${i.suggestedSelector ? ` -> ${i.suggestedSelector}` : ' (removed)'}`)
        .join('; '),
      affectedCount: selectorAudit.broken,
    });
  }
  if (removed.length > 0) {
    recommendations.push({
      severity: removedCriticalCount > 0 ? 'critical' : 'high',
      code: 'INTERACTIVE_ELEMENTS_REMOVED',
      title: `${removed.length} interactive/form element(s) removed (${removedCriticalCount} critical)`,
      detail: `Verify workflows do not target removed controls: ${removed.slice(0, 5).map((e) => `${e.role} "${e.name || e.refId || '?'}"`).join(', ')}.`,
      affectedCount: removed.length,
    });
  }
  if (roleChanged.length > 0) {
    recommendations.push({
      severity: 'high',
      code: 'ACCESSIBILITY_ROLE_DRIFT',
      title: `${roleChanged.length} element(s) changed ARIA/semantic role`,
      detail: roleChanged
        .slice(0, 5)
        .map((r) => `"${r.before.name || r.after.name}" (${r.before.role} -> ${r.after.role})`)
        .join('; ') + '. Update role:... locators or pin stable data-testid attributes.',
      affectedCount: roleChanged.length,
    });
  }
  if (renamed.length > 0) {
    recommendations.push({
      severity: 'high',
      code: 'ACCESSIBLE_NAME_DRIFT',
      title: `${renamed.length} interactive element(s) renamed`,
      detail: renamed
        .slice(0, 5)
        .map((r) => `${r.after.role} "${r.before.name}" -> "${r.after.name}"`)
        .join('; ') + '. Update text=/role:[name=...] selectors or migrate to css:[data-testid=...].',
      affectedCount: renamed.length,
    });
  }
  if (disabledRegressions > 0) {
    recommendations.push({
      severity: 'medium',
      code: 'CONTROL_DISABLED_REGRESSION',
      title: `${disabledRegressions} previously enabled control(s) became disabled`,
      detail: 'Add explicit pre-action enabled checks or inspect new required form validation steps before clicking.',
      affectedCount: disabledRegressions,
    });
  }
  if (refChurnCount > 0 && (renamed.length > 0 || added.length > 0 || removed.length > 0)) {
    recommendations.push({
      severity: 'medium',
      code: 'SNAPSHOT_REF_CHURN',
      title: `${refChurnCount} element(s) shifted @eN snapshot ref indices`,
      detail: 'Never hardcode @eN refs across sessions; always re-snapshot or bind semantic/data-testid selectors.',
      affectedCount: refChurnCount,
    });
  }
  if (modalOrAlertChanges.modalsAdded.length > 0 || modalOrAlertChanges.alertsAdded.length > 0) {
    recommendations.push({
      severity: 'medium',
      code: 'NEW_MODAL_OR_ALERT',
      title: 'New blocking modal or alert banner appeared in updated snapshot',
      detail: [...modalOrAlertChanges.modalsAdded, ...modalOrAlertChanges.alertsAdded].slice(0, 3).join(' | '),
      affectedCount: modalOrAlertChanges.modalsAdded.length + modalOrAlertChanges.alertsAdded.length,
    });
  }
  if (recommendations.length === 0) {
    recommendations.push({
      severity: 'info',
      code: 'NO_BREAKING_DRIFT',
      title: 'No breaking UI or selector contract drift detected',
      detail: 'All tracked interactive elements and forms remain compatible with the baseline snapshot.',
      affectedCount: 0,
    });
  }

  return {
    schemaVersion: SNAPSHOT_DIFF_SCHEMA_VERSION,
    changed: added.length > 0 || removed.length > 0 || modified.length > 0
      || modalOrAlertChanges.modalsAdded.length > 0 || modalOrAlertChanges.modalsRemoved.length > 0
      || modalOrAlertChanges.alertsAdded.length > 0 || modalOrAlertChanges.alertsRemoved.length > 0,
    breaking,
    drift_score: rawScore,
    driftLevel,
    before: {
      label: beforeSnap.label,
      url: beforeSnap.url,
      title: beforeSnap.title,
      counts: beforeSnap.counts,
    },
    after: {
      label: afterSnap.label,
      url: afterSnap.url,
      title: afterSnap.title,
      counts: afterSnap.counts,
    },
    summary: {
      beforeTracked: bList.length,
      afterTracked: aList.length,
      unchanged: unchangedCount,
      added: added.length,
      removed: removed.length,
      renamed: renamed.length,
      roleChanged: roleChanged.length,
      stateChanged: stateChanged.length,
      modified: modified.length,
      refChurn: refChurnCount,
      locatorDrift: locatorDriftCount,
      disabledRegressions,
    },
    formChanges,
    modalOrAlertChanges,
    added,
    removed,
    renamed,
    roleChanged,
    stateChanged,
    modified,
    ...(selectorAudit ? { selectorAudit } : {}),
    recommendations,
  };
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function computeAuditGrade(score) {
  if (score >= 90) return 'A';
  if (score >= 75) return 'B';
  if (score >= 60) return 'C';
  if (score >= 40) return 'D';
  return 'F';
}

/**
 * Compile a unified offline Site Contract + Snapshot Drift Audit Report (JSON + optional zero-CDN HTML).
 */
function generateContractAuditReport(options = {}) {
  const generatedAt = options.generatedAt || new Date().toISOString();
  const title = String(options.title || 'agent-pilot Offline Snapshot & Site Contract Audit Card');

  let snapshotDiff = null;
  if (options.snapshotDiff && typeof options.snapshotDiff === 'object') {
    snapshotDiff = options.snapshotDiff;
  } else if (options.before !== undefined && options.after !== undefined) {
    snapshotDiff = diffSnapshotsStructured(options.before, options.after, {
      beforeLabel: options.beforeLabel,
      afterLabel: options.afterLabel,
      selectors: options.selectors,
      includeNonInteractive: Boolean(options.includeNonInteractive),
    });
  }

  let siteConformance = null;
  if (!options.skipSiteConformance) {
    siteConformance = options.siteConformance || runConformanceSuite({
      site: options.site,
      sitesDir: options.sitesDir,
      includeUserDir: options.includeUserDir,
      strict: Boolean(options.strict),
    });
  }

  const driftScore = snapshotDiff ? snapshotDiff.drift_score : 0;
  const conformanceErrors = siteConformance ? siteConformance.summary.errorCount : 0;
  const conformanceWarnings = siteConformance ? siteConformance.summary.warningCount : 0;
  const conformanceFailed = siteConformance ? siteConformance.summary.failed : 0;

  const healthPenalty = driftScore * 0.65 + conformanceErrors * 18 + conformanceWarnings * 4;
  const healthScore = Math.max(0, Math.min(100, Math.round((100 - healthPenalty) * 10) / 10));
  const grade = computeAuditGrade(healthScore);
  const ok = (
    (snapshotDiff ? !snapshotDiff.breaking : true)
    && (siteConformance ? siteConformance.ok : true)
  );

  const recommendations = [];
  if (snapshotDiff && Array.isArray(snapshotDiff.recommendations)) {
    for (const r of snapshotDiff.recommendations) {
      if (r.code === 'NO_BREAKING_DRIFT' && conformanceFailed > 0) continue;
      recommendations.push({ domain: 'snapshot', ...r });
    }
  }
  if (siteConformance && siteConformance.adapters) {
    for (const adapter of siteConformance.adapters) {
      if (!adapter.ok) {
        recommendations.push({
          domain: 'site-contract',
          severity: 'critical',
          code: 'SITE_ADAPTER_CONTRACT_ERROR',
          title: `Site adapter "${adapter.site}" failed ${adapter.errors.length} contract check(s)`,
          detail: adapter.errors.join('; '),
          affectedCount: adapter.errors.length,
        });
      } else if (adapter.warnings.length > 0 && options.strict) {
        recommendations.push({
          domain: 'site-contract',
          severity: 'medium',
          code: 'SITE_ADAPTER_CONTRACT_WARNING',
          title: `Site adapter "${adapter.site}" reported ${adapter.warnings.length} strict warning(s)`,
          detail: adapter.warnings.join('; '),
          affectedCount: adapter.warnings.length,
        });
      }
    }
  }

  const report = redactValue({
    schemaVersion: CONTRACT_AUDIT_SCHEMA_VERSION,
    title,
    generatedAt,
    ok,
    grade,
    healthScore,
    drift_score: driftScore,
    driftLevel: snapshotDiff ? snapshotDiff.driftLevel : 'none',
    summary: {
      hasSnapshotDiff: Boolean(snapshotDiff),
      hasSiteConformance: Boolean(siteConformance),
      snapshotBreaking: Boolean(snapshotDiff?.breaking),
      addedElements: snapshotDiff?.summary?.added ?? 0,
      removedElements: snapshotDiff?.summary?.removed ?? 0,
      renamedElements: snapshotDiff?.summary?.renamed ?? 0,
      roleChangedElements: snapshotDiff?.summary?.roleChanged ?? 0,
      brokenSelectors: snapshotDiff?.selectorAudit?.broken ?? 0,
      adaptersAudited: siteConformance?.summary?.total ?? 0,
      adaptersPassed: siteConformance?.summary?.passed ?? 0,
      adaptersFailed: conformanceFailed,
      contractErrors: conformanceErrors,
      contractWarnings: conformanceWarnings,
    },
    ...(snapshotDiff ? { snapshotDiff } : {}),
    ...(siteConformance ? { siteConformance } : {}),
    recommendations,
  }, { maxDepth: 12, maxArrayItems: 500, maxObjectKeys: 200 });

  const html = renderContractAuditHtml(report, { title });
  let outJsonPath = null;
  let outHtmlPath = null;

  if (options.outJsonPath) {
    outJsonPath = path.resolve(String(options.outJsonPath));
    fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
    fs.writeFileSync(outJsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (options.outHtmlPath) {
    outHtmlPath = path.resolve(String(options.outHtmlPath));
    fs.mkdirSync(path.dirname(outHtmlPath), { recursive: true });
    fs.writeFileSync(outHtmlPath, html, 'utf8');
  }

  return {
    report,
    ...(outJsonPath ? { outJsonPath } : {}),
    ...(outHtmlPath ? { outHtmlPath } : {}),
    htmlBytes: Buffer.byteLength(html, 'utf8'),
    ...(options.includeHtml ? { html } : {}),
  };
}

/**
 * Render a standalone zero-CDN offline HTML audit card for snapshot diff + site contract audit.
 */
function renderContractAuditHtml(report, options = {}) {
  const title = String(options.title || report?.title || 'agent-pilot Offline Contract Audit Card');
  const generatedAt = String(report?.generatedAt || new Date().toISOString());
  const grade = String(report?.grade || 'A');
  const driftScore = Number(report?.drift_score ?? 0);
  const healthScore = Number(report?.healthScore ?? 100);
  const summary = report?.summary || {};
  const statusBadge = report?.ok ? 'PASS' : 'ACTION REQUIRED';
  const statusCls = report?.ok ? 'ok' : (driftScore >= 45 || summary.contractErrors > 0 ? 'err' : 'warn');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #0b1020;
      --surface: #121a2f;
      --panel: #17223e;
      --border: #25345a;
      --text: #e6eefc;
      --muted: #93a4c7;
      --accent: #38bdf8;
      --ok: #34d399;
      --warn: #fbbf24;
      --err: #fb7185;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sans: system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); line-height: 1.5; }
    .wrap { max-width: 1240px; margin: 0 auto; padding: 24px 20px 52px; }
    .header {
      background: linear-gradient(135deg, #131e38 0%, #0e162a 100%);
      border: 1px solid var(--border); border-radius: 14px; padding: 20px 24px; margin-bottom: 18px;
    }
    .header-top { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; }
    h1 { margin: 0; font-size: 20px; font-weight: 700; }
    .meta { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 16px; font-size: 12.5px; color: var(--muted); font-family: var(--mono); }
    .pill {
      display: inline-flex; align-items: center; padding: 4px 11px; border-radius: 999px;
      font-size: 12px; font-weight: 600; font-family: var(--mono);
      border: 1px solid var(--border); background: var(--panel); color: var(--accent);
    }
    .pill.ok { color: var(--ok); border-color: rgba(52,211,153,0.45); background: rgba(52,211,153,0.12); }
    .pill.warn { color: var(--warn); border-color: rgba(251,191,36,0.45); background: rgba(251,191,36,0.12); }
    .pill.err { color: var(--err); border-color: rgba(251,113,133,0.45); background: rgba(251,113,133,0.12); }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
    .kpi-val { font-size: 22px; font-weight: 700; margin-top: 4px; font-family: var(--mono); }
    .kpi-val.ok { color: var(--ok); }
    .kpi-val.warn { color: var(--warn); }
    .kpi-val.err { color: var(--err); }
    .gauge-track { height: 7px; border-radius: 999px; background: #080d1a; border: 1px solid var(--border); margin-top: 8px; overflow: hidden; }
    .gauge-fill { height: 100%; border-radius: 999px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 16px; }
    .search {
      flex: 1 1 260px; background: var(--surface); border: 1px solid var(--border); color: var(--text);
      border-radius: 10px; padding: 9px 12px; font-size: 13px;
    }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip {
      cursor: pointer; background: var(--surface); border: 1px solid var(--border); color: var(--muted);
      border-radius: 999px; padding: 6px 12px; font-size: 12px; font-family: var(--mono);
    }
    .chip.active { background: rgba(56,189,248,0.16); color: var(--accent); border-color: var(--accent); }
    .grid { display: grid; grid-template-columns: 1fr; gap: 16px; }
    .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; overflow: hidden; }
    .panel-head {
      padding: 12px 16px; background: var(--panel); border-bottom: 1px solid var(--border);
      display: flex; justify-content: space-between; align-items: center; font-size: 13px; font-weight: 600;
    }
    .panel-body { padding: 14px 16px; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid rgba(37,52,90,0.65); vertical-align: top; }
    th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); font-family: var(--mono); }
    code { font-family: var(--mono); font-size: 12px; color: #dbeafe; background: #080d1a; padding: 2px 5px; border-radius: 5px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-family: var(--mono); font-weight: 600; }
    .badge.critical, .badge.err, .badge.broken, .badge.removed, .badge.fail { color: var(--err); background: rgba(251,113,133,0.15); }
    .badge.high, .badge.warn, .badge.drifted, .badge.renamed, .badge.role { color: var(--warn); background: rgba(251,191,36,0.15); }
    .badge.medium, .badge.info, .badge.added { color: var(--accent); background: rgba(56,189,248,0.15); }
    .badge.ok, .badge.intact, .badge.pass { color: var(--ok); background: rgba(52,211,153,0.15); }
    .rec-list { display: grid; gap: 10px; }
    .rec { border: 1px solid var(--border); background: #0e162a; border-radius: 10px; padding: 12px 14px; }
    .rec-title { font-weight: 600; font-size: 13px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .rec-detail { margin-top: 6px; font-size: 12.5px; color: var(--muted); }
    .empty { padding: 24px; text-align: center; color: var(--muted); font-size: 13px; }
    footer { margin-top: 24px; color: var(--muted); font-size: 12px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="header">
      <div class="header-top">
        <h1>${escapeHtml(title)}</h1>
        <div>
          <span class="pill">Zero-CDN Offline Audit Card</span>
          <span class="pill ${statusCls}">${escapeHtml(statusBadge)} · Grade ${escapeHtml(grade)}</span>
        </div>
      </div>
      <div class="meta">
        <span>Schema: ${escapeHtml(report?.schemaVersion || CONTRACT_AUDIT_SCHEMA_VERSION)}</span>
        <span>Generated: ${escapeHtml(generatedAt)}</span>
        <span>Health: ${healthScore}/100</span>
        <span>Drift Level: ${escapeHtml(report?.driftLevel || 'none')}</span>
      </div>
    </header>

    <section class="kpis">
      <div class="kpi">
        <div class="kpi-label">Drift Score</div>
        <div class="kpi-val ${driftScore >= 45 ? 'err' : (driftScore >= 20 ? 'warn' : 'ok')}">${driftScore}</div>
        <div class="gauge-track"><div class="gauge-fill" style="width:${Math.min(100, Math.max(0, driftScore))}%;background:${driftScore >= 45 ? '#fb7185' : (driftScore >= 20 ? '#fbbf24' : '#34d399')};"></div></div>
      </div>
      <div class="kpi"><div class="kpi-label">Removed Controls</div><div class="kpi-val ${summary.removedElements ? 'err' : 'ok'}">${summary.removedElements || 0}</div></div>
      <div class="kpi"><div class="kpi-label">Renamed Controls</div><div class="kpi-val ${summary.renamedElements ? 'warn' : 'ok'}">${summary.renamedElements || 0}</div></div>
      <div class="kpi"><div class="kpi-label">Role Changes</div><div class="kpi-val ${summary.roleChangedElements ? 'warn' : 'ok'}">${summary.roleChangedElements || 0}</div></div>
      <div class="kpi"><div class="kpi-label">Added Controls</div><div class="kpi-val">${summary.addedElements || 0}</div></div>
      <div class="kpi"><div class="kpi-label">Site Adapters OK</div><div class="kpi-val ${summary.adaptersFailed ? 'err' : 'ok'}">${summary.adaptersPassed || 0}/${summary.adaptersAudited || 0}</div></div>
    </section>

    <section class="toolbar">
      <input id="q" class="search" type="search" placeholder="Filter elements, roles, selectors, adapters, or recommendations..." />
      <div class="chips" id="tabs">
        <button class="chip active" data-tab="all">all</button>
        <button class="chip" data-tab="diff">snapshot-diff</button>
        <button class="chip" data-tab="selectors">selectors</button>
        <button class="chip" data-tab="adapters">site-adapters</button>
        <button class="chip" data-tab="recommendations">recommendations</button>
      </div>
    </section>

    <main id="content" class="grid"></main>

    <footer>
      <span>agent-pilot · Offline DOM/A11y Snapshot Diff &amp; Site Contract Audit</span>
      <span>100% Self-Contained HTML · Zero External CDNs · Secrets Auto-Redacted</span>
    </footer>
  </div>

  <script id="audit-data" type="application/json">${safeJsonForScript(report)}</script>
  <script>
    (function () {
      var report = JSON.parse(document.getElementById('audit-data').textContent || '{}');
      var state = { tab: 'all', query: '' };
      var root = document.getElementById('content');
      var search = document.getElementById('q');
      var tabs = document.getElementById('tabs');

      Array.prototype.forEach.call(tabs.children, function (btn) {
        btn.addEventListener('click', function () {
          state.tab = btn.getAttribute('data-tab');
          Array.prototype.forEach.call(tabs.children, function (c) {
            c.classList.toggle('active', c.getAttribute('data-tab') === state.tab);
          });
          render();
        });
      });

      search.addEventListener('input', function () {
        state.query = String(search.value || '').trim().toLowerCase();
        render();
      });

      function matchQuery(obj) {
        if (!state.query) return true;
        return JSON.stringify(obj).toLowerCase().indexOf(state.query) !== -1;
      }

      function el(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function makePanel(titleText, rightText) {
        var p = el('section', 'panel');
        var h = el('div', 'panel-head');
        h.appendChild(el('span', '', titleText));
        h.appendChild(el('span', '', rightText));
        var b = el('div', 'panel-body');
        p.appendChild(h);
        p.appendChild(b);
        return { panel: p, body: b };
      }

      function renderRecommendations() {
        var recs = (report.recommendations || []).filter(matchQuery);
        var box = makePanel('Regression Recommendations', recs.length + ' item(s)');
        if (!recs.length) {
          box.body.appendChild(el('div', 'empty', 'No recommendations match filter.'));
          return box.panel;
        }
        var list = el('div', 'rec-list');
        recs.forEach(function (r) {
          var card = el('div', 'rec');
          var t = el('div', 'rec-title');
          t.appendChild(el('span', 'badge ' + (r.severity || 'info'), (r.severity || 'info').toUpperCase()));
          t.appendChild(el('code', '', r.code || 'AUDIT'));
          t.appendChild(el('span', '', r.title || ''));
          card.appendChild(t);
          if (r.detail) card.appendChild(el('div', 'rec-detail', r.detail));
          list.appendChild(card);
        });
        box.body.appendChild(list);
        return box.panel;
      }

      function renderSnapshotDiff() {
        var diff = report.snapshotDiff;
        if (!diff) return null;
        var rows = [];
        (diff.removed || []).forEach(function (item) {
          rows.push({ kind: 'removed', badge: 'removed', role: item.role, before: item.name || item.refId || '', after: '—', loc: item.loc || '' });
        });
        (diff.modified || []).forEach(function (m) {
          var kind = m.changes.role ? 'role' : (m.changes.name ? 'renamed' : 'state');
          rows.push({
            kind: kind,
            badge: kind === 'role' ? 'role' : (kind === 'renamed' ? 'renamed' : 'info'),
            role: m.before.role === m.after.role ? m.after.role : (m.before.role + ' -> ' + m.after.role),
            before: m.before.name || m.before.refId || '',
            after: m.after.name || m.after.refId || '',
            loc: m.after.loc || '',
          });
        });
        (diff.added || []).forEach(function (item) {
          rows.push({ kind: 'added', badge: 'added', role: item.role, before: '—', after: item.name || item.refId || '', loc: item.loc || '' });
        });
        rows = rows.filter(matchQuery);

        var box = makePanel('DOM / A11y Snapshot Structural Diff', rows.length + ' change(s)');
        if (!rows.length) {
          box.body.appendChild(el('div', 'empty', 'No structural changes match current filter.'));
          return box.panel;
        }
        var table = el('table');
        var thead = el('thead');
        var hr = el('tr');
        ['Change', 'Role', 'Before', 'After', 'Target Locator'].forEach(function (h) { hr.appendChild(el('th', '', h)); });
        thead.appendChild(hr);
        table.appendChild(thead);
        var tbody = el('tbody');
        rows.forEach(function (r) {
          var tr = el('tr');
          var td0 = el('td');
          td0.appendChild(el('span', 'badge ' + r.badge, r.kind.toUpperCase()));
          tr.appendChild(td0);
          tr.appendChild(el('td', '', r.role));
          tr.appendChild(el('td', '', r.before));
          tr.appendChild(el('td', '', r.after));
          var td4 = el('td');
          td4.appendChild(el('code', '', r.loc));
          tr.appendChild(td4);
          tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        box.body.appendChild(table);
        return box.panel;
      }

      function renderSelectors() {
        var sa = report.snapshotDiff && report.snapshotDiff.selectorAudit;
        if (!sa) return null;
        var items = (sa.items || []).filter(matchQuery);
        var box = makePanel('Automation Selector Contract Audit', sa.intact + ' intact · ' + sa.drifted + ' drifted · ' + sa.broken + ' broken');
        if (!items.length) {
          box.body.appendChild(el('div', 'empty', 'No selector checks match filter.'));
          return box.panel;
        }
        var table = el('table');
        var thead = el('thead');
        var hr = el('tr');
        ['Status', 'Selector', 'Detail', 'Suggested Replacement'].forEach(function (h) { hr.appendChild(el('th', '', h)); });
        thead.appendChild(hr);
        table.appendChild(thead);
        var tbody = el('tbody');
        items.forEach(function (it) {
          var tr = el('tr');
          var td0 = el('td');
          td0.appendChild(el('span', 'badge ' + it.status, it.status.toUpperCase()));
          tr.appendChild(td0);
          var td1 = el('td');
          td1.appendChild(el('code', '', it.selector));
          tr.appendChild(td1);
          tr.appendChild(el('td', '', it.reason || ''));
          var td3 = el('td');
          td3.appendChild(it.suggestedSelector ? el('code', '', it.suggestedSelector) : el('span', '', '—'));
          tr.appendChild(td3);
          tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        box.body.appendChild(table);
        return box.panel;
      }

      function renderAdapters() {
        var sc = report.siteConformance;
        if (!sc) return null;
        var list = (sc.adapters || []).filter(matchQuery);
        var box = makePanel('Site Adapter Conformance Matrix', list.length + ' adapter(s)');
        if (!list.length) {
          box.body.appendChild(el('div', 'empty', 'No site adapters match filter.'));
          return box.panel;
        }
        var table = el('table');
        var thead = el('thead');
        var hr = el('tr');
        ['Status', 'Site', 'Strategy', 'Commands', 'Read-Only', 'Findings'].forEach(function (h) { hr.appendChild(el('th', '', h)); });
        thead.appendChild(hr);
        table.appendChild(thead);
        var tbody = el('tbody');
        list.forEach(function (a) {
          var tr = el('tr');
          var td0 = el('td');
          td0.appendChild(el('span', 'badge ' + (a.ok ? 'pass' : 'fail'), a.ok ? 'PASS' : 'FAIL'));
          tr.appendChild(td0);
          var td1 = el('td');
          td1.appendChild(el('code', '', a.site || 'unknown'));
          tr.appendChild(td1);
          tr.appendChild(el('td', '', a.strategy || 'public'));
          tr.appendChild(el('td', '', String(a.commandCount || 0)));
          tr.appendChild(el('td', '', a.readOnlyDefault ? 'Yes' : 'Has Write'));
          var notes = [].concat(a.errors || [], a.warnings || []);
          tr.appendChild(el('td', '', notes.length ? notes.join(' | ') : 'All checks passed'));
          tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        box.body.appendChild(table);
        return box.panel;
      }

      function render() {
        root.textContent = '';
        var sections = [];
        if (state.tab === 'all' || state.tab === 'recommendations') sections.push(renderRecommendations());
        if (state.tab === 'all' || state.tab === 'diff') sections.push(renderSnapshotDiff());
        if (state.tab === 'all' || state.tab === 'selectors') sections.push(renderSelectors());
        if (state.tab === 'all' || state.tab === 'adapters') sections.push(renderAdapters());
        sections.filter(Boolean).forEach(function (node) { root.appendChild(node); });
        if (!root.children.length) {
          root.appendChild(el('div', 'empty', 'No audit sections available for this view.'));
        }
      }

      render();
    })();
  </script>
</body>
</html>
`;
}

module.exports = {
  SNAPSHOT_DIFF_SCHEMA_VERSION,
  CONTRACT_AUDIT_SCHEMA_VERSION,
  INTERACTIVE_ROLES,
  FORM_AND_LANDMARK_ROLES,
  parseSnapshotInput,
  diffSnapshotsStructured,
  evaluateContractSelectors,
  generateContractAuditReport,
  renderContractAuditHtml,
};
