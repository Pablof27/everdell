import expect from "expect.js";
import cloneDeep from "lodash/cloneDeep";
import { GameState, gameTextToDebugStr } from "../model/gameState";
import { Game, createGame } from "../model/game";
import { Card } from "../model/card";
import { createPlayer } from "../model/player";
import { testInitialGameState } from "../model/testHelpers";
import {
  CardName,
  GameInput,
  GameInputPlayCard,
  GameInputType,
  GameOptions,
  LocationName,
  ResourceType,
  Season,
} from "../model/types";
import {
  createSeededRng,
  random,
  sample,
  seedRng,
  setRng,
  shuffle,
  withRng,
} from "../model/random";
import { RandomBot, createBot } from "./bot";
import { getLegalMoves, legalMovesInternals } from "./legalMoves";
import { playGame, runArena } from "./arena";
import { determinize, inferKnownOpponentCards } from "./determinize";
import { playBotTurns } from "./botRunner";
import { clampWeights, evaluate, handTunedWeights } from "./evaluations";
import { BOT_DIFFICULTIES } from "./difficulties";
import {
  listModelFiles,
  listWeightsFiles,
  resolveBotChoice,
} from "./botCatalog";
import { formatBotSpec, parseBotSpec } from "./botSpecs";

const NEWLEAF_OPTIONS: Partial<GameOptions> = {
  newleaf: {
    cards: true,
    forestLocations: true,
    basicEvents: true,
    specialEvents: true,
    station: true,
    ticket: true,
    knoll: true,
    reserving: true,
    visitors: true,
  },
};

function playCardMovesFor(
  gameState: GameState,
  cardName: CardName
): GameInputPlayCard[] {
  return getLegalMoves(gameState).filter(
    (move): move is GameInputPlayCard =>
      move.inputType === GameInputType.PLAY_CARD &&
      move.clientOptions.card === cardName
  );
}

function paymentsFor(gameState: GameState, cardName: CardName) {
  return playCardMovesFor(gameState, cardName).map(
    (move) => move.clientOptions.paymentOptions
  );
}

function runRandomGames(
  numGames: number,
  gameOptions: Partial<GameOptions>,
  numPlayers = 2
) {
  const bots = [];
  for (let i = 0; i < numPlayers; i++) {
    bots.push(new RandomBot({ name: `R${i}`, rng: createSeededRng(100 + i) }));
  }
  return runArena({ bots, numGames, seed: 42, gameOptions });
}

describe("random", () => {
  afterEach(() => setRng(null));

  it("seeded rng is reproducible and in [0, 1)", () => {
    const a = createSeededRng(123);
    const b = createSeededRng(123);
    for (let i = 0; i < 100; i++) {
      const x = a();
      expect(x).to.be(b());
      expect(x >= 0 && x < 1).to.be(true);
    }
    expect(createSeededRng(1)()).to.not.be(createSeededRng(2)());
  });

  it("shuffle returns a permutation of a copy", () => {
    const items = [1, 2, 3, 4, 5, 6, 7, 8];
    const shuffled = shuffle(items, createSeededRng(5));
    expect(shuffled).to.not.be(items);
    expect(items).to.eql([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([...shuffled].sort((a, b) => a - b)).to.eql(items);
    expect(shuffle(items, createSeededRng(5))).to.eql(shuffled);
  });

  it("seedRng drives the engine's shuffles", () => {
    seedRng(99);
    const deckA = testInitialGameState({ shuffleDeck: true }).deck.toJSON(true);
    seedRng(99);
    const deckB = testInitialGameState({ shuffleDeck: true }).deck.toJSON(true);
    expect(deckA.cards).to.eql(deckB.cards);
  });

  it("withRng restores the previous rng", () => {
    seedRng(1);
    const expected = createSeededRng(1)();
    withRng(createSeededRng(2), () => random());
    expect(random()).to.be(expected);
  });

  it("sample picks an element", () => {
    expect([1, 2, 3].indexOf(sample([1, 2, 3], createSeededRng(3)))).to.not.be(
      -1
    );
    expect(() => sample([])).to.throwException();
  });
});

describe("legalMoves", () => {
  describe("payment helpers", () => {
    const {
      getWildDiscountPayments,
      getJudgePayments,
      getResourceSplits,
      pickSubsets,
    } = legalMovesInternals;

    it("wild discount drops exactly k resources", () => {
      // TWIG, RESIN, PEBBLE, BERRY
      expect(getWildDiscountPayments([2, 1, 0, 0], 3)).to.eql([[0, 0, 0, 0]]);
      expect(getWildDiscountPayments([2, 1, 0, 0], 1)).to.eql([
        [2, 0, 0, 0],
        [1, 1, 0, 0],
      ]);
      const payments = getWildDiscountPayments([3, 2, 1, 0], 3);
      payments.forEach((p) => {
        expect(p.reduce((a, b) => a + b, 0)).to.be(3);
        p.forEach((n, i) => expect(n <= [3, 2, 1, 0][i]).to.be(true));
      });
      expect(payments.length).to.be(6);
    });

    it("judge swaps exactly one resource", () => {
      expect(getJudgePayments([1, 0, 0, 0])).to.eql([
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ]);
      expect(getJudgePayments([0, 0, 0, 0])).to.eql([]);
    });

    it("resource splits respect limits and totals", () => {
      expect(getResourceSplits([1, 1], 2, 2)).to.eql([[1, 1]]);
      expect(getResourceSplits([5, 5, 5, 5], 1, 1).length).to.be(4);
      expect(getResourceSplits([5, 5, 5, 5], 0, 2).length).to.be(1 + 4 + 10);
      expect(getResourceSplits([0, 0], 1, 1)).to.eql([]);
    });

    it("pickSubsets enumerates when small and samples when large", () => {
      const rng = createSeededRng(1);
      expect(pickSubsets(["a", "b", "c"], 0, 1, 64, rng)).to.eql([
        [],
        ["a"],
        ["b"],
        ["c"],
      ]);
      expect(pickSubsets(["a", "b", "c"], 2, 2, 64, rng)).to.eql([
        ["a", "b"],
        ["a", "c"],
        ["b", "c"],
      ]);
      const many = pickSubsets("abcdefghij".split(""), 0, 10, 20, rng);
      expect(many.length).to.be(20);
      const keys = many.map((s) => s.join(","));
      expect(new Set(keys).size).to.be(20);
      expect(pickSubsets(["a"], 2, 3, 64, rng)).to.eql([]);
    });
  });

  describe("PLAY_CARD payments", () => {
    let gameState: GameState;

    beforeEach(() => {
      gameState = testInitialGameState({
        meadowCards: [],
        cardsInHand: [CardName.FARM, CardName.HUSBAND],
      });
    });

    it("offers the exact cost when affordable", () => {
      const player = gameState.getActivePlayer();
      const farm = Card.fromName(CardName.FARM);
      expect(paymentsFor(gameState, CardName.FARM)).to.eql([]);
      player.gainResources(gameState, farm.baseCost);
      expect(paymentsFor(gameState, CardName.FARM)).to.eql([
        { resources: farm.baseCost },
      ]);
    });

    it("offers Judge substitutions", () => {
      const player = gameState.getActivePlayer();
      player.addToCity(gameState, CardName.JUDGE);
      // Husband costs 3 BERRY.
      player.gainResources(gameState, {
        [ResourceType.BERRY]: 2,
        [ResourceType.TWIG]: 1,
      });
      expect(paymentsFor(gameState, CardName.HUSBAND)).to.eql([
        { resources: { [ResourceType.TWIG]: 1, [ResourceType.BERRY]: 2 } },
      ]);
      player.gainResources(gameState, { [ResourceType.BERRY]: 1 });
      expect(paymentsFor(gameState, CardName.HUSBAND)).to.eql([
        { resources: { [ResourceType.BERRY]: 3 } },
        { resources: { [ResourceType.TWIG]: 1, [ResourceType.BERRY]: 2 } },
      ]);
    });

    it("offers the associated construction and Innkeeper for critters", () => {
      const player = gameState.getActivePlayer();
      player.addToCity(gameState, CardName.FARM);
      player.addToCity(gameState, CardName.INNKEEPER);
      const payments = paymentsFor(gameState, CardName.HUSBAND);
      expect(payments).to.eql([
        { useAssociatedCard: true, resources: {} },
        { cardToUse: CardName.INNKEEPER, resources: {} },
      ]);
    });

    it("offers Crane / Inventor wild discounts and Dungeon", () => {
      const player = gameState.getActivePlayer();
      player.addToCity(gameState, CardName.CRANE);
      player.addToCity(gameState, CardName.INVENTOR);
      player.addToCity(gameState, CardName.DUNGEON);
      player.addToCity(gameState, CardName.WIFE);
      // Farm costs 2 TWIG 1 RESIN, so 3 fewer ANY is free.
      const payments = paymentsFor(gameState, CardName.FARM);
      expect(payments).to.eql([
        { cardToUse: CardName.CRANE, resources: {} },
        { cardToUse: CardName.INVENTOR, resources: {} },
        { cardToDungeon: CardName.INVENTOR, resources: {} },
        { cardToDungeon: CardName.WIFE, resources: {} },
      ]);
    });

    it("offers the Queen for cheap cards only", () => {
      const player = gameState.getActivePlayer();
      player.addToCity(gameState, CardName.QUEEN);
      player.addCardToHand(gameState, CardName.KING);
      expect(paymentsFor(gameState, CardName.HUSBAND)).to.eql([
        { cardToUse: CardName.QUEEN, resources: {} },
      ]);
      expect(paymentsFor(gameState, CardName.KING)).to.eql([]);
    });

    it("only offers space-freeing payments when the city is full", () => {
      const player = gameState.getActivePlayer();
      player.addToCity(gameState, CardName.INNKEEPER);
      while (player.getNumOccupiedSpacesInCity() < player.maxCitySize) {
        player.addToCity(gameState, CardName.FARM);
      }
      player.gainResources(gameState, { [ResourceType.BERRY]: 5 });
      expect(paymentsFor(gameState, CardName.HUSBAND)).to.eql([
        { cardToUse: CardName.INNKEEPER, resources: {} },
      ]);
    });
  });

  describe("templates", () => {
    it("expands worker placements, events and season actions", () => {
      const gameState = testInitialGameState({ meadowCards: [] });
      const moves = getLegalMoves(gameState);
      const locations = moves
        .filter((m) => m.inputType === GameInputType.PLACE_WORKER)
        .map((m: any) => m.clientOptions.location);
      expect(locations).to.eql(
        gameState.getPlayableLocations().filter((l) => l !== LocationName.HAVEN)
      );
      expect(
        moves.some((m) => m.inputType === GameInputType.PREPARE_FOR_SEASON)
      ).to.be(false);
      expect(moves.some((m) => m.inputType === GameInputType.UNDO)).to.be(
        false
      );
    });

    it("returns nothing once the game is over", () => {
      const result = playGame({
        bots: [new RandomBot(), new RandomBot()],
        seed: 1,
      });
      expect(getLegalMoves(result.finalState)).to.eql([]);
    });
  });

  describe("pending inputs", () => {
    it("expands a pending SELECT_RESOURCES into every valid split", () => {
      const gameState = testInitialGameState({
        meadowCards: [],
        forestLocations: [LocationName.FOREST_TWO_WILD],
      });
      const next = gameState.next({
        inputType: GameInputType.PLACE_WORKER,
        clientOptions: { location: LocationName.FOREST_TWO_WILD },
      });
      expect(next.pendingGameInputs.length).to.be(1);
      const moves = getLegalMoves(next);
      // 2 resources over 4 types: 4 doubles + 6 pairs.
      expect(moves.length).to.be(10);
      moves.forEach((move) => {
        expect(() => next.next(move)).to.not.throwException();
      });
    });

    it("prunes dominated discards at Haven and forest discard locations", () => {
      const oneCardState = testInitialGameState({
        meadowCards: [],
        cardsInHand: [CardName.FARM],
      });
      const locsWithOne = getLegalMoves(oneCardState)
        .filter((m) => m.inputType === GameInputType.PLACE_WORKER)
        .map((m: any) => m.clientOptions.location);
      expect(locsWithOne.indexOf(LocationName.HAVEN)).to.be(-1);

      const fiveCardsState = testInitialGameState({
        meadowCards: [],
        cardsInHand: [
          CardName.KING,
          CardName.FARM,
          CardName.PALACE,
          CardName.CASTLE,
          CardName.MINE,
        ],
        forestLocations: [
          LocationName.FOREST_DISCARD_UP_TO_THREE_CARDS_TO_GAIN_WILD_PER_CARD,
        ],
      });
      // King is already in our city -> dead duplicate in hand should be ranked first to discard.
      fiveCardsState.getActivePlayer().addToCity(fiveCardsState, CardName.KING);

      const atHaven = fiveCardsState.next({
        inputType: GameInputType.PLACE_WORKER,
        clientOptions: { location: LocationName.HAVEN },
      });
      const havenMoves = getLegalMoves(atHaven, { maxPerInput: 4 });
      expect(havenMoves.length > 0).to.be(true);
      havenMoves.forEach((m: any) => {
        const len = m.clientOptions.cardsToDiscard.length;
        expect(len >= 2 && len % 2 === 0).to.be(true);
      });
      // First guided discard pair includes the dead duplicate King.
      expect(
        (havenMoves[0] as any).clientOptions.cardsToDiscard.indexOf(
          CardName.KING
        ) !== -1
      ).to.be(true);

      const atForest = fiveCardsState.next({
        inputType: GameInputType.PLACE_WORKER,
        clientOptions: {
          location:
            LocationName.FOREST_DISCARD_UP_TO_THREE_CARDS_TO_GAIN_WILD_PER_CARD,
        },
      });
      const forestMoves = getLegalMoves(atForest);
      expect(forestMoves.length > 0).to.be(true);
      forestMoves.forEach((m: any) => {
        expect(m.clientOptions.cardsToDiscard.length >= 1).to.be(true);
      });
    });
  });
});

describe("arena", () => {
  it("plays deterministic games for a given seed", () => {
    const play = () =>
      playGame({
        bots: [
          new RandomBot({ rng: createSeededRng(1) }),
          new RandomBot({ rng: createSeededRng(2) }),
        ],
        seed: 7,
      });
    const a = play();
    const b = play();
    expect(a.finalState.isGameOver()).to.be(true);
    expect(a.points).to.eql(b.points);
    expect(a.numMoves).to.be(b.numMoves);
    expect(a.winnerSeats.length >= 1).to.be(true);
  });

  it("records the whole game log on request", () => {
    const play = (recordLog: boolean) =>
      playGame({
        bots: [1, 2, 3].map((i) => new RandomBot({ rng: createSeededRng(i) })),
        seed: 7,
        recordLog,
      });
    const { log = [], finalState } = play(true);
    // The game state only keeps the latest entries.
    const latest = finalState.getGameLog();
    expect(log.length > latest.length).to.be(true);
    expect(log.slice(-latest.length)).to.eql(latest);
    expect(gameTextToDebugStr(log[0].entry)).to.be(
      "Game created with 3 players."
    );
    expect(play(false).log).to.be(undefined);
  });

  it("reports which bot played each seat", () => {
    const bots = [0, 1, 2].map(
      (i) => new RandomBot({ name: `R${i}`, rng: createSeededRng(i) })
    );
    const seatings: number[][] = [];
    runArena({
      bots,
      numGames: 3,
      onGameEnd: ({ finalState }, gameIdx, botBySeat) => {
        seatings.push(botBySeat);
        expect(finalState.players.map((p) => p.name)).to.eql(
          botBySeat.map((botIdx, seat) => `R${botIdx} (${seat + 1})`)
        );
      },
    });
    expect(seatings).to.eql([
      [0, 1, 2],
      [1, 2, 0],
      [2, 0, 1],
    ]);
  });

  it("random bots only generate moves the engine accepts (base game)", () => {
    const summary = runRandomGames(25, {});
    expect(summary.numRejectedMoves).to.be(0);
    expect(summary.wins.reduce((a, b) => a + b, 0)).to.be(25);
  });

  it("random bots only generate moves the engine accepts (Pearlbrook)", () => {
    const summary = runRandomGames(15, { pearlbrook: true });
    expect(summary.numRejectedMoves).to.be(0);
  });

  it("random bots only generate moves the engine accepts (Bellfaire)", () => {
    const summary = runRandomGames(15, {
      bellfaire: {
        forestLocations: true,
        specialEvents: true,
        basicEvents: true,
      },
    });
    expect(summary.numRejectedMoves).to.be(0);
  });

  it("random bots finish Newleaf games (stale card options may be retried)", () => {
    const summary = runRandomGames(10, NEWLEAF_OPTIONS);
    expect(summary.numGames).to.be(10);
    expect(summary.numRejectedMoves <= 3).to.be(true);
  });

  it("supports 3 and 4 players", () => {
    expect(runRandomGames(4, {}, 3).numRejectedMoves).to.be(0);
    expect(runRandomGames(3, {}, 4).numRejectedMoves).to.be(0);
  });
});

describe("determinize", () => {
  it("re-deals hidden information only", () => {
    const gameState = testInitialGameState({ shuffleDeck: true });
    gameState.players.forEach((p) => p.drawCards(gameState, 5));
    const viewer = gameState.players[0];
    const opponent = gameState.players[1];

    const det = determinize(gameState, viewer.playerId, createSeededRng(3));
    expect(det).to.not.be(gameState);

    const detViewer = det.getPlayer(viewer.playerId);
    const detOpponent = det.getPlayer(opponent.playerId);
    expect(detViewer.getCardsInHand()).to.eql(viewer.getCardsInHand());
    expect(detOpponent.numCardsInHand).to.be(opponent.numCardsInHand);
    expect(det.meadowCards).to.eql(gameState.meadowCards);
    expect(det.deck.length).to.be(gameState.deck.length);

    const hidden = (gs: GameState) =>
      [...gs.deck.toJSON(true).cards, ...gs.players[1].getCardsInHand()].sort();
    expect(hidden(det)).to.eql(hidden(gameState));

    const unchanged: GameInput[] = getLegalMoves(gameState);
    expect(getLegalMoves(det)).to.eql(unchanged);
  });

  it("changes the deck order", () => {
    const gameState = testInitialGameState({ shuffleDeck: true });
    const before = gameState.deck.toJSON(true).cards;
    const after = determinize(
      gameState,
      gameState.players[0].playerId,
      createSeededRng(11)
    ).deck.toJSON(true).cards;
    expect(after).to.not.eql(before);
  });
});

describe("botRunner", () => {
  it("plays bot turns until a human is active", async () => {
    const gameState = GameState.initialGameState({
      players: [
        createPlayer("Bot", { botType: "RANDOM" }),
        createPlayer("Human"),
      ],
      gameOptions: {},
    });
    const game = new Game({ gameId: "test-bot", gameSecret: "s", gameState });

    const numMoves = await playBotTurns(game);
    expect(numMoves > 0).to.be(true);
    expect(game.getActivePlayer().name).to.be("Human");
    expect(game.getActivePlayer().isBot).to.be(false);
    expect(
      game.getGameState().getPlayer(gameState.players[0].playerId).isBot
    ).to.be(true);
  });

  it("createBot rejects unknown bot types", () => {
    expect(() => createBot("NOPE" as any)).to.throwException();
  });

  it("createBot needs a model for AZ bots", () => {
    expect(() => createBot("AZ")).to.throwException(/model/);
  });

  it("plays MCTS_V turns with the game's stored search settings", async function () {
    this.timeout(30000);
    const game = await createGame(
      [
        {
          name: "Search",
          botType: "MCTS_V",
          botWeights: handTunedWeights(),
          botConfig: { simulations: 4, determinizations: 2 },
        },
        { name: "Human" },
      ],
      {},
      { seed: 7 }
    );
    const numMoves = await playBotTurns(game);
    expect(numMoves > 0).to.be(true);
    expect(game.getActivePlayer().name).to.be("Human");
    const bot = game.getGameState().players.find((p) => p.name === "Search")!;
    expect(Game.fromJSON(game.toJSON(true)).getBotConfig(bot.playerId)).to.eql({
      simulations: 4,
      determinizations: 2,
    });
    expect(game.toJSON(false).botConfigs).to.be(undefined);
  });
});

describe("botSpecs", () => {
  it("parses and formats command line bot specs", () => {
    const spec = parseBotSpec(
      "MCTS_V:weights/run4/greedy-evolved.json:sims=50:k=2:vmode=root:name=X"
    );
    expect(spec).to.eql({
      botType: "MCTS_V",
      weightsFile: "weights/run4/greedy-evolved.json",
      simulations: 50,
      determinizations: 2,
      valueMode: "rootPlayer",
      name: "X",
    });
    expect(formatBotSpec(spec)).to.be(
      "MCTS_V:weights/run4/greedy-evolved.json:sims=50:k=2:vmode=root"
    );
    expect(parseBotSpec("AZ:weights/az/x/best").modelFile).to.be(
      "weights/az/x/best"
    );
    expect(
      formatBotSpec(
        parseBotSpec("AZ:weights/az/x/best:sims=120:k=4:gumbel=1:ismcts=1")
      )
    ).to.be("AZ:weights/az/x/best:sims=120:k=4:gumbel=1:ismcts=1");
    expect(() => parseBotSpec("AZ")).to.throwException(/model/);
    expect(() => parseBotSpec("GREEDY:sims=abc")).to.throwException();
    expect(() => parseBotSpec("NOPE")).to.throwException();
    expect(() => parseBotSpec("MCTS_V:foo=1")).to.throwException();
  });
});

describe("seeded games", () => {
  // Player ids and secrets stay random in seeded games.
  const normalize = (gameState: GameState) => {
    let json = JSON.stringify(
      gameState.toJSON({ includePrivate: true, isRoot: true })
    );
    gameState.players.forEach((p, idx) => {
      json = json
        .split(p.playerId)
        .join(`player${idx}`)
        .split(p.playerSecretUNSAFE)
        .join(`secret${idx}`);
    });
    return json;
  };

  it("deals the same setup as the arena for the same seed", async () => {
    const gameOptions = { pearlbrook: true };
    const players = [{ name: "A" }, { name: "B" }];
    const game = await createGame(players, gameOptions, { seed: 123 });
    const arenaSetup = withRng(createSeededRng(123), () =>
      GameState.initialGameState({
        players: players.map(({ name }) => createPlayer(name)),
        gameOptions,
      })
    );
    expect(normalize(game.getGameState())).to.be(normalize(arenaSetup));

    const other = await createGame(players, gameOptions, { seed: 124 });
    expect(normalize(other.getGameState())).to.not.be(normalize(arenaSetup));

    expect(game.toJSON(true).seed).to.be(123);
    expect(game.toJSON(false).seed).to.be(undefined);
  });

  it("replays the player order and every bot move", async function () {
    this.timeout(30000);
    const weights = handTunedWeights();
    const play = async () => {
      const game = await createGame(
        [
          { name: "Random", botType: "RANDOM" },
          { name: "Greedy", botType: "GREEDY", botWeights: weights },
        ],
        {},
        { seed: 2024, randomizePlayerOrder: true }
      );
      await playBotTurns(game);
      return game;
    };
    const a = await play();
    const b = await play();
    expect(a.isGameOver()).to.be(true);
    expect(normalize(a.getGameState())).to.be(normalize(b.getGameState()));

    const greedy = a.getGameState().players.find((p) => p.name === "Greedy")!;
    expect(Game.fromJSON(a.toJSON(true)).getBotWeights(greedy.playerId)).to.eql(
      weights
    );
  });
});

describe("botCatalog", () => {
  it("lists weights files, skipping evolve checkpoints", () => {
    const files = listWeightsFiles();
    expect(files.length > 0).to.be(true);
    expect(files.some((file) => file.includes("checkpoints"))).to.be(false);
  });

  it("resolves every configured difficulty", () => {
    BOT_DIFFICULTIES.forEach(
      ({ name, botType, weightsFile, modelFile, simulations }) => {
        const bot = resolveBotChoice({ difficulty: name });
        expect(bot.botType).to.be(botType);
        expect(!!bot.botWeights).to.be(!!weightsFile);
        expect(bot.botConfig?.modelFile).to.be(modelFile);
        expect(bot.botConfig?.simulations).to.be(simulations);
      }
    );
  });

  it("lists AZ models and resolves AZ / MCTS_V choices", () => {
    listModelFiles().forEach((modelFile) => {
      expect(resolveBotChoice({ botType: "AZ", modelFile })).to.eql({
        botType: "AZ",
        botWeights: null,
        botConfig: { modelFile },
      });
    });
    const weightsFile = listWeightsFiles()[0];
    const mctsV = resolveBotChoice({ botType: "MCTS_V", weightsFile });
    expect(!!mctsV.botWeights).to.be(true);
  });

  it("rejects unknown difficulties, strategies, weights files and models", () => {
    expect(() =>
      resolveBotChoice({ difficulty: "Impossible" })
    ).to.throwException();
    expect(() =>
      resolveBotChoice({ botType: "NOPE" as any })
    ).to.throwException();
    expect(() =>
      resolveBotChoice({ botType: "GREEDY", weightsFile: "../package.json" })
    ).to.throwException();
    expect(() =>
      resolveBotChoice({
        botType: "GREEDY",
        weightsFile: "run1/checkpoints/gen-001.json",
      })
    ).to.throwException();
    expect(() => resolveBotChoice({ botType: "AZ" })).to.throwException();
    expect(() =>
      resolveBotChoice({
        botType: "AZ",
        modelFile: "../src/bot/testdata/tiny-model",
      })
    ).to.throwException();
  });
});

describe("Phase 1 engine & evaluation improvements", () => {
  it("nextForSearch matches next bit-for-bit without mutating the parent state", () => {
    const rng = createSeededRng(17);
    let normal = withRng(createSeededRng(99), () =>
      GameState.initialGameState({
        players: [createPlayer("A"), createPlayer("B")],
        gameOptions: { pearlbrook: true, chooseStartingResources: true },
      })
    );
    let fast = normal.cloneForSearch();
    for (let step = 0; step < 40 && !normal.isGameOver(); step++) {
      const snapshotBefore = JSON.stringify(
        fast.toJSON({ includePrivate: true, isRoot: false })
      );
      const moves = getLegalMoves(normal, {
        rng: createSeededRng(1000 + step),
      });
      const chosen = moves[Math.floor(rng() * moves.length)];
      const mNorm = cloneDeep(chosen);
      const mFast = cloneDeep(chosen);
      normal = withRng(createSeededRng(2000 + step), () =>
        normal.next(mNorm, true, true)
      );
      const child = withRng(createSeededRng(2000 + step), () =>
        fast.nextForSearch(mFast as any)
      );
      // Parent must remain untouched.
      expect(
        JSON.stringify(fast.toJSON({ includePrivate: true, isRoot: false }))
      ).to.be(snapshotBefore);
      fast = child;
      expect(
        JSON.stringify(fast.toJSON({ includePrivate: true, isRoot: false }))
      ).to.be(
        JSON.stringify(normal.toJSON({ includePrivate: true, isRoot: false }))
      );
    }
  });

  it("only queues one relocation per unpaired Messenger when multiple constructions enter", () => {
    const gs = testInitialGameState({ gameOptions: { pearlbrook: true } });
    const player = gs.getActivePlayer();
    player.addToCity(gs, CardName.FARM);
    const messenger = player.addToCity(gs, CardName.MESSENGER);
    player.updatePlayedCard(gs, player.getFirstPlayedCard(CardName.FARM), {
      shareSpaceWith: CardName.MESSENGER,
    });
    player.updatePlayedCard(gs, messenger, { shareSpaceWith: CardName.FARM });
    // Destroy Farm so Messenger becomes unpaired with no constructions left.
    player.removeCardFromCity(gs, player.getFirstPlayedCard(CardName.FARM));
    expect(player.getUnpairedMessengers().length).to.be(1);
    // Adding two constructions before resolving pending inputs queues only 1 relocation.
    player.addToCity(gs, CardName.MINE, true);
    player.addToCity(gs, CardName.RESIN_REFINERY, true);
    const relocations = gs.pendingGameInputs.filter(
      (inp) => inp.cardContext === CardName.MESSENGER
    );
    expect(relocations.length).to.be(1);
  });

  it("evaluate avoids terminal -10x opponent cliff and clampWeights enforces sign bounds", () => {
    const gs = testInitialGameState();
    const [me, opp] = gs.players;
    me.gainResources(gs, { [ResourceType.VP]: 40 });
    opp.gainResources(gs, { [ResourceType.VP]: 45 });
    const w = handTunedWeights();
    // End both players so isGameOver() becomes true.
    const json = gs.toJSON({ includePrivate: true, isRoot: false });
    json.players[0].playerStatus = "GAME_ENDED" as any;
    json.players[1].playerStatus = "GAME_ENDED" as any;
    const ended = GameState.fromJSON(json);
    const vLoseBy5 = evaluate(ended, me.playerId, w);

    // Gifting +1 VP to opponent must strictly worsen evaluation (no -10x cliff).
    const jsonWorse = ended.toJSON({ includePrivate: true, isRoot: false });
    jsonWorse.players[1].resources[ResourceType.VP] = 46;
    const endedWorse = GameState.fromJSON(jsonWorse);
    expect(vLoseBy5 > evaluate(endedWorse, me.playerId, w)).to.be(true);

    const bad = w.map((row) =>
      row.map((_, idx) => (idx === row.length - 1 ? 0.9 : -5))
    );
    const clamped = clampWeights(bad);
    clamped.forEach((row) => {
      expect(row[0]).to.be(1);
      expect(row[5] >= 0).to.be(true); // handCards >= 0
      expect(row[row.length - 1] < 0).to.be(true); // bestOponentsPoints < 0
    });
  });
});

describe("Phase 3 belief tracking in determinize", () => {
  it("pins opponent Meadow draws in determinizations and clears them on blind discards", () => {
    let gs = testInitialGameState({
      cardsInHand: [CardName.MINE],
      meadowCards: [
        CardName.FARM,
        CardName.POST_OFFICE,
        CardName.KING,
        CardName.QUEEN,
        CardName.INN,
        CardName.CRANE,
        CardName.CHAPEL,
        CardName.STOREHOUSE,
      ],
    });
    const initJson = gs.toJSON({ includePrivate: true, isRoot: false });
    initJson.players[0].currentSeason = Season.SPRING;
    initJson.players[0].numWorkers = 0;
    initJson.players[0].cardsInHand = [CardName.BARD, CardName.TWIG_BARGE];
    initJson.players[0].numCardsInHand = 2;
    initJson.players[0].resources[ResourceType.TWIG] = 3;
    initJson.players[0].resources[ResourceType.RESIN] = 2;
    gs = GameState.fromJSON(initJson);
    const [opp, viewer] = gs.players;

    // Opponent prepares for Summer and publicly selects FARM + POST_OFFICE from Meadow.
    gs = gs.next({ inputType: GameInputType.PREPARE_FOR_SEASON });
    const pickMeadow = getLegalMoves(gs, { maxPerInput: 64 }).find(
      (m) =>
        m.inputType === GameInputType.SELECT_CARDS &&
        m.clientOptions.selectedCards.includes(CardName.FARM) &&
        m.clientOptions.selectedCards.includes(CardName.POST_OFFICE)
    )!;
    expect(pickMeadow).to.not.be(undefined);
    gs = gs.next(pickMeadow);
    // Viewer passes turn by placing worker on Basic 1 Berry.
    gs = gs.next({
      inputType: GameInputType.PLACE_WORKER,
      clientOptions: { location: LocationName.BASIC_ONE_BERRY },
    });
    // Opponent plays FARM from hand; POST_OFFICE remains publicly known in opp's hand!
    const playFarm = playCardMovesFor(gs, CardName.FARM).find(
      (m) => m.clientOptions.source !== "MEADOW" && !m.clientOptions.fromMeadow
    )!;
    gs = gs.next(playFarm);

    const beliefs = inferKnownOpponentCards(gs, viewer.playerId);
    expect(beliefs.get(opp.playerId)).to.eql([CardName.POST_OFFICE]);

    const rng = createSeededRng(31);
    for (let k = 0; k < 12; k++) {
      const world = determinize(gs, viewer.playerId, rng, beliefs);
      const worldOpp = world.getPlayer(opp.playerId);
      expect(worldOpp.getCardsInHand().length).to.be(
        gs.getPlayer(opp.playerId).getCardsInHand().length
      );
      expect(worldOpp.getCardsInHand().includes(CardName.POST_OFFICE)).to.be(
        true
      );
    }

    // Viewer moves so opponent acts again and discards 2 secret cards at Haven:
    // since viewer cannot know whether POST_OFFICE was discarded, pin clears safely.
    gs = gs.next({
      inputType: GameInputType.PLACE_WORKER,
      clientOptions: { location: LocationName.BASIC_ONE_STONE },
    });
    gs = gs.next({
      inputType: GameInputType.PLACE_WORKER,
      clientOptions: { location: LocationName.HAVEN },
    });
    const havenDiscard = getLegalMoves(gs).find(
      (m) =>
        m.inputType === GameInputType.DISCARD_CARDS &&
        m.clientOptions.cardsToDiscard.length === 2
    )!;
    gs = gs.next(havenDiscard);
    gs = gs.next(getLegalMoves(gs)[0]);
    const afterHaven = inferKnownOpponentCards(gs, viewer.playerId);
    expect(afterHaven.get(opp.playerId) || []).to.eql([]);
  });

  it("preserves known opponent cards across resource donations and tracks viewer-gifted cards", () => {
    const gs = testInitialGameState({
      meadowCards: [
        CardName.FARM,
        CardName.POST_OFFICE,
        CardName.KING,
        CardName.QUEEN,
        CardName.INN,
        CardName.CRANE,
        CardName.CHAPEL,
        CardName.STOREHOUSE,
      ],
    });
    const [opp, viewer] = gs.players;
    // Gift KING from viewer to opp (as Teacher/Post Office does) at log index 0.
    const gifts = [
      { afterLogLen: 0, oppId: opp.playerId, cards: [CardName.KING] },
    ];
    // Opponent donates berries via Monastery ("gave 2 BERRY"): must NOT clear KING!
    gs.addGameLog([opp, " gave 2 BERRY to ", viewer, " to gain 4 VP."]);
    // Opponent activates Post Office discarding 0 cards ("discarded 0 CARD"): must NOT clear KING!
    gs.addGameLog([opp, " discarded 0 CARD and drew 2 CARD."]);
    const tracked = inferKnownOpponentCards(gs, viewer.playerId, gifts);
    expect(tracked.get(opp.playerId)).to.eql([CardName.KING]);
  });
});
