// Multinomial logistic regression of game result on winning-probability
// volatility, with optional rating-difference and player-colour covariates.
//
// Volatility is the per-game mean absolute change in estimated winning
// probability (a proportion in 0..1). The fit models win/draw/loss as a
// function of that volatility, rating difference (opponent minus player,
// when both ratings are recorded) and the player's colour. Expected score is
// ES = P(win) + 0.5 * P(draw) from the fitted outcome probabilities, and the
// reported effect is the average marginal change in expected score (in
// percentage points) for a +1 percentage-point (V + 0.01) increase in
// volatility. Negative values mean higher volatility is associated with a
// worse game result.

export type VolatilityOutcome = 'win' | 'draw' | 'loss';

export interface VolatilityObservation {
  /** Mean absolute winning-probability change, a proportion in 0..1. */
  volatility: number;
  outcome: VolatilityOutcome;
  /** Opponent rating minus player rating; omitted when either side unrated. */
  ratingDifference?: number | null;
  /** Player colour; omitted only for callers without colour information. */
  color?: 'white' | 'black' | null;
}

export interface VolatilityResultEstimate {
  /** Average marginal effect in percentage points per +1 pp volatility. */
  value?: number;
  /** Number of observations the model was offered. */
  n: number;
}

const OUTCOME_ORDER: readonly VolatilityOutcome[] = ['loss', 'draw', 'win'];
const OUTCOME_SCORE: Record<VolatilityOutcome, number> = {
  win: 1,
  draw: 0.5,
  loss: 0,
};
const RIDGE = 1e-2;
const MAX_ITERATIONS = 100;
/** Volatility is scaled in percentage-point units for stable conditioning. */
const VOLATILITY_SCALE = 0.01;
const EFFECT_STEP = 0.01;

/** Solve a small dense linear system with partial-pivot Gauss-Jordan. */
function solveLinear(a: number[][], b: readonly number[]): number[] | null {
  const size = b.length;
  const aug = a.map((row, index) => [...row, b[index]!]);
  for (let col = 0; col < size; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < size; row += 1) {
      if (Math.abs(aug[row]![col]!) > Math.abs(aug[pivot]![col]!)) pivot = row;
    }
    if (!Number.isFinite(aug[pivot]![col]!) || Math.abs(aug[pivot]![col]!) < 1e-12) {
      return null;
    }
    if (pivot !== col) {
      const swap = aug[pivot]!;
      aug[pivot] = aug[col]!;
      aug[col] = swap;
    }
    const divisor = aug[col]![col]!;
    for (let k = col; k <= size; k += 1) aug[col]![k] = aug[col]![k]! / divisor;
    for (let row = 0; row < size; row += 1) {
      if (row === col) continue;
      const factor = aug[row]![col]!;
      if (factor === 0) continue;
      for (let k = col; k <= size; k += 1) {
        aug[row]![k] = aug[row]![k]! - factor * aug[col]![k]!;
      }
    }
  }
  return aug.map(row => row[size]!);
}

interface FittedVolatilityModel {
  categories: VolatilityOutcome[];
  referenceIndex: number;
  /** Non-reference categories in parameter order. */
  parameterCategories: VolatilityOutcome[];
  /** Feature count per non-reference category. */
  featureCount: number;
  /** Parameters: parameterCategories.length blocks of featureCount. */
  params: number[];
  hasRating: boolean;
  hasColor: boolean;
  meanVolatility: number;
  meanRating: number;
  meanColor: number;
}

interface Features {
  vector: number[];
  /** Index of the volatility feature in `vector` (always 1). */
  volatilityIndex: number;
}

function featureVector(
  model: Pick<
    FittedVolatilityModel,
    'hasRating' | 'hasColor' | 'meanVolatility' | 'meanRating' | 'meanColor'
  >,
  observation: VolatilityObservation,
): Features {
  const vector = [
    1,
    (observation.volatility - model.meanVolatility) / VOLATILITY_SCALE,
  ];
  if (model.hasRating) {
    const rating =
      observation.ratingDifference !== null &&
      observation.ratingDifference !== undefined &&
      Number.isFinite(observation.ratingDifference)
        ? observation.ratingDifference
        : model.meanRating;
    vector.push((rating - model.meanRating) / 100);
  }
  if (model.hasColor) {
    const color =
      observation.color === 'black'
        ? 1
        : observation.color === 'white'
          ? 0
          : model.meanColor;
    vector.push(color - model.meanColor);
  }
  return { vector, volatilityIndex: 1 };
}

function softmaxProbabilities(model: FittedVolatilityModel, features: Features): number[] {
  const etas = model.categories.map(category => {
    if (category === model.categories[model.referenceIndex]) return 0;
    const slot = model.parameterCategories.indexOf(category);
    let eta = 0;
    for (let feature = 0; feature < model.featureCount; feature += 1) {
      eta += model.params[slot * model.featureCount + feature]! * features.vector[feature]!;
    }
    return eta;
  });
  const maxEta = Math.max(...etas);
  const exps = etas.map(eta => Math.exp(eta - maxEta));
  const total = exps.reduce((sum, value) => sum + value, 0);
  return exps.map(value => value / total);
}

function fitMultinomialLogistic(
  observations: readonly VolatilityObservation[],
): FittedVolatilityModel | null {
  const counts = new Map<VolatilityOutcome, number>();
  for (const observation of observations) {
    counts.set(observation.outcome, (counts.get(observation.outcome) ?? 0) + 1);
  }
  const categories = OUTCOME_ORDER.filter(category => (counts.get(category) ?? 0) > 0);
  if (categories.length < 2) return null;
  // The most common outcome is the reference category, which keeps the
  // parameterisation away from degenerate extremes on unbalanced samples.
  let referenceIndex = 0;
  for (let index = 1; index < categories.length; index += 1) {
    if ((counts.get(categories[index]!) ?? 0) > (counts.get(categories[referenceIndex]!) ?? 0)) {
      referenceIndex = index;
    }
  }
  const reference = categories[referenceIndex]!;
  const parameterCategories = categories.filter(category => category !== reference);

  const meanVolatility =
    observations.reduce((sum, observation) => sum + observation.volatility, 0) /
    observations.length;

  const ratings = observations
    .map(observation => observation.ratingDifference)
    .filter((value): value is number => value !== null && value !== undefined && Number.isFinite(value));
  const hasRating = ratings.length > 0;
  const meanRating = hasRating
    ? ratings.reduce((sum, value) => sum + value, 0) / ratings.length
    : 0;

  const colors = observations
    .map(observation =>
      observation.color === 'black' ? 1 : observation.color === 'white' ? 0 : undefined,
    )
    .filter((value): value is 0 | 1 => value !== undefined);
  const hasColor = colors.length > 0;
  const meanColor = hasColor
    ? colors.reduce<number>((sum, value) => sum + value, 0) / colors.length
    : 0;

  const featureCount = 2 + (hasRating ? 1 : 0) + (hasColor ? 1 : 0);
  const parameterCount = parameterCategories.length * featureCount;
  const params = new Array<number>(parameterCount).fill(0);
  const model: FittedVolatilityModel = {
    categories,
    referenceIndex,
    parameterCategories,
    featureCount,
    params,
    hasRating,
    hasColor,
    meanVolatility,
    meanRating,
    meanColor,
  };

  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1) {
    const gradient = new Array<number>(parameterCount).fill(0);
    const information = Array.from({ length: parameterCount }, () =>
      new Array<number>(parameterCount).fill(0),
    );
    for (const observation of observations) {
      const features = featureVector(model, observation);
      const probabilities = softmaxProbabilities(model, features);
      for (let a = 0; a < parameterCategories.length; a += 1) {
        const aCategory = parameterCategories[a]!;
        const pA = probabilities[categories.indexOf(aCategory)]!;
        const yA = observation.outcome === aCategory ? 1 : 0;
        for (let fa = 0; fa < featureCount; fa += 1) {
          const indexA = a * featureCount + fa;
          gradient[indexA] += (yA - pA) * features.vector[fa]!;
          for (let b = 0; b < parameterCategories.length; b += 1) {
            const bCategory = parameterCategories[b]!;
            const pB = probabilities[categories.indexOf(bCategory)]!;
            const covariance = pA * ((a === b ? 1 : 0) - pB);
            for (let fb = 0; fb < featureCount; fb += 1) {
              const indexB = b * featureCount + fb;
              information[indexA]![indexB] +=
                covariance * features.vector[fa]! * features.vector[fb]!;
            }
          }
        }
      }
    }
    for (let i = 0; i < parameterCount; i += 1) {
      gradient[i] -= RIDGE * params[i]!;
      information[i]![i] += RIDGE;
    }
    const delta = solveLinear(information, gradient);
    if (!delta) return null;
    let largest = 0;
    for (let i = 0; i < parameterCount; i += 1) {
      params[i] += delta[i]!;
      largest = Math.max(largest, Math.abs(delta[i]!));
    }
    if (!params.every(Number.isFinite)) return null;
    if (largest < 1e-9) break;
  }
  return model;
}

/**
 * Average volatility effect on expected game score via multinomial logistic
 * regression (Result ~ Volatility + RatingDifference + Color). Returns
 * `{ value: undefined, n }` when there are too few observations, fewer than
 * two distinct volatility values or fewer than two outcome classes. The value
 * is the average marginal change in expected score (win = 1, draw = 0.5,
 * loss = 0) for a +1 percentage-point increase in volatility, in percentage
 * points. Higher volatility usually gives a negative value.
 */
export function averageGameResultChangeOnVolatility(
  observations: readonly VolatilityObservation[],
): VolatilityResultEstimate {
  const valid = observations.filter(
    observation =>
      Number.isFinite(observation.volatility) &&
      (observation.outcome === 'win' ||
        observation.outcome === 'draw' ||
        observation.outcome === 'loss'),
  );
  const n = valid.length;
  if (n < 3) return { n };
  const distinctVolatility = new Set(valid.map(observation => observation.volatility));
  if (distinctVolatility.size < 2) return { n };
  const model = fitMultinomialLogistic(valid);
  if (!model) return { n };

  const expectedScore = (features: Features): number => {
    const probabilities = softmaxProbabilities(model, features);
    return model.categories.reduce(
      (sum, category, index) => sum + probabilities[index]! * OUTCOME_SCORE[category],
      0,
    );
  };

  let changeSum = 0;
  for (const observation of valid) {
    const features = featureVector(model, observation);
    const before = expectedScore(features);
    const shifted: Features = {
      ...features,
      vector: [...features.vector],
    };
    shifted.vector[features.volatilityIndex] =
      shifted.vector[features.volatilityIndex]! + EFFECT_STEP / VOLATILITY_SCALE;
    changeSum += expectedScore(shifted) - before;
  }
  return { value: (changeSum / n) * 100, n };
}
