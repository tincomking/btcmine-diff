'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../js/model.js'), 'utf8');
const model = vm.runInNewContext(source + '\nDifficultyModel');
const params = {
  ...model.getDefaults(),
  currentDate: new Date('2026-01-01T00:00:00Z'),
  currentHashrateEH: 950.123456,
  currentDifficulty: 144e12,
  currentBtcPrice: 69000,
  currentBlockHeight: 939000,
};

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) <= Math.max(1, Math.abs(expected)) * 1e-10,
    `Expected ${expected}, received ${actual}`);
}

test('21.5 J/TH at 1 TH/s uses 0.516 kWh/day and costs $0.02838/day', () => {
  const [row] = model.runForecast(params);
  close(row.electricityCostPerTHDay / params.electricityRate, 0.516);
  close(row.electricityCostPerTHDay, 0.02838);
  close(row.electricityCostPerBTC, 0.02838 * 950.123456e6 / 450);
  assert.equal(row.equilibriumEH, 688.16);
});

test('Epoch 0 uses both observed values even when they do not satisfy the modeled mapping', () => {
  assert.notEqual(model.hashrateToDifficulty(params.currentHashrateEH * 1e6), params.currentDifficulty);
  const [initial, first] = model.runForecast(params);
  assert.equal(initial.hashrateEH, params.currentHashrateEH);
  assert.equal(initial.difficulty, params.currentDifficulty);
  assert.equal(initial.btcPrice, params.currentBtcPrice);
  close(first.hashrateEH, params.currentHashrateEH * 0.95);
  close(first.difficulty, model.hashrateToDifficulty(first.hashrateEH * 1e6));
});

test('all scenarios share the full initial record, then diverge within their per-epoch constraints', () => {
  const scenarios = model.multiScenario(params);
  const bounds = { bull: [-0.03, 0.06], base: [-0.05, 0.04], bear: [-0.08, 0.02] };
  for (const [key, { data }] of Object.entries(scenarios)) {
    assert.deepEqual(data[0], scenarios.base.data[0]);
    assert.equal(data.length, 28);
    const [lower, upper] = bounds[key];
    for (let i = 1; i < data.length; i++) {
      const growth = data[i].hashrateEH / data[i - 1].hashrateEH - 1;
      assert.ok(growth >= lower - 1e-12 && growth <= upper + 1e-12);
      assert.ok(Number.isFinite(data[i].electricityCostPerBTC));
    }
  }
  assert.equal(scenarios.bull.data.at(-1).btcPrice, 138000);
  assert.equal(scenarios.base.data.at(-1).btcPrice, 89700);
  assert.equal(scenarios.bear.data.at(-1).btcPrice, 41400);
  assert.ok(scenarios.bull.data.at(-1).difficulty > scenarios.base.data.at(-1).difficulty);
  assert.ok(scenarios.base.data.at(-1).difficulty > scenarios.bear.data.at(-1).difficulty);
});

test('rising equilibrium can hit the cap or land inside it', () => {
  const [, capped] = model.runForecast({ ...params, electricityRate: 0.005 });
  close(capped.hashrateEH, params.currentHashrateEH * 1.04);
  const stable = { ...params, btcPriceEnd: params.currentBtcPrice, asicEfficiencyEnd: 21.5 };
  const target = 970;
  const electricityRate = (450 * 69000 + 1500000) * 0.6 / (0.516 * target * 1e6);
  const [, inside] = model.runForecast({ ...stable, electricityRate });
  close(inside.hashrateEH, target);
});

test('zero bounds freeze the fleet, and target margin does not change its electricity cost', () => {
  const frozen = { ...params, maxEpochGrowth: 0, maxEpochDecline: 0 };
  const zero = model.runForecast({ ...frozen, minerMargin: 0 });
  const target = model.runForecast(frozen);
  assert.ok(zero[1].equilibriumEH > target[1].equilibriumEH);
  for (let i = 0; i < zero.length; i++) {
    close(zero[i].hashrateEH, params.currentHashrateEH);
    close(zero[i].electricityCostPerBTC, target[i].electricityCostPerBTC);
  }
});

test('zero horizon returns the snapshot; invalid input fails explicitly', () => {
  assert.equal(model.runForecast({ ...params, forecastMonths: 0 }).length, 1);
  for (const invalid of [
    { electricityRate: 0 }, { electricityRate: -0.01 }, { asicEfficiencyNow: NaN },
    { currentHashrateEH: 0 }, { currentDifficulty: Infinity }, { maxEpochGrowth: -0.01 },
    { maxEpochDecline: 0.01 }, { maxEpochDecline: -1 }, { minerMargin: 1 },
    { forecastMonths: -1 }, { forecastMonths: 25 }, { dailyFeesUSD: -1 },
  ]) {
    assert.throws(() => model.runForecast({ ...params, ...invalid }), { name: 'RangeError' });
  }
});

test('the first future epoch uses the halved subsidy and keeps the decline floor', () => {
  const [initial, first] = model.runForecast({
    ...params, currentBlockHeight: 1050000 - 2016,
    btcPriceEnd: params.currentBtcPrice, asicEfficiencyEnd: params.asicEfficiencyNow,
  });
  assert.equal(initial.blockReward, 3.125);
  assert.equal(first.blockReward, 1.5625);
  close(first.electricityCostPerBTC / initial.electricityCostPerBTC, 1.90);
});
