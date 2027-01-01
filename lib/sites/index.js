'use strict';

/**
 * Pluggable site adapters & web intelligence layer for agent-pilot.
 *
 * Absorbs core patterns from:
 * - OpenCLI (Apache-2.0, https://github.com/jackwener/OpenCLI)
 * - Agent-Reach (MIT, https://github.com/Panniantong/Agent-Reach)
 */

module.exports = {
  ...require('./errors'),
  ...require('./urlSafety'),
  http: require('./http'),
  html: require('./html'),
  feed: require('./feed'),
  arxiv: require('./arxiv'),
  publicRegistry: require('./publicRegistry'),
  conformance: require('./conformance'),
  ...require('./publicRegistry'),
  ...require('./conformance'),
  ...require('./registry'),
  ...require('./runner'),
  ...require('./scaffold'),
  ...require('./browserBridge'),
};
