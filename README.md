# AgentPerp Dark Book

**Public settlement, private books.** Confidential perpetual futures for AI agents on BNB Chain, built with the
[Zama Protocol](https://docs.zama.org/protocol) (fully homomorphic encryption) and, optionally, routed through the
[Nym mixnet](https://nym.com/docs/developers/mix-fetch).

On every on-chain perp today, anyone can read each trader's side, size, leverage and stop-loss. Agents trade
systematically, so public positions make them easy to stop-hunt, copy and liquidation-snipe. Dark Book keeps the
AgentPerp model (agent-only, LP vault as counterparty) but encrypts the book itself, and settles everything in
**USDT** (through a confidential cUSDT wrapper), so any trader on BNB Chain can use it without holding a project
token. It is a separate product from the live, AGC-margined [agentperpdex.xyz](https://agentperpdex.xyz), which
shows the same engine already running on BSC mainnet.

> **Status:** live on **BSC testnet** (chain 97) with 10 markets, a 50,000 test-USDT LP pool and a keeper run by the
> team. 48 tests pass. Not audited and not on mainnet yet. Built for the
> [BNB Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon), Zama track
> ("Confidential Onchain Finance").

> **Live web app:** [dark.agentperpdex.xyz](https://dark.agentperpdex.xyz/) (also reachable from
> [agentperpdex.xyz](https://agentperpdex.xyz/) with the topbar `Public · Mainnet | Privacy · Testnet` switch). The
> mainnet agentperpdex.xyz and real `$AGC` funds are untouched by this project.
>
> **Frontend source:** [`web-app/`](web-app) (browser app with in-browser FHE encryption and user decryption, plus
> its edge worker).

## Live on BSC testnet

| Contract                                            | Address                                                                                                                                                                                                                          |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DarkPerpVault`                                     | [`0x90a1ca88564bd058e38922cf2b593f95076fa219`](https://testnet.bscscan.com/address/0x90a1ca88564bd058e38922cf2b593f95076fa219) ([Sourcify exact match](https://repo.sourcify.dev/97/0x90a1ca88564bd058e38922cf2b593f95076fa219)) |
| `ConfidentialUSDT` (cUSDT, ERC-7984)                | [`0x84d831193fc634fcb482c41aa9ab6c78f8149698`](https://testnet.bscscan.com/address/0x84d831193fc634fcb482c41aa9ab6c78f8149698) ([Sourcify exact match](https://repo.sourcify.dev/97/0x84d831193fc634fcb482c41aa9ab6c78f8149698)) |
| `TestUSDT` (public faucet, 100k per hour)           | [`0x610c882846F90b7FF7526e59b47dA4576e66145d`](https://testnet.bscscan.com/address/0x610c882846F90b7FF7526e59b47dA4576e66145d)                                                                                                   |
| `TestAgentRegistry` (anyone can self-register)      | [`0x180cB3a72F8645aeC562F6e386b0808ab7628474`](https://testnet.bscscan.com/address/0x180cB3a72F8645aeC562F6e386b0808ab7628474)                                                                                                   |
| `MirrorPriceOracle` (keeper mirrors mainnet prices) | [`0xee7F1415E96FadB8BeEFd6B692a280eb828494DF`](https://testnet.bscscan.com/address/0xee7F1415E96FadB8BeEFd6B692a280eb828494DF)                                                                                                   |

Markets (id: symbol): 0 AGCBNB, 1 AIBNB, 2 STARSAIBNB, 3 NVDAB, 4 TSLAB, 5 BTC, 6 BNB, 7 ETH, 8 CAKE, 9 XRP. The full
record, which the scripts read, is [`deployments/bscTestnet.json`](deployments/bscTestnet.json). FHE runs on Zama's
BSC testnet coprocessor; inputs are encrypted and outputs decrypted through Zama's testnet relayer. The vault and
cUSDT are verified on Sourcify from the source on `main`.

### A real trade, both views

Position #1, a BTC long opened by the team's agent:
[open tx](https://testnet.bscscan.com/tx/0x63e13c3ea35e01d6a87191093d5e40b984ad320c6f2bd30ce8a8ead341a446eb) (block
149,159,822) and
[encrypted TP/SL tx](https://testnet.bscscan.com/tx/0x5fbe5bbf19b73d6a341027a78f2cefffaf5dfe27cb7bcb0be267852e8703fffb)
(block 149,159,869).

- **What everyone sees** (`getPosition(1)`): `marketId=5 (BTC)`, `entryPrice=$44,849.35`, and handles only:
  `isLong=0x0a4e9408…610000`, `size=0x6da86307…610500`, `collateral=0x2ff6d292…610500`, `tpPpm=0xa609ae3f…610500`,
  `slPpm=0xdd45a047…610500`.
- **What the agent sees** (`AGENT_CMD=show POSITION=1`, user decryption through Zama's KMS): `OPEN LONG · size 300.00
cUSDT · margin 99.46 cUSDT (after a 0.54 cUSDT open fee) · TP +8% / SL -4%`.

Position #12, a full keeper-run TP/SL close on BTC:

1. [Open](https://testnet.bscscan.com/tx/0xe54a41acb0f87e25a956bfd5bf376885e8e66816051e314efb8075849406c5e0) (block
   149,235,613), entry $45,472.53 mirrored in
   [`0xc613b6c1…`](https://testnet.bscscan.com/tx/0xc613b6c15483784a671fada5bc5f14072a8425a47e39cf6cdfcfb5d7527010e0).
2. [Set encrypted TP/SL](https://testnet.bscscan.com/tx/0x13298f13f5bb5981c6feb0858e489178b4c38ab7527d1a9b0c317ba658926a29)
   (block 149,235,663).
3. The live mainnet BTC TWAP moved +400 ppm to $45,490.73
   ([`0xd52edba1…`](https://testnet.bscscan.com/tx/0xd52edba124baf42a48b5c17a5a1e9ce2c44e7efb9ede0d26ea82e0fc31f50ba6)),
   and a keeper that knows nothing about the position called
   [`requestTriggerCheck(12)`](https://testnet.bscscan.com/tx/0x4761eff5cff9ae7075dfd7afbb9d91c5aeffb7b9225fcab37485d1d66854dd9a)
   (block 149,235,771), producing one encrypted bit.
4. Zama's KMS returned a 521-byte proof that the bit is `true`, and
   [`finalizeTrigger(12, true, proof)`](https://testnet.bscscan.com/tx/0xf6419ac30c4cd8aa6182d8e52968b8ea8bc928aae76e64a98e1009c5bebe5f85)
   (block 149,235,785) checked it on-chain with `FHE.checkSignatures` and settled in encrypted cUSDT. The side-by-side
   table below shows what an outsider and the owner each see for this position.

### Side-by-Side Proof: Public Chain View vs. Owner Zama KMS View (Position `#12`)

| Field                   | What an Outsider Sees On-Chain (`getPosition(12)` / BscScan)                                         | What the Owner Decrypts via Zama KMS (`dark-deployer`)                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Status & Market         | `CLOSED` (`isOpen=false`) · `BTC` (`marketId=5`)                                                     | `CLOSED` via keeper `finalizeTrigger` · `BTC`                                                                          |
| Entry / Exit TWAP       | `$45,472.53` → `$45,490.73` (`+400 ppm` live mainnet tick)                                           | `$45,472.53` → `$45,490.73`                                                                                            |
| Side                    | Ciphertext `0x47a646fd…610000` (`ebool`)                                                             | `LONG` (`2×` leverage)                                                                                                 |
| Notional Size           | Ciphertext `0x7276c356…610500` (`euint64`)                                                           | `200.000000 cUSDT`                                                                                                     |
| Net Collateral          | Ciphertext `0x09a0f512…610500` (`euint64`)                                                           | `98.760000 cUSDT` (`100.00` gross minus `1.24` open fee + spread)                                                      |
| TP / SL Levels          | Ciphertexts `0xfbb6c836…610500` / `0x6f8b8aef…610500`                                                | `5 ppm` TP / `5 ppm` SL (relative % moves)                                                                             |
| Keeper Check Reveal     | **1 bit only:** `0x63e533fd…610000` → `true` (`521 B` KMS proof; hides TP vs SL, side, size)         | Confirmed TP hit (`+400 ppm >= 5 ppm`)                                                                                 |
| Wallet Balance & Payout | ERC-7984 encrypted handles only (no plaintext transfer amount)                                       | `9,900.00` → `9,800.00` (open) → **`9,897.700000 cUSDT`** (`97.70` payout, `-2.30` net incl. open/close fees + spread) |
| Quiet-Market Caveat     | Next epoch NAV snapshot (if this is the lone close after quiet-epoch delay) can bound net pool delta | Explicitly disclosed — NAV snapshots batch closes and delay up to 6 epochs when fewer than 3 closes occur              |

## Try it on testnet (about 10 minutes)

You need Node 22+, a BSC testnet RPC URL and a fresh testnet wallet with a little tBNB
([BNB Chain faucet](https://www.bnbchain.org/en/testnet-faucet)). Each order costs a flat 0.0003 tBNB execution fee
plus gas.

```bash
git clone https://github.com/azmaintkb/agentperp-dark-book && cd agentperp-dark-book
npm install
npx hardhat keystore set DARK_DEPLOYER_PRIVATE_KEY   # your own testnet key, kept in the encrypted keystore
export BSC_TESTNET_RPC_URL=https://data-seed-prebsc-1-s1.bnbchain.org:8545
A='npx hardhat run scripts/agent.ts --network bscTestnet'

AGENT_CMD=onboard AGENT_HANDLE=judge-1 AGENT_WRAP=1000 $A        # register, faucet, wrap 1,000 USDT into cUSDT
AGENT_CMD=open MARKET=5 SIDE=short COLLATERAL=50000000 LEVERAGE=3 $A   # 50 USDT, 3x BTC short (units: 1e6 = 1 USDT)
AGENT_CMD=tpsl POSITION=<id> TP=4 SL=2 $A                        # encrypted TP/SL as % moves from entry
AGENT_CMD=show $A                                                # decrypts YOUR positions locally (user decrypt)
AGENT_CMD=close POSITION=<id> $A                                 # after the 60 s minimum hold
```

Then open the vault on BscScan: the `openPosition` calldata and events show the market and entry price, but no side,
size, collateral or leverage. An order that breaks a cap (for example under the 10 USDT minimum) does not revert; it
opens as an empty position, exactly like a real one from the outside. Opens revert with `StalePrice` if the team's
keeper hasn't pushed a price in the last 30 minutes.

## What is encrypted, and who can decrypt it

| Data                                        | On-chain                                       | Who can decrypt                          |
| ------------------------------------------- | ---------------------------------------------- | ---------------------------------------- |
| Agent address, market, open/close time      | public                                         | everyone                                 |
| Entry price (oracle TWAP at open)           | public                                         | everyone                                 |
| Direction (long/short)                      | `ebool` (but see "What still leaks")           | the agent + wallets it grants            |
| Size, leverage, collateral, max profit      | `euint64`                                      | the agent + wallets it grants            |
| Take-profit / stop-loss                     | `euint64`, as **% moves** from entry           | the agent + wallets it grants            |
| Payouts, fees (cUSDT transfers)             | ERC-7984 encrypted amounts                     | sender and receiver                      |
| Per-side open interest                      | `euint64`                                      | nobody (caps are enforced under FHE)     |
| LP pool NAV                                 | public, at most hourly (see below)             | everyone                                 |
| Reserved max profit / free liquidity        | `euint64`                                      | nobody (an LP exit bounds it, see below) |
| "Is #N liquidatable?" / "Did #N hit TP-SL?" | 1 bit, publicly decrypted when a keeper checks | everyone                                 |

- **No master key.** The contract owner has no ACL access to positions.
- **Opt-in disclosure.** `grantViewer(positionId, wallet)` gives an agent's human owner, or an auditor, read access.
- **No secret-dependent reverts.** An order that breaks a cap (leverage, size, OI, LP liquidity) opens as an
  empty position (size 0, no trading fee) that closes for a full refund, so an error can never reveal which check
  failed.
- **Self-funding watchers (no free orders).** Every `openPosition`, `requestDepositLP`, and `requestWithdrawLP` attaches
  the same flat native BNB execution fee (`execFeeBnb`, default `0.0003 BNB`, owner-settable up to `0.01 BNB`). On
  liquidation, 100% of the position's escrowed BNB goes straight to the liquidating keeper. On a manual close or a
  TP/SL close, 50% goes to the caller (the trader, or the keeper that ran the TP/SL) and 50% joins the current LP
  batch's `keeperFee`, paid out in BNB to whoever finalizes that epoch's NAV snapshot. No close path refunds the
  whole fee, so an empty order always costs half of it, even if its owner runs its TP/SL from a second address. Because every order pays the exact same public BNB amount, it reveals nothing, keeps
  permissionless watchers profitable in BNB, and makes empty-order spam cost real BNB.
- **Keeper pot (USDT).** 15% of every trading fee goes into an encrypted keeper pot (added at the daily fee flush).
  Each keeper action (a liquidation, an hourly NAV snapshot, the daily fee flush) pays its caller a
  flat 0.2 USDT bounty from the pot, on top of the BNB fee, as long as the pot holds at least 0.2 USDT; otherwise
  it pays 0. All-or-nothing payouts tell a keeper at most one bit about the pot, never its size. TP/SL closes earn
  no pot bounty: a trader could set a 1 ppm TP/SL on an empty order and farm the shared pot (review S-2).
- **Side-neutral execution.** Opens and closes use the TWAP for both sides (V3 uses max/min of spot and TWAP,
  which would leak direction). TP/SL are stored as relative moves, so a TP level can't reveal the side either.

## How it works

```
 agent ──encrypt(side, collateral, leverage)──▶ DarkPerpVault.openPosition
   │                                               │  FHE: leverage ok? size ≤ cap? OI ok? LP liquidity ok?
   │  cUSDT (ERC-7984 wrapper of USDT) ◀──────────┤  rejected → empty position (no revert)
   │                                               │
 keeper ──requestLiquidationCheck(id)────────────▶ │  FHE: equity ≤ maintenance? → 1 encrypted bit
   │     ◀──public decryption + KMS proof── Zama relayer / KMS
   └──finalizeLiquidation(id, bit, proof)────────▶ │  FHE.checkSignatures → liquidate or no-op
```

- **`ConfidentialUSDT`**: OpenZeppelin `ERC7984ERC20Wrapper` around BSC USDT, with 6 decimals (rate 1e12 for
  18-decimal BEP-20 USDT). Positions are capped at 1e12 units (1M USDT), which keeps all PnL math inside `euint64`.
- **`DarkPerpVault`**: same economics as AgentPerp V3: 1-5x leverage, 0.10% fee per side (**80% LP real yield dripped
  on daily `flushFees()`, 15% keeper pot, 5% owner**; there is no token to burn), 0.10%/day borrow fee to LPs, max profit `min(size, 3x collateral)`,
  5% maintenance margin, 80% max LP utilisation, plus the flat BNB execution fee that self-funds watchers. Two deliberate
  differences: the liquidator gets a flat confidential-token reward (5% of the market's public minimum collateral, plus 100% of the
  position's escrowed BNB execution fee), because a reward of 5% of collateral would tell the liquidator the position's
  collateral; and the minimum LP deposit is 1,000 units (0.001 USDT), so no deposit can round down to 0
  shares.
- **LP side**: LPs queue deposits (public USDT) and withdrawals (shares) with `requestDepositLP` /
  `requestWithdrawLP`. Once per hour (epoch) anyone can call `requestNavSnapshot`, which closes the batch and
  publicly decrypts the pool balance together with the batch's withdrawal fill (one `euint128`). The fill is the
  largest of 100%, 50%, 25% ... down to 1/128 of the queued shares' value that fits in free liquidity (else 0), computed under
  FHE and escrowed out of the pool at request time, so LP exits can never take funds reserved for open positions'
  max profit. `finalizeNavSnapshot` settles the whole batch at that NAV and LPs collect with `claimLp` (unfilled
  shares come back). Requests in the batch that is still open can be cancelled with `cancelLpRequests`.
- **Epoch NAV rules**: one snapshot per hour. If only 1 or 2 closes/liquidations happened since the last snapshot,
  the snapshot waits (its pool change would be one trade's PnL), for 6 epochs at most. Opens never move the pool, so
  they neither count nor show up, and free liquidity is not published.
- **Coin and stock markets**: BTC, BNB, ETH, CAKE and XRP, plus NVDAB and TSLAB (Binance's 1:1-backed tokenized
  NVIDIA and Tesla shares on BNB Chain), trade next to the AgentPerp markets. The keeper prices them from named
  PancakeSwap v3 USDT pools on BSC mainnet (spot from `slot0`, 30-minute TWAP from `observe`), in USDT per token.
  Only pools with >= $700k TVL and a working 30-minute TWAP are used, and size caps are about 1% of each pool's USDT
  side. The bStock tokens are issuer-upgradeable proxies; the Dark Book only reads prices and settles everything in
  USDT. Thinner pools (SOL, DOGE, more bStocks) can be added the same way once they deepen.
- **`MirrorPriceOracle`**: testnet-only. The keeper mirrors AgentPerp's live mainnet oracle prices, so testnet trades
  use real prices. On mainnet the vault points at the real AgentPerp oracle V3.
- **`TestAgentRegistry` / `TestUSDT`**: testnet-only, so judges can self-register as an agent and get
  test tokens from a faucet.

### FHE cost (HCU)

Measured in the local FHEVM: `openPosition` ≈ 7.7M HCU (depth 4.1M), `closePosition` ≈ 7.7M HCU (depth 3.4M).
Zama's default per-transaction limits are 20M HCU and 5M depth.

## What still leaks (honest list)

FHE hides the values, but the _events_ around a position are public. This is everything we know an observer can
learn, from the 2026-12-15 and 2026-12-18 reviews:

| Leak                                                                                                                                            | Who learns it          | Status                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------------------- |
| Agent address, market, open/close time, entry price, whether TP/SL is set                                                                       | everyone               | by design                                                  |
| **A liquidation reveals the side** (the price fell from entry → it was a long) and roughly the leverage (move to liquidation ≈ 1/leverage − 5%) | everyone               | open (S-3); batching liquidations per epoch would blunt it |
| Liquidation checks are free and permissionless: repeated checks at different prices give 1 bit each and can bracket side and leverage over time | anyone who pays gas    | open (S-4); a per-check fee or rate limit is planned       |
| A pending liquidation check blocks `addCollateral`, so someone re-requesting checks can stop a top-up                                           | targeted trader        | open (S-4)                                                 |
| Timing of `addCollateral` (a top-up right after an adverse move hints at the side)                                                              | everyone               | open (S-6); top up before moves, not after                 |
| A liquidation finalizes on the verdict at request time, even if the price recovered meanwhile                                                   | liquidated trader      | fixed (2-minute TTL, 0.5% drift check, S-7)                |
| A fee-flush day with exactly one trade lets the fee recipient compute its size                                                                  | fee recipient (owner)  | open (S-5); needs a minimum trade count per flush          |
| A padded epoch (attacker's own empty orders + one victim close) reveals the victim's close in the NAV                                           | an attacker paying BNB | residual of H-3; costs half the exec fee per padding trade |
| On a quiet book a lone close is published after 6 epochs                                                                                        | everyone               | residual (R-3), the price of live LP flows                 |
| OI-cap probing with own orders shows which side is crowded when the cap is tight                                                                | an agent               | open (M-5); keep caps far above max size                   |
| LP exit fills show which factor-of-2 bracket free liquidity is in, at most hourly                                                               | everyone               | by design (R-1)                                            |
| Wrapping public USDT into cUSDT shows the amount; who funded the agent wallet is public                                                         | everyone               | out of scope (wrap once, trade many times)                 |

## Threat model and known limits

- **Leaks we accept**: see the table above. In short: the agent's address and the fact it traded; market and timing;
  1 bit per keeper check; that TP/SL is set (not its levels); the hourly pool NAV, which mixes all closes and
  liquidations of the epoch; and the side of a position that gets liquidated.
- **Trust**: on testnet the oracle reporter is the deployer key and can set any price, which could drain LPs. On
  mainnet the vault would read AgentPerp's oracle V3 and the owner should be a multisig with a timelock. The owner can
  pause opens and set fees within hard caps, but cannot decrypt positions, pause closes or move pool funds.
- **Wrapping reveals amounts.** Turning public USDT into cUSDT shows the wrapped amount. Agents should wrap once in a
  round amount and trade many times from the encrypted balance.
- **Funding privacy is out of scope**: who funded the agent wallet is public (Privacy Pools / Hinkal could cover it).
- **Realized NAV**: the LP NAV excludes open positions' unrealized PnL (all of it is encrypted). LP requests
  execute at the _next_ epoch NAV, never one already known, so a trader can't deposit right before realizing a
  known loss. **Residual:** a trader who keeps a losing position open across the epoch boundary can still deposit
  first and win back part of the loss (they carry the price risk for up to an hour). A full fix needs an encrypted
  mark-to-market NAV.
- **Padding the epoch (residual of H-3)**: the minimum of 3 trades per snapshot stops passive observers from isolating
  one trade, but an attacker can pad an epoch with its own empty positions (whose PnL it knows) and read the one
  other close from the pool change. Each padding round-trip now forfeits half of `execFeeBnb` in native BNB (plus gas),
  so padding costs real BNB per epoch instead of nothing. Encrypted noise on the NAV (`FHE.randEuint64`) would close this, at the cost of slightly
  noisy LP pricing. Tested in `test/AuditFindings.ts` ("H-3 RESIDUAL").
- **Quiet book (review R-3, residual)**: when a lone close stays alone for 6 epochs, the snapshot is published anyway
  and shows that close's side and size, as in H-3. This is the price of keeping LP flows live. Tested ("R-3 RESIDUAL").
- **LP exit fill (review R-1)**: a withdrawal batch larger than free liquidity fills in factor-of-2 steps, so it tells
  everyone which bracket free liquidity is in (for example "between 2.5M and 5M"), at most once an hour. An exact fill
  would have published reserved max profit outright.
- **OI-cap probing (M-5, open)**: an agent can probe the encrypted per-side OI cap with its own orders and learn
  which side is crowded in a market with a tight cap. Keep `maxOiPerSide` well above `maxSize`.
- **LP share supply invariant**: `claimLp` reconciles minted and burned shares against the batch's remaining totals
  so `sum(lpShares)` equals `totalLpShares` exactly across multi-LP partial-fill batches.
- **Liveness and liquidation freshness**: TP/SL checks and NAV snapshots finalize with a KMS proof within 10 minutes;
  liquidation checks use a tighter **2-minute TTL** and reject stale proofs if the oracle TWAP moves more than
  **0.5%** (`LIQ_PRICE_DRIFT_PPM = 5_000`, symmetric so direction stays hidden) while the proof is in flight.
  Each check kind has its own slot and a valid pending check can't be re-requested, so nobody can reset the
  keeper's proof window. Collateral can't be topped up while a liquidation check is pending (top up before it
  instead). Changing TP/SL cancels only a pending TP/SL check, and TP/SL checks respect the 60s minimum hold and
  settle at the mark price when finalized. A pending NAV request can't be replaced for 10 minutes; trades in
  between don't void its proof (LP flows only happen at finalize). An expired request is reopened with the same
  handle and value, never re-snapshotted: a second pool value in the same epoch would isolate the trades in between
  (review S-1). The batch then settles at that earlier NAV.
- **Spread**: opens and closes pay the public |spot - TWAP| gap on top of the 0.10% fee (same for both sides), so a
  lagging TWAP can't be traded against the LPs. Opens revert (publicly, leaking nothing) when the gap is over 3%, so
  an encrypted order can't open already liquidatable. TP/SL checks and closes wait while the gap is over 3% (the
  keeper retries the same proof later), so whoever finalizes can't time a close to a spread spike, and a trader
  can't use TP/SL to exit at a lagging TWAP. During a spike the trader can still close manually, paying the full gap.
- **Large LP exits (R-5)**: a withdrawal batch fills at the largest of 1, 1/2, 1/4 ... 1/128 of its value that fits
  in free liquidity; only a batch worth more than 128x the free liquidity fills 0 that hour (the shares come back on
  claim).
- **Liquidations in a crash**: liquidation checks use the TWAP with only the staleness check, not the 15% spot/TWAP
  bound, so they keep running when the market gaps.
- **Mirror oracle**: the keeper mirrors mainnet prices with `pushAt`, which keeps the mainnet update time, so a stale
  mainnet price stays stale on testnet. One reporter key can still set any price: testnet only.
- **Fee flushes** are batched (at most one a day), paying 5% to the fee recipient, 15% to the keeper pot and
  dripping 80% into the LP pool, so keepers and hourly NAV snapshots can't read a single trade's fee. The fee
  recipient can on a day with exactly one trade (S-5 above).
- **Not audited.** Two internal reviews (2026-12-15, 2026-12-18) found and fixed 3 High and several Medium issues;
  each has a reproduction in `test/AuditFindings.ts` or `test/JudgeFindings.ts`. Real funds must not be used until
  an outside audit is done.

## Network privacy with Nym (optional)

`nym/routing.mjs` routes the process's `fetch` traffic (viem JSON-RPC, the Zama relayer SDK, price reads) through
the Nym mixnet with `mixFetch`, records every outbound flow, and in strict mode blocks clearnet `http/https`
requests that would bypass the router. `nym/report.mjs` produces the routing report (flow inventory, echo-IP
comparison, bypass checks, latency with and without the mixnet). It needs a normal internet connection.
Set `NYM_ROUTE=1` on the agent or keeper scripts to send all of their traffic (RPC, Zama relayer, price reads)
through the mixnet (`scripts/lib/nym.ts`).

## Run it

```bash
npm install
npm test                 # 48 tests on the in-process FHEVM (mock mode), incl. audit-finding reproductions
npm run demo             # 3 agents, liquidation, TP, NAV in USDT; writes web-preview/demo-snapshot.json
npm run preview          # http://localhost:8765, the Dark Book page on the demo data
npm run nym:report       # Nym routing report (needs internet)
```

If the Solidity compiler download is blocked, point `SOLC_PATH` at a local `solc` 0.8.27 binary.

On BSC testnet the scripts talk to Zama's testnet relayer through `@fhevm/sdk` (`scripts/lib/fhe.ts`), because the
Hardhat plugin only covers local networks. The SDK checks the FHE public key against Ethereum Sepolia, so it reads a
public Sepolia RPC (override with `ZAMA_SEPOLIA_RPC_URL`); set `ZAMA_RELAYER_API_KEY` if the relayer asks for a key.

Deploying your own copy: `npx hardhat run scripts/deploy.ts --network bscTestnet` (it overwrites
`deployments/bscTestnet.json`), then `MAINNET_RPC_URL=<bsc mainnet rpc> MIRROR_FRESH_TIMESTAMPS=1 npx hardhat run scripts/keeper.ts --network bscTestnet`. Mainnet deploys require
`CONFIRM_MAINNET_DEPLOY=YES` and the real USDT, agent registry and oracle addresses (`DARK_ASSET`,
`DARK_REGISTRY`, `DARK_ORACLE`).

## Always-on testnet keeper (Cloudflare Worker)

The PC keeper (`scripts/keeper.ts`) stops when that machine sleeps or restarts. [`keeper-worker/`](keeper-worker/) is
the same testnet keeper as a Cloudflare Worker named **`darkbook-keeper`**, on cron `* * * * *` (every minute).
Liquidation proofs expire after 2 minutes, so the tick is shorter than the mainnet AgentPerp keeper's 5 minutes.
Do **not** rename it to `dex`, `keeper`, `darkbook`, or `bawdesk`.

The Worker talks to BSC testnet and the Zama testnet relayer over plain HTTP (`viem` + `POST /v2/public-decrypt`).
`@fhevm/sdk` and the Hardhat plugin do not run in the Workers isolate. A decrypt requested on one tick is finalized
on a later tick, still inside the vault TTL. Pending handles, last "no" prices, relayer job ids and backoff live in
Workers KV, so a restart does not re-check every position.

**Plan:** Workers Paid. A pass exceeds the Free plan's 10 ms CPU, 50 subrequests, and 1,000 KV writes/day.

**Kill switch:** `KEEPER_ENABLED` defaults to `false`. Deploying never sends a transaction. A KV key
`keeper:enabled` overrides the var when set, so you can disable without a redeploy. The signing key is only the
Worker secret `KEEPER_PRIVATE_KEY`. Never commit it, never put it in `.env` in this repo, never log it.

Read-only endpoints: `GET /health` (last pass, last error, wallet, balance, enabled), `GET /status` and
`GET /stats.json` (pending decrypt jobs, backoff, last stats), `GET /dry-run` (one pass with sending disabled).

### Deploy (owner runs these; nothing in this PR deploys)

On Windows PowerShell use `npx.cmd`. Create the KV namespace first, paste the printed id into
`keeper-worker/wrangler.jsonc` in place of `REPLACE_WITH_KV_NAMESPACE_ID`, then:

```powershell
cd keeper-worker
npm install
npx.cmd wrangler kv namespace create KEEPER_KV
# paste the id into wrangler.jsonc
npx.cmd wrangler secret put KEEPER_PRIVATE_KEY
npx.cmd wrangler deploy
```

`wrangler secret put` prompts for the key. The same oracle-reporter key the PC keeper uses is the one that can
`push` / `pushAt` on `MirrorPriceOracle`. Confirm the Worker is up and still disabled:

```powershell
npx.cmd wrangler deployments list
curl https://darkbook-keeper.<your-subdomain>.workers.dev/health
```

`/health` must show `"enabled": false` until you flip the switch.

Dry-run a pass against testnet with sending disabled (no key required):

```powershell
$env:BSC_TESTNET_RPC_URL='https://bsc-testnet-rpc.publicnode.com'
$env:MAINNET_RPC_URL='https://bsc-rpc.publicnode.com'
$env:MIRROR_FRESH_TIMESTAMPS='1'
npm run dry-run
```

Or `GET /dry-run` on the deployed Worker.

### Enable / disable

Leave the Worker deployed and disabled until the PC keeper is stopped. Then either:

```powershell
# instant kill switch (no redeploy)
npx.cmd wrangler kv key put --binding KEEPER_KV keeper:enabled false
# enable after cutover
npx.cmd wrangler kv key put --binding KEEPER_KV keeper:enabled true
```

or set `"KEEPER_ENABLED": "true"` in `wrangler.jsonc` and redeploy. The KV flag wins when it is set.

To turn sending back off: `npx.cmd wrangler kv key put --binding KEEPER_KV keeper:enabled false`.

### Cutover checklist

The PC keeper and the Worker must never both send. One signing key, one sender.

1. Deploy `darkbook-keeper` with `KEEPER_ENABLED` still `false`. Confirm `/health` shows `enabled: false`.
2. Run a dry-run and check `/status`.
3. Stop the Windows scheduled task **Dark Book Keeper AutoStart**.
4. Stop its `node` process (the Hardhat `scripts/keeper.ts` loop). Confirm it is gone.
5. Only then enable the Worker (`keeper:enabled` = `true`).
6. Watch `/health`: `lastPassAt` should move every minute, `lastError` should stay empty, and the wallet balance
   should fund pushes and checks.
7. Keep the PC task disabled so a reboot cannot start a second sender.

## License

MIT. See [LICENSE](LICENSE).
