/**
 * Bitcoin Difficulty Prediction Model
 * Supply-Demand Equilibrium Framework
 *
 * Core logic:
 *   BTC price × block_reward × blocks_per_day = daily_revenue
 *   daily_revenue × (1 - target_margin) / daily_electricity_cost_per_TH = equilibrium_hashrate
 *   hashrate → difficulty (deterministic mapping)
 */

const DifficultyModel = (() => {

  // ── Constants ──────────────────────────────────────────
  const BLOCKS_PER_DAY = 144;
  const BLOCKS_PER_EPOCH = 2016;
  const EPOCH_DAYS = BLOCKS_PER_EPOCH / BLOCKS_PER_DAY; // ~14 days
  const EPOCHS_PER_YEAR = 365.25 / EPOCH_DAYS;          // ~26.07
  const KWH_IN_JOULES = 3_600_000;

  // Halving schedule (block heights)
  const HALVINGS = [
    { block: 0,       reward: 50 },
    { block: 210000,  reward: 25 },
    { block: 420000,  reward: 12.5 },
    { block: 630000,  reward: 6.25 },
    { block: 840000,  reward: 3.125 },  // April 2024
    { block: 1050000, reward: 1.5625 }, // ~2028
  ];

  // Current approximate block height (Mar 2026)
  const CURRENT_BLOCK_HEIGHT = 885000;

  /**
   * Get block reward at a given block height
   */
  function getBlockReward(blockHeight) {
    let reward = 50;
    for (const h of HALVINGS) {
      if (blockHeight >= h.block) reward = h.reward;
    }
    return reward;
  }

  /**
   * Estimate block height at a future date
   */
  function blockHeightAtDate(date, currentHeight, currentDate) {
    const daysDiff = (date - currentDate) / (1000 * 60 * 60 * 24);
    return Math.floor(currentHeight + daysDiff * BLOCKS_PER_DAY);
  }

  /**
   * Convert hashrate (TH/s) to difficulty
   * difficulty ≈ hashrate(H/s) × 600 / 2^32
   */
  function hashrateToDifficulty(hashrateTH) {
    const hashrateH = hashrateTH * 1e12;
    return hashrateH * 600 / Math.pow(2, 32);
  }

  /**
   * Convert difficulty to hashrate (TH/s)
   */
  function difficultyToHashrate(difficulty) {
    const hashrateH = difficulty * Math.pow(2, 32) / 600;
    return hashrateH / 1e12;
  }

  /**
   * Supply-Demand Equilibrium Model
   *
   * Demand side: How much revenue miners earn
   *   daily_revenue_USD = block_reward × BLOCKS_PER_DAY × btc_price + daily_fees
   *
   * Supply side: Cost to operate 1 TH/s for a day
   *   electricity_cost_per_TH_day = asic_efficiency(J/TH) × 86400 / 3600000 × electricity_rate($/kWh)
   *
   * At equilibrium, the modeled electricity share of revenue is 1 - target margin.
   * Actual all-in production costs require separate non-electric cost data.
   *
   * But we use a growth-constrained version:
   *   hashrate can't jump instantly — constrained by ASIC manufacturing/deployment
   */
  function runForecast(params) {
    const {
      currentDifficulty,
      currentHashrateEH,   // EH/s
      currentBtcPrice,
      currentDate,
      currentBlockHeight = CURRENT_BLOCK_HEIGHT,
      // Scenario parameters
      btcPriceEnd,         // BTC price at end of forecast
      btcPricePath,        // 'linear', 'front-loaded', 'back-loaded'
      electricityRate,     // $/kWh global average
      asicEfficiencyNow,   // J/TH current fleet average
      asicEfficiencyEnd,   // J/TH end of forecast (improving)
      dailyFeesUSD = 0,    // scenario daily fees
      initialDailyFeesUSD = dailyFeesUSD,
      minerMargin,         // target share of revenue remaining after electricity
      maxEpochGrowth,      // max hashrate growth per epoch (e.g. 0.05 = 5%)
      maxEpochDecline,     // max hashrate decline per epoch (e.g. -0.08)
      forecastMonths,      // how many months to forecast
    } = params;

    const startDate = new Date(currentDate);
    const positiveInputs = { currentDifficulty, currentHashrateEH, currentBtcPrice, btcPriceEnd,
      electricityRate, asicEfficiencyNow, asicEfficiencyEnd };
    for (const [name, value] of Object.entries(positiveInputs)) {
      if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be positive and finite`);
    }
    if (!Number.isFinite(startDate.getTime()) || !Number.isInteger(currentBlockHeight) || currentBlockHeight < 0) {
      throw new RangeError('A valid date and nonnegative integer block height are required');
    }
    if (!Number.isFinite(forecastMonths) || forecastMonths < 0 || forecastMonths > 24) {
      throw new RangeError('forecastMonths must be between 0 and 24');
    }
    if (!Number.isFinite(minerMargin) || minerMargin < 0 || minerMargin >= 1) {
      throw new RangeError('minerMargin must be in [0, 1)');
    }
    if (!Number.isFinite(maxEpochGrowth) || maxEpochGrowth < 0 ||
        !Number.isFinite(maxEpochDecline) || maxEpochDecline <= -1 || maxEpochDecline > 0) {
      throw new RangeError('Growth must be nonnegative and decline must be in (-1, 0]');
    }
    if (![dailyFeesUSD, initialDailyFeesUSD].every(fees => Number.isFinite(fees) && fees >= 0)) {
      throw new RangeError('Daily fees must be nonnegative and finite');
    }

    const results = [];
    const totalEpochs = Math.ceil(forecastMonths * 30.44 / EPOCH_DAYS);
    let hashrate = currentHashrateEH * 1e6; // convert to TH/s
    let difficulty = currentDifficulty;

    for (let i = 0; i <= totalEpochs; i++) {
      const epochDate = new Date(startDate.getTime() + i * EPOCH_DAYS * 86400000);
      const progress = totalEpochs === 0 ? 0 : i / totalEpochs;

      // Interpolate BTC price along chosen path
      const btcPrice = interpolatePrice(currentBtcPrice, btcPriceEnd, progress, btcPricePath);

      // Interpolate ASIC efficiency (improving over time)
      const asicEfficiency = asicEfficiencyNow + (asicEfficiencyEnd - asicEfficiencyNow) * progress;

      // Block reward at this height
      const blockHeight = blockHeightAtDate(epochDate, currentBlockHeight, startDate);
      const blockReward = getBlockReward(blockHeight);

      // Daily revenue (USD)
      const dailyRevenue = blockReward * BLOCKS_PER_DAY * btcPrice +
        (i === 0 ? initialDailyFeesUSD : dailyFeesUSD);

      // Cost per TH/s per day
      // At 1 TH/s, J/TH is numerically equal to watts (J/s).
      const electricityCostPerTHDay = asicEfficiency * 86400 / KWH_IN_JOULES * electricityRate;

      const equilibriumHashrate = dailyRevenue * (1 - minerMargin) / electricityCostPerTHDay;

      // Constrained hashrate — can't grow/shrink faster than deployment allows
      if (i > 0) {
        const maxUp = hashrate * (1 + maxEpochGrowth);
        const maxDown = hashrate * (1 + maxEpochDecline);
        hashrate = Math.max(maxDown, Math.min(maxUp, equilibriumHashrate));
        difficulty = hashrateToDifficulty(hashrate);
      }

      // Hashprice: daily revenue per TH/s (USD)
      const hashprice = dailyRevenue / hashrate;
      const electricityCostPerBTC = electricityCostPerTHDay * hashrate / (blockReward * BLOCKS_PER_DAY);

      results.push({
        epoch: i,
        date: epochDate,
        dateStr: epochDate.toISOString().split('T')[0],
        btcPrice,
        blockReward,
        difficulty: difficulty,
        difficultyT: difficulty / 1e12,
        hashrateEH: i === 0 ? currentHashrateEH : hashrate / 1e6,
        hashprice: Math.round(hashprice * 10000) / 10000,
        asicEfficiency: Math.round(asicEfficiency * 10) / 10,
        electricityCostPerTHDay,
        electricityCostPerBTC,
        dailyRevenue: Math.round(dailyRevenue),
        equilibriumEH: Math.round(equilibriumHashrate / 1e6 * 100) / 100,
        minerMargin,
      });
    }

    return results;
  }

  /**
   * Price interpolation with different path shapes
   */
  function interpolatePrice(start, end, t, path) {
    switch (path) {
      case 'front-loaded':
        // Fast initial rise, then plateau
        t = 1 - Math.pow(1 - t, 2);
        break;
      case 'back-loaded':
        // Slow start, then accelerate
        t = t * t;
        break;
      case 'cycle':
        // Rise then fall (parabolic)
        t = 4 * t * (1 - t); // peaks at t=0.5
        break;
      case 'linear':
      default:
        break;
    }
    return start + (end - start) * t;
  }

  /**
   * Generate multi-scenario forecast
   */
  function multiScenario(baseParams) {
    const initialDailyFeesUSD = baseParams.initialDailyFeesUSD ?? baseParams.dailyFeesUSD ?? 1500000;
    const scenarios = {
      bull: {
        ...baseParams,
        btcPriceEnd: baseParams.currentBtcPrice * 2.0,
        btcPricePath: 'front-loaded',
        maxEpochGrowth: 0.06,
        maxEpochDecline: -0.03,
        dailyFeesUSD: 3000000,
        label: '牛市',
        labelEn: 'Bull',
        color: '#10b981',
      },
      base: {
        ...baseParams,
        btcPriceEnd: baseParams.currentBtcPrice * 1.3,
        btcPricePath: 'linear',
        maxEpochGrowth: 0.04,
        maxEpochDecline: -0.05,
        dailyFeesUSD: 1500000,
        label: '基准',
        labelEn: 'Base',
        color: '#3b82f6',
      },
      bear: {
        ...baseParams,
        btcPriceEnd: baseParams.currentBtcPrice * 0.6,
        btcPricePath: 'front-loaded',
        maxEpochGrowth: 0.02,
        maxEpochDecline: -0.08,
        dailyFeesUSD: 500000,
        label: '熊市',
        labelEn: 'Bear',
        color: '#ef4444',
      },
    };

    const results = {};
    for (const [key, params] of Object.entries(scenarios)) {
      results[key] = {
        data: runForecast({ ...params, initialDailyFeesUSD }),
        label: params.label,
        labelEn: params.labelEn,
        color: params.color,
      };
    }
    return results;
  }

  /**
   * Default parameters based on current network state
   */
  function getDefaults() {
    return {
      currentDifficulty: 114.17e12,
      currentHashrateEH: 850,
      currentBtcPrice: 86000,
      currentDate: new Date(),
      currentBlockHeight: CURRENT_BLOCK_HEIGHT,
      electricityRate: 0.055,
      asicEfficiencyNow: 21.5,
      asicEfficiencyEnd: 15.0,
      minerMargin: 0.40,
      maxEpochGrowth: 0.04,
      maxEpochDecline: -0.05,
      forecastMonths: 12,
      btcPriceEnd: 120000,
      btcPricePath: 'linear',
      dailyFeesUSD: 1500000,
    };
  }

  return {
    runForecast,
    multiScenario,
    getDefaults,
    hashrateToDifficulty,
    difficultyToHashrate,
    getBlockReward,
    EPOCH_DAYS,
    EPOCHS_PER_YEAR,
  };
})();
