const { normalizeOptions, fail } = require('./errors');
const { createBrowser } = require('./browser');
const { doctor, inspectHygiene } = require('./doctor');
const { ensureWindowReady } = require('./scenes/desktopWindow');
const { deliverMessagesVerified } = require('./scenes/desktopComposer');
const { deliverChatSessionVerified, clickTextVerified } = require('./scenes/desktopChat');

const scenes = Object.freeze({
  ensureWindowReady,
  deliverMessagesVerified,
  deliverChatSessionVerified,
  clickTextVerified,
});

function routeTask(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('INVALID_ARGS', 'Route input must be an object');
  if (input.api) return { route: 'api', reason: 'Use the available API or CLI before UI automation' };
  if (input.file) return { route: 'file', reason: 'Read or transform the file directly before driving an application' };
  if (input.url) {
    let url;
    try { url = new URL(input.url); } catch { throw fail('INVALID_ARGS', 'Route URL must be valid HTTP or HTTPS'); }
    if (!['http:', 'https:'].includes(url.protocol)) throw fail('INVALID_ARGS', 'Route URL must use HTTP or HTTPS');
    return { route: 'browser', reason: 'Use the dedicated browser bridge for web content' };
  }
  if (input.visual) return { route: 'visual', reason: 'Inspect capabilities first; coordinate input needs exclusive mode' };
  if (input.app) return { route: 'desktop', reason: 'Use native accessibility controls when the application exposes them' };
  return { route: 'clarify', reason: 'Provide an API, file, URL, or explicit application target' };
}

function createAutomation(options = {}, dependencies = {}) {
  const policy = normalizeOptions(options);
  const factory = dependencies.createDesktopClient || require('../desktop/agentDesktop').createDesktopClient;
  return Object.freeze({
    desktop: factory(policy),
    browser: createBrowser(policy, dependencies.cdp),
    scenes,
    routeTask,
  });
}

module.exports = {
  createAutomation,
  routeTask,
  doctor,
  inspectHygiene,
  scenes,
  ensureWindowReady,
  deliverMessagesVerified,
  deliverChatSessionVerified,
  clickTextVerified,
  ...require('./workflow'),
  ...require('./config'),
  trace: require('../trace'),
  snapshotAudit: require('../snapshotAudit'),
};
