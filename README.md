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

> **Status (BSC Testnet, chainId 97 — Hackathon Demo Only, Not Audited for Mainnet Real Funds):**
>
> - **Live Web App:** [https://dark.agentperpdex.xyz/](https://dark.agentperpdex.xyz/) (linked from [agentperpdex.xyz](https://agentperpdex.xyz/) via the topbar `Public · Mainnet | Privacy · Testnet` switch)
> - **Verified Patched BSC Testnet Contracts ([`deployments/bscTestnet.json`](deployments/bscTestnet.json), 10 Markets, `24,496 B`, `0` non-immutable bytecode diffs vs. `main`):**
>   - `DarkPerpVault`: [`0x90a1ca88564bd058e38922cf2b593f95076fa219`](https://testnet.bscscan.com/address/0x90a1ca88564bd058e38922cf2b593f95076fa219) ([Sourcify `exact_match`](https://repo.sourcify.dev/97/0x90a1ca88564bd058e38922cf2b593f95076fa219))
>   - `ConfidentialUSDT (cUSDT)`: [`0x84d831193fc634fcb482c41aa9ab6c78f8149698`](https://testnet.bscscan.com/address/0x84d831193fc634fcb482c41aa9ab6c78f8149698) ([Sourcify `exact_match`](https://repo.sourcify.dev/97/0x84d831193fc634fcb482c41aa9ab6c78f8149698))
>   - `MirrorPriceOracle`: [`0xee7f1415e96fadb8beefd6b692a280eb828494df`](https://testnet.bscscan.com/address/0xee7f1415e96fadb8beefd6b692a280eb828494df)
>   - `TestUSDT (100K Faucet)`: [`0x610c882846f90b7ff7526e59b47da4576e66145d`](https://testnet.bscscan.com/address/0x610c882846f90b7ff7526e59b47da4576e66145d)
>   - `TestAgentRegistry`: [`0x180cb3a72f8645aec562f6e386b0808ab7628474`](https://testnet.bscscan.com/address/0x180cb3a72f8645aec562f6e386b0808ab7628474)
> - **Verified Live Open Position (`#1`, `BTC`, agent `dark-deployer`):**
>   - Open tx (Block `#149159822`): [`0x63e13c3e…1a446eb`](https://testnet.bscscan.com/tx/0x63e13c3ea35e01d6a87191093d5e40b984ad320c6f2bd30ce8a8ead341a446eb)
>   - Encrypted TP/SL tx (Block `#149159869`): [`0x5fbe5bbf…703fffb`](https://testnet.bscscan.com/tx/0x5fbe5bbf19b73d6a341027a78f2cefffaf5dfe27cb7bcb0be267852e8703fffb)
>   - **Public chain view (`getPosition(1)`):** `marketId=5 (BTC)`, `entryPrice=$44,849.35`, `isLong=0x0a4e9408…610000`, `size=0x6da86307…610500`, `collateral=0x2ff6d292…610500`, `tpPpm=0xa609ae3f…610500`, `slPpm=0xdd45a047…610500`
>   - **Owner Zama KMS view (`AGENT_CMD=show POSITION=1`):** `OPEN LONG · size 300.00 cUSDT · margin 99.46 cUSDT (after 0.54 cUSDT open fee) · TP +8% / SL -4%`
> - **Verified Full-Loop Keeper TP/SL Close (`#12`, `BTC`, live mainnet TWAP tick + Zama KMS proof):**
>   - **1. Open Position** (Block `#149235613`, entry `$45,472.53` mirrored via [`0xc613b6c1…010e0`](https://testnet.bscscan.com/tx/0xc613b6c15483784a671fada5bc5f14072a8425a47e39cf6cdfcfb5d7527010e0)): [`0xe54a41ac…406c5e0`](https://testnet.bscscan.com/tx/0xe54a41acb0f87e25a956bfd5bf376885e8e66816051e314efb8075849406c5e0)
>   - **2. Set Encrypted TP/SL** (Block `#149235663`): [`0x13298f13…8926a29`](https://testnet.bscscan.com/tx/0x13298f13f5bb5981c6feb0858e489178b4c38ab7527d1a9b0c317ba658926a29)
>   - **3. Blind Keeper `requestTriggerCheck(12)`** (Block `#149235771`, after live mainnet BTC TWAP moved `+400 ppm` to `$45,490.73` via [`0xd52edba1…f50ba6`](https://testnet.bscscan.com/tx/0xd52edba124baf42a48b5c17a5a1e9ce2c44e7efb9ede0d26ea82e0fc31f50ba6)): [`0x4761eff5…6854dd9a`](https://testnet.bscscan.com/tx/0x4761eff5cff9ae7075dfd7afbb9d91c5aeffb7b9225fcab37485d1d66854dd9a) → emits 1-bit `ebool` handle `0x63e533fd…610000`
>   - **4. Zama Gateway KMS Proof (`521 B`, `triggered=true`) + `finalizeTrigger(12, true, proof)`** (Block `#149235785`, on-chain `FHE.checkSignatures` + encrypted `cUSDT` settlement): [`0xf6419ac3…bebe5f85`](https://testnet.bscscan.com/tx/0xf6419ac30c4cd8aa6182d8e52968b8ea8bc928aae76e64a98e1009c5bebe5f85)
> - **Privacy claim (honest scope):** **Position fields (direction, size, collateral, leverage, TP/SL, per-side OI) are encrypted on-chain with Zama FHEVM.** Oracle prices and hourly epoch LP NAV remain public (see **Quiet-Market NAV Exception** below). Live mainnet `agentperpdex.xyz` and real `$AGC` funds are completely untouched.

### Side-by-Side Proof: Public Chain View vs. Owner Zama KMS View (Position `#12`)

| Field | What an Outsider Sees On-Chain (`getPosition(12)` / BscScan) | What the Owner Decrypts via Zama KMS (`dark-deployer`) |
| --- | --- | --- |
| Status & Market | `CLOSED` (`isOpen=false`) · `BTC` (`marketId=5`) | `CLOSED` via keeper `finalizeTrigger` · `BTC` |
| Entry / Exit TWAP | `$45,472.53` → `$45,490.73` (`+400 ppm` live mainnet tick) | `$45,472.53` → `$45,490.73` |
| Side | Ciphertext `0x47a646fd…610000` (`ebool`) | `LONG` (`2×` leverage) |
| Notional Size | Ciphertext `0x7276c356…610500` (`euint64`) | `200.000000 cUSDT` |
| Net Collateral | Ciphertext `0x09a0f512…610500` (`euint64`) | `98.760000 cUSDT` (`100.00` gross minus `1.24` open fee + spread) |
| TP / SL Levels | Ciphertexts `0xfbb6c836…610500` / `0x6f8b8aef…610500` | `5 ppm` TP / `5 ppm` SL (relative % moves) |
| Keeper Check Reveal | **1 bit only:** `0x63e533fd…610000` → `true` (`521 B` KMS proof; hides TP vs SL, side, size) | Confirmed TP hit (`+400 ppm >= 5 ppm`) |
| Wallet Balance & Payout | ERC-7984 encrypted handles only (no plaintext transfer amount) | `9,900.00` → `9,800.00` (open) → **`9,897.700000 cUSDT`** (`97.70` payout, `-2.30` net incl. open/close fees + spread) |
| Quiet-Market Caveat | Next epoch NAV snapshot (if this is the lone close after quiet-epoch delay) can bound net pool delta | Explicitly disclosed — NAV snapshots batch closes and delay up to 6 epochs when fewer than 3 closes occur |

## What is encrypted, and who can decrypt it

| Data                                        | On-chain                                       | Who can decrypt                          |
| ------------------------------------------- | ---------------------------------------------- | ---------------------------------------- |
| Agent address, market, open/close time      | public                                         | everyone                                 |
| Entry price (oracle TWAP at open)           | public                                         | everyone                                 |
| Direction (long/short)                      | `ebool`                                        | the agent + wallets it grants            |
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

## Threat model and known limits

- **Leaks we accept**: the agent's address and the fact it traded; market and timing; 1 bit per keeper check;
  that TP/SL is set (not its levels); the hourly pool NAV, which mixes all closes and liquidations of the epoch.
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
- **Liveness & Liquidation Freshness**: TP/SL checks and NAV snapshots finalize with a KMS proof within 10 minutes; liquidation checks use a tighter **2-minute TTL** and reject stale proofs if the oracle TWAP moves more than **0.5%** (`LIQ_PRICE_DRIFT_PPM = 5_000`, symmetric so direction stays hidden) while the proof is in flight.
- **LP Share Supply Invariant**: `claimLp` reconciles minted and burned shares against the batch's remaining totals so `sum(lpShares)` equals `totalLpShares` exactly across multi-LP partial-fill batches.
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
  dripping 80% into the LP pool, so neither the fee recipient, keepers nor hourly NAV snapshots can read a single
  trade's fee.
- **Not audited.** Real funds must not be used until a review is done.

## Network privacy with Nym (optional)

`nym/routing.mjs` routes the process's `fetch` traffic (viem JSON-RPC, the Zama relayer SDK, price reads) through
the Nym mixnet with `mixFetch`, records every outbound flow, and in strict mode blocks clearnet `http/https`
requests that would bypass the router. `nym/report.mjs` produces the routing report (flow inventory, echo-IP
comparison, bypass checks, latency with and without the mixnet). It needs a normal internet connection.

## Run it

```bash
npm install
npm test                 # 44 tests on the in-process FHEVM (mock mode), incl. audit-finding reproductions
npm run demo             # 3 agents, liquidation, TP, NAV in USDT; writes web-preview/demo-snapshot.json
npm run preview          # http://localhost:8765, the Dark Book page on the demo data
npm run nym:report       # Nym routing report (needs internet)
```

If the Solidity compiler download is blocked, point `SOLC_PATH` at a local `solc` 0.8.27 binary.

On BSC testnet the scripts talk to Zama's testnet relayer through `@fhevm/sdk` (`scripts/lib/fhe.ts`), because the
Hardhat plugin only covers local networks. The SDK checks the FHE public key against Ethereum Sepolia, so it reads a
public Sepolia RPC (override with `ZAMA_SEPOLIA_RPC_URL`); set `ZAMA_RELAYER_API_KEY` if the relayer asks for a key.

Deploying: `npx hardhat run scripts/deploy.ts --network bscTestnet`, then `npx hardhat run scripts/keeper.ts --network bscTestnet`. Mainnet deploys require
`CONFIRM_MAINNET_DEPLOY=YES` and the real USDT, agent registry and oracle addresses (`DARK_ASSET`,
`DARK_REGISTRY`, `DARK_ORACLE`).
