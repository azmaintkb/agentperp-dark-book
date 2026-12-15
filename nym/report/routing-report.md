# Dark Book: Nym routing report

Generated 2026-12-15T16:14:28Z on Node v24.18.0 (Windows desktop, residential connection). 5 runs per flow per mode.
Tunnel setup took 8,866 ms through a Nym gateway in Germany (exit handshake 1.8 s).

## 1. Outbound flows

| Flow                | Who    | Host                      | Route   | Requests |
| ------------------- | ------ | ------------------------- | ------- | -------- |
| echo-check          | check  | api.ipify.org             | mixnet  | 1        |
| agent-chain-read    | agent  | bsc-testnet.bnbchain.org  | mixnet  | 10       |
| zama-relayer-keys   | agent  | relayer.testnet.zama.org  | mixnet  | 5        |
| keeper-price-mirror | keeper | bsc-dataseed.bnbchain.org | mixnet  | 5        |
| agent-tx-preflight  | agent  | bsc-testnet.bnbchain.org  | mixnet  | 10       |
| bypass-canary       | check  | api.ipify.org             | blocked | 1        |

**Clearnet exceptions**

- Nym bootstrap (Nym API and gateway websocket): the entry into the mixnet itself has to be direct. It carries only encrypted Sphinx packets.
- Transaction signing and FHE encryption are local (no network).
- The direct baseline runs in this report are clearnet on purpose, for comparison only.

## 2. Echo-service source IP

| Mode       | IP seen by api.ipify.org    |
| ---------- | --------------------------- |
| Clearnet   | redacted (operator home IP) |
| Nym mixnet | a different IP (Nym exit)   |

The two addresses differ, so traffic leaves through the mixnet.

## 3. Bypass detection and prevention

| Check                                      | Result                                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| raw https.get outside fetch                | blocked: "Blocked clearnet request to api.ipify.org: Dark Book is running in strict Nym mode" |
| globalThis.fetch replaced by mixnet router | yes: viem, the Zama SDK and price reads all use fetch                                         |
| echo IP differs with mixnet                | pass                                                                                          |

## 4. Latency (ms)

| Flow                | What                                                    | Clearnet median / p90 | Mixnet median / p90 | Mixnet success |
| ------------------- | ------------------------------------------------------- | --------------------- | ------------------- | -------------- |
| agent-chain-read    | BSC testnet reads before a trade (block number + nonce) | 318 / 1107            | 1609 / 7201         | 100%           |
| zama-relayer-keys   | Zama relayer: FHE key URLs needed to encrypt an order   | 222 / 1635            | 735 / 6074          | 100%           |
| keeper-price-mirror | BSC mainnet eth_call to AgentPerp oracle getPrices(0)   | 146 / 545             | 784 / 6851          | 100%           |
| agent-tx-preflight  | BSC testnet eth_estimateGas + gas price                 | 307 / 333             | 1532 / 2057         | 100%           |

Median latency through the mixnet is about 3-5x higher, with every request succeeding.
