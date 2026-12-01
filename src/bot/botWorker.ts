// Child process behind matches.ts / selfplayCli.ts / azLoopCli.ts: plays arena
// matches and self-play batches. Never imports model/game.ts (db.ts exits
// without a DB_PATH).
import fs from "fs";
import path from "path";
import { GameOptions } from "../model/types";
import { createSeededRng } from "../model/random";
import { serveJobs } from "./workerPool";
import { MatchJob, MatchResult, playMatch } from "./matches";
import { BotSpec, botFromSpec, loadWeights } from "./botSpecs";
import { MctsBot } from "./mctsBot";
import { GreedyBot } from "./greedyBot";
import { handTunedWeights } from "./evaluations";
import { EncodingProfile } from "./encodeState";
import {
  GameRecord,
  GreedySelfPlayer,
  MctsSelfPlayOptions,
  MctsSelfPlayer,
  SelfPlayer,
  encodeSelfPlayFile,
  playSelfPlayGame,
} from "./selfplay";

export type SelfPlayJob = {
  type: "selfplay";
  // AZ or MCTS_V (searched moves and visit targets), or GREEDY (warm start).
  spec: BotSpec;
  // Optional league opponents for Prioritized Fictitious Self-Play (PFSP).
  opponentSpecs?: BotSpec[];
  leagueProb?: number;
  encodingProfile?: EncodingProfile;
  // One game per seed.
  seeds: number[];
  botSeed: number;
  outFile: string;
  search: MctsSelfPlayOptions;
  // GREEDY: softmax temperature over the moves' scores (0: one-hot target).
  greedyTemperature?: number;
  gameOptions?: Partial<GameOptions>;
  // Provenance, stored in the file header.
  info?: Record<string, unknown>;
};

export type SelfPlayResult = {
  file: string | null;
  games: number;
  failedGames: number;
  positions: number;
  policyPositions: number;
  points: number[][];
  numMoves: number[];
  durationMs: number;
};

export type WorkerJob = MatchJob | SelfPlayJob;
export type WorkerResult = MatchResult | SelfPlayResult;

function buildSelfPlayer(
  spec: BotSpec,
  rng: () => number,
  search: MctsSelfPlayOptions,
  greedyTemperature = 0
): SelfPlayer {
  if (spec.botType === "GREEDY") {
    const weights = spec.weightsFile
      ? loadWeights(spec.weightsFile)
      : handTunedWeights();
    return new GreedySelfPlayer(
      new GreedyBot({ rng, weights, numDeterminizations: 1 }),
      greedyTemperature
    );
  }
  const bot = botFromSpec(spec, rng);
  if (!(bot instanceof MctsBot)) {
    throw new Error(`Self-play needs an AZ, MCTS_V or GREEDY bot`);
  }
  return new MctsSelfPlayer(bot, rng, search);
}

export function playSelfPlayBatch(job: SelfPlayJob): SelfPlayResult {
  const start = Date.now();
  const rng = createSeededRng(job.botSeed);
  const player = buildSelfPlayer(
    job.spec,
    rng,
    job.search,
    job.greedyTemperature ?? 0
  );
  const oppPlayers =
    job.opponentSpecs &&
    job.opponentSpecs.length > 0 &&
    (job.leagueProb || 0) > 0
      ? job.opponentSpecs.map((os) =>
          buildSelfPlayer(
            os,
            rng,
            {
              ...job.search,
              simulations: job.search.fastSimulations ?? 48,
              fullSearchProb: 0,
            },
            0.5
          )
        )
      : [];
  const profile = job.encodingProfile ?? "full";
  const games: GameRecord[] = [];
  let failedGames = 0;
  job.seeds.forEach((seed) => {
    try {
      const useOpp =
        oppPlayers.length > 0 && rng() < (job.leagueProb ?? 0)
          ? oppPlayers[Math.floor(rng() * oppPlayers.length)]
          : undefined;
      games.push(
        playSelfPlayGame({
          player,
          opponent: useOpp,
          recordOpponent: false,
          encodingProfile: profile,
          seed,
          gameOptions: job.gameOptions,
        })
      );
    } catch (err) {
      failedGames++;
      console.warn(
        `Self-play game ${seed} failed: ` +
          String((err as Error).message).split("\n")[0]
      );
    }
  });
  let file: string | null = null;
  if (games.length > 0) {
    const bytes = encodeSelfPlayFile(
      games,
      {
        ...job.info,
        spec: job.spec,
        search: job.search,
      },
      profile
    );
    fs.mkdirSync(path.dirname(job.outFile), { recursive: true });
    fs.writeFileSync(job.outFile + ".tmp", bytes);
    fs.renameSync(job.outFile + ".tmp", job.outFile);
    file = job.outFile;
  }
  return {
    file,
    games: games.length,
    failedGames,
    positions: games.reduce((n, g) => n + g.positions.length, 0),
    policyPositions: games.reduce(
      (n, g) =>
        n + g.positions.filter((p) => p.policy || p.marginalPolicy).length,
      0
    ),
    points: games.map((g) => g.points),
    numMoves: games.map((g) => g.numMoves),
    durationMs: Date.now() - start,
  };
}

if (require.main === module) {
  serveJobs<WorkerJob, WorkerResult>((job) =>
    job.type === "match" ? playMatch(job) : playSelfPlayBatch(job)
  );
}
