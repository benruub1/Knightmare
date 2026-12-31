import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  averageGameResultChangeOnVolatility,
  type VolatilityObservation,
} from '../src/analysis/volatilityResult';

test('volatility effect uses a multinomial logit and reports pp per +1 pp volatility', () => {
  const observations: VolatilityObservation[] = [];
  for (let index = 0; index < 18; index += 1) {
    const spread = (index % 3) * 0.004;
    observations.push({
      volatility: 0.055 + spread,
      outcome: 'win',
      ratingDifference: 50 + (index % 4) * 25,
      color: index % 2 === 0 ? 'white' : 'black',
    });
    observations.push({
      volatility: 0.075 + spread,
      outcome: 'draw',
      ratingDifference: 10,
      color: index % 2 === 0 ? 'black' : 'white',
    });
    observations.push({
      volatility: 0.115 + spread,
      outcome: 'loss',
      ratingDifference: -60 - (index % 3) * 20,
      color: index % 2 === 0 ? 'white' : 'black',
    });
    observations.push({
      volatility: 0.135 + spread,
      outcome: 'loss',
      ratingDifference: -90,
      color: index % 2 === 0 ? 'black' : 'white',
    });
  }
  const result = averageGameResultChangeOnVolatility(observations);
  assert.equal(result.n, observations.length);
  assert.ok(result.value !== undefined, 'enough data fits a model');
  assert.ok(result.value! < 0, 'higher volatility is associated with a worse result');
  assert.ok(result.value! > -100 && result.value! < 0, 'effect is a bounded percentage-point change');
});

test('volatility effect detects a positive association when higher volatility wins', () => {
  const observations: VolatilityObservation[] = [];
  for (let index = 0; index < 15; index += 1) {
    const offset = index * 0.002;
    observations.push({ volatility: 0.03 + offset, outcome: 'loss' });
    observations.push({ volatility: 0.06 + offset, outcome: 'draw' });
    observations.push({ volatility: 0.14 + offset, outcome: 'win', ratingDifference: 200, color: 'black' });
  }
  const result = averageGameResultChangeOnVolatility(observations);
  assert.ok(result.value !== undefined);
  assert.ok(result.value! > 0);
});

test('volatility effect is undefined for too-small, single-value or single-class samples', () => {
  assert.deepEqual(averageGameResultChangeOnVolatility([]), { n: 0 });
  assert.deepEqual(
    averageGameResultChangeOnVolatility([
      { volatility: 0.03, outcome: 'win' },
      { volatility: 0.08, outcome: 'loss' },
    ]),
    { n: 2 },
  );
  const sameVolatility = averageGameResultChangeOnVolatility([
    { volatility: 0.05, outcome: 'win' },
    { volatility: 0.05, outcome: 'draw' },
    { volatility: 0.05, outcome: 'loss' },
  ]);
  assert.equal(sameVolatility.value, undefined);
  assert.equal(sameVolatility.n, 3);
  const oneClass = averageGameResultChangeOnVolatility([
    { volatility: 0.03, outcome: 'win' },
    { volatility: 0.05, outcome: 'win' },
    { volatility: 0.07, outcome: 'win' },
  ]);
  assert.equal(oneClass.value, undefined);
  assert.equal(oneClass.n, 3);
});
