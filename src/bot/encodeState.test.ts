import expect from "expect.js";
import { GameState } from "../model/gameState";
import { testInitialGameState } from "../model/testHelpers";
import {
  CardName,
  EventName,
  GameInputType,
  LocationName,
  ResourceType,
} from "../model/types";
import {
  BASE2P_STATE_DIM,
  STATE_DIM,
  encodeState,
  encodeStateRaw,
  featureNames,
  featureScales,
  stateDim,
} from "./encodeState";
import { randomPlayPositions } from "./botTestHelpers";

const NAMES = featureNames(2);

function blockRange(prefix: string): [number, number] {
  const first = NAMES.findIndex((n) => n.startsWith(prefix + "."));
  let last = first;
  while (last + 1 < NAMES.length && NAMES[last + 1].startsWith(prefix + ".")) {
    last++;
  }
  return [first, last + 1];
}

function slice(x: ArrayLike<number>, [a, b]: [number, number]): number[] {
  return Array.from(x).slice(a, b);
}

describe("encodeState", () => {
  let positions: { gameState: GameState }[];

  before(function () {
    this.timeout(60000);
    positions = randomPlayPositions({ numGames: 20, seed: 3 });
  });

  it("has the documented size and one name and scale per feature", () => {
    expect(STATE_DIM).to.be(1309);
    expect(stateDim(3)).to.be(1309 + 318);
    expect(NAMES.length).to.be(STATE_DIM);
    expect(new Set(NAMES).size).to.be(STATE_DIM);
    expect(featureScales(2).length).to.be(STATE_DIM);
  });

  it("encodes every position of 20 random games into small finite values", () => {
    expect(positions.length > 1000).to.be(true);
    positions.forEach(({ gameState }) => {
      gameState.players.forEach((_, seat) => {
        const x = encodeState(gameState, seat);
        expect(x.length).to.be(STATE_DIM);
        x.forEach((v, i) => {
          if (!(Number.isFinite(v) && v >= 0 && v <= 3.5)) {
            throw new Error(`${NAMES[i]} = ${v}`);
          }
        });
      });
    });
  });

  it("does not leak the opponent's hand", () => {
    const gameState = testInitialGameState({
      cardsInHand: [CardName.FARM, CardName.KING],
    });
    const opponent = gameState.players[1];
    const before = encodeStateRaw(gameState, 0);

    // Different cards, same hand size: nothing changes.
    opponent.removeCardFromHand(gameState, CardName.FARM, false);
    opponent.addCardToHand(gameState, CardName.QUEEN);
    expect(Array.from(encodeStateRaw(gameState, 0))).to.eql(Array.from(before));

    // 3 more cards: only their hand size changes.
    [CardName.CASTLE, CardName.PALACE, CardName.WIFE].forEach((c) =>
      opponent.addCardToHand(gameState, c)
    );
    const after = encodeStateRaw(gameState, 0);
    const changed = NAMES.filter((_, i) => after[i] !== before[i]);
    expect(changed).to.eql(["opp1.handSize"]);
  });

  it("swaps the me and opponent blocks between the two seats", () => {
    positions.slice(0, 300).forEach(({ gameState }) => {
      const x0 = encodeStateRaw(gameState, 0);
      const x1 = encodeStateRaw(gameState, 1);
      const meNoHand = (x: Uint8Array) =>
        NAMES.map((n, i) =>
          n.startsWith("me.") && !n.startsWith("me.hand.") ? x[i] : -1
        ).filter((v) => v !== -1);
      expect(meNoHand(x0)).to.eql(slice(x1, blockRange("opp1")));
      expect(meNoHand(x1)).to.eql(slice(x0, blockRange("opp1")));
      expect(slice(x0, blockRange("board.myWorkers"))).to.eql(
        slice(x1, blockRange("board.otherWorkers"))
      );
      expect(slice(x0, blockRange("board.meadow"))).to.eql(
        slice(x1, blockRange("board.meadow"))
      );
    });
  });

  it("fills the decision block exactly when an input is pending", () => {
    let numPending = 0;
    positions.forEach(({ gameState }) => {
      const seat = gameState.players.findIndex(
        (p) => p.playerId === gameState.activePlayerId
      );
      const x = encodeStateRaw(gameState, seat);
      const decision = NAMES.map((n, i) =>
        n.startsWith("decision.") && n !== "decision.type.none" ? x[i] : 0
      );
      const pending = gameState.pendingGameInputs.length > 0;
      numPending += pending ? 1 : 0;
      expect(x[NAMES.indexOf("decision.type.none")]).to.be(pending ? 0 : 1);
      expect(decision.some((v) => v > 0)).to.be(pending);
    });
    expect(numPending > 100).to.be(true);
  });

  it("counts cards, resources, workers and pending selections", () => {
    const gameState = testInitialGameState({
      cardsInHand: [CardName.FARM, CardName.FARM],
      meadowCards: [CardName.MINE, CardName.MINE, CardName.KING],
    });
    const player = gameState.players[0];
    player.addToCity(gameState, CardName.FARM);
    player.addToCity(gameState, CardName.FARM);
    player.gainResources(gameState, { [ResourceType.BERRY]: 4 });
    const x = encodeStateRaw(gameState, 0);
    const at = (name: string) => x[NAMES.indexOf(name)];
    expect(at("me.hand.Farm")).to.be(2);
    expect(at("me.city.Farm")).to.be(2);
    expect(at("me.citySize.occupiedSpaces")).to.be(2);
    expect(at("me.resources.BERRY")).to.be(4);
    expect(at("me.season.Winter")).to.be(1);
    expect(at("me.availableWorkers")).to.be(2);
    expect(at("board.meadow.Mine")).to.be(2);
    expect(at("board.meadow.King")).to.be(1);
    expect(at("opp1.city.Farm")).to.be(0);

    const next = gameState.next({
      inputType: GameInputType.PLACE_WORKER,
      clientOptions: { location: LocationName.BASIC_ONE_BERRY },
    });
    const y = encodeStateRaw(next, 0);
    expect(y[NAMES.indexOf("board.myWorkers.ONE_BERRY")]).to.be(1);
    expect(
      encodeStateRaw(next, 1)[NAMES.indexOf("board.otherWorkers.ONE_BERRY")]
    ).to.be(1);
  });

  it("encodes unoccupied constructions, open destinations, card storage, present locations and revealed options", () => {
    const gameState = testInitialGameState({
      cardsInHand: [CardName.HUSBAND, CardName.POSTAL_PIGEON],
      meadowCards: [],
      forestLocations: [LocationName.FOREST_TWO_WILD],
    });
    const player = gameState.players[0];
    player.addToCity(gameState, CardName.FARM);
    player.addToCity(gameState, CardName.INN);
    player.addToCity(gameState, CardName.CHAPEL);
    player.updatePlayedCard(
      gameState,
      player.getFirstPlayedCard(CardName.CHAPEL),
      { resources: { [ResourceType.VP]: 2 } }
    );
    const at = (arr: Uint8Array, name: string) => arr[NAMES.indexOf(name)];
    const x0 = encodeStateRaw(gameState, 0);
    expect(at(x0, "me.unoccupiedConstructions.Farm")).to.be(1);
    expect(at(x0, "me.openDestinations.Inn")).to.be(1);
    expect(at(x0, "me.storedVP")).to.be(2);
    expect(at(x0, "me.productionsLeft")).to.be(2);
    expect(at(x0, "board.presentLocations.TWO_WILD")).to.be(1);
    expect(at(x0, "board.presentLocations.THREE_BERRY")).to.be(0);

    // Occupying Farm with Husband clears unoccupiedConstructions.Farm.
    const afterHusband = gameState.next({
      inputType: GameInputType.PLAY_CARD,
      clientOptions: {
        card: CardName.HUSBAND,
        source: "HAND",
        paymentOptions: { useAssociatedCard: true, resources: {} },
      },
    });
    const x1 = encodeStateRaw(afterHusband, 0);
    expect(at(x1, "me.city.Farm")).to.be(1);
    expect(at(x1, "me.unoccupiedConstructions.Farm")).to.be(0);

    // Opponent passes worker -> active player plays Postal Pigeon -> reveals 2 cards in decision.cardOptions.
    const oppTurn = afterHusband.next({
      inputType: GameInputType.PLACE_WORKER,
      clientOptions: { location: LocationName.BASIC_ONE_BERRY },
    });
    oppTurn.players[0].gainResources(oppTurn, { [ResourceType.BERRY]: 2 });
    const pigeonState = oppTurn.next({
      inputType: GameInputType.PLAY_CARD,
      clientOptions: {
        card: CardName.POSTAL_PIGEON,
        source: "HAND",
        paymentOptions: { resources: { [ResourceType.BERRY]: 2 } },
      },
    });
    expect(pigeonState.pendingGameInputs.length).to.be(1);
    const xp = encodeStateRaw(pigeonState, 0);
    const optSlice = slice(xp, blockRange("decision.cardOptions"));
    expect(optSlice.reduce((a, b) => a + b, 0)).to.be(2);
  });

  it("base2p profile encodes slot budget, event race readiness, hand event completion and free chains", () => {
    const bNames = featureNames(2, "base2p");
    const bScales = featureScales(2, "base2p");
    expect(BASE2P_STATE_DIM).to.be(816);
    expect(bNames.length).to.be(BASE2P_STATE_DIM);
    expect(bScales.length).to.be(BASE2P_STATE_DIM);

    const gs = testInitialGameState({
      cardsInHand: [CardName.HUSBAND, CardName.MINE, CardName.EVERTREE],
      meadowCards: [CardName.KING],
      specialEvents: [EventName.SPECIAL_TAX_RELIEF],
    });
    const [me, opp] = gs.players;
    // Give me 3 Production cards (Farm, Twig Barge, Resin Refinery): 1 away from 4 PRODUCTION,
    // and MINE in hand completes 4 PRODUCTION! Also Farm is unoccupied for Husband in hand.
    me.addToCity(gs, CardName.FARM);
    me.addToCity(gs, CardName.TWIG_BARGE);
    me.addToCity(gs, CardName.RESIN_REFINERY);
    // Give opponent Judge + Queen so opponent has eventProgress = 2 on Tax Relief.
    opp.addToCity(gs, CardName.JUDGE);
    opp.addToCity(gs, CardName.QUEEN);

    const raw = encodeStateRaw(gs, 0, "base2p");
    const atB = (name: string) => raw[bNames.indexOf(name)];
    expect(atB("me.planning.freeCitySpaces")).to.be(12);
    expect(atB("me.planning.typeProduction")).to.be(3);
    expect(atB("me.planning.totalActionsLeft")).to.be(6); // 2 Winter + 4 future
    expect(atB("me.eventProgress.4 PRODUCTION")).to.be(1);
    expect(atB("me.handEventComplete.4 PRODUCTION")).to.be(1);
    expect(atB("opp1.eventProgress.Tax Relief")).to.be(2);
    expect(atB("me.handStats.freeCritterChains")).to.be(1); // Husband -> Farm
    expect(atB("me.handStats.handProsperity")).to.be(1); // Evertree
  });
});
