/**
 * @file risk.js
 * @description Phase 8: position-sizing for swing trades. Pure function — no I/O.
 */
'use strict';

const config = require('../config');

/**
 * Compute position size given entry/stop and account risk parameters.
 * @param {number} entry     - proposed entry price (close of signal bar)
 * @param {number} stopLoss  - stop-loss level from setup
 * @param {string} direction - 'LONG' | 'SHORT'
 * @returns {{ shares, capitalRequired, riskRupees, oneR }}
 */
function computeSize(entry, stopLoss, direction) {
  const riskRupees = config.SWING_ACCOUNT_SIZE * (config.SWING_RISK_PCT_PER_TRADE / 100);
  const oneR       = Math.abs(entry - stopLoss);

  if (oneR === 0) return { shares: 0, capitalRequired: 0, riskRupees, oneR: 0 };

  const shares          = Math.floor(riskRupees / oneR);
  const capitalRequired = shares * entry;

  return { shares, capitalRequired, riskRupees, oneR };
}

/**
 * Classify a setup's backtest evidence into a tier.
 *
 * VALIDATED  — both IS and OOS rows exist, neither is low_sample, both have expectancy_r > 0
 * NEGATIVE   — IS or OOS row exists, is not low_sample, and has expectancy_r <= 0
 * UNPROVEN   — anything else (no rows, low sample, OOS not run yet)
 *
 * @param {{ IS: object|null, OOS: object|null }} stats
 * @returns {'VALIDATED'|'NEGATIVE'|'UNPROVEN'}
 */
function tierFor(stats) {
  const { IS, OOS } = stats;

  if ((IS  && !IS.low_sample  && IS.expectancy_r  <= 0) ||
      (OOS && !OOS.low_sample && OOS.expectancy_r <= 0)) {
    return 'NEGATIVE';
  }

  if (IS && OOS && !IS.low_sample && !OOS.low_sample &&
      IS.expectancy_r > 0 && OOS.expectancy_r > 0) {
    return 'VALIDATED';
  }

  return 'UNPROVEN';
}

module.exports = { computeSize, tierFor };
