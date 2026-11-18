import { detectGamePhases } from '../analysis/gamePhase';
import { mainlineNodeList } from './ops';
import type { TreeNode } from './types';
import {
  buildGameAnalysis,
  oppositeColor,
  type AnalysisMoveInput,
  type AnalysisStatus,
  type BuildAnalysisInput,
  type EvalPoint,
  type EvalScore,
  type GameAnalysisResult,
  type PhaseDivision,
} from '../gameAnalysis';

const EVAL_DIRECTIVE = /%eval\s+(?:#([-+]?\d+)(?![\d.])|([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)(?![\d.]))/;

export interface PgnEvaluationExtraction {
  startPly: number;
  startColor: Color;
  positions: EvalPoint[];
  moves: AnalysisMoveInput[];
}

export const parseEvalComment = (text: string): EvalScore | undefined => {
  const match = EVAL_DIRECTIVE.exec(text);
  if (!match) return undefined;
  if (match[1] !== undefined) return { mate: Number.parseInt(match[1], 10) };

  const pawns = Number.parseFloat(match[2]!);
  if (!Number.isFinite(pawns)) return undefined;
  return { cp: Math.round(pawns * 100) };
};

const nodeEval = (node: TreeNode): EvalScore | undefined => {
  for (const comment of node.comments ?? []) {
    const score = parseEvalComment(comment.text);
    if (score) return score;
  }
  return undefined;
};

export const extractPgnEvaluations = (root: TreeNode): PgnEvaluationExtraction => {
  const nodes = mainlineNodeList(root);
  const startColor = root.pos().unwrap().turn;
  const moves: AnalysisMoveInput[] = [];
  const positions: EvalPoint[] = [];

  nodes.forEach((node, index) => {
    const score = nodeEval(node);
    if (score) {
      positions.push({
        ply: node.ply,
        score,
        source: 'pgn',
      });
    }
    if (index > 0) {
      moves.push({
        ply: node.ply,
        san: node.san,
        color: index % 2 === 1 ? startColor : oppositeColor(startColor),
      });
    }
  });

  return { startPly: root.ply, startColor, positions, moves };
};

export const analyzeTree = (
  root: TreeNode,
  enginePoints: readonly EvalPoint[] = [],
  status?: AnalysisStatus,
  division?: PhaseDivision,
): GameAnalysisResult => {
  const extracted = extractPgnEvaluations(root);
  const byPly = new Map(extracted.positions.map(point => [point.ply, point]));
  for (const point of enginePoints) {
    if (!byPly.has(point.ply)) byPly.set(point.ply, point);
  }
  const input: BuildAnalysisInput = {
    ...extracted,
    positions: [...byPly.values()],
    division:
      division ??
      detectGamePhases(mainlineNodeList(root).map(node => ({ ply: node.ply, fen: node.fen }))),
    status,
  };
  return buildGameAnalysis(input);
};

export const analyzePgnTree = (root: TreeNode): GameAnalysisResult => analyzeTree(root);
