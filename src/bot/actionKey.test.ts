import expect from "expect.js";
import { testInitialGameState } from "../model/testHelpers";
import {
  CardName,
  EventName,
  GameInput,
  GameInputPlayCard,
  GameInputType,
  ResourceType,
} from "../model/types";
import {
  ACTION_KEYS,
  ACTION_KEY_INDEX,
  BASE2P_ACTION_KEYS,
  BASE2P_MARGINAL_KEYS,
  BASE2P_MARGINAL_KEY_INDEX,
  MARGINAL_KEYS,
  MARGINAL_KEY_INDEX,
  NUM_ACTION_KEYS,
  NUM_MARGINAL_KEYS,
  NUM_MARGINAL_SIZES,
  actionKey,
  marginalMove,
  paymentVariantLogit,
} from "./actionKey";
import { getLegalMoves } from "./legalMoves";
import { randomPlayPositions } from "./botTestHelpers";

describe("actionKey", () => {
  it("builds a vocabulary of unique keys from the enums", () => {
    expect(NUM_ACTION_KEYS).to.be(868);
    expect(new Set(ACTION_KEYS).size).to.be(NUM_ACTION_KEYS);
    expect(ACTION_KEY_INDEX.get(ACTION_KEYS[100])).to.be(100);
  });

  const expansions: [string, object, number][] = [
    ["base game", {}, 200],
    ["Pearlbrook", { pearlbrook: true }, 20],
    [
      "Newleaf",
      {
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
      },
      20,
    ],
  ];

  expansions.forEach(([label, gameOptions, numGames]) => {
    it(`keys every legal move of ${numGames} random games (${label}) deterministically`, function () {
      this.timeout(120000);
      const positions = randomPlayPositions({
        numGames,
        seed: 11,
        gameOptions,
      });
      let numDecisions = 0;
      let numUnkeyed = 0;
      const byType: Record<string, number> = {};
      positions.forEach(({ gameState, legalMoves }) => {
        if (legalMoves.length === 0) {
          return;
        }
        numDecisions++;
        const keys = legalMoves.map((m) => actionKey(gameState, m));
        keys.forEach((key, i) => {
          if (key !== null && !ACTION_KEY_INDEX.has(key)) {
            throw new Error(
              `Key ${key} is not in the vocabulary: ${JSON.stringify(
                legalMoves[i]
              )}`
            );
          }
        });
        expect(legalMoves.map((m) => actionKey(gameState, m))).to.eql(keys);
        if (keys.every((k) => k === null)) {
          numUnkeyed++;
          const type = legalMoves[0].inputType;
          byType[type] = (byType[type] || 0) + 1;
        }
      });
      console.log(
        `      ${label}: ${numDecisions} decisions, ` +
          `${((100 * numUnkeyed) / numDecisions).toFixed(1)}% set-valued ` +
          JSON.stringify(byType)
      );
      expect(numUnkeyed > 0).to.be(true);
      expect(numUnkeyed < numDecisions / 2).to.be(true);
    });
  });

  it("collapses the source and payment of a card into one key", () => {
    const gameState = testInitialGameState({
      cardsInHand: [CardName.FARM],
      meadowCards: [CardName.FARM, CardName.MINE],
    });
    const player = gameState.getActivePlayer();
    player.addToCity(gameState, CardName.JUDGE);
    player.gainResources(gameState, {
      [ResourceType.TWIG]: 3,
      [ResourceType.RESIN]: 2,
    });
    const farmMoves = getLegalMoves(gameState).filter(
      (m) =>
        m.inputType === GameInputType.PLAY_CARD &&
        m.clientOptions.card === CardName.FARM
    );
    const sources = new Set(
      farmMoves.map((m: any) => m.clientOptions.source as string)
    );
    expect(sources.has("HAND") && sources.has("MEADOW")).to.be(true);
    expect(farmMoves.length > 2).to.be(true);
    farmMoves.forEach((m) =>
      expect(actionKey(gameState, m)).to.be("PLAY:Farm")
    );
  });

  it("tells own and opponents' destination cards apart", () => {
    const gameState = testInitialGameState();
    const [me, opponent] = gameState.players;
    me.addToCity(gameState, CardName.INN);
    opponent.addToCity(gameState, CardName.INN);
    const visit = (owner: string): GameInput => ({
      inputType: GameInputType.VISIT_DESTINATION_CARD,
      clientOptions: {
        playedCard: { cardOwnerId: owner, cardName: CardName.INN, workers: [] },
      },
    });
    expect(actionKey(gameState, visit(me.playerId))).to.be("VISIT:Inn:own");
    expect(actionKey(gameState, visit(opponent.playerId))).to.be(
      "VISIT:Inn:opp"
    );
  });

  it("decomposes set-valued moves into size and normalized marginal element weights", () => {
    expect(NUM_MARGINAL_KEYS).to.be(258);
    expect(new Set(MARGINAL_KEYS).size).to.be(NUM_MARGINAL_KEYS);

    const gs = testInitialGameState({
      cardsInHand: [CardName.FARM, CardName.FARM, CardName.KING],
    });
    const discard = marginalMove(gs, {
      inputType: GameInputType.DISCARD_CARDS,
      prevInputType: GameInputType.PLACE_WORKER,
      minCards: 2,
      maxCards: 3,
      clientOptions: {
        cardsToDiscard: [CardName.FARM, CardName.FARM, CardName.KING],
      },
    });
    expect(discard).to.not.be(null);
    expect(discard!.sizeKey).to.be(MARGINAL_KEY_INDEX.get("SIZE:3"));
    const wMap = new Map(discard!.elemWeights);
    expect(
      Math.abs((wMap.get(MARGINAL_KEY_INDEX.get("DROP:Farm")!) || 0) - 2 / 3) <
        1e-9
    ).to.be(true);
    expect(
      Math.abs((wMap.get(MARGINAL_KEY_INDEX.get("DROP:King")!) || 0) - 1 / 3) <
        1e-9
    ).to.be(true);

    const postGive = marginalMove(gs, {
      inputType: GameInputType.SELECT_CARDS,
      prevInputType: GameInputType.VISIT_DESTINATION_CARD,
      cardContext: CardName.POST_OFFICE,
      cardOptions: [CardName.FARM, CardName.KING],
      minToSelect: 2,
      maxToSelect: 2,
      clientOptions: { selectedCards: [CardName.FARM, CardName.KING] },
    });
    expect(
      postGive!.elemWeights.every(
        ([idx]) =>
          idx >= NUM_MARGINAL_SIZES && MARGINAL_KEYS[idx].startsWith("GIVE:")
      )
    ).to.be(true);

    const gainRes = marginalMove(gs, {
      inputType: GameInputType.SELECT_RESOURCES,
      prevInputType: GameInputType.PLACE_WORKER,
      toSpend: false,
      minResources: 3,
      maxResources: 3,
      clientOptions: {
        resources: { [ResourceType.PEBBLE]: 2, [ResourceType.RESIN]: 1 },
      },
    });
    expect(gainRes!.sizeKey).to.be(MARGINAL_KEY_INDEX.get("SIZE:3"));
    const rSum = gainRes!.elemWeights.reduce((s, [, w]) => s + w, 0);
    expect(Math.abs(rSum - 1) < 1e-9).to.be(true);
  });

  it("routes city-sacrifice SELECT_PLAYED_CARDS to DROP: and activations to PICK:", () => {
    const gs = testInitialGameState();
    const owner = gs.activePlayerId;
    const castle = { cardName: CardName.CASTLE, cardOwnerId: owner };
    const farm = { cardName: CardName.FARM, cardOwnerId: owner };

    const ruinsDrop = marginalMove(gs, {
      inputType: GameInputType.SELECT_PLAYED_CARDS,
      prevInputType: GameInputType.PLAY_CARD,
      cardContext: CardName.RUINS,
      cardOptions: [castle, farm],
      minToSelect: 1,
      maxToSelect: 1,
      clientOptions: { selectedCards: [farm] },
    });
    expect(ruinsDrop!.elemWeights[0][0]).to.be(
      MARGINAL_KEY_INDEX.get("DROP:Farm")
    );

    const croakDrop = marginalMove(gs, {
      inputType: GameInputType.SELECT_PLAYED_CARDS,
      prevInputType: GameInputType.CLAIM_EVENT,
      eventContext: EventName.SPECIAL_CROAK_WART_CURE,
      cardOptions: [castle, farm],
      minToSelect: 2,
      maxToSelect: 2,
      clientOptions: { selectedCards: [castle, farm] },
    });
    expect(
      croakDrop!.elemWeights.every(([idx]) =>
        MARGINAL_KEYS[idx].startsWith("DROP:")
      )
    ).to.be(true);

    const chipPick = marginalMove(gs, {
      inputType: GameInputType.SELECT_PLAYED_CARDS,
      prevInputType: GameInputType.PLAY_CARD,
      cardContext: CardName.CHIP_SWEEP,
      cardOptions: [farm],
      minToSelect: 1,
      maxToSelect: 1,
      clientOptions: { selectedCards: [farm] },
    });
    expect(chipPick!.elemWeights[0][0]).to.be(
      MARGINAL_KEY_INDEX.get("PICK:Farm")
    );
  });

  it("paymentVariantLogit prefers free chains, protects Queen workers, and spares high-VP Dungeon victims", () => {
    const gs = testInitialGameState();
    gs.getActivePlayer().gainResources(gs, {
      [ResourceType.BERRY]: 6,
      [ResourceType.TWIG]: 3,
    });
    const zeroM = () => 0;
    const makeKing = (
      paymentOptions: GameInputPlayCard["clientOptions"]["paymentOptions"]
    ): GameInputPlayCard => ({
      inputType: GameInputType.PLAY_CARD,
      clientOptions: {
        card: CardName.KING,
        source: "HAND",
        paymentOptions,
      },
    });
    const freeChain = paymentVariantLogit(
      gs,
      makeKing({ useAssociatedCard: true, resources: {} }),
      zeroM
    );
    const rawBerries = paymentVariantLogit(
      gs,
      makeKing({ resources: { [ResourceType.BERRY]: 6 } }),
      zeroM
    );
    const dungeonPigeon = paymentVariantLogit(
      gs,
      makeKing({
        cardToDungeon: CardName.POSTAL_PIGEON,
        resources: { [ResourceType.BERRY]: 3 },
      }),
      zeroM
    );
    const dungeonQueen = paymentVariantLogit(
      gs,
      makeKing({
        cardToDungeon: CardName.QUEEN,
        resources: { [ResourceType.BERRY]: 3 },
      }),
      zeroM
    );
    expect(freeChain > rawBerries).to.be(true);
    expect(dungeonPigeon > dungeonQueen).to.be(true);

    const twigBargeRes = paymentVariantLogit(
      gs,
      {
        inputType: GameInputType.PLAY_CARD,
        clientOptions: {
          card: CardName.TWIG_BARGE,
          source: "HAND",
          paymentOptions: { resources: { [ResourceType.TWIG]: 1 } },
        },
      },
      zeroM
    );
    const twigBargeQueen = paymentVariantLogit(
      gs,
      {
        inputType: GameInputType.PLAY_CARD,
        clientOptions: {
          card: CardName.TWIG_BARGE,
          source: "HAND",
          paymentOptions: { cardToUse: CardName.QUEEN, resources: {} },
        },
      },
      zeroM
    );
    expect(twigBargeRes > twigBargeQueen).to.be(true);

    // In base2p profile, activations map to dedicated ACTIVATE: while Ruins stays DROP:.
    expect(BASE2P_ACTION_KEYS.length).to.be(321);
    expect(BASE2P_MARGINAL_KEYS.length).to.be(209);
    const owner = gs.activePlayerId;
    const farm = { cardName: CardName.FARM, cardOwnerId: owner };
    const b2pAct = marginalMove(
      gs,
      {
        inputType: GameInputType.SELECT_PLAYED_CARDS,
        prevInputType: GameInputType.PLAY_CARD,
        cardContext: CardName.MINER_MOLE,
        cardOptions: [farm],
        minToSelect: 1,
        maxToSelect: 1,
        clientOptions: { selectedCards: [farm] },
      },
      "base2p"
    );
    expect(b2pAct!.elemWeights[0][0]).to.be(
      BASE2P_MARGINAL_KEY_INDEX.get("ACTIVATE:Farm")
    );
  });
});
