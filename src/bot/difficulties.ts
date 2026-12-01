import { BotConfig, BotType } from "../model/types";

export type BotDifficulty = {
  name: string;
  botType: BotType;
  // GREEDY / MCTS_V: weights file under weights/ (omit for the hand-tuned weights).
  weightsFile?: string;
  // AZ: model directory under weights/.
  modelFile?: string;
} & Pick<
  BotConfig,
  "simulations" | "determinizations" | "gumbel" | "ismcts" | "adaptiveBudget"
>;

// The bot behind each difficulty of the game builder, easiest first. Point a
// difficulty at a newly trained bot here; games already created keep theirs.
export const BOT_DIFFICULTIES: BotDifficulty[] = [
  { name: "Easy", botType: "RANDOM" },
  {
    name: "Medium",
    botType: "GREEDY",
    weightsFile: "run4/greedy-evolved.json",
  },
  {
    name: "Hard",
    botType: "GREEDY",
    weightsFile: "run6/greedy-evolved.json",
  },
  // Gumbel AlphaZero + Single-Observer IS-MCTS over a Residual LayerNorm net (~0.4 s per move).
  {
    name: "Expert",
    botType: "AZ",
    modelFile: "az/expert",
    simulations: 200,
    determinizations: 4,
    gumbel: true,
    ismcts: true,
    adaptiveBudget: true,
  },
  // Deep tournament search with adaptive simulation budget (~1.1 s on critical turns).
  {
    name: "Grandmaster",
    botType: "AZ",
    modelFile: "az/grandmaster",
    simulations: 350,
    determinizations: 5,
    gumbel: true,
    ismcts: true,
    adaptiveBudget: true,
  },
];
