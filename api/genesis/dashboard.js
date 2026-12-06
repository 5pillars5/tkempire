'use strict';
const {makeDashboard} = require('../../lib/public-dashboard.cjs');
// Existing handlers enforce their independent public PAPER publication gates.
module.exports = makeDashboard({
  health: require('../health.js'),
  aggregate: require('./status.js'),
  signals: require('./signals.js'),
  history: require('./trade-history.js'),
});
