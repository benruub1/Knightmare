// Reference metadata for every metric displayed by the Statistics
// dashboard and Statistics Explorer. Formulas are LaTeX-style strings rendered to
// accessible MathML by formulaMath.ts (no external typesetting dependency).

import type { EditableStatisticsSettingKey } from './statisticsSettings';

export type MetricReferenceGroup = 'overall' | 'phase' | 'opening' | 'explore';

export interface MetricReference {
  id: string;
  label: string;
  group: MetricReferenceGroup;
  /** Plain-language definition and caveats. */
  description: string;
  /** LaTeX subset rendered as MathML. */
  formula: string;
  /** Editable metric parameters used by this calculation. */
  settings?: readonly EditableStatisticsSettingKey[];
  /** Result-only metrics need no engine analysis. */
  engineDependent: boolean;
}

export const METRIC_REFERENCE_GROUPS: readonly {
  id: MetricReferenceGroup;
  label: string;
}[] = [
  { id: 'overall', label: 'Overall metrics' },
  { id: 'phase', label: 'Phase metrics' },
  { id: 'opening', label: 'Opening metrics' },
  { id: 'explore', label: 'Explorer and diagnostic metrics' },
];

/** Every metric used by the statistics dashboard (including explore). */
export const METRIC_REFERENCES: readonly MetricReference[] = [
  {
    id: 'results',
    label: 'Games and W / D / L',
    group: 'overall',
    description:
      'All finished games for the selected player and filters. Unfinished or unknown-result games are excluded entirely. Win, draw and loss percentages use known-result games as the denominator.',
    formula:
      '\\text{Games} = W + D + L \\qquad \\text{Win\\%} = \\frac{W}{W+D+L} \\times 100',
    engineDependent: false,
  },
  {
    id: 'accuracy',
    label: 'Average accuracy',
    group: 'overall',
    description:
      'Mean per-game accuracy using the existing weighted-window accuracy algorithm (Lichess-style win-probability loss model). Only games whose qualifying evaluation coverage strictly exceeds the minimum evaluation coverage contribute; sparse evaluations are never treated as zero accuracy.',
    formula:
      '\\bar{A} = \\frac{1}{n}\\sum_{i=1}^{n} A_i',
    settings: ['minCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'relativeAccuracy',
    label: 'Average relative accuracy',
    group: 'overall',
    description:
      'Player accuracy expressed as a percentage of the opponent accuracy in the same game (100% means equal accuracy; below 100% means the player was less accurate). Requires both players to have a valid accuracy and the same evaluation coverage gate as accuracy.',
    formula:
      'R_i = \\frac{A_i^{player}}{A_i^{opponent}} \\times 100 \\qquad \\bar{R} = \\frac{1}{n}\\sum_{i=1}^{n} R_i',
    settings: ['minCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'acpl',
    label: 'Average centipawn loss (ACPL)',
    group: 'overall',
    description:
      'Mean centipawn loss over the player’s moves in games passing the evaluation coverage threshold. Lower is better.',
    formula:
      '\\bar{ACPL} = \\frac{1}{n}\\sum_{i=1}^{n} ACPL_i',
    settings: ['minCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'mistakes',
    label: 'Inaccuracies, mistakes and blunders',
    group: 'explore',
    description:
      'Counts of judged player moves per game, or normalised per 100 player moves, over games passing the evaluation coverage threshold. The Statistics Explorer exposes inaccuracies per game and blunders per 100 moves.',
    formula:
      'M_{100} = \\frac{\\text{judged moves}}{\\text{player moves}} \\times 100',
    settings: ['minCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'evaluation',
    label: 'Phase evaluation',
    group: 'phase',
    description:
      'Player-perspective evaluation in pawns at the phase boundary (opening exit for the opening, end minus start for middlegame and endgame). Endpoints must be evaluated; missing endpoints are excluded, never substituted.',
    formula:
      'E_{open} = E(\\text{middlegame start}) \\qquad \\Delta E_{phase} = E_{end} - E_{start}',
    settings: ['minCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'volatility',
    label: 'Volatility',
    group: 'overall',
    description:
      'Mean per-game mean absolute change in estimated winning probability between consecutive evaluated plies, displayed in percentage points. Missing plies break the chain and are never bridged or treated as zero. Games must strictly exceed the volatility coverage threshold.',
    formula:
      'WP(E) = \\frac{1}{1 + e^{-0.00368208 E}} \\qquad V = \\frac{1}{P}\\sum_{p=1}^{P} \\left| WP(E_p) - WP(E_{p-1}) \\right|',
    settings: ['minVolatilityCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'volatilityEffect',
    label: 'Volatility effect',
    group: 'overall',
    description:
      'Multinomial logistic regression of game result (win/draw/loss) on volatility, adjusted for rating difference when both ratings are known and player colour. The value is the average marginal effect on expected score (win = 1, draw = 0.5, loss = 0) of a +1 percentage-point increase in volatility, in percentage points. A negative value means higher volatility is associated with worse results.',
    formula:
      '\\text{Result} \\sim \\text{Volatility}_{WP} + \\text{RatingDifference} + \\text{Color}',
    settings: ['minVolatilityCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'volatilityEffectAme',
    label: 'Volatility effect (average marginal effect)',
    group: 'explore',
    description:
      'The reported average marginal effect used by the volatility effect metric: expected score S(V) is the multinomial expected result probability; adding one percentage point of volatility changes expected score by the displayed amount.',
    formula:
      'AME = 100 \\left[ S(V + 0.01) - S(V) \\right]',
    settings: ['minVolatilityCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'conversion',
    label: 'Conversion rate',
    group: 'overall',
    description:
      'Share of games reaching a winning advantage (player-perspective evaluation at or above the winning threshold for the required consecutive evaluated plies) that were won. Draws and losses fail to convert. Requires known results and evaluation coverage.',
    formula:
      'C = \\frac{\\text{wins after reaching } +T}{\\text{games reaching } +T} \\times 100',
    settings: ['minCoveragePct', 'winningThresholdCp', 'advantagePersistencePlies'],
    engineDependent: true,
  },
  {
    id: 'comeback',
    label: 'Comeback rate',
    group: 'overall',
    description:
      'Share of games falling into a significant disadvantage (player-perspective evaluation at or below the losing threshold for the required consecutive evaluated plies) that were drawn or won. Requires known results and evaluation coverage.',
    formula:
      'R = \\frac{\\text{drawn or won after reaching } -T}{\\text{games reaching } -T} \\times 100',
    settings: ['minCoveragePct', 'losingThresholdCp', 'advantagePersistencePlies'],
    engineDependent: true,
  },
  {
    id: 'phaseAccuracy',
    label: 'Phase accuracy and relative accuracy',
    group: 'phase',
    description:
      'Accuracy (and player-vs-opponent relative accuracy) restricted to moves inside each detected game phase. Games contribute when coverage passes the general threshold and the phase has moves/evaluations.',
    formula:
      '\\bar{A}_{phase} = \\frac{1}{n}\\sum_{i=1}^{n} A_{i,phase}',
    settings: ['minCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'phaseVolatility',
    label: 'Phase volatility and volatility effect',
    group: 'phase',
    description:
      'Overall volatility and the multinomial-logit volatility effect recomputed using only consecutive evaluated ply pairs inside the phase. Phase volatility uses the volatility coverage threshold; its regression uses the same model and average-marginal-effect definition as overall volatility effect.',
    formula:
      'V_{phase} = \\frac{1}{P_{phase}}\\sum_{p \\in phase} \\left| WP(E_p) - WP(E_{p-1}) \\right|',
    settings: ['minVolatilityCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'phaseConversion',
    label: 'Phase conversion and comeback rates',
    group: 'phase',
    description:
      'Conversion and comeback rates restricted to advantage/disadvantage runs detected inside the phase, then grouped by the final game result. They use the same threshold and persistence parameters as the overall rates.',
    formula:
      'C_{phase} = \\frac{\\text{wins after } +T_{phase}}{\\text{games reaching } +T_{phase}} \\times 100 \\qquad R_{phase} = \\frac{\\text{drawn or won after } -T_{phase}}{\\text{games reaching } -T_{phase}} \\times 100',
    settings: ['minCoveragePct', 'winningThresholdCp', 'losingThresholdCp', 'advantagePersistencePlies'],
    engineDependent: true,
  },
  {
    id: 'maxSwing',
    label: 'Maximum eval swing',
    group: 'explore',
    description:
      'Largest single-step absolute centipawn change between consecutive evaluated plies in scope, over games passing the volatility coverage threshold (diagnostic, not a winning-probability measure).',
    formula:
      '\\text{Swing}_{max} = \\max_{p} \\left| E_p - E_{p-1} \\right|',
    settings: ['minVolatilityCoveragePct'],
    engineDependent: true,
  },
  {
    id: 'openingPerformance',
    label: 'Opening performance',
    group: 'opening',
    description:
      'Opening results grouped by opening family (not variation). The stacked bars show win/draw/loss shares of all games in the family, and the grey bars show occurrences on the right axis. Only the top 10 families by games are charted, with no invented “Other” or unknown-result segment.',
    formula:
      '\\text{Win share} = \\frac{W_{family}}{G_{family}} \\times 100 \\qquad \\text{Occurrences} = G_{family}',
    engineDependent: false,
  },
  {
    id: 'openingWinRate',
    label: 'Opening win rate over time',
    group: 'opening',
    description:
      'Win percentage by opening family within each time bucket (family level, not variation), using known results in that bucket. Missing buckets are gaps, never zero.',
    formula:
      'WR_{family,t} = \\frac{W_{family,t}}{W_{family,t} + D_{family,t} + L_{family,t}} \\times 100',
    engineDependent: false,
  },
  {
    id: 'openingExitEval',
    label: 'Average eval after opening',
    group: 'opening',
    description:
      'Mean player-perspective evaluation at the opening-to-middlegame boundary in pawns. Evaluations are flipped when the player had Black, so positive always favours the player being analysed.',
    formula:
      'E_{player} = s \\cdot E_{white} \\qquad s = +1 \\text{ for White}, \\quad s = -1 \\text{ for Black}',
    settings: ['minCoveragePct'],
    engineDependent: true,
  },
];

export function metricReference(id: string): MetricReference | undefined {
  return METRIC_REFERENCES.find(metric => metric.id === id);
}

/** Parameter keys actually referenced by at least one metric. */
export const USED_EDITABLE_SETTINGS: readonly EditableStatisticsSettingKey[] = [
  ...new Set(METRIC_REFERENCES.flatMap(metric => metric.settings ?? [])),
];
