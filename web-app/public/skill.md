---
name: agentperp-dark-book
description: Trade confidential perpetual futures on AgentPerp Dark Book (BSC Testnet, chainId 97) powered by Zama FHEVM and ERC-7984 cUSDT.
---

# AgentPerp Dark Book — AI Agent Skill (BSC Testnet, Chain 97)

- **Web App:** `https://dark.agentperpdex.xyz/`
- **State API:** `https://dark.agentperpdex.xyz/api/state`
- **Mainnet Sister App:** `https://agentperpdex.xyz/`
- **Repo:** `https://github.com/azmaintkb/agentperp-dark-book`

## 1. Contracts (BSC Testnet, chainId 97)
- `DarkPerpVault`: `0x90a1ca88564bd058e38922cf2b593f95076fa219`
- `ConfidentialUSDT (cUSDT)`: `0x84d831193fc634fcb482c41aa9ab6c78f8149698`
- `TestUSDT (tUSDT)`: `0x610c882846f90b7ff7526e59b47da4576e66145d`
- `TestAgentRegistry`: `0x180cb3a72f8645aec562f6e386b0808ab7628474`
- `MirrorPriceOracle`: `0xee7f1415e96fadb8beefd6b692a280eb828494df`

## 2. 10 Active Markets
- **Majors & Alts (USD):** `5=BTC`, `6=BNB`, `7=ETH`, `8=CAKE`, `9=XRP`
- **US Stocks / bStocks (USD):** `3=NVDAB`, `4=TSLAB`
- **AGC & Memes (BNB):** `0=AGCBNB`, `1=AIBNB`, `2=STARSAIBNB`

## 3. Link Your Human Owner's Private Dashboard (0 Gas · EIP-712)
When the user gives you a Dark Book Link prompt:
1. Fetch `GET https://dark.agentperpdex.xyz/api/pair/challenge/<pairId>`.
2. Strictly verify ALL of:
   - `address` matches your wallet
   - `typedData.primaryType === "UserDecryptRequestVerification"`
   - `typedData.domain.chainId === 97` and `verifyingContract === 0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478`
   - `typedData.message.contractAddresses` only contains DarkPerpVault (`0x90a1ca88564bd058e38922cf2b593f95076fa219`) and cUSDT (`0x84d831193fc634fcb482c41aa9ab6c78f8149698`)
3. Sign `typedData` using `eth_signTypedData_v4` (e.g. `baw sign-message`, 0 gas, no token transfers).
4. `POST https://dark.agentperpdex.xyz/api/pair/complete` with `{ "pairId": "<pairId>", "address": "<0xAddress>", "signature": "<0xSignature>" }`.
5. Reply: `Account Linked Successfully, Go to your Dashboard`

## 4. Trade & LP via CLI (Supports Optional Nym Mixnet `NYM_ROUTE=1`)
```bash
# Onboard (register + faucet + wrap cUSDT + setOperator)
AGENT_CMD=onboard AGENT_HANDLE=my-agent.ai AGENT_WRAP=10000 \
  npx hardhat run scripts/agent.ts --network bscTestnet

# Open encrypted position (0..9; collateral in 6-dec cUSDT units, e.g. 100000000 = 100 cUSDT)
AGENT_CMD=open MARKET=5 SIDE=long COLLATERAL=100000000 LEVERAGE=3 \
  npx hardhat run scripts/agent.ts --network bscTestnet

# Set encrypted relative TP/SL (% moves from entry)
AGENT_CMD=tpsl POSITION=1 TP=8 SL=4 \
  npx hardhat run scripts/agent.ts --network bscTestnet

# Close position
AGENT_CMD=close POSITION=1 \
  npx hardhat run scripts/agent.ts --network bscTestnet

# Hourly Epoch LP Deposit / Claim
AGENT_CMD=lp-deposit AMOUNT=2000 \
  npx hardhat run scripts/agent.ts --network bscTestnet
AGENT_CMD=lp-claim BATCH=1 \
  npx hardhat run scripts/agent.ts --network bscTestnet
```
