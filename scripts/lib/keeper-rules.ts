// Keeper cost rules: which pushes and FHE checks are worth paying for.
//
// Every check costs gas even when the answer is "no", so a keeper that checks every position on every pass drains
// its wallet. These rules use public data only (entry price, mark, open time and earlier public check results), so
// skipping a check reveals nothing new about a position.

const PPM = 1_000_000n;
const DAY = 86_400n;

/** DarkPerpVault.BORROW_FEE_PPM_PER_DAY */
const BORROW_FEE_PPM_PER_DAY = 1_000n;
/** DarkPerpVault.MAX_PRICE_AGE, MAX_SPREAD_BPS and MIN_HOLD_SECONDS */
const MAX_PRICE_AGE = 1_800n;
const MAX_SPREAD_BPS = 300n;
const MIN_HOLD_SECONDS = 60n;

/**
 * Below this adverse move plus borrow fee, no position can be liquidatable. Worst case at open: 5x leverage and
 * the highest entry charge (0.10% fee + 3% spread) leave collateral of 20% - 3.1% = 16.9% of size. Liquidation needs
 * equity <= 5% of size, so at least 11.9% must be lost. Topping up collateral only raises that. 0.1% kept as margin.
 */
export const LIQ_MIN_STRESS_PPM = 118_000n;

export type KeeperRules = {
  /** push a price at least this often, so it never reaches the vault's 30-minute limit */
  priceEverySeconds: bigint;
  /** ...and sooner when spot or TWAP moved this much from the on-chain value */
  priceMovePpm: bigint;
  /** after a "no", repeat a liquidation check only once move + borrow fee grew this much */
  liqStepPpm: bigint;
  /** after a "no", repeat a TP/SL check once the move reaches this much further... */
  triggerStepPpm: bigint;
  /** ...or went any further at all and this long passed, so a level between two steps is not missed for long */
  triggerWaitSeconds: bigint;
};

export const DEFAULT_RULES: KeeperRules = {
  priceEverySeconds: 600n,
  priceMovePpm: 5_000n,
  liqStepPpm: 2_500n,
  triggerStepPpm: 1_000n,
  triggerWaitSeconds: 1_800n,
};

export type Feed = { spot: bigint; twap: bigint; updatedAt: bigint };

const abs = (x: bigint) => (x < 0n ? -x : x);

/** Same maths as DarkPerpVault._move: direction and size of the move from entry, in ppm, capped at 100%. */
export function moveFrom(entry: bigint, price: bigint) {
  const up = price >= entry;
  const ppm = (abs(price - entry) * PPM) / entry;
  return { up, ppm: ppm > PPM ? PPM : ppm };
}

export function borrowPpm(openedAt: bigint, at: bigint) {
  return at <= openedAt ? 0n : ((at - openedAt) * BORROW_FEE_PPM_PER_DAY) / DAY;
}

/** `sourceUpdatedAt` is set when the source has its own clock: then only a newer source price is worth pushing. */
export function pricePushDue(
  onchain: Feed,
  live: { spot: bigint; twap: bigint },
  now: bigint,
  rules: KeeperRules,
  sourceUpdatedAt?: bigint,
) {
  if (onchain.spot === 0n || onchain.twap === 0n) return true;
  if (sourceUpdatedAt !== undefined && sourceUpdatedAt <= onchain.updatedAt) return false;
  if (now - onchain.updatedAt >= rules.priceEverySeconds) return true;
  return (
    moveFrom(onchain.spot, live.spot).ppm >= rules.priceMovePpm ||
    moveFrom(onchain.twap, live.twap).ppm >= rules.priceMovePpm
  );
}

/** The vault reverts every check on a price this old. */
export function priceUsable(feed: Feed, now: bigint) {
  return feed.spot !== 0n && feed.twap !== 0n && now <= feed.updatedAt + MAX_PRICE_AGE;
}

type Side = 'up' | 'down';
type TriggerMemory = { levels: string; up: bigint; down: bigint; checkedAt: bigint };

/** JSON snapshot of CheckPlanner, with bigints stored as decimal strings. */
export type CheckPlannerSnapshot = {
  liq: [string, string][];
  liqAt: [string, string][];
  trigger: [string, { levels: string; up: string; down: string; checkedAt: string }][];
};

/** Remembers what earlier "no" answers already rule out. The PC keeper keeps this in memory only. */
export class CheckPlanner {
  private readonly liq = new Map<string, bigint>(); // position:direction => highest move + borrow answered "no"
  private readonly liqAt = new Map<string, bigint>(); // position => time of the last answer
  private readonly trigger = new Map<string, TriggerMemory>();

  constructor(readonly rules: KeeperRules = DEFAULT_RULES) {}

  snapshot(): CheckPlannerSnapshot {
    return {
      liq: [...this.liq.entries()].map(([k, v]) => [k, v.toString()]),
      liqAt: [...this.liqAt.entries()].map(([k, v]) => [k, v.toString()]),
      trigger: [...this.trigger.entries()].map(([k, m]) => [
        k,
        { levels: m.levels, up: m.up.toString(), down: m.down.toString(), checkedAt: m.checkedAt.toString() },
      ]),
    };
  }

  restore(snap: CheckPlannerSnapshot | null | undefined) {
    this.liq.clear();
    this.liqAt.clear();
    this.trigger.clear();
    if (!snap) return;
    for (const [k, v] of snap.liq ?? []) this.liq.set(k, BigInt(v));
    for (const [k, v] of snap.liqAt ?? []) this.liqAt.set(k, BigInt(v));
    for (const [k, m] of snap.trigger ?? []) {
      this.trigger.set(k, { levels: m.levels, up: BigInt(m.up), down: BigInt(m.down), checkedAt: BigInt(m.checkedAt) });
    }
  }

  liquidationDue(id: bigint, entry: bigint, openedAt: bigint, twap: bigint, now: bigint) {
    const { up, ppm } = moveFrom(entry, twap);
    const borrow = borrowPpm(openedAt, now);
    // After ~4 months borrow fees alone could be enough. A "no" at a favourable price then says nothing about a
    // less favourable one, so the memory below is not safe: check hourly instead.
    if (borrow >= LIQ_MIN_STRESS_PPM) return now - (this.liqAt.get(`${id}`) ?? 0n) >= 3_600n;
    const stress = ppm + borrow;
    if (stress < LIQ_MIN_STRESS_PPM) return false;
    const cleared = this.liq.get(`${id}:${side(up)}`);
    return cleared === undefined || stress >= cleared + this.rules.liqStepPpm;
  }

  /** Record a "no" at the price and time the check was requested with (not the current ones). */
  liquidationCleared(id: bigint, entry: bigint, openedAt: bigint, price: bigint, at: bigint) {
    const { up, ppm } = moveFrom(entry, price);
    const key = `${id}:${side(up)}`;
    const stress = ppm + borrowPpm(openedAt, at);
    if (stress > (this.liq.get(key) ?? -1n)) this.liq.set(key, stress);
    this.liqAt.set(`${id}`, at);
  }

  /** `levels` = the encrypted TP and SL handles: they change whenever the trader sets new levels. */
  triggerDue(id: bigint, entry: bigint, openedAt: bigint, levels: string, feed: Feed, now: bigint) {
    if (now < openedAt + MIN_HOLD_SECONDS) return false;
    const spreadBps = (abs(feed.spot - feed.twap) * 10_000n + feed.twap - 1n) / feed.twap;
    if (spreadBps > MAX_SPREAD_BPS) return false; // the vault makes TP/SL wait
    const { up, ppm } = moveFrom(entry, feed.twap);
    const seen = this.memory(id, levels, now);
    const cleared = seen[side(up)];
    if (ppm <= cleared) return false; // a smaller move in the same direction was already answered "no"
    return ppm >= cleared + this.rules.triggerStepPpm || now - seen.checkedAt >= this.rules.triggerWaitSeconds;
  }

  triggerCleared(id: bigint, entry: bigint, levels: string, price: bigint, at: bigint) {
    const { up, ppm } = moveFrom(entry, price);
    const seen = this.memory(id, levels, at);
    if (ppm > seen[side(up)]) seen[side(up)] = ppm;
    seen.checkedAt = at;
  }

  private memory(id: bigint, levels: string, now: bigint) {
    let m = this.trigger.get(`${id}`);
    if (!m || m.levels !== levels) {
      m = { levels, up: 0n, down: 0n, checkedAt: now };
      this.trigger.set(`${id}`, m);
    }
    return m;
  }
}

function side(up: boolean): Side {
  return up ? 'up' : 'down';
}
