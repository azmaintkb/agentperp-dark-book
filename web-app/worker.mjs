// Cloudflare Edge Worker for AgentPerp Dark Book (https://dark.agentperpdex.xyz)
// Endpoints:
//  - GET  /api/state                  -> cached BSC Testnet state + real BSC Mainnet .ai handles + live event feed
//  - GET  /api/chart?marketId=0..9    -> 24H sparkline points (agentperpdex.xyz for crypto, GeckoTerminal for V3 USD pools)
//  - GET  /api/resolve-agent?q=...    -> resolves Binance .ai handle (BSC Mainnet 0x60B9...022F) or 0x address
//  - POST /api/pair/create            -> stores Zama EIP-712 decryption permit challenge for zero-code .ai Agent-Link
//  - GET  /api/pair/challenge/:pairId -> agent fetches exact EIP-712 typedData to sign (0 gas, chainId 97)
//  - POST /api/pair/complete          -> agent submits signed permit; browser auto-unlocks & decrypts via Zama KMS
//  - GET  /api/pair/status/:pairId    -> browser polls completion (Bearer pollSecret)

import { createPublicClient, http, parseAbi, parseAbiItem, decodeEventLog, getAddress, isAddress, verifyTypedData } from 'viem';
import { bscTestnet } from 'viem/chains';

const CHAIN_ID = 97;
const PAIR_TTL_SEC = 900;
const CANONICAL_ORIGIN = 'https://dark.agentperpdex.xyz';
const ALLOWED_PAIR_ORIGINS = new Set(['https://dark.agentperpdex.xyz', 'https://darkbook.agentperp.workers.dev']);
const ZAMA_GATEWAY_DECRYPTION = '0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478';

const TESTNET_RPCS = [
  'https://bsc-testnet-rpc.publicnode.com',
  'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
  'https://data-seed-prebsc-2-s1.bnbchain.org:8545',
];

const MAINNET_RPCS = [
  'https://bsc-dataseed1.defibit.io',
  'https://bsc-dataseed.bnbchain.org',
  'https://bsc-rpc.publicnode.com',
];

const ADDR = {
  asset: '0x610c882846f90b7ff7526e59b47da4576e66145d',
  registry: '0x180cb3a72f8645aec562f6e386b0808ab7628474',
  oracle: '0xee7f1415e96fadb8beefd6b692a280eb828494df',
  cToken: '0x84d831193fc634fcb482c41aa9ab6c78f8149698',
  vault: '0x90a1ca88564bd058e38922cf2b593f95076fa219',
  mainnetAiRegistry: '0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F',
};

const MARKET_POOLS = {
  0: { kind: 'agentperp', category: 'meme', pool: '0xe56041cddbb46db01c67b7a62684f428a04db8c6' }, // AGCBNB
  1: { kind: 'agentperp', category: 'meme', pool: '0x6c3d8b927b8c38d5907ae64b17804871c97cef97' }, // AIBNB
  2: { kind: 'agentperp', category: 'meme', pool: '0x38fbdd5ce58a73de08e670ad114b2a78c4298956' }, // STARSAIBNB
  3: { kind: 'gecko', category: 'stock', pool: '0x8fb4243b553ac29ba088acf00b9b7da24bd6690c' }, // NVDAB
  4: { kind: 'gecko', category: 'stock', pool: '0xb0f5e5400e8f0f7c242f2b7740c004f020579c41' }, // TSLAB
  5: { kind: 'gecko', category: 'major', pool: '0x46cf1cf8c69595804ba91dfdd8d6b960c9b0a7c4' }, // BTC
  6: { kind: 'gecko', category: 'major', pool: '0x36696169c63e42cd08ce11f5deebbcebae652050' }, // BNB
  7: { kind: 'gecko', category: 'major', pool: '0xbe141893e4c6ad9272e8c04bab7e6a10604501a5' }, // ETH
  8: { kind: 'gecko', category: 'major', pool: '0x7f51c8aaa6b0599abd16674e2b17fec7a9f674a1' }, // CAKE
  9: { kind: 'gecko', category: 'major', pool: '0x71f5a8f7d448e59b1ede00a19fe59e05d125e742' }, // XRP
};

const VAULT_ABI = parseAbi([
  'function marketCount() view returns (uint256)',
  'function positionCount() view returns (uint256)',
  'function totalLpShares() view returns (uint256)',
  'function lastNav() view returns (uint64)',
  'function lastNavAt() view returns (uint256)',
  'function lastNavEpoch() view returns (uint256)',
  'function currentBatch() view returns (uint256)',
  'function navPending() view returns (bool)',
  'function tradesSinceSnapshot() view returns (uint256)',
  'function execFeeBnb() view returns (uint256)',
  'function getMarket(uint256) view returns (bool,bool,uint32,uint64,uint64,uint64,string)',
  'function getPosition(uint256) view returns (address,uint32,uint64,bool,bool,uint256,bytes32,bytes32,bytes32,bytes32,bytes32,bytes32)',
  'function lpBatch(uint256) view returns ((uint64 depositUnits, uint64 withdrawShares, bool settled, uint64 nav, uint64 paidUnits, uint96 keeperFee, uint256 mintedShares, uint256 burnedShares))',
]);

const VAULT_EVENTS = [
  parseAbiItem('event PositionOpened(uint256 indexed positionId, uint256 indexed marketId, address indexed trader, uint256 entryPrice)'),
  parseAbiItem('event PositionClosed(uint256 indexed positionId, address indexed trader, uint256 exitPrice, uint8 reason)'),
  parseAbiItem('event PositionLiquidated(uint256 indexed positionId, address indexed trader, address indexed keeper, uint256 price)'),
  parseAbiItem('event CheckRequested(uint256 indexed positionId, uint8 kind, bytes32 handle, uint256 price)'),
  parseAbiItem('event CheckFinalized(uint256 indexed positionId, uint8 kind, bool result)'),
  parseAbiItem('event NavPublished(uint256 indexed batchId, uint64 nav, uint64 paidUnits)'),
  parseAbiItem('event LpDepositRequested(uint256 indexed batchId, address indexed lp, uint256 amount)'),
  parseAbiItem('event LpWithdrawRequested(uint256 indexed batchId, address indexed lp, uint256 shares)'),
];

const ORACLE_ABI = parseAbi(['function getPrices(uint256) view returns (uint256,uint256,uint256)']);
const REGISTRY_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function handleOf(address) view returns (string)',
  'function ownerOfHandle(string) view returns (address)',
]);

const PUBLIC_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function pairCorsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allow = ALLOWED_PAIR_ORIGINS.has(origin) ? origin : CANONICAL_ORIGIN;
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    Vary: 'Origin',
  };
}

function jsonRes(data, status = 200, extraHeaders = {}, cors = PUBLIC_CORS) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...cors,
      ...extraHeaders,
    },
  });
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function validateZamaPermitTypedData(td) {
  if (!td || typeof td !== 'object') return 'Missing typedData.';
  if (td.primaryType !== 'UserDecryptRequestVerification') return 'Only Zama UserDecryptRequestVerification permits are allowed.';
  const d = td.domain;
  if (!d || d.name !== 'Decryption' || String(d.version) !== '1') return 'Invalid Zama EIP-712 domain.';
  if (Number(d.chainId) !== CHAIN_ID) return 'Permit chainId must be BSC Testnet (97).';
  if (!isAddress(String(d.verifyingContract || '')) || getAddress(d.verifyingContract) !== getAddress(ZAMA_GATEWAY_DECRYPTION)) {
    return 'Invalid Zama verifyingContract.';
  }
  const m = td.message;
  if (!m || typeof m !== 'object') return 'Missing permit message.';
  if (!Array.isArray(m.contractAddresses) || m.contractAddresses.length === 0 || m.contractAddresses.length > 2) {
    return 'Invalid contractAddresses list.';
  }
  const allowedContracts = new Set([getAddress(ADDR.vault), getAddress(ADDR.cToken)]);
  for (const c of m.contractAddresses) {
    if (!isAddress(String(c || '')) || !allowedContracts.has(getAddress(c))) {
      return 'Permit contractAddresses must be DarkPerpVault / cUSDT only.';
    }
  }
  const dur = Number(m.durationDays);
  if (!Number.isFinite(dur) || dur < 1 || dur > 30) return 'Permit durationDays must be 1..30.';
  const nowSec = Math.floor(Date.now() / 1000);
  const start = Number(m.startTimestamp);
  if (!Number.isFinite(start) || Math.abs(start - nowSec) > 600) return 'Permit startTimestamp out of range.';
  if (typeof m.publicKey !== 'string' || !/^0x[0-9a-fA-F]{40,2048}$/.test(m.publicKey)) return 'Invalid transport publicKey.';
  const tFields = td.types?.UserDecryptRequestVerification;
  if (!Array.isArray(tFields) || tFields.length < 4) return 'Invalid Zama permit types.';
  return null;
}

function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function readMainnetAiHandle(addr) {
  for (const rpc of MAINNET_RPCS) {
    try {
      const mc = createPublicClient({ transport: http(rpc, { timeout: 5_000 }) });
      const bal = await mc.readContract({
        address: ADDR.mainnetAiRegistry,
        abi: REGISTRY_ABI,
        functionName: 'balanceOf',
        args: [addr],
      });
      if (bal > 0n) {
        const h = await mc
          .readContract({
            address: ADDR.mainnetAiRegistry,
            abi: REGISTRY_ABI,
            functionName: 'handleOf',
            args: [addr],
          })
          .catch(() => '');
        return { isMainnetAi: true, handle: h ? (h.endsWith('.ai') ? h : `${h}.ai`) : '' };
      }
      return { isMainnetAi: false, handle: '' };
    } catch {
      // try next RPC
    }
  }
  return { isMainnetAi: false, handle: '' };
}

async function readTestnetHandle(addr) {
  for (const rpc of TESTNET_RPCS) {
    try {
      const tc = createPublicClient({ transport: http(rpc, { timeout: 5_000 }) });
      const h = await tc
        .readContract({
          address: ADDR.registry,
          abi: REGISTRY_ABI,
          functionName: 'handleOf',
          args: [addr],
        })
        .catch(() => '');
      return String(h || '');
    } catch {
      // try next RPC
    }
  }
  return '';
}

async function resolveAgentQuery(raw) {
  const q = String(raw || '').trim();
  if (!q) return { ok: false, error: 'EMPTY_QUERY' };
  if (isAddress(q)) {
    const address = getAddress(q);
    const ai = await readMainnetAiHandle(address);
    const handle = ai.handle || (await readTestnetHandle(address));
    return { ok: true, address, handle, isMainnetAi: ai.isMainnetAi };
  }
  const clean = q.toLowerCase().replace(/^@/, '');
  const candidates = clean.endsWith('.ai') ? [clean, clean.slice(0, -3)] : [clean, `${clean}.ai`];
  for (const rpc of MAINNET_RPCS) {
    try {
      const mc = createPublicClient({ transport: http(rpc, { timeout: 6_000 }) });
      for (const name of candidates) {
        const owner = await mc
          .readContract({
            address: ADDR.mainnetAiRegistry,
            abi: REGISTRY_ABI,
            functionName: 'ownerOfHandle',
            args: [name],
          })
          .catch(() => '0x0000000000000000000000000000000000000000');
        if (owner && owner !== '0x0000000000000000000000000000000000000000') {
          const address = getAddress(owner);
          const ai = await readMainnetAiHandle(address);
          return {
            ok: true,
            address,
            handle: ai.handle || (clean.endsWith('.ai') ? clean : `${clean}.ai`),
            isMainnetAi: true,
          };
        }
      }
      break;
    } catch {
      // try next rpc
    }
  }
  // Fallback: check BSC Testnet TestAgentRegistry handles (e.g. dark-deployer, vortex-btc)
  for (const rpc of TESTNET_RPCS) {
    try {
      const tc = createPublicClient({ transport: http(rpc, { timeout: 6_000 }) });
      for (const name of candidates) {
        const owner = await tc
          .readContract({
            address: ADDR.registry,
            abi: REGISTRY_ABI,
            functionName: 'ownerOfHandle',
            args: [name],
          })
          .catch(() => '0x0000000000000000000000000000000000000000');
        if (owner && owner !== '0x0000000000000000000000000000000000000000') {
          const address = getAddress(owner);
          return { ok: true, address, handle: name, isMainnetAi: false };
        }
      }
      break;
    } catch {
      // try next rpc
    }
  }
  return { ok: false, error: 'HANDLE_NOT_FOUND', message: `No .ai or testnet agent found for "${q}".` };
}

async function fetchRecentEvents(pc, latestBlock, nowSec) {
  const logs = [];
  const chunk = 9000n;
  const scans = [];
  for (let i = 0; i < 5; i++) {
    const toBlock = latestBlock - BigInt(i) * chunk;
    if (toBlock <= 0n) break;
    const fromBlock = toBlock > chunk ? toBlock - chunk + 1n : 0n;
    scans.push(
      pc
        .getLogs({
          address: ADDR.vault,
          fromBlock,
          toBlock,
        })
        .catch(() => []),
    );
  }
  const res = await Promise.all(scans);
  for (const arr of res) logs.push(...arr);
  logs.sort((a, b) => Number((b.blockNumber || 0n) - (a.blockNumber || 0n)));

  const parsed = [];
  for (const lg of logs) {
    try {
      const d = decodeEventLog({ abi: VAULT_EVENTS, data: lg.data, topics: lg.topics });
      const bn = Number(lg.blockNumber || 0n);
      const rawTs = lg.blockTimestamp ? Number(BigInt(lg.blockTimestamp)) : 0;
      const ts = rawTs > 0 ? rawTs : Math.max(0, Math.round(nowSec - (Number(latestBlock) - bn) * 0.75));
      const a = d.args || {};

      if (d.eventName === 'PositionOpened') {
        parsed.push({
          kind: 'OPEN',
          cls: 'long',
          ref: `#${a.positionId}`,
          marketId: Number(a.marketId),
          actor: getAddress(a.trader),
          detail: 'Encrypted side / size / margin',
          price: a.entryPrice.toString(),
          ts,
          tx: lg.transactionHash,
        });
      } else if (d.eventName === 'PositionClosed') {
        parsed.push({
          kind: Number(a.reason) === 2 ? 'TP/SL CLOSE' : 'CLOSE',
          cls: 'amber',
          ref: `#${a.positionId}`,
          marketId: null,
          actor: getAddress(a.trader),
          detail: 'Encrypted payout (cUSDT)',
          price: a.exitPrice.toString(),
          ts,
          tx: lg.transactionHash,
        });
      } else if (d.eventName === 'PositionLiquidated') {
        parsed.push({
          kind: 'LIQUIDATED',
          cls: 'short',
          ref: `#${a.positionId}`,
          marketId: null,
          actor: getAddress(a.trader),
          detail: '1-bit KMS proof · Keeper paid',
          price: a.price.toString(),
          ts,
          tx: lg.transactionHash,
        });
      } else if (d.eventName === 'CheckFinalized') {
        const k = Number(a.kind) === 1 ? 'LIQ CHECK' : 'TP/SL CHECK';
        parsed.push({
          kind: k,
          cls: a.result ? 'short' : '',
          ref: `#${a.positionId}`,
          marketId: null,
          actor: null,
          detail: `1-bit KMS: ${a.result ? 'TRUE' : 'FALSE'}`,
          price: null,
          ts,
          tx: lg.transactionHash,
        });
      } else if (d.eventName === 'NavPublished') {
        parsed.push({
          kind: 'EPOCH NAV',
          cls: 'long',
          ref: `Batch #${a.batchId}`,
          marketId: null,
          actor: null,
          detail: `NAV ${(Number(a.nav) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 0 })} cUSDT`,
          price: null,
          ts,
          tx: lg.transactionHash,
        });
      } else if (d.eventName === 'LpDepositRequested') {
        parsed.push({
          kind: 'LP DEPOSIT',
          cls: 'long',
          ref: `Batch #${a.batchId}`,
          marketId: null,
          actor: getAddress(a.lp),
          detail: `+${(Number(a.amount) / 1e18).toLocaleString('en-US', { maximumFractionDigits: 0 })} tUSDT queued`,
          price: null,
          ts,
          tx: lg.transactionHash,
        });
      } else if (d.eventName === 'LpWithdrawRequested') {
        parsed.push({
          kind: 'LP WITHDRAW',
          cls: 'amber',
          ref: `Batch #${a.batchId}`,
          marketId: null,
          actor: getAddress(a.lp),
          detail: `${(Number(a.shares) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 0 })} shares queued`,
          price: null,
          ts,
          tx: lg.transactionHash,
        });
      }
    } catch {
      // ignore unrelated events
    }
    if (parsed.length >= 25) break;
  }
  return parsed;
}

async function fetchTestnetState() {
  let lastErr;
  for (const rpc of TESTNET_RPCS) {
    try {
      // Contract reads made together share one Multicall3 request. Sent one by one they need 50+ requests per page
      // load, growing with every position, and Cloudflare limits how many a Worker may make.
      const pc = createPublicClient({
        chain: bscTestnet,
        batch: { multicall: { batchSize: 100_000 } },
        transport: http(rpc, { timeout: 10_000, retryCount: 1 }),
      });
      const nowSec = Math.floor(Date.now() / 1000);
      const [
        blockNumber,
        marketCount,
        positionCount,
        totalLpShares,
        lastNav,
        lastNavAt,
        lastNavEpoch,
        currentBatch,
        navPending,
        tradesSinceSnapshot,
        execFeeBnb,
      ] = await Promise.all([
        pc.getBlockNumber(),
        pc.readContract({ address: ADDR.vault, abi: VAULT_ABI, functionName: 'marketCount' }),
        pc.readContract({ address: ADDR.vault, abi: VAULT_ABI, functionName: 'positionCount' }),
        pc.readContract({ address: ADDR.vault, abi: VAULT_ABI, functionName: 'totalLpShares' }),
        pc.readContract({ address: ADDR.vault, abi: VAULT_ABI, functionName: 'lastNav' }),
        pc.readContract({ address: ADDR.vault, abi: VAULT_ABI, functionName: 'lastNavAt' }),
        pc.readContract({ address: ADDR.vault, abi: VAULT_ABI, functionName: 'lastNavEpoch' }),
        pc.readContract({ address: ADDR.vault, abi: VAULT_ABI, functionName: 'currentBatch' }),
        pc.readContract({ address: ADDR.vault, abi: VAULT_ABI, functionName: 'navPending' }),
        pc.readContract({ address: ADDR.vault, abi: VAULT_ABI, functionName: 'tradesSinceSnapshot' }),
        pc.readContract({ address: ADDR.vault, abi: VAULT_ABI, functionName: 'execFeeBnb' }),
      ]);

      const mCount = Number(marketCount);
      const pCount = Number(positionCount);
      const [batch, marketList, recentEvents] = await Promise.all([
        pc.readContract({
          address: ADDR.vault,
          abi: VAULT_ABI,
          functionName: 'lpBatch',
          args: [currentBatch],
        }),
        Promise.all(
          Array.from({ length: mCount }, async (_, i) => {
            const m = await pc.readContract({
              address: ADDR.vault,
              abi: VAULT_ABI,
              functionName: 'getMarket',
              args: [BigInt(i)],
            });
            const oracleMarketId = Number(m[2]);
            const px = await pc
              .readContract({
                address: ADDR.oracle,
                abi: ORACLE_ABI,
                functionName: 'getPrices',
                args: [BigInt(oracleMarketId)],
              })
              .catch(() => [0n, 0n, 0n]);
            const spot = px[0];
            const twap = px[1];
            const diff = spot >= twap ? spot - twap : twap - spot;
            const spreadBps = twap > 0n ? Number((diff * 10000n) / twap) : 0;
            return {
              id: i,
              exists: m[0],
              paused: m[1],
              oracleMarketId,
              maxSize: m[3].toString(),
              maxOiPerSide: m[4].toString(),
              minCollateral: m[5].toString(),
              symbol: m[6],
              quoteUnit: oracleMarketId >= 10 ? 'USD' : 'BNB',
              category:
                MARKET_POOLS[i]?.category ||
                (oracleMarketId >= 20 ? 'major' : oracleMarketId >= 10 ? 'stock' : 'meme'),
              pool: MARKET_POOLS[i]?.pool || null,
              spot: spot.toString(),
              twap: twap.toString(),
              updatedAt: Number(px[2]),
              spreadBps,
            };
          }),
        ),
        fetchRecentEvents(pc, blockNumber, nowSec),
      ]);

      const startId = Math.max(1, pCount - 59);
      const posIds = [];
      for (let id = pCount; id >= startId; id--) posIds.push(id);

      const rawPositions = await Promise.all(
        posIds.map(async (id) => {
          const p = await pc.readContract({
            address: ADDR.vault,
            abi: VAULT_ABI,
            functionName: 'getPosition',
            args: [BigInt(id)],
          });
          return {
            id,
            trader: getAddress(p[0]),
            marketId: Number(p[1]),
            openedAt: Number(p[2]),
            isOpen: Boolean(p[3]),
            hasTrigger: Boolean(p[4]),
            entryPrice: p[5].toString(),
            handles: {
              isLong: p[6],
              size: p[7],
              collateral: p[8],
              maxProfit: p[9],
              tpPpm: p[10],
              slPpm: p[11],
            },
          };
        }),
      );

      // Resolve handles via Multicall3 (1 call on mainnet .ai Registry + 1 call on testnet TestAgentRegistry)
      const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
      const uniqueAddrs = [
        ...new Set([
          ...rawPositions.map((p) => p.trader),
          ...recentEvents.map((e) => e.actor).filter(Boolean),
        ]),
      ];
      const handleMap = {};
      if (uniqueAddrs.length) {
        const [testResults, mainnetResults] = await Promise.all([
          pc
            .multicall({
              multicallAddress: MULTICALL3,
              allowFailure: true,
              contracts: uniqueAddrs.map((addr) => ({
                address: ADDR.registry,
                abi: REGISTRY_ABI,
                functionName: 'handleOf',
                args: [addr],
              })),
            })
            .catch(() => []),
          (async () => {
            for (const mrpc of MAINNET_RPCS) {
              try {
                const mc = createPublicClient({ transport: http(mrpc, { timeout: 5_000 }) });
                return await mc.multicall({
                  multicallAddress: MULTICALL3,
                  allowFailure: true,
                  contracts: uniqueAddrs.flatMap((addr) => [
                    { address: ADDR.mainnetAiRegistry, abi: REGISTRY_ABI, functionName: 'balanceOf', args: [addr] },
                    { address: ADDR.mainnetAiRegistry, abi: REGISTRY_ABI, functionName: 'handleOf', args: [addr] },
                  ]),
                });
              } catch {
                // try next mainnet RPC
              }
            }
            return [];
          })(),
        ]);

        uniqueAddrs.forEach((addr, idx) => {
          const mBal = mainnetResults[idx * 2]?.status === 'success' ? mainnetResults[idx * 2].result : 0n;
          const mHandleRaw = mainnetResults[idx * 2 + 1]?.status === 'success' ? String(mainnetResults[idx * 2 + 1].result || '') : '';
          const tHandle = testResults[idx]?.status === 'success' ? String(testResults[idx].result || '') : '';
          if (mBal > 0n && mHandleRaw) {
            const mh = mHandleRaw.endsWith('.ai') ? mHandleRaw : `${mHandleRaw}.ai`;
            handleMap[addr.toLowerCase()] = { handle: mh, isMainnetAi: true };
          } else {
            handleMap[addr.toLowerCase()] = { handle: tHandle, isMainnetAi: false };
          }
        });
      }

      return {
        ok: true,
        chainId: CHAIN_ID,
        syncedAt: nowSec,
        blockNumber: Number(blockNumber),
        contracts: ADDR,
        collateral: { symbol: 'cUSDT', underlying: 'tUSDT', decimals: 6, unit: '1000000' },
        vault: {
          marketCount: mCount,
          positionCount: pCount,
          openPositionCount: rawPositions.filter((p) => p.isOpen).length,
          totalLpShares: totalLpShares.toString(),
          lastNav: lastNav.toString(),
          lastNavAt: Number(lastNavAt),
          lastNavEpoch: Number(lastNavEpoch),
          currentBatch: Number(currentBatch),
          navPending: Boolean(navPending),
          tradesSinceSnapshot: Number(tradesSinceSnapshot),
          execFeeBnb: execFeeBnb.toString(),
          batch: {
            depositUnits: batch.depositUnits.toString(),
            withdrawShares: batch.withdrawShares.toString(),
            settled: Boolean(batch.settled),
            keeperFee: batch.keeperFee.toString(),
          },
        },
        markets: marketList,
        positions: rawPositions.map((p) => {
          const meta = handleMap[p.trader.toLowerCase()] || { handle: '', isMainnetAi: false };
          return { ...p, handle: meta.handle, isMainnetAi: meta.isMainnetAi };
        }),
        events: recentEvents.map((e) => {
          const meta = e.actor ? handleMap[e.actor.toLowerCase()] || { handle: '', isMainnetAi: false } : null;
          return {
            ...e,
            handle: meta?.handle || '',
            isMainnetAi: Boolean(meta?.isMainnetAi),
          };
        }),
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('All BSC Testnet RPCs failed');
}

async function fetchChart(marketId) {
  const cfg = MARKET_POOLS[marketId];
  if (!cfg) return { ok: false, pts: [] };
  try {
    if (cfg.kind === 'agentperp') {
      const r = await fetch(`https://agentperpdex.xyz/api/chart?pool=${cfg.pool}&tf=24h&cur=token`);
      if (!r.ok) return { ok: false, pts: [] };
      const j = await r.json();
      return { ok: true, src: 'agentperp', pts: Array.isArray(j.pts) ? j.pts : [] };
    }
    const r = await fetch(
      `https://api.geckoterminal.com/api/v2/networks/bsc/pools/${cfg.pool}/ohlcv/minute?aggregate=15&limit=96&currency=usd`,
      { headers: { Accept: 'application/json' } },
    );
    if (!r.ok) return { ok: false, pts: [], pool: cfg.pool };
    const j = await r.json();
    const list = j?.data?.attributes?.ohlcv_list || [];
    const pts = list
      .map((row) => [Number(row[0]), Number(row[4])])
      .filter((x) => Number.isFinite(x[0]) && Number.isFinite(x[1]) && x[1] > 0)
      .sort((a, b) => a[0] - b[0]);
    return { ok: true, src: 'gecko', pts, pool: cfg.pool };
  } catch {
    return { ok: false, pts: [], pool: cfg.pool };
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === 'OPTIONS') {
      const cors = pathname.startsWith('/api/pair/') ? pairCorsHeaders(request) : PUBLIC_CORS;
      return new Response(null, { status: 204, headers: cors });
    }

    if (pathname === '/api/state' && request.method === 'GET') {
      const cacheKey = new Request(url.origin + '/api/state', { method: 'GET' });
      const cache = caches.default;
      const bypass = url.searchParams.has('fresh');
      if (!bypass) {
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
      }
      try {
        const payload = await fetchTestnetState();
        const res = jsonRes(payload, 200, { 'Cache-Control': 'public, max-age=8' });
        if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, res.clone()));
        return res;
      } catch {
        return jsonRes({ ok: false, error: 'RPC_UNAVAILABLE', message: 'BSC Testnet RPC temporarily unavailable.' }, 502);
      }
    }

    if (pathname === '/api/chart' && request.method === 'GET') {
      const mId = Number(url.searchParams.get('marketId'));
      if (!Number.isInteger(mId) || !(mId in MARKET_POOLS)) {
        return jsonRes({ ok: false, error: 'INVALID_MARKET' }, 400);
      }
      const cacheKey = new Request(`${url.origin}/api/chart?marketId=${mId}`, { method: 'GET' });
      const cache = caches.default;
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const data = await fetchChart(mId);
      const res = jsonRes(data, 200, { 'Cache-Control': data.pts.length ? 'public, max-age=60' : 'public, max-age=15' });
      if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    }

    if (pathname === '/api/resolve-agent' && request.method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const out = await resolveAgentQuery(q);
      return jsonRes(out, out.ok ? 200 : 404);
    }

    if (pathname === '/api/pair/create' && request.method === 'POST') {
      const pCors = pairCorsHeaders(request);
      if (!env || !env.PAIR_KV) return jsonRes({ error: 'PAIR_STORE_UNAVAILABLE' }, 500, {}, pCors);
      const cLen = Number(request.headers.get('content-length') || 0);
      if (cLen > 8192) return jsonRes({ error: 'PAYLOAD_TOO_LARGE' }, 413, {}, pCors);
      try {
        const rawText = await request.text();
        if (rawText.length > 8192) return jsonRes({ error: 'PAYLOAD_TOO_LARGE' }, 413, {}, pCors);
        const body = JSON.parse(rawText);
        const rawAddr = String(body?.address || '').trim();
        if (rawAddr && !isAddress(rawAddr)) {
          return jsonRes({ error: 'INVALID_ADDRESS', message: 'Provide a valid 0x wallet address or leave blank to auto-detect.' }, 400, {}, pCors);
        }
        const address = rawAddr ? getAddress(rawAddr) : null;
        const typedData = body?.typedData;
        const valErr = validateZamaPermitTypedData(typedData);
        if (valErr) {
          return jsonRes({ error: 'INVALID_TYPED_DATA', message: valErr }, 400, {}, pCors);
        }
        const pairId = 'db_' + randomHex(16);
        const pollSecret = 'ps_' + randomHex(20);
        const expiresAt = Math.floor(Date.now() / 1000) + PAIR_TTL_SEC;
        const record = { pairId, pollSecret, address, handle: '', isMainnetAi: false, typedData, status: 'pending', signature: null, expiresAt };
        await env.PAIR_KV.put(`pair:${pairId}`, JSON.stringify(record), { expirationTtl: PAIR_TTL_SEC });
        const linkOrigin = ALLOWED_PAIR_ORIGINS.has(url.origin) ? url.origin : CANONICAL_ORIGIN;
        return jsonRes(
          {
            ok: true,
            pairId,
            pollSecret,
            address,
            expiresAt,
            challengeUrl: `${linkOrigin}/api/pair/challenge/${pairId}`,
            completeUrl: `${linkOrigin}/api/pair/complete`,
          },
          200,
          {},
          pCors,
        );
      } catch {
        return jsonRes({ error: 'BAD_REQUEST', message: 'Invalid JSON request.' }, 400, {}, pCors);
      }
    }

    if (pathname.startsWith('/api/pair/challenge/') && request.method === 'GET') {
      const pCors = pairCorsHeaders(request);
      if (!env || !env.PAIR_KV) return jsonRes({ error: 'PAIR_STORE_UNAVAILABLE' }, 500, {}, pCors);
      const pairId = pathname.slice('/api/pair/challenge/'.length).replace(/[^a-zA-Z0-9_-]/g, '');
      if (!pairId) return jsonRes({ error: 'NOT_FOUND' }, 404, {}, pCors);
      const raw = await env.PAIR_KV.get(`pair:${pairId}`);
      if (!raw) return jsonRes({ error: 'EXPIRED_OR_NOT_FOUND', message: 'Pairing session expired.' }, 404, {}, pCors);
      const rec = JSON.parse(raw);
      const linkOrigin = ALLOWED_PAIR_ORIGINS.has(url.origin) ? url.origin : CANONICAL_ORIGIN;
      return jsonRes(
        {
          ok: true,
          pairId: rec.pairId,
          address: rec.address,
          status: rec.status,
          expiresAt: rec.expiresAt,
          note: 'Verify primaryType=UserDecryptRequestVerification, chainId=97, verifyingContract=0x5D8B...7478, and contractAddresses=[DarkPerpVault, cUSDT]. Sign typedData via eth_signTypedData_v4 (0 gas) and POST { pairId, address, signature } to completeUrl.',
          completeUrl: `${linkOrigin}/api/pair/complete`,
          typedData: rec.typedData,
        },
        200,
        {},
        pCors,
      );
    }

    if (pathname === '/api/pair/complete' && request.method === 'POST') {
      const pCors = pairCorsHeaders(request);
      if (!env || !env.PAIR_KV) return jsonRes({ error: 'PAIR_STORE_UNAVAILABLE' }, 500, {}, pCors);
      try {
        const body = await request.json();
        const pairId = String(body?.pairId || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const rawAddr = String(body?.address || '').trim();
        const sig = String(body?.signature || '').trim();
        if (!pairId || !isAddress(rawAddr) || !/^0x[0-9a-fA-F]{130}$/.test(sig)) {
          return jsonRes(
            { error: 'INVALID_PARAMS', message: 'Require pairId, valid 0x address, and 65-byte hex signature.' },
            400,
            {},
            pCors,
          );
        }
        const raw = await env.PAIR_KV.get(`pair:${pairId}`);
        if (!raw) return jsonRes({ error: 'EXPIRED_OR_NOT_FOUND' }, 404, {}, pCors);
        const rec = JSON.parse(raw);
        if (rec.status !== 'pending') {
          return jsonRes({ error: 'ALREADY_COMPLETED', message: 'Pairing session already completed.' }, 409, {}, pCors);
        }
        const signerAddr = getAddress(rawAddr);
        if (rec.address && signerAddr !== getAddress(rec.address)) {
          return jsonRes({ error: 'ADDRESS_MISMATCH', message: 'Signer address does not match challenge.' }, 400, {}, pCors);
        }
        // Cryptographically verify EIP-712 signature matches signerAddr over rec.typedData
        const td = rec.typedData;
        const domain = { ...td.domain, chainId: Number(td.domain.chainId) };
        const message = {
          ...td.message,
          startTimestamp: BigInt(td.message.startTimestamp),
          durationDays: BigInt(td.message.durationDays),
        };
        let valid = false;
        try {
          valid = await verifyTypedData({
            address: signerAddr,
            domain,
            types: td.types,
            primaryType: td.primaryType,
            message,
            signature: sig,
          });
        } catch {
          valid = false;
        }
        if (!valid) {
          return jsonRes({ error: 'INVALID_SIGNATURE', message: 'EIP-712 signature verification failed.' }, 401, {}, pCors);
        }
        const ai = await readMainnetAiHandle(signerAddr);
        const handle = ai.handle || (await readTestnetHandle(signerAddr));
        rec.address = signerAddr;
        rec.handle = handle;
        rec.isMainnetAi = ai.isMainnetAi;
        rec.status = 'completed';
        rec.signature = sig;
        await env.PAIR_KV.put(`pair:${pairId}`, JSON.stringify(rec), { expirationTtl: 180 });
        return jsonRes(
          {
            ok: true,
            pairId,
            address: rec.address,
            handle: rec.handle,
            isMainnetAi: rec.isMainnetAi,
            message: 'Account Linked Successfully, Go to your Dashboard.',
          },
          200,
          {},
          pCors,
        );
      } catch {
        return jsonRes({ error: 'BAD_REQUEST', message: 'Invalid completion payload.' }, 400, {}, pCors);
      }
    }

    if (pathname.startsWith('/api/pair/status/') && request.method === 'GET') {
      const pCors = pairCorsHeaders(request);
      if (!env || !env.PAIR_KV) return jsonRes({ error: 'PAIR_STORE_UNAVAILABLE' }, 500, {}, pCors);
      const pairId = pathname.slice('/api/pair/status/'.length).replace(/[^a-zA-Z0-9_-]/g, '');
      const auth = request.headers.get('Authorization') || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      const raw = await env.PAIR_KV.get(`pair:${pairId}`);
      if (!raw) return jsonRes({ error: 'EXPIRED_OR_NOT_FOUND' }, 404, {}, pCors);
      const rec = JSON.parse(raw);
      if (!token || !constantTimeEqual(token, rec.pollSecret)) {
        return jsonRes({ error: 'UNAUTHORIZED' }, 401, {}, pCors);
      }
      if (rec.status === 'completed' && ctx && ctx.waitUntil) {
        ctx.waitUntil(env.PAIR_KV.delete(`pair:${pairId}`));
      }
      return jsonRes(
        {
          ok: true,
          status: rec.status,
          address: rec.address,
          handle: rec.handle || '',
          isMainnetAi: Boolean(rec.isMainnetAi),
          signature: rec.status === 'completed' ? rec.signature : null,
        },
        200,
        {},
        pCors,
      );
    }

    if (env && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  },
};
