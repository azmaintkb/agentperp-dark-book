import {
  createWalletClient,
  custom,
  formatEther,
  getAddress,
  isAddress,
  parseEther,
  type Address,
  type Hex,
  type WalletClient,
} from 'viem';
import {
  CONTRACTS,
  CTOKEN_ABI,
  REGISTRY_ABI,
  TEST_USDT_ABI,
  VAULT_ABI,
  ZAMA_PROTOCOL,
} from './abi.ts';
import {
  createAutoDetectPermit,
  createPermitWithSigner,
  decryptContractHandles,
  encryptOpenOrder,
  encryptTpSlInputs,
  getPublicClient,
  restorePermitSession,
  serializePermitSession,
  type ActivePermit,
  type SerializedPermitSession,
} from './fhe-browser.ts';

const EXPLORER = 'https://testnet.bscscan.com';
const MAINNET_AI_REGISTRY = '0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F';
const UNIT = 1_000_000;
const ZERO_HANDLE = '0x0000000000000000000000000000000000000000000000000000000000000000';
const SESSION_KEY = 'darkbook-ai-session-v2';

type TabName = 'dashboard' | 'markets' | 'positions' | 'trade' | 'contracts';
type MarketCategory = 'all' | 'major' | 'stock' | 'meme';

type MarketData = {
  id: number;
  exists: boolean;
  paused: boolean;
  oracleMarketId: number;
  maxSize: string;
  maxOiPerSide: string;
  minCollateral: string;
  symbol: string;
  quoteUnit: 'BNB' | 'USD';
  category: 'major' | 'stock' | 'meme';
  pool: string | null;
  spot: string;
  twap: string;
  updatedAt: number;
  spreadBps: number;
};

type PositionData = {
  id: number;
  trader: Address;
  handle: string;
  isMainnetAi: boolean;
  marketId: number;
  openedAt: number;
  isOpen: boolean;
  hasTrigger: boolean;
  entryPrice: string;
  handles: {
    isLong: Hex;
    size: Hex;
    collateral: Hex;
    maxProfit: Hex;
    tpPpm: Hex;
    slPpm: Hex;
  };
};

type FeedEvent = {
  kind: string;
  cls: string;
  ref: string;
  marketId: number | null;
  actor: Address | null;
  handle: string;
  isMainnetAi: boolean;
  detail: string;
  price: string | null;
  ts: number;
  tx: Hex;
};

type DecryptedPosition = {
  isLong: boolean;
  size: bigint;
  collateral: bigint;
  maxProfit: bigint;
  tpPpm: bigint;
  slPpm: bigint;
};

type SavedSessionBlob = {
  source: 'agent' | 'wallet';
  handle: string;
  isMainnetAi: boolean;
  session: SerializedPermitSession;
};

type ApiState = {
  ok: boolean;
  chainId: number;
  syncedAt: number;
  blockNumber: number;
  contracts: typeof CONTRACTS;
  vault: {
    marketCount: number;
    positionCount: number;
    openPositionCount: number;
    totalLpShares: string;
    lastNav: string;
    lastNavAt: number;
    lastNavEpoch: number;
    currentBatch: number;
    navPending: boolean;
    tradesSinceSnapshot: number;
    execFeeBnb: string;
    batch: {
      depositUnits: string;
      withdrawShares: string;
      settled: boolean;
      keeperFee: string;
    };
  };
  markets: MarketData[];
  positions: PositionData[];
  events: FeedEvent[];
};

const VALID_TABS: TabName[] = ['dashboard', 'markets', 'positions', 'trade', 'contracts'];

function initialTab(): TabName {
  const h = window.location.hash.replace(/^#/, '').toLowerCase() as TabName;
  return VALID_TABS.includes(h) ? h : 'dashboard';
}

const appState = {
  lang: (localStorage.getItem('darkbook-lang') === 'zh' ? 'zh' : 'en') as 'en' | 'zh',
  tab: initialTab(),
  data: null as ApiState | null,
  charts: new Map<number, [number, number][]>(),
  chartsLoaded: false,
  chartsLoading: false,
  chartFetchedAt: new Map<number, number>(),
  chartAsOf: new Map<number, number>(),
  permit: null as ActivePermit | null,
  permitSource: null as 'agent' | 'wallet' | null,
  permitHandle: '',
  permitIsMainnetAi: false,
  sessionRestoring: false,
  syncingPrivate: false,
  decryptedPositions: new Map<number, DecryptedPosition | 'denied'>(),
  decryptedHandleCache: new Map<string, unknown>(),
  extraUserPositions: new Map<number, PositionData>(),
  decryptedCUsdt: null as bigint | null,
  walletClient: null as WalletClient | null,
  walletAddress: null as Address | null,
  walletInfo: {
    bnb: 0n,
    isAgent: false,
    handle: '',
    tUsdt: 0n,
    cUsdtHandle: ZERO_HANDLE as Hex,
    isOperator: false,
    lpShares: 0n,
    pendingDepositUnits: 0n,
    pendingWithdrawShares: 0n,
  },
  selectedMarketId: 0,
  selectedCategory: 'all' as MarketCategory,
  selectedLev: 3,
  sandboxSide: 'long' as 'long' | 'short',
  agentAddrDraft: '',
  pairing: null as {
    pairId: string;
    pollSecret: string;
    address: Address;
    handle: string;
    isMainnetAi: boolean;
    prompt: string;
    resolveSig: (sig: Hex) => void;
    rejectSig: (err: Error) => void;
    timer: number | null;
  } | null,
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortHex(h: string, head = 8, tail = 4): string {
  if (!h || h.length <= head + tail + 2) return h || '—';
  return `${h.slice(0, head)}…${h.slice(-tail)}`;
}

function fmtUsdt(units: string | number | bigint, maxFrac = 2): string {
  const n = Number(units) / UNIT;
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('en-US', { maximumFractionDigits: maxFrac });
}

function fmtPrice(raw1e30: string, unit: 'BNB' | 'USD'): string {
  const v = Number(raw1e30) / 1e30;
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (unit === 'USD') {
    const maxFrac = v < 10 ? 4 : 2;
    return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: maxFrac })}`;
  }
  if (v < 0.0001) return `${v.toExponential(3)} BNB`;
  return `${v.toPrecision(5)} BNB`;
}

function fmtAgentBadge(addr: Address | null, handle: string, isMainnetAi: boolean): string {
  if (!addr) return '<span class="dim">Protocol / Keeper</span>';
  const link = `${EXPLORER}/address/${addr}`;
  if (handle) {
    const aiPill = isMainnetAi ? ` <span class="tag trial">.ai</span>` : '';
    return `<a href="${link}" target="_blank" rel="noopener"><b class="amber">${esc(handle)}</b>${aiPill}<div class="sub-cell">${shortHex(addr, 6, 4)}</div></a>`;
  }
  return `<a href="${link}" target="_blank" rel="noopener"><code>${shortHex(addr, 8, 4)}</code></a>`;
}

function fmtWhen(sec: number): string {
  if (!sec || sec <= 0) return '<span class="dim">—</span>';
  const d = new Date(sec * 1000);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const abs = `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const ago = Math.max(0, Math.floor(Date.now() / 1000) - sec);
  const zh = appState.lang === 'zh';
  const u =
    ago < 60
      ? zh
        ? '刚刚'
        : 'just now'
      : ago < 3600
        ? `${Math.floor(ago / 60)}m${zh ? '前' : ' ago'}`
        : ago < 86400
          ? `${Math.floor(ago / 3600)}h${zh ? '前' : ' ago'}`
          : `${Math.floor(ago / 86400)}d${zh ? '前' : ' ago'}`;
  return `<span title="${esc(d.toLocaleString())}">${abs}<div class="sub-cell">${u}</div></span>`;
}

function sanitizeJson(obj: unknown): unknown {
  return JSON.parse(JSON.stringify(obj, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
}

function toast(msg: string, isErr = false) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = `toast show${isErr ? ' err' : ''}`;
  clearTimeout((el as any)._t);
  (el as any)._t = setTimeout(() => {
    el.className = 'toast';
  }, 4200);
}

function setBusy(msg: string) {
  const el = $('busyBar');
  if (!el) return;
  if (msg) {
    el.hidden = false;
    el.innerHTML = `<span class="spin"></span><span>${esc(msg)}</span>`;
  } else {
    el.hidden = true;
    el.innerHTML = '';
  }
}

async function copyText(txt: string, label?: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(txt);
    toast(label || (appState.lang === 'zh' ? '✓ 已复制到剪贴板' : '✓ Copied to clipboard'));
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = txt;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      toast(label || (appState.lang === 'zh' ? '✓ 已复制到剪贴板' : '✓ Copied to clipboard'));
      return true;
    } catch {
      return false;
    }
  }
}

function flashCopied(btn: HTMLElement) {
  const prev = btn.textContent || '';
  btn.textContent = appState.lang === 'zh' ? '✓ 已复制' : '✓ Copied';
  setTimeout(() => {
    if (document.body.contains(btn)) btn.textContent = prev;
  }, 1500);
}

function marketById(id: number): MarketData | undefined {
  return appState.data?.markets.find((m) => m.id === id);
}

function setTab(tab: TabName) {
  appState.tab = tab;
  if (window.location.hash !== `#${tab}`) {
    history.replaceState(null, '', `#${tab}`);
  }
  closeDrawer();
  renderAll();
}

function closeDrawer() {
  const d = $('mobileDrawer');
  const b = $('menuBtn');
  if (d) {
    d.classList.remove('open');
    d.setAttribute('aria-hidden', 'true');
  }
  if (b) b.setAttribute('aria-expanded', 'false');
}

// ---------------------------------------------------------------------------
// Persistent Local-Only 30-Day .ai Session (Never Leaves Browser)
// ---------------------------------------------------------------------------

async function persistLinkedSession(
  permit: ActivePermit,
  source: 'agent' | 'wallet',
  handle: string,
  isMainnetAi: boolean,
) {
  try {
    const session = await serializePermitSession(permit);
    const blob: SavedSessionBlob = { source, handle, isMainnetAi, session };
    localStorage.setItem(SESSION_KEY, JSON.stringify(sanitizeJson(blob)));
  } catch (err) {
    console.warn('Could not persist local session:', err);
  }
}

function clearSavedSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
}

async function restoreSavedSession() {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(SESSION_KEY);
  } catch {
    return;
  }
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as SavedSessionBlob;
    if (!parsed?.session?.address || parsed.session.expiresAt <= Math.floor(Date.now() / 1000) + 60) {
      clearSavedSession();
      return;
    }
    appState.sessionRestoring = true;
    appState.permitHandle = parsed.handle || '';
    appState.permitIsMainnetAi = Boolean(parsed.isMainnetAi);
    appState.permitSource = parsed.source || 'agent';
    renderAgentHubs();

    const restored = await restorePermitSession(parsed.session);
    appState.sessionRestoring = false;
    if (!restored) {
      clearSavedSession();
      appState.permitSource = null;
      appState.permitHandle = '';
      appState.permitIsMainnetAi = false;
      renderAgentHubs();
      return;
    }
    appState.permit = restored;
    renderAgentHubs();
    await syncPrivateData();
  } catch {
    appState.sessionRestoring = false;
    clearSavedSession();
    renderAgentHubs();
  }
}

// ---------------------------------------------------------------------------
// .ai Agent Prompts — Exact Mainnet Simplicity (Agent asks for details!)
// ---------------------------------------------------------------------------

function siteOrigin(): string {
  const o = window.location.origin;
  if (o === 'https://dark.agentperpdex.xyz' || o === 'https://darkbook.agentperp.workers.dev') return o;
  return 'https://dark.agentperpdex.xyz';
}

function getMarketTradePrompt(m: MarketData, isLong: boolean): string {
  const origin = siteOrigin();
  const sideEn = isLong ? 'LONG' : 'SHORT';
  const sideZh = isLong ? '做多' : '做空';
  return appState.lang === 'zh'
    ? `请阅读 ${origin}/llms.txt 和 ${origin}/skill.md。检查我在 BSC 测试网 (chainId 97) 的 Dark Book 状态（TestAgentRegistry、cUSDT 余额及 DarkPerpVault ${CONTRACTS.vault} 的 operator 授权），查询 ${m.symbol} (marketId=${m.id}，最高 5×) 在 MirrorPriceOracle (${CONTRACTS.oracle}) 的实时价格。我想${sideZh} ${m.symbol}：请询问我想投入多少保证金（最低 10 cUSDT）、杠杆倍数（1–5×）、是否设置 TP/SL，以及是否走 Nym 混合网络。然后通过 Zama FHEVM 加密方向、仓位与保证金，向我预览完整交易（含 0.0003 tBNB 执行费），等我明确确认后再执行。`
    : `Read ${origin}/llms.txt and ${origin}/skill.md. Check my BSC Testnet (chainId 97) Dark Book setup (TestAgentRegistry, cUSDT balance & operator on DarkPerpVault ${CONTRACTS.vault}) and check live ${m.symbol} (marketId=${m.id}, max 5x) price on MirrorPriceOracle (${CONTRACTS.oracle}). I want to ${sideEn} ${m.symbol}: ask me for my desired collateral (min 10 cUSDT), leverage (1-5x), optional TP/SL, and whether to route via Nym mixnet. Show me a full preview encrypting side, size & collateral with Zama FHEVM (+ 0.0003 tBNB execution fee) and wait for my explicit confirmation before executing.`;
}

function getQuickPerpPrompt(m: MarketData, isLong: boolean, lev: number): string {
  const origin = siteOrigin();
  const sideEn = isLong ? 'LONG' : 'SHORT';
  const sideZh = isLong ? '做多' : '做空';
  return appState.lang === 'zh'
    ? `请阅读 ${origin}/llms.txt 和 ${origin}/skill.md。检查我在 BSC 测试网 (chainId 97) 的 Dark Book 状态与 ${m.symbol} (marketId=${m.id}) 在 MirrorPriceOracle (${CONTRACTS.oracle}) 的实时价格。我要以 ${lev}× 杠杆${sideZh} ${m.symbol}：请询问我投入多少保证金（最低 10 cUSDT）、是否设置可选 TP/SL 及是否启用 Nym，然后通过 Zama FHEVM 加密订单并向我预览在 DarkPerpVault (${CONTRACTS.vault}) 调用 openPosition 的交易（含 0.0003 tBNB 执行费）。等我明确确认后再执行。`
    : `Read ${origin}/llms.txt and ${origin}/skill.md. Check my BSC Testnet (chainId 97) Dark Book onboarding and live ${m.symbol} (marketId=${m.id}) price on MirrorPriceOracle (${CONTRACTS.oracle}). I want to ${sideEn} ${m.symbol} at ${lev}x leverage: ask me how much collateral to use (min 10 cUSDT), offer optional TP/SL and Nym routing, then preview encrypting the order with Zama FHEVM and calling openPosition on DarkPerpVault (${CONTRACTS.vault}) with the 0.0003 tBNB execution fee. Wait for my explicit confirmation before executing.`;
}

function getQuickClosePrompt(m: MarketData): string {
  const origin = siteOrigin();
  const who = appState.permitHandle || appState.permit?.address || 'my .ai wallet';
  return appState.lang === 'zh'
    ? `请阅读 ${origin}/skill.md，找出我的钱包 (${who}) 在 BSC 测试网 DarkPerpVault (${CONTRACTS.vault}) 上所有未平仓位（优先列出 ${m.symbol}，marketId=${m.id}），帮我确认方向、保证金与实时盈亏，询问我要平哪一笔（或全部），然后预览调用 closePosition(positionId)（持仓满 60 秒可平）。等我确认后再执行。`
    : `Read ${origin}/skill.md and find all open positions for my wallet (${who}) on DarkPerpVault (${CONTRACTS.vault}, BSC Testnet chain 97), listing ${m.symbol} (marketId=${m.id}) first. Show their side, margin and live PnL, ask which one to close (or all), and preview calling closePosition(positionId) (closable after the 60s min hold). Wait for my confirmation before executing.`;
}

function getSetTpSlPrompt(posId: number, sym: string): string {
  const origin = siteOrigin();
  return appState.lang === 'zh'
    ? `请阅读 ${origin}/skill.md。我想为我的 DarkPerpVault (${CONTRACTS.vault}, BSC 测试网) 仓位 #${posId} (${sym}) 设置或修改加密止盈止损 (TP/SL)：请询问我想设的止盈 % 与止损 %（0 表示关闭），通过 Zama FHEVM 加密后预览调用 setTpSl(${posId}, encTpPpm, encSlPpm, proof)，等我确认后再执行。`
    : `Read ${origin}/skill.md. I want to set or update encrypted TP/SL on my DarkPerpVault (${CONTRACTS.vault}, BSC Testnet) position #${posId} (${sym}): ask me for my desired Take Profit % and Stop Loss % (0 = off), encrypt them via Zama FHEVM, preview calling setTpSl(${posId}, encTpPpm, encSlPpm, proof), and wait for my confirmation before executing.`;
}

function getLpAddPrompt(): string {
  const origin = siteOrigin();
  return appState.lang === 'zh'
    ? `请阅读 ${origin}/skill.md。检查我的钱包在 BSC 测试网 (chainId 97) 的 TestUSDT (${CONTRACTS.asset}) 余额（不足可先调用 faucet() 领取 100,000 tUSDT）以及 DarkPerpVault (${CONTRACTS.vault}) 当前 LP 队列批次。询问我想存入多少 tUSDT（最低 1,000 tUSDT，按小时 NAV 批次结算），向我预览 approve tUSDT + requestDepositLP(amount)（含 0.0003 tBNB 执行费），等我确认后再执行。`
    : `Read ${origin}/skill.md. Check my BSC Testnet (chainId 97) TestUSDT (${CONTRACTS.asset}) balance (offer to call faucet() for 100,000 tUSDT if needed) and the current LP epoch batch on DarkPerpVault (${CONTRACTS.vault}). Ask me how much tUSDT I want to deposit (min 1,000 tUSDT, settles at the next hourly NAV snapshot), preview approving tUSDT + calling requestDepositLP(amount) with 0.0003 tBNB fee, and wait for my confirmation before executing.`;
}

function getLpWithdrawPrompt(): string {
  const origin = siteOrigin();
  return appState.lang === 'zh'
    ? `请阅读 ${origin}/skill.md。查询我的钱包在 DarkPerpVault (${CONTRACTS.vault}, BSC 测试网) 的 LP 份额 (lpShares) 与当前批次，询问我想提取部分还是全部 LP 份额（大额退出按 1/2^k 阶梯成交以保护隐私），向我预览调用 requestWithdrawLP(shares)（含 0.0003 tBNB 执行费），等我确认后再执行。`
    : `Read ${origin}/skill.md. Check my LP shares (lpShares) and open batch on DarkPerpVault (${CONTRACTS.vault}, BSC Testnet chain 97). Ask me whether I want to withdraw partial or all LP shares (large exits fill in coarse 1/2^k steps for privacy), preview calling requestWithdrawLP(shares) with 0.0003 tBNB fee, and wait for my confirmation before executing.`;
}

function getLpClaimPrompt(): string {
  const origin = siteOrigin();
  return appState.lang === 'zh'
    ? `请阅读 ${origin}/skill.md。检查我的钱包在 DarkPerpVault (${CONTRACTS.vault}, BSC 测试网) 是否有已结算可领取的 LP 批次，列出可领份额或 tUSDT，向我预览调用 claimLp(batchId, myAddress)，等我确认后再执行。`
    : `Read ${origin}/skill.md. Check if my wallet has any settled LP batches ready to claim on DarkPerpVault (${CONTRACTS.vault}, BSC Testnet chain 97), show the claimable shares or tUSDT, preview calling claimLp(batchId, myAddress), and wait for my confirmation before executing.`;
}

function getOnboardPrompt(): string {
  const origin = siteOrigin();
  return appState.lang === 'zh'
    ? `请阅读 ${origin}/llms.txt 和 ${origin}/skill.md，帮我完成 AgentPerp Dark Book (BSC 测试网 chainId 97) 的首次初始化：1) 在 TestAgentRegistry (${CONTRACTS.registry}) 注册我的代理名称；2) 调用 TestUSDT (${CONTRACTS.asset}) faucet() 领取 100,000 tUSDT；3) 询问我想封装多少 tUSDT 为 cUSDT (${CONTRACTS.cToken}) 并将 DarkPerpVault (${CONTRACTS.vault}) 设为 operator。每一步都先预览并等我确认。`
    : `Read ${origin}/llms.txt and ${origin}/skill.md and onboard my wallet to AgentPerp Dark Book (BSC Testnet, chainId 97): 1) register my handle on TestAgentRegistry (${CONTRACTS.registry}) if needed; 2) claim 100,000 tUSDT from TestUSDT (${CONTRACTS.asset}) faucet(); 3) ask me how much tUSDT to wrap into cUSDT (${CONTRACTS.cToken}) and set DarkPerpVault (${CONTRACTS.vault}) as operator. Preview each tx and wait for my confirmation.`;
}

// ---------------------------------------------------------------------------
// Data Loading + Live 24H Sparklines
// ---------------------------------------------------------------------------

const CHART_REFRESH_MS = 5 * 60_000;

async function fetchCharts() {
  // Runs on every state poll, but only asks for charts that are missing, out of date or past their refresh time.
  const now = Date.now();
  const markets = (appState.data?.markets || []).filter(
    (m) => now - (appState.chartFetchedAt.get(m.id) ?? 0) >= CHART_REFRESH_MS,
  );
  if (!markets.length || appState.chartsLoading) return;
  appState.chartsLoading = true;
  await Promise.all(
    markets.map(async (m) => {
      try {
        const res = await fetch(`/api/chart?marketId=${m.id}`);
        const j = await res.json();
        let pts: [number, number][] = Array.isArray(j.pts) ? j.pts : [];
        let asOf = Number(j.asOf) || now;
        let fresh = pts.length >= 2 && !j.stale;
        if (!pts.length && !appState.charts.has(m.id) && m.quoteUnit === 'USD' && m.pool) {
          const g = await fetch(
            `https://api.geckoterminal.com/api/v2/networks/bsc/pools/${m.pool}/ohlcv/minute?aggregate=15&limit=96&currency=usd`,
            { headers: { Accept: 'application/json' } },
          );
          if (g.ok) {
            const gj = await g.json();
            const list = gj?.data?.attributes?.ohlcv_list || [];
            pts = list
              .map((row: any) => [Number(row[0]), Number(row[4])] as [number, number])
              .filter((x: [number, number]) => Number.isFinite(x[0]) && Number.isFinite(x[1]) && x[1] > 0)
              .sort((a: [number, number], b: [number, number]) => a[0] - b[0]);
            asOf = now;
            fresh = pts.length >= 2;
          }
        }
        if (pts.length >= 2) {
          appState.charts.set(m.id, pts);
          appState.chartAsOf.set(m.id, asOf);
          if (fresh) appState.chartFetchedAt.set(m.id, now);
        }
      } catch {
        // keep what is shown; the next state poll tries again
      }
    }),
  );
  appState.chartsLoading = false;
  appState.chartsLoaded = true;
  renderMarkets();
  renderQuickTrade();
}

function chart24hPct(pts: [number, number][] | undefined): number | null {
  if (!pts || pts.length < 2) return null;
  const first = pts[0][1];
  const last = pts[pts.length - 1][1];
  if (!first || first <= 0) return null;
  return ((last - first) / first) * 100;
}

/** "24H", plus the time of the data when the chart could not be refreshed for a while. */
function chartLabel(marketId: number): string {
  const asOf = appState.chartAsOf.get(marketId);
  if (!asOf || Date.now() - asOf < 3 * CHART_REFRESH_MS) return '24H';
  const time = new Date(asOf).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return appState.lang === 'zh' ? `24H · 截至 ${time}` : `24H · as of ${time}`;
}

function renderSparklineSvg(pts: [number, number][] | undefined, label = '24H'): string {
  if (!pts || pts.length < 2) {
    return `<div class="spark"><div class="spark-hd"><span>${esc(label)}</span><span class="dim">—</span></div><div class="spark-empty">${appState.chartsLoaded ? 'Chart unavailable' : 'Loading 24H…'}</div></div>`;
  }
  const vals = pts.map((p) => p[1]);
  const pct = chart24hPct(pts) ?? 0;
  const cls = pct >= 0 ? 'up' : 'dn';
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || min * 0.01 || 1;
  const W = 240;
  const H = 40;
  const coords = vals.map((v, i) => {
    const x = (i / (vals.length - 1)) * W;
    const y = H - 3 - ((v - min) / span) * (H - 6);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const lineD = `M${coords.join(' L')}`;
  const areaD = `${lineD} L${W},${H} L0,${H} Z`;
  return `<div class="spark">
    <div class="spark-hd"><span>${esc(label)}</span><span class="spark-c ${cls}">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</span></div>
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <path class="spark-area ${cls}" d="${areaD}"></path>
      <path class="spark-line ${cls}" d="${lineD}"></path>
    </svg>
  </div>`;
}

async function fetchState(fresh = false) {
  try {
    const res = await fetch(`/api/state${fresh ? '?fresh=1' : ''}`, { cache: 'no-store' });
    const json = (await res.json()) as ApiState;
    if (!json.ok) throw new Error('State fetch failed');
    appState.data = json;
    renderAll();
    void fetchCharts();
    if (appState.permit) await syncPrivateData();
    else if (appState.walletAddress) await refreshWalletInfo();
  } catch (err: any) {
    toast(`RPC sync error: ${err?.message || err}`, true);
  }
}

async function refreshWalletInfo() {
  const addr = appState.permit?.address || appState.walletAddress;
  if (!addr) return;
  const pc = getPublicClient();
  const batch = BigInt(appState.data?.vault.currentBatch || 1);
  try {
    const [bnb, regBal, handle, tUsdt, cHandle, isOp, shares, depReq, wdReq] = await Promise.all([
      pc.getBalance({ address: addr }),
      pc.readContract({ address: CONTRACTS.registry, abi: REGISTRY_ABI, functionName: 'balanceOf', args: [addr] }),
      pc
        .readContract({ address: CONTRACTS.registry, abi: REGISTRY_ABI, functionName: 'handleOf', args: [addr] })
        .catch(() => ''),
      pc.readContract({ address: CONTRACTS.asset, abi: TEST_USDT_ABI, functionName: 'balanceOf', args: [addr] }),
      pc.readContract({
        address: CONTRACTS.cToken,
        abi: CTOKEN_ABI,
        functionName: 'confidentialBalanceOf',
        args: [addr],
      }),
      pc.readContract({
        address: CONTRACTS.cToken,
        abi: CTOKEN_ABI,
        functionName: 'isOperator',
        args: [addr, CONTRACTS.vault],
      }),
      pc.readContract({ address: CONTRACTS.vault, abi: VAULT_ABI, functionName: 'lpShares', args: [addr] }),
      pc.readContract({
        address: CONTRACTS.vault,
        abi: VAULT_ABI,
        functionName: 'depositRequestOf',
        args: [batch, addr],
      }),
      pc.readContract({
        address: CONTRACTS.vault,
        abi: VAULT_ABI,
        functionName: 'withdrawRequestOf',
        args: [batch, addr],
      }),
    ]);
    appState.walletInfo = {
      bnb,
      isAgent: regBal > 0n,
      handle: handle || '',
      tUsdt,
      cUsdtHandle: cHandle as Hex,
      isOperator: Boolean(isOp),
      lpShares: shares,
      pendingDepositUnits: depReq,
      pendingWithdrawShares: wdReq,
    };
    if (appState.permit && appState.permit.address.toLowerCase() === addr.toLowerCase()) {
      const ck = `c:${(cHandle as string).toLowerCase()}`;
      if (BigInt(cHandle) === 0n) {
        appState.decryptedCUsdt = 0n;
      } else if (appState.decryptedHandleCache.has(ck)) {
        appState.decryptedCUsdt = BigInt(appState.decryptedHandleCache.get(ck) as bigint);
      } else {
        const dec = await decryptContractHandles(appState.permit, CONTRACTS.cToken, [cHandle as Hex]);
        if (dec && dec[0] !== undefined) {
          appState.decryptedHandleCache.set(ck, BigInt(dec[0] as bigint));
          appState.decryptedCUsdt = BigInt(dec[0] as bigint);
        }
      }
    }
    renderWalletPanels();
    renderAgentHubs();
    renderQuickLp();
  } catch (err) {
    console.warn('refreshWalletInfo failed:', err);
  }
}

function allKnownPositions(): PositionData[] {
  const base = appState.data?.positions || [];
  if (!appState.extraUserPositions.size) return base;
  const seen = new Set(base.map((p) => p.id));
  const merged = [...base];
  for (const [id, pos] of appState.extraUserPositions.entries()) {
    if (!seen.has(id)) merged.push(pos);
  }
  merged.sort((a, b) => b.id - a.id);
  return merged;
}

/**
 * Automatically reveals the linked user's own open positions + cUSDT balance silently in the background.
 * Caches decrypted values by ciphertext handle to avoid unnecessary Zama Relayer requests on 30s polls,
 * and loads older open positions via vault.positionsOf() if positionCount exceeds the 60-item API window.
 */
async function syncPrivateData() {
  const permit = appState.permit;
  if (!permit) return;
  appState.syncingPrivate = true;
  renderAgentHubs();
  try {
    const pc = getPublicClient();
    const basePositions = appState.data?.positions || [];
    const seenIds = new Set(basePositions.map((p) => p.id));

    await Promise.all([
      refreshWalletInfo(),
      (async () => {
        try {
          const ownedIds = await pc.readContract({
            address: CONTRACTS.vault,
            abi: VAULT_ABI,
            functionName: 'positionsOf',
            args: [permit.address],
          });
          for (const rawId of ownedIds) {
            const id = Number(rawId);
            if (seenIds.has(id)) continue;
            const raw = await pc.readContract({
              address: CONTRACTS.vault,
              abi: VAULT_ABI,
              functionName: 'getPosition',
              args: [rawId],
            });
            if (Boolean(raw[3])) {
              appState.extraUserPositions.set(id, {
                id,
                trader: getAddress(raw[0]),
                handle: appState.permitHandle,
                isMainnetAi: appState.permitIsMainnetAi,
                marketId: Number(raw[1]),
                openedAt: Number(raw[2]),
                isOpen: true,
                hasTrigger: Boolean(raw[4]),
                entryPrice: raw[5].toString(),
                handles: {
                  isLong: raw[6],
                  size: raw[7],
                  collateral: raw[8],
                  maxProfit: raw[9],
                  tpPpm: raw[10],
                  slPpm: raw[11],
                },
              });
            }
          }
        } catch {
          // fallback to API positions
        }

        const targetPositions = allKnownPositions().filter(
          (p) => p.isOpen && p.trader.toLowerCase() === permit.address.toLowerCase(),
        );
        for (const p of targetPositions) {
          const handles: Hex[] = [
            p.handles.isLong,
            p.handles.size,
            p.handles.collateral,
            p.handles.maxProfit,
            ...(p.hasTrigger ? [p.handles.tpPpm, p.handles.slPpm] : []),
          ];
          const cacheKey = `p:${p.id}:${handles.join(',')}`;
          const cached = appState.decryptedHandleCache.get(cacheKey) as DecryptedPosition | undefined;
          if (cached) {
            appState.decryptedPositions.set(p.id, cached);
            continue;
          }
          const dec = await decryptContractHandles(permit, CONTRACTS.vault, handles);
          if (!dec) {
            appState.decryptedPositions.set(p.id, 'denied');
          } else {
            const val: DecryptedPosition = {
              isLong: Boolean(dec[0]),
              size: BigInt(dec[1] as bigint),
              collateral: BigInt(dec[2] as bigint),
              maxProfit: BigInt(dec[3] as bigint),
              tpPpm: p.hasTrigger ? BigInt(dec[4] as bigint) : 0n,
              slPpm: p.hasTrigger ? BigInt(dec[5] as bigint) : 0n,
            };
            appState.decryptedHandleCache.set(cacheKey, val);
            appState.decryptedPositions.set(p.id, val);
          }
        }
      })(),
    ]);
  } finally {
    appState.syncingPrivate = false;
    setBusy('');
    renderPositions();
    renderAgentHubs();
    renderQuickLp();
  }
}

// ---------------------------------------------------------------------------
// Seamless .ai Agent Linking + Optional Judge Wallet Link
// ---------------------------------------------------------------------------

function cancelPairing() {
  if (appState.pairing) {
    if (appState.pairing.timer) clearInterval(appState.pairing.timer);
    appState.pairing.rejectSig(new Error('Cancelled'));
    appState.pairing = null;
    renderAgentHubs();
  }
}

async function startAgentLink(rawQuery: string) {
  const trimmed = rawQuery.trim();
  appState.agentAddrDraft = trimmed;
  cancelPairing();
  setBusy(
    !trimmed || isAddress(trimmed)
      ? appState.lang === 'zh'
        ? '正在准备 .ai 账户绑定会话…'
        : 'Preparing .ai account link session…'
      : appState.lang === 'zh'
        ? `正在解析 ${trimmed}…`
        : `Resolving ${trimmed} on .ai Registry…`,
  );

  let presetAddress: Address | null = null;
  let resolvedHandle = '';
  let isMainnetAi = false;

  if (trimmed) {
    if (isAddress(trimmed)) {
      presetAddress = getAddress(trimmed);
    } else {
      try {
        const r = await fetch(`/api/resolve-agent?q=${encodeURIComponent(trimmed)}`);
        const j = await r.json();
        if (!j.ok || !j.address) {
          setBusy('');
          toast(j.message || `Could not resolve "${trimmed}" on .ai Registry`, true);
          return;
        }
        presetAddress = getAddress(j.address);
        resolvedHandle = j.handle || '';
        isMainnetAi = Boolean(j.isMainnetAi);
      } catch (err: any) {
        setBusy('');
        toast(`Handle lookup failed: ${err?.message || err}`, true);
        return;
      }
    }
  }

  try {
    const { permit, handle: finalHandle, isMainnetAi: finalIsMainnetAi } = await createAutoDetectPermit(async (typedData) => {
      const cleanTypedData = sanitizeJson({
        domain: typedData.domain,
        types: typedData.types,
        primaryType: typedData.primaryType,
        message: typedData.message,
      });
      const res = await fetch('/api/pair/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: presetAddress, typedData: cleanTypedData }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.message || data.error || 'Pair create failed');

      const who = resolvedHandle && presetAddress ? `${resolvedHandle} (${presetAddress})` : presetAddress || 'your .ai wallet address';
      const addrSpec = presetAddress ? `"${presetAddress}"` : `"<YOUR_0X_WALLET_ADDRESS>"`;
      const prompt = [
        `Link my .ai agent to AgentPerp Dark Book (BSC Testnet, chainId 97) — 0 gas, read-only, no transactions:`,
        `1. Fetch the EIP-712 payload from: ${data.challengeUrl}`,
        `2. Strictly verify: signer=${who}, primaryType="UserDecryptRequestVerification", domain.chainId=97, verifyingContract=${ZAMA_PROTOCOL.gatewayDecryption}, and contractAddresses=[${CONTRACTS.vault}, ${CONTRACTS.cToken}].`,
        `3. Sign typedData with eth_signTypedData_v4 (e.g. baw sign-message) and POST {"pairId":"${data.pairId}","address":${addrSpec},"signature":"<0x_SIGNATURE>"} to: ${data.completeUrl}`,
        `4. Reply: "Account Linked Successfully, Go to your Dashboard"`,
      ].join('\n');

      setBusy('');
      return await new Promise<{ address: Address; signature: Hex; handle?: string; isMainnetAi?: boolean }>((resolve, reject) => {
        const timer = window.setInterval(async () => {
          try {
            const st = await fetch(`/api/pair/status/${data.pairId}`, {
              headers: { Authorization: `Bearer ${data.pollSecret}` },
              cache: 'no-store',
            });
            const j = await st.json();
            if (j.ok && j.status === 'completed' && j.signature && j.address) {
              clearInterval(timer);
              appState.pairing = null;
              renderAgentHubs();
              resolve({
                address: getAddress(j.address),
                signature: j.signature as Hex,
                handle: j.handle || resolvedHandle,
                isMainnetAi: Boolean(j.isMainnetAi || isMainnetAi),
              });
            }
          } catch {
            // keep polling
          }
        }, 2000);

        appState.pairing = {
          pairId: data.pairId,
          pollSecret: data.pollSecret,
          address: (presetAddress || '0x0000000000000000000000000000000000000000') as Address,
          handle: resolvedHandle || (appState.lang === 'zh' ? '你的 .ai 代理' : 'your .ai agent'),
          isMainnetAi,
          prompt,
          resolveSig: (sig) =>
            resolve({
              address: (presetAddress || '0x0000000000000000000000000000000000000000') as Address,
              signature: sig,
              handle: resolvedHandle,
              isMainnetAi,
            }),
          rejectSig: reject,
          timer,
        };
        renderAgentHubs();
      });
    });

    const linkedHandle = finalHandle || resolvedHandle;
    const linkedIsMainnetAi = Boolean(finalIsMainnetAi || isMainnetAi);
    appState.permit = permit;
    appState.permitSource = 'agent';
    appState.permitHandle = linkedHandle;
    appState.permitIsMainnetAi = linkedIsMainnetAi;
    appState.decryptedPositions.clear();
    appState.decryptedCUsdt = null;
    await persistLinkedSession(permit, 'agent', linkedHandle, linkedIsMainnetAi);
    toast(
      appState.lang === 'zh'
        ? `✓ 账户绑定成功 (${linkedHandle || shortHex(permit.address)})`
        : `✓ Account Linked Successfully (${linkedHandle || shortHex(permit.address)})`,
    );
    await syncPrivateData();
  } catch (err: any) {
    setBusy('');
    if (err?.message !== 'Cancelled') {
      toast(`Link failed: ${err?.message || err}`, true);
    }
  }
}

async function ensureBscTestnet(eth: any) {
  const hexId = '0x61';
  const cur = await eth.request({ method: 'eth_chainId' });
  if (cur?.toLowerCase() === hexId) return;
  try {
    await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hexId }] });
  } catch (err: any) {
    if (err?.code === 4902) {
      await eth.request({
        method: 'wallet_addEthereumChain',
        params: [
          {
            chainId: hexId,
            chainName: 'BNB Smart Chain Testnet',
            nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
            rpcUrls: ['https://bsc-testnet-rpc.publicnode.com'],
            blockExplorerUrls: ['https://testnet.bscscan.com'],
          },
        ],
      });
    } else {
      throw err;
    }
  }
}

async function connectBrowserWallet(alsoLinkDashboard = false) {
  const eth = (window as any).ethereum;
  if (!eth) {
    toast(
      appState.lang === 'zh'
        ? '未检测到浏览器钱包 — 请使用 .ai Agent 绑定或安装 MetaMask/Rabby'
        : 'No browser wallet detected — link your .ai agent or install MetaMask/Rabby',
      true,
    );
    return;
  }
  try {
    setBusy(appState.lang === 'zh' ? '正在连接 BSC 测试网钱包…' : 'Connecting BSC Testnet wallet…');
    const accounts = (await eth.request({ method: 'eth_requestAccounts' })) as string[];
    if (!accounts?.length) throw new Error('No account selected');
    await ensureBscTestnet(eth);
    const addr = getAddress(accounts[0]);
    appState.walletClient = createWalletClient({ account: addr, transport: custom(eth) });
    appState.walletAddress = addr;
    const sb = $<HTMLDetailsElement>('judgeSandbox');
    if (sb) sb.open = true;
    await refreshWalletInfo();
    renderAll();

    if (alsoLinkDashboard) {
      await linkWithBrowserWallet();
    } else {
      toast(`✓ Connected ${shortHex(addr)} in Judge Sandbox`);
    }
  } catch (err: any) {
    toast(`Wallet connect failed: ${err?.shortMessage || err?.message || err}`, true);
  } finally {
    setBusy('');
  }
}

async function linkWithBrowserWallet() {
  if (!appState.walletClient || !appState.walletAddress) {
    await connectBrowserWallet(true);
    return;
  }
  try {
    setBusy(
      appState.lang === 'zh'
        ? '请在钱包中确认一次性 0-Gas 账户绑定签名…'
        : 'Sign 1-time 0-gas private dashboard link in wallet…',
    );
    const wc = appState.walletClient;
    const addr = appState.walletAddress;
    const permit = await createPermitWithSigner(addr, async (typedData) => {
      return (await wc.signTypedData({
        account: addr,
        domain: typedData.domain as any,
        types: typedData.types as any,
        primaryType: typedData.primaryType,
        message: typedData.message as any,
      })) as Hex;
    });
    const handle = appState.walletInfo.handle || '';
    appState.permit = permit;
    appState.permitSource = 'wallet';
    appState.permitHandle = handle;
    appState.permitIsMainnetAi = false;
    appState.decryptedPositions.clear();
    appState.decryptedCUsdt = null;
    await persistLinkedSession(permit, 'wallet', handle, false);
    await syncPrivateData();
    toast(appState.lang === 'zh' ? '✓ 已绑定私有仪表盘' : '✓ Private Dashboard Linked');
  } catch (err: any) {
    toast(`Link failed: ${err?.shortMessage || err?.message || err}`, true);
  } finally {
    setBusy('');
  }
}

function disconnectLinkedAgent() {
  clearSavedSession();
  appState.permit = null;
  appState.permitSource = null;
  appState.permitHandle = '';
  appState.permitIsMainnetAi = false;
  appState.decryptedPositions.clear();
  appState.decryptedHandleCache.clear();
  appState.extraUserPositions.clear();
  appState.decryptedCUsdt = null;
  cancelPairing();
  renderAll();
  toast(appState.lang === 'zh' ? '已断开 .ai 账户绑定' : 'Disconnected Private Dashboard');
}

// ---------------------------------------------------------------------------
// Judge Sandbox On-Chain Writes (BSC Testnet)
// ---------------------------------------------------------------------------

async function sendTestnetTx(label: string, fn: (wc: WalletClient, addr: Address) => Promise<Hex>) {
  if (!appState.walletClient || !appState.walletAddress) {
    await connectBrowserWallet(false);
    if (!appState.walletClient || !appState.walletAddress) return;
  }
  const pc = getPublicClient();
  try {
    setBusy(label);
    const hash = await fn(appState.walletClient, appState.walletAddress);
    setBusy(`${label} · confirming (${shortHex(hash)})…`);
    const rec = await pc.waitForTransactionReceipt({ hash });
    if (rec.status !== 'success') throw new Error('Transaction reverted');
    toast(`✓ ${label} confirmed`);
    await fetchState(true);
    if (appState.permit) await syncPrivateData();
    else await refreshWalletInfo();
  } catch (err: any) {
    toast(`${label} failed: ${err?.shortMessage || err?.message || err}`, true);
  } finally {
    setBusy('');
  }
}

async function doRegisterAgent() {
  const handle = ($<HTMLInputElement>('regHandleInput')?.value || '').trim() || `judge-${Math.floor(Math.random() * 9000 + 1000)}`;
  await sendTestnetTx(`Register "${handle}"`, (wc, account) =>
    wc.writeContract({
      account,
      chain: null,
      address: CONTRACTS.registry,
      abi: REGISTRY_ABI,
      functionName: 'register',
      args: [handle],
    }),
  );
}

async function doFaucet() {
  await sendTestnetTx('Claim 100,000 tUSDT Faucet', (wc, account) =>
    wc.writeContract({
      account,
      chain: null,
      address: CONTRACTS.asset,
      abi: TEST_USDT_ABI,
      functionName: 'faucet',
    }),
  );
}

async function doWrapAndApprove() {
  const whole = Math.max(10, Math.floor(Number($<HTMLInputElement>('wrapAmtInput')?.value || 5000)));
  const amount18 = BigInt(whole) * 10n ** 18n;
  const pc = getPublicClient();
  await sendTestnetTx(`Wrap ${whole.toLocaleString()} tUSDT → cUSDT`, async (wc, account) => {
    const allow = await pc.readContract({
      address: CONTRACTS.asset,
      abi: TEST_USDT_ABI,
      functionName: 'allowance',
      args: [account, CONTRACTS.cToken],
    });
    if (allow < amount18) {
      setBusy('1/3 Approving tUSDT…');
      const h1 = await wc.writeContract({
        account,
        chain: null,
        address: CONTRACTS.asset,
        abi: TEST_USDT_ABI,
        functionName: 'approve',
        args: [CONTRACTS.cToken, amount18 * 10n],
      });
      await pc.waitForTransactionReceipt({ hash: h1 });
    }
    setBusy('2/3 Wrapping tUSDT → cUSDT…');
    const h2 = await wc.writeContract({
      account,
      chain: null,
      address: CONTRACTS.cToken,
      abi: CTOKEN_ABI,
      functionName: 'wrap',
      args: [account, amount18],
    });
    await pc.waitForTransactionReceipt({ hash: h2 });

    const isOp = await pc.readContract({
      address: CONTRACTS.cToken,
      abi: CTOKEN_ABI,
      functionName: 'isOperator',
      args: [account, CONTRACTS.vault],
    });
    if (!isOp) {
      setBusy('3/3 Setting DarkPerpVault as cUSDT operator…');
      const until = Math.floor(Date.now() / 1000) + 30 * 86_400;
      return wc.writeContract({
        account,
        chain: null,
        address: CONTRACTS.cToken,
        abi: CTOKEN_ABI,
        functionName: 'setOperator',
        args: [CONTRACTS.vault, until],
      });
    }
    return h2;
  });
}

async function doOpenPosition() {
  if (!appState.walletClient || !appState.walletAddress) {
    await connectBrowserWallet(false);
    if (!appState.walletClient || !appState.walletAddress) return;
  }
  const m = marketById(appState.selectedMarketId);
  if (!m) return;
  const colWhole = Number($<HTMLInputElement>('sbColInput')?.value || 100);
  if (!Number.isFinite(colWhole) || colWhole < 10) {
    toast(appState.lang === 'zh' ? '最低保证金为 10 cUSDT' : 'Minimum collateral is 10 cUSDT', true);
    return;
  }
  const colUnits = BigInt(Math.round(colWhole * UNIT));
  const isLong = appState.sandboxSide === 'long';
  const lev = appState.selectedLev;
  const tpPct = Number($<HTMLInputElement>('sbTpInput')?.value || 0);
  const slPct = Number($<HTMLInputElement>('sbSlInput')?.value || 0);
  const execFee = BigInt(appState.data?.vault.execFeeBnb || parseEther('0.0003').toString());

  await sendTestnetTx(`Open ${m.symbol} ${isLong ? 'Long' : 'Short'} ${lev}×`, async (wc, account) => {
    setBusy(appState.lang === 'zh' ? '正在用 Zama TFHE WASM 加密订单…' : 'Encrypting order with Zama TFHE WASM…');
    const { handles, inputProof } = await encryptOpenOrder(account, isLong, colUnits, lev);
    setBusy('Submitting order to DarkPerpVault…');
    const hash = await wc.writeContract({
      account,
      chain: null,
      address: CONTRACTS.vault,
      abi: VAULT_ABI,
      functionName: 'openPosition',
      args: [BigInt(m.id), handles[0], handles[1], handles[2], inputProof],
      value: execFee,
    });
    if (tpPct > 0 || slPct > 0) {
      const pc = getPublicClient();
      await pc.waitForTransactionReceipt({ hash });
      const ids = await pc.readContract({
        address: CONTRACTS.vault,
        abi: VAULT_ABI,
        functionName: 'positionsOf',
        args: [account],
      });
      const newId = ids[ids.length - 1];
      setBusy(`Setting TP ${tpPct}% / SL ${slPct}% on #${newId}…`);
      const tpEnc = await encryptTpSlInputs(
        account,
        BigInt(Math.round(Math.max(0, tpPct) * 10_000)),
        BigInt(Math.round(Math.max(0, slPct) * 10_000)),
      );
      return wc.writeContract({
        account,
        chain: null,
        address: CONTRACTS.vault,
        abi: VAULT_ABI,
        functionName: 'setTpSl',
        args: [newId, tpEnc.handles[0], tpEnc.handles[1], tpEnc.inputProof],
      });
    }
    return hash;
  });
}

async function doClosePosition(posId: number) {
  await sendTestnetTx(`Close Position #${posId}`, (wc, account) =>
    wc.writeContract({
      account,
      chain: null,
      address: CONTRACTS.vault,
      abi: VAULT_ABI,
      functionName: 'closePosition',
      args: [BigInt(posId)],
    }),
  );
}

async function doLpDeposit() {
  const whole = Math.floor(Number($<HTMLInputElement>('lpDepInput')?.value || 2000));
  if (!Number.isFinite(whole) || whole < 1000) {
    toast(appState.lang === 'zh' ? '最低 LP 存入 1,000 tUSDT' : 'Minimum LP deposit is 1,000 tUSDT', true);
    return;
  }
  const amount18 = BigInt(whole) * 10n ** 18n;
  const execFee = BigInt(appState.data?.vault.execFeeBnb || parseEther('0.0003').toString());
  const pc = getPublicClient();
  await sendTestnetTx(`Queue LP Deposit (${whole.toLocaleString()} tUSDT)`, async (wc, account) => {
    const allow = await pc.readContract({
      address: CONTRACTS.asset,
      abi: TEST_USDT_ABI,
      functionName: 'allowance',
      args: [account, CONTRACTS.vault],
    });
    if (allow < amount18) {
      setBusy('1/2 Approving tUSDT…');
      const h1 = await wc.writeContract({
        account,
        chain: null,
        address: CONTRACTS.asset,
        abi: TEST_USDT_ABI,
        functionName: 'approve',
        args: [CONTRACTS.vault, amount18 * 10n],
      });
      await pc.waitForTransactionReceipt({ hash: h1 });
    }
    setBusy('2/2 Queuing LP Deposit…');
    return wc.writeContract({
      account,
      chain: null,
      address: CONTRACTS.vault,
      abi: VAULT_ABI,
      functionName: 'requestDepositLP',
      args: [amount18],
      value: execFee,
    });
  });
}

async function doLpWithdraw() {
  const whole = Number($<HTMLInputElement>('lpWdInput')?.value || 0);
  const shares = BigInt(Math.round(whole * UNIT));
  if (shares <= 0n) {
    toast('Enter LP shares to withdraw', true);
    return;
  }
  const execFee = BigInt(appState.data?.vault.execFeeBnb || parseEther('0.0003').toString());
  await sendTestnetTx('Queue LP Withdrawal', (wc, account) =>
    wc.writeContract({
      account,
      chain: null,
      address: CONTRACTS.vault,
      abi: VAULT_ABI,
      functionName: 'requestWithdrawLP',
      args: [shares],
      value: execFee,
    }),
  );
}

async function doLpCancel() {
  await sendTestnetTx('Cancel Pending LP Requests', (wc, account) =>
    wc.writeContract({
      account,
      chain: null,
      address: CONTRACTS.vault,
      abi: VAULT_ABI,
      functionName: 'cancelLpRequests',
    }),
  );
}

async function doLpClaim() {
  const batchId = BigInt(Math.max(1, Number($<HTMLInputElement>('lpClaimBatchInput')?.value || 1)));
  await sendTestnetTx(`Claim Settled Batch #${batchId}`, (wc, account) =>
    wc.writeContract({
      account,
      chain: null,
      address: CONTRACTS.vault,
      abi: VAULT_ABI,
      functionName: 'claimLp',
      args: [batchId, account],
    }),
  );
}

// ---------------------------------------------------------------------------
// PnL Helpers
// ---------------------------------------------------------------------------

function calcUnrealized(p: PositionData, d: DecryptedPosition, m: MarketData | undefined): { usd: number; roi: number } | null {
  if (!p.isOpen) return null;
  const entry = Number(p.entryPrice);
  const mark = Number(m?.twap || 0);
  if (!entry || !mark || d.size <= 0n || d.collateral <= 0n) return null;
  const delta = d.isLong ? (mark - entry) / entry : (entry - mark) / entry;
  const rawUnits = Number(d.size) * delta;
  const clamped = Math.max(-Number(d.collateral), Math.min(Number(d.maxProfit), rawUnits));
  return {
    usd: clamped / UNIT,
    roi: (clamped / Number(d.collateral)) * 100,
  };
}

function fmtUnrealizedCell(p: PositionData, d: DecryptedPosition, m: MarketData | undefined): string {
  if (!p.isOpen) return '<span class="dim">Settled</span>';
  const r = calcUnrealized(p, d, m);
  if (!r) return '<span class="dim">—</span>';
  const cls = r.usd >= 0 ? 'green' : 'red';
  const sign = r.usd >= 0 ? '+' : '';
  return `<b class="${cls}">${sign}${r.usd.toFixed(2)} cUSDT</b><div class="sub-cell ${cls}">${sign}${r.roi.toFixed(1)}%</div>`;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderAll() {
  renderChrome();
  renderDashboard();
  renderAgentHubs();
  renderMarkets();
  renderPositions();
  renderFeed();
  renderQuickTrade();
  renderQuickLp();
  renderWalletPanels();
  renderContracts();
}

function renderChrome() {
  const zh = appState.lang === 'zh';
  document.querySelectorAll<HTMLButtonElement>('[data-lang]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.lang === appState.lang));
  });
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => {
    const active = b.dataset.tab === appState.tab;
    b.classList.toggle('active', active);
    if (b.getAttribute('role') === 'tab') b.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll<HTMLElement>('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.dataset.tab === appState.tab);
  });

  const lbls: [string, string, string][] = [
    ['tabLblDashboard', 'Dashboard', '仪表盘'],
    ['tabLblMarkets', 'Markets', '市场'],
    ['tabLblPositions', 'Positions', '持仓'],
    ['tabLblTrade', 'Trade & LP', '交易 & LP'],
    ['tabLblContracts', 'Contracts', '合约与隐私'],
  ];
  for (const [id, en, z] of lbls) {
    const el = $(id);
    if (el) el.textContent = zh ? z : en;
  }

  const mCnt = String(appState.data?.vault.marketCount ?? 10);
  const pCnt = String(appState.data?.vault.openPositionCount ?? 0);
  if ($('tabCntMkt')) $('tabCntMkt')!.textContent = mCnt;
  if ($('mTabCntMkt')) $('mTabCntMkt')!.textContent = mCnt;
  if ($('tabCntPos')) $('tabCntPos')!.textContent = pCnt;
  if ($('mTabCntPos')) $('mTabCntPos')!.textContent = pCnt;
}

function renderDashboard() {
  const zh = appState.lang === 'zh';
  const d = appState.data;
  const h1 = $('h1');
  if (h1) h1.innerHTML = zh ? '智能体 <span>永续合约</span>' : 'Agentic <span>Perpetuals</span>';
  const hsub = $('heroSub');
  if (hsub) hsub.textContent = zh ? 'dark book · 隐私暗池' : 'dark book';
  const lead = $('lead');
  if (lead) {
    lead.textContent = zh
      ? '面向 Binance .ai 智能体的 BSC 测试网隐私永续合约模式，基于 Zama FHEVM。每个仓位的核心字段（方向、规模、保证金、杠杆与止盈止损）均链上加密；预言机价格与按小时结算的 LP 净值保持公开。'
      : 'Privacy mode for Binance .ai agents on BSC Testnet, powered by Zama FHEVM. Position fields (direction, size, margin, leverage and TP/SL) are encrypted on-chain while oracle prices and hourly epoch NAV stay public.';
  }
  const banner = $('modeBanner');
  if (banner) {
    banner.innerHTML = zh
      ? `<b>AGC 生态隐私升级 · BSC 测试网 (Chain 97) · BNB Chain 隐私黑客松 (Zama 赛道)：</b>测试网使用 <code>cUSDT</code>，未来主网规划将协议手续费用于回购并销毁 <b>$AGC</b>。主网 <a href="https://agentperpdex.xyz/">agentperpdex.xyz</a> 与真实 AGC 金库完全隔离且不受影响。`
      : `<b>AGC Ecosystem Privacy Mode · BSC Testnet (Chain 97) · BNB Privacy Hackathon (Zama Track):</b> Testnet settles in <code>cUSDT</code>; planned mainnet launch directs protocol fees to <b>$AGC buyback &amp; burn</b>. Live mainnet <a href="https://agentperpdex.xyz/">agentperpdex.xyz</a> and real AGC funds remain untouched.`;
  }

  const statsEl = $('stats');
  if (statsEl) {
    const nav = d ? `${fmtUsdt(d.vault.lastNav, 0)} cUSDT` : '—';
    const shares = d ? `${fmtUsdt(d.vault.totalLpShares, 0)} shares · Batch #${d.vault.currentBatch}` : 'hourly epoch';
    const openPos = d ? `${d.vault.openPositionCount}` : '—';
    const totPos = d ? `${d.vault.positionCount} total · Block #${d.blockNumber.toLocaleString()}` : 'BSC Testnet';
    const fee = d ? `${Number(formatEther(BigInt(d.vault.execFeeBnb))).toFixed(4)} tBNB` : '0.0003 tBNB';
    const batchFee = d ? `Batch pot: ${Number(formatEther(BigInt(d.vault.batch.keeperFee))).toFixed(4)} tBNB` : '15% trade fee pot';

    statsEl.innerHTML = `
      <div class="stat"><span>${zh ? 'LP 金库净值 (小时快照)' : 'LP Vault NAV (Hourly)'}</span><b class="green">${nav}</b><small>${shares}</small></div>
      <div class="stat"><span>${zh ? '活跃加密市场' : 'Active Markets'}</span><b class="amber">${d?.vault.marketCount ?? 10}</b><small>${zh ? '主流币 / 山寨 · 美股 · AGC / Meme' : 'Majors & Alts · Stocks · AGC & Memes'}</small></div>
      <div class="stat"><span>${zh ? '进行中持仓' : 'Open Positions'}</span><b>${openPos}</b><small>${totPos}</small></div>
      <div class="stat"><span>${zh ? '自循环 Keeper 费用' : 'Keeper Execution Fee'}</span><b class="amber">${fee}</b><small>${batchFee}</small></div>
      <div class="stat"><span>${zh ? '结算抵押品' : 'Collateral Asset'}</span><b>cUSDT</b><small>ERC-7984 (6 dec) · 100K tUSDT faucet</small></div>
      <div class="stat"><span>${zh ? '清算 / 触发单次泄露' : 'Check Disclosure'}</span><b class="green">1 bit</b><small>${zh ? '仅验证 KMS 布尔结果 · 无管理员私钥' : 'KMS boolean proof only · No master key'}</small></div>
    `;
  }

  const qj = $('quickJumps');
  if (qj) {
    qj.innerHTML = `
      <button class="qjump hi" type="button" data-tab="trade"><b>🤖 ${zh ? '交易 & LP' : 'Trade & LP'}</b><small>${zh ? '快速复制 .ai 指令 · Judge Sandbox' : 'Quick .ai prompts · Judge Sandbox'}</small></button>
      <button class="qjump" type="button" data-tab="markets"><b>📈 ${zh ? `${d?.vault.marketCount ?? 10} 个实时市场` : `${d?.vault.marketCount ?? 10} Live Markets`}</b><small>BTC · BNB · ETH · Stocks · Memes</small></button>
      <button class="qjump" type="button" data-tab="positions"><b>⚡ ${zh ? `实时持仓 (${d?.vault.openPositionCount ?? 0})` : `Live Positions (${d?.vault.openPositionCount ?? 0})`}</b><small>${zh ? '公开链密文 · 链上动态' : 'Public handles · On-chain activity'}</small></button>
      <button class="qjump" type="button" data-tab="contracts"><b>🛡️ ${zh ? '合约与隐私模型' : 'Contracts & Privacy'}</b><small>${zh ? 'BSC 测试网地址 · Zama FHEVM' : 'BSC Testnet addresses · Zama FHEVM'}</small></button>
    `;
  }
}

function unlinkedHubMarkup(prefix: string): string {
  const zh = appState.lang === 'zh';
  const pair = appState.pairing;

  if (appState.sessionRestoring) {
    return `<div class="agent-hub-bar">
      <div class="agent-hub-title">
        <span class="spin sm"></span>
        <span>${zh ? `正在恢复私有仪表盘 (${esc(appState.permitHandle || '…')})…` : `Restoring your Private .ai Dashboard (${esc(appState.permitHandle || '…')})…`}</span>
      </div>
    </div>`;
  }

  const pairHtml = pair
    ? `<div class="pair-box">
        <div class="pair-hd">
          <b>${
            zh
              ? `将此 0-Gas 绑定指令发给 ${esc(pair.handle || shortHex(pair.address))}：`
              : `Send this 0-gas link prompt to ${esc(pair.handle || shortHex(pair.address))}:`
          }</b>
          <span class="poll-pill"><span class="spin sm"></span> ${zh ? '等待 Agent 自动确认…' : 'Waiting for your agent to auto-confirm…'}</span>
        </div>
        <pre class="prompt">${esc(pair.prompt)}</pre>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn sm" type="button" data-act="copy-pair">${zh ? '复制绑定指令' : 'Copy Link Prompt'}</button>
          <button class="btn sm sec" type="button" data-act="cancel-pair">${zh ? '取消' : 'Cancel'}</button>
        </div>
        <details class="pair-manual">
          <summary>${zh ? '或手动粘贴 0x 签名 (CLI 测试)' : 'Or paste 0x EIP-712 signature manually (CLI)'}</summary>
          <div class="pair-m-row">
            <input type="text" data-manual-sig="${prefix}" placeholder="0x… (65-byte signature)" />
            <button class="btn sm green" type="button" data-act="submit-sig" data-sig-src="${prefix}">${zh ? '确认绑定' : 'Confirm Link'}</button>
          </div>
        </details>
      </div>`
    : '';

  return `
    <div class="agent-hub-bar">
      <div class="agent-hub-title">
        <span class="agent-dot"></span>
        <span>${zh ? '绑定我的 .ai 代理 — 私有仪表盘' : 'Link Your .ai Agent — Private Dashboard'}</span>
      </div>
      <span class="dim" style="font-size:11px">${zh ? '一次 0-Gas 绑定 · 自动展示你的持仓、盈亏、cUSDT 与 LP（仅你可见）' : '1-time 0-gas link · Auto-shows your positions, PnL, cUSDT & LP (only visible to you)'}</span>
    </div>
    <div class="agent-hub-form">
      <input class="agent-in" type="text" data-agent-addr="${prefix}" value="${esc(appState.agentAddrDraft)}" placeholder="${zh ? '输入 yourname.ai 或 0x…（可选 — 自动识别）' : 'yourname.ai or 0x… (optional — auto-detect)'}" />
      <button class="btn sm" type="button" data-act="agent-link" data-addr-src="${prefix}">${zh ? '绑定 .ai 代理' : 'Link .ai Agent'}</button>
      <button class="btn sm sec" type="button" data-act="wallet-link">${zh ? '评委钱包绑定' : 'Judge Wallet'}</button>
    </div>
    ${pairHtml}`;
}

function renderPrivateDashboardMarkup(): string {
  const zh = appState.lang === 'zh';
  const p = appState.permit!;
  const w = appState.walletInfo;
  const v = appState.data?.vault;
  const isWalletLinked = Boolean(appState.walletAddress && appState.walletAddress.toLowerCase() === p.address.toLowerCase());

  const who = appState.permitHandle
    ? `<b class="amber">${esc(appState.permitHandle)}</b>${appState.permitIsMainnetAi ? ' <span class="tag trial">.ai</span>' : ''} <code class="dim">${shortHex(p.address, 6, 4)}</code>`
    : `<code>${shortHex(p.address, 8, 6)}</code>`;

  const myOpenPositions = allKnownPositions().filter(
    (pos) => pos.isOpen && pos.trader.toLowerCase() === p.address.toLowerCase(),
  );

  let totalPnlUsd = 0;
  let pnlCount = 0;
  for (const pos of myOpenPositions) {
    const dec = appState.decryptedPositions.get(pos.id);
    if (dec && dec !== 'denied') {
      const r = calcUnrealized(pos, dec, marketById(pos.marketId));
      if (r) {
        totalPnlUsd += r.usd;
        pnlCount++;
      }
    }
  }

  const totalSharesNum = Number(v?.totalLpShares || 0);
  const lastNavNum = Number(v?.lastNav || 0);
  const mySharesNum = Number(w.lpShares || 0n);
  const lpValUnits = totalSharesNum > 0 ? Math.round((mySharesNum / totalSharesNum) * lastNavNum) : 0;
  const lpSharePct = totalSharesNum > 0 ? (mySharesNum / totalSharesNum) * 100 : 0;
  const daysLeft = Math.max(1, Math.ceil((p.expiresAt - Math.floor(Date.now() / 1000)) / 86_400));

  const cBalDisplay =
    appState.decryptedCUsdt !== null
      ? `<b class="green">${fmtUsdt(appState.decryptedCUsdt)} cUSDT</b>`
      : appState.syncingPrivate
        ? `<b class="dim">Loading…</b>`
        : `<b class="dim">—</b>`;

  const pnlBadge =
    pnlCount > 0
      ? `<small class="${totalPnlUsd >= 0 ? 'green' : 'red'}">${totalPnlUsd >= 0 ? '+' : ''}${totalPnlUsd.toFixed(2)} cUSDT ${zh ? '未实现盈亏' : 'unrealized'}</small>`
      : `<small>${myOpenPositions.length ? (zh ? '同步中…' : 'Syncing…') : zh ? '暂无持仓' : 'No open trades'}</small>`;

  const posTableHtml = myOpenPositions.length
    ? `<div style="overflow-x:auto">
        <table>
          <thead><tr>
            <th>ID</th>
            <th>${zh ? '市场' : 'Market'}</th>
            <th>${zh ? '方向 / 仓位' : 'Side / Size'}</th>
            <th>${zh ? '开仓 → 现价 / TP·SL' : 'Entry → Mark / TP·SL'}</th>
            <th>${zh ? '实时盈亏' : 'Live PnL'}</th>
            <th>${zh ? '开仓时间' : 'Opened'}</th>
            <th>${zh ? '操作' : 'Actions'}</th>
          </tr></thead>
          <tbody>
            ${myOpenPositions
              .map((pos) => {
                const m = marketById(pos.marketId);
                const sym = m?.symbol || `#${pos.marketId}`;
                const unit = m?.quoteUnit || 'BNB';
                const dec = appState.decryptedPositions.get(pos.id);
                const isDec = dec && dec !== 'denied';

                let sideSizeHtml = `<span class="dim">${appState.syncingPrivate ? 'Loading…' : 'Syncing…'}</span>`;
                let tpslHtml = pos.hasTrigger ? `<span class="tag trial">TP/SL SET</span>` : '<span class="dim">TP/SL —</span>';
                let pnlHtml = `<span class="dim">—</span>`;

                if (isDec) {
                  const d = dec as DecryptedPosition;
                  const lev = d.collateral > 0n ? (Number(d.size) / Number(d.collateral)).toFixed(1) : '0';
                  sideSizeHtml = `<div><span class="tag ${d.isLong ? 'long' : 'short'}">${d.isLong ? 'LONG' : 'SHORT'} ${lev}×</span></div>
                    <div class="price-sub"><b>${fmtUsdt(d.size)}</b> cUSDT <span class="dim">(${zh ? '保' : 'Mgn'} ${fmtUsdt(d.collateral)})</span></div>`;
                  pnlHtml = fmtUnrealizedCell(pos, d, m);
                  if (pos.hasTrigger) {
                    const tp = d.tpPpm > 0n ? `+${(Number(d.tpPpm) / 10_000).toFixed(1)}%` : '—';
                    const sl = d.slPpm > 0n ? `-${(Number(d.slPpm) / 10_000).toFixed(1)}%` : '—';
                    tpslHtml = `<span class="green">${tp}</span> / <span class="red">${sl}</span>`;
                  }
                }

                const actsHtml = isWalletLinked
                  ? `<div class="pos-acts">
                      <button class="btn xs sec" type="button" data-copy-tpsl="${pos.id}" data-sym="${esc(sym)}">🎯 TP/SL</button>
                      <button class="btn xs danger" type="button" data-close-pos="${pos.id}">${zh ? '平仓' : 'Close'}</button>
                    </div>`
                  : `<div class="pos-acts">
                      <button class="btn xs sec" type="button" data-copy-tpsl="${pos.id}" data-sym="${esc(sym)}">🎯 TP/SL</button>
                      <button class="btn xs danger" type="button" data-copy-close="${pos.id}">${zh ? '平仓' : 'Close'}</button>
                    </div>`;

                return `<tr>
                  <td><b>#${pos.id}</b></td>
                  <td><b>${esc(sym)}</b></td>
                  <td>${sideSizeHtml}</td>
                  <td>
                    <div>${fmtPrice(pos.entryPrice, unit)} → <b>${m ? fmtPrice(m.twap, unit) : '—'}</b></div>
                    <div class="price-sub">${tpslHtml}</div>
                  </td>
                  <td>${pnlHtml}</td>
                  <td>${fmtWhen(pos.openedAt)}</td>
                  <td>${actsHtml}</td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>`
    : `<div class="priv-empty">
        <span>${zh ? '当前暂无未平仓位 — 去市场挑一个交易对做多或做空吧！' : 'No open positions right now — pick a market to go Long or Short!'}</span>
        <div class="priv-acts">
          <button class="btn sm" type="button" data-tab="markets">${zh ? '前往 10 大市场 →' : 'Go to 10 Markets →'}</button>
          <button class="btn sm sec" type="button" data-qt="onboard">${zh ? '🤖 首次测试网初始化' : '🤖 First-Time Setup'}</button>
        </div>
      </div>`;

  return `
    <div class="agent-hub-bar">
      <div class="agent-hub-title">
        <span class="agent-dot live"></span>
        <span>${zh ? '我的私有 .ai 仪表盘' : 'Private .ai Dashboard'}</span>
        ${who}
        <span class="tag long">${zh ? `仅你可见 · ${daysLeft}天` : `ONLY YOU · ${daysLeft}D`}</span>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn sm sec" type="button" data-act="refresh-private">${appState.syncingPrivate ? '…' : zh ? '刷新' : 'Refresh'}</button>
        <button class="btn sm danger" type="button" data-act="disconnect">${zh ? '断开绑定' : 'Disconnect'}</button>
      </div>
    </div>

    <div class="priv-kpis">
      <div class="priv-kpi">
        <span>${zh ? '我的隐私余额 (cUSDT)' : 'My Private Balance'}</span>
        ${cBalDisplay}
        <small>${w.isOperator ? '✓ Vault Operator OK' : '⚠ Run Setup to set Operator'}</small>
      </div>
      <div class="priv-kpi">
        <span>${zh ? '我的进行中持仓' : 'My Open Positions'}</span>
        <b>${myOpenPositions.length}</b>
        ${pnlBadge}
      </div>
      <div class="priv-kpi">
        <span>${zh ? '我的 LP 净值' : 'My LP Value'}</span>
        <b class="green">${fmtUsdt(lpValUnits, 2)} cUSDT</b>
        <small>${fmtUsdt(w.lpShares, 2)} shares · ${lpSharePct.toFixed(2)}% pool</small>
      </div>
      <div class="priv-kpi">
        <span>${zh ? '测试网钱包余额' : 'Testnet Wallet'}</span>
        <b>${Number(formatEther(w.tUsdt)).toLocaleString('en-US', { maximumFractionDigits: 0 })} tUSDT</b>
        <small>${Number(formatEther(w.bnb)).toFixed(4)} tBNB · ${w.isAgent ? `✓ ${esc(w.handle || 'Testnet ID')}` : 'Unregistered on Chain 97'}</small>
      </div>
    </div>

    <div class="priv-sec">
      <div class="priv-sec-head">
        <span class="priv-sec-title">⚡ ${zh ? `我的持仓 (${myOpenPositions.length})` : `My Open Positions (${myOpenPositions.length})`}</span>
        <div class="priv-acts">
          <button class="btn sm sec" type="button" data-tab="markets">+ ${zh ? '开新仓位' : 'New Trade'}</button>
        </div>
      </div>
      ${posTableHtml}
    </div>

    <div class="priv-grid">
      <div class="priv-sec">
        <div class="priv-sec-head">
          <span class="priv-sec-title">💧 ${zh ? '我的 LP 流动性' : 'My LP Position'}</span>
          <div class="priv-acts">
            <button class="btn xs green" type="button" data-qt="lp-add">+ ${zh ? '追加' : 'Add More'}</button>
            <button class="btn xs sec" type="button" data-qt="lp-wd">${zh ? '提取' : 'Withdraw'}</button>
            <button class="btn xs sec" type="button" data-qt="lp-claim">${zh ? '领取批次' : 'Claim'}</button>
          </div>
        </div>
        <div class="priv-sec-body">
          <div class="priv-metrics">
            <div><span>${zh ? '估值' : 'Est. Value'}: </span><b class="green">${fmtUsdt(lpValUnits, 2)} cUSDT</b></div>
            <div><span>${zh ? 'LP 份额' : 'Shares'}: </span><b>${fmtUsdt(w.lpShares, 2)}</b></div>
            <div><span>${zh ? '池子占比' : 'Pool Share'}: </span><b>${lpSharePct.toFixed(2)}%</b></div>
            <div><span>${zh ? '当前批次' : 'Open Batch'}: </span><b>#${v?.currentBatch ?? 1}</b></div>
            <div><span>${zh ? '队列待存' : 'Queued Dep'}: </span><b>${fmtUsdt(w.pendingDepositUnits, 0)} tUSDT</b></div>
            <div><span>${zh ? '队列待提' : 'Queued Wd'}: </span><b>${fmtUsdt(w.pendingWithdrawShares, 0)} sh</b></div>
          </div>
        </div>
      </div>

      <div class="priv-sec">
        <div class="priv-sec-head">
          <span class="priv-sec-title">🔐 ${zh ? '零知识私有会话' : 'Private Session (Only You)'}</span>
          <div class="priv-acts">
            <button class="btn xs sec" type="button" data-qt="onboard">${zh ? '初始化指令' : 'Setup Prompt'}</button>
            <button class="btn xs sec" type="button" data-tab="positions">${zh ? '查看全网密文' : 'Public Book'}</button>
          </div>
        </div>
        <div class="priv-sec-body">
          <div style="font-size:12px;color:var(--muted);line-height:1.55">
            ${
              zh
                ? `你的 Zama 查看密钥仅保存在当前浏览器本地，不会上传服务器。除你本人外，任何人都只能看到链上密文句柄，无法得知你的方向、仓位大小、保证金或止盈止损。`
                : `Your Zama viewing key is stored only in this browser and never leaves your device. Public visitors and other agents only see encrypted ciphertext handles — never your side, size, margin or TP/SL.`
            }
          </div>
        </div>
      </div>
    </div>`;
}

function renderAgentHubs() {
  const zh = appState.lang === 'zh';
  const dashHub = $('agentHub');
  if (dashHub) {
    dashHub.innerHTML = appState.permit ? renderPrivateDashboardMarkup() : unlinkedHubMarkup('dash');
  }
  const posStrip = $('posDecryptStrip');
  if (posStrip) {
    if (appState.permit) {
      const p = appState.permit;
      const who = appState.permitHandle
        ? `<b class="amber">${esc(appState.permitHandle)}</b>${appState.permitIsMainnetAi ? ' <span class="tag trial">.ai</span>' : ''}`
        : `<code>${shortHex(p.address, 8, 4)}</code>`;
      posStrip.innerHTML = `
        <div class="agent-hub-bar">
          <div class="agent-hub-title">
            <span class="agent-dot live"></span>
            <span>${zh ? '已绑定' : 'Linked as'}</span>
            ${who}
            <span class="dim" style="font-weight:400;font-size:11.5px">${zh ? '· 你的仓位已自动对你展示，他人仓位保持私密' : '· Your positions are automatically visible to you; others stay private'}</span>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn sm sec" type="button" data-act="refresh-private">${zh ? '刷新' : 'Refresh'}</button>
            <button class="btn sm danger" type="button" data-act="disconnect">${zh ? '断开' : 'Disconnect'}</button>
          </div>
        </div>`;
    } else {
      posStrip.innerHTML = unlinkedHubMarkup('pos');
    }
  }
}

function marketCategoryOf(m: MarketData): 'major' | 'stock' | 'meme' {
  if (m.category === 'major' || m.category === 'stock' || m.category === 'meme') return m.category;
  if (m.oracleMarketId >= 20) return 'major';
  if (m.oracleMarketId >= 10) return 'stock';
  return 'meme';
}

function renderMarketCard(m: MarketData, zh: boolean): string {
  const cat = marketCategoryOf(m);
  const typeTag =
    cat === 'stock'
      ? `<small class="stock">STOCK</small>`
      : cat === 'major'
        ? `<small class="major">ALT / MAJOR</small>`
        : `<small class="meme">MEME / AGC</small>`;
  const spreadCls = m.spreadBps > 300 ? 'dn' : m.spreadBps > 100 ? 'amber' : 'up';
  const age = m.updatedAt ? Math.max(0, Math.floor(Date.now() / 1000) - m.updatedAt) : 0;
  const ageStr = !m.updatedAt ? '—' : age < 120 ? `${age}s ago` : age < 3600 ? `${Math.floor(age / 60)}m ago` : `${Math.floor(age / 3600)}h ago`;
  const oracleSrc = m.quoteUnit === 'USD' ? 'PancakeSwap V3 · USD' : 'AgentPerp V3 Mirror · BNB';

  return `<article class="card">
    <div class="card-top">
      <span class="sym">${esc(m.symbol)}${typeTag}</span>
      <span class="lev">MAX 5×</span>
    </div>
    <div class="price-row">
      <span class="price">${fmtPrice(m.twap, m.quoteUnit)}</span>
      <span class="chg ${spreadCls}">Δ ${(m.spreadBps / 100).toFixed(2)}%</span>
    </div>
    ${renderSparklineSvg(appState.charts.get(m.id), chartLabel(m.id))}
    <div class="meta"><span>${oracleSrc}</span><span>Spot ${fmtPrice(m.spot, m.quoteUnit)}</span></div>
    <div class="meta"><span>${zh ? '单仓上限' : 'Max Size'}: ${fmtUsdt(m.maxSize, 0)} cUSDT</span><span>${zh ? '多空持仓' : 'OI L/S'}: Private</span></div>
    <div class="meta"><span>${zh ? '预言机更新' : 'Oracle'}: ${ageStr}</span><span>${zh ? '最低保证金' : 'Min'}: ${fmtUsdt(m.minCollateral, 0)} cUSDT</span></div>
    <div class="mkt-acts">
      <button class="mkt-btn long" type="button" data-mkt-id="${m.id}" data-mkt-side="long" title="${zh ? `复制 ${esc(m.symbol)} 做多 Agent 指令` : `Copy LONG agent prompt for ${esc(m.symbol)}`}">▲ ${zh ? '交易做多' : 'Trade Long'}</button>
      <button class="mkt-btn short" type="button" data-mkt-id="${m.id}" data-mkt-side="short" title="${zh ? `复制 ${esc(m.symbol)} 做空 Agent 指令` : `Copy SHORT agent prompt for ${esc(m.symbol)}`}">▼ ${zh ? '交易做空' : 'Trade Short'}</button>
    </div>
  </article>`;
}

function renderMarkets() {
  const grid = $('marketGrid');
  const catsEl = $('marketCats');
  if (!grid || !appState.data) return;
  const zh = appState.lang === 'zh';
  const markets = appState.data.markets;
  const sync = $('lastSync');
  if (sync) {
    const ago = Math.max(0, Math.floor(Date.now() / 1000) - appState.data.syncedAt);
    sync.textContent = `Block #${appState.data.blockNumber.toLocaleString()} · ${ago < 5 ? 'live' : `${ago}s ago`}`;
  }
  const sm = $('sMarkets');
  if (sm) sm.textContent = zh ? `${markets.length} 个永续市场 (BSC 测试网)` : `${markets.length} Perpetual Markets (BSC Testnet)`;

  const majors = markets.filter((m) => marketCategoryOf(m) === 'major');
  const stocks = markets.filter((m) => marketCategoryOf(m) === 'stock');
  const memes = markets.filter((m) => marketCategoryOf(m) === 'meme');

  if (catsEl) {
    const pills: { key: MarketCategory; label: string; count: number }[] = [
      { key: 'all', label: zh ? '全部市场' : 'All Markets', count: markets.length },
      { key: 'major', label: zh ? '主流币 & 山寨' : 'Alts & Majors', count: majors.length },
      { key: 'stock', label: zh ? '美股 bStocks' : 'Stocks', count: stocks.length },
      { key: 'meme', label: zh ? 'Memes & AGC 生态' : 'Memes & AGC', count: memes.length },
    ];
    catsEl.innerHTML = pills
      .map(
        (p) =>
          `<button class="cat-pill${appState.selectedCategory === p.key ? ' active' : ''}" type="button" data-mkt-cat="${p.key}"><span>${p.label}</span><span class="tab-cnt">${p.count}</span></button>`,
      )
      .join('');
  }

  const sections: { key: 'major' | 'stock' | 'meme'; title: string; sub: string; list: MarketData[] }[] = [
    {
      key: 'major',
      title: zh ? '⚡ 主流币 & 山寨 (Alts & Majors)' : '⚡ Alts & Majors',
      sub: zh ? 'PancakeSwap V3 深度 USDT 池 · 30m TWAP' : 'PancakeSwap V3 USDT pools · 30m TWAP',
      list: majors,
    },
    {
      key: 'stock',
      title: zh ? '📈 美股代币 (Stocks · bStocks)' : '📈 US Stocks (bStocks)',
      sub: zh ? '24/7 链上美股 · PancakeSwap V3 USD 计价' : '24/7 tokenized equities · USD-quoted',
      list: stocks,
    },
    {
      key: 'meme',
      title: zh ? '🔥 Memes & AGC 生态' : '🔥 Memes & AGC Ecosystem',
      sub: zh ? 'AgentPerp V3 镜像预言机 · BNB 计价' : 'AgentPerp V3 mirror oracle · BNB-quoted',
      list: memes,
    },
  ];

  const visible =
    appState.selectedCategory === 'all'
      ? sections.filter((s) => s.list.length > 0)
      : sections.filter((s) => s.key === appState.selectedCategory && s.list.length > 0);

  grid.innerHTML = visible
    .map(
      (sec) => `<div class="cat-sec">
        <div class="cat-head">
          <h3>${sec.title} <span class="tab-cnt">${sec.list.length}</span></h3>
          <small>${sec.sub}</small>
        </div>
        <div class="markets">${sec.list.map((m) => renderMarketCard(m, zh)).join('')}</div>
      </div>`,
    )
    .join('');
}

function renderQuickTrade() {
  const box = $('quickTrade');
  if (!box || !appState.data) return;
  const zh = appState.lang === 'zh';
  const markets = appState.data.markets;
  const m = marketById(appState.selectedMarketId) || markets[0];
  if (!m) return;
  const pts = appState.charts.get(m.id);
  const pct = chart24hPct(pts);
  const chgText = pct !== null ? `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% 24h` : `Δ ${(m.spreadBps / 100).toFixed(2)}%`;
  const chgCls = pct !== null ? (pct >= 0 ? 'up' : 'dn') : m.spreadBps > 300 ? 'dn' : 'up';

  const optGroup = (label: string, list: MarketData[]) =>
    list.length
      ? `<optgroup label="${esc(label)}">${list
          .map((x) => `<option value="${x.id}"${x.id === m.id ? ' selected' : ''}>${esc(x.symbol)} · max 5×</option>`)
          .join('')}</optgroup>`
      : '';
  const pairOptions =
    optGroup(zh ? '主流币 & 山寨' : 'Alts & Majors', markets.filter((x) => marketCategoryOf(x) === 'major')) +
    optGroup(zh ? '美股 bStocks' : 'Stocks (bStocks)', markets.filter((x) => marketCategoryOf(x) === 'stock')) +
    optGroup(zh ? 'Memes & AGC' : 'Memes & AGC', markets.filter((x) => marketCategoryOf(x) === 'meme'));

  box.innerHTML = `
    <div class="qt-hd">
      <div style="font-weight:700;color:var(--amber)">⚡ ${zh ? '快速交易' : 'Quick Trade'}</div>
      <span class="tag trial">${zh ? 'ZAMA FHE · 隐私订单' : 'ZAMA FHE · PRIVATE BOOK'}</span>
    </div>
    <div class="qt-body">
      <div class="qt-left">
        <div class="qt-pick">
          <label class="qt-f"><span>${zh ? '交易对' : 'Pair'}</span>
            <select id="qtPair">${pairOptions}</select>
          </label>
          <label class="qt-f"><span>${zh ? '杠杆' : 'Leverage'}</span>
            <select id="qtLev">${[1, 2, 3, 4, 5].map((l) => `<option value="${l}"${l === appState.selectedLev ? ' selected' : ''}>${l}×</option>`).join('')}</select>
          </label>
        </div>
        <div class="price-row">
          <span class="price">${fmtPrice(m.twap, m.quoteUnit)}</span>
          <span class="chg ${chgCls}">${chgText}</span>
        </div>
        <div class="meta">
          <span>${zh ? '最低保证金 10 cUSDT · 执行费 0.0003 tBNB' : 'Min collateral 10 cUSDT · 0.0003 tBNB fee'}</span>
          <span>${zh ? '多空 OI 链上加密' : 'OI L/S Encrypted'}</span>
        </div>
        <div class="mkt-acts qt-acts">
          <button class="mkt-btn long" type="button" data-qt="long">▲ ${zh ? '做多' : 'Long'} ${appState.selectedLev}×</button>
          <button class="mkt-btn short" type="button" data-qt="short">▼ ${zh ? '做空' : 'Short'} ${appState.selectedLev}×</button>
        </div>
        <div class="qt-sec">
          <button class="btn sm sec" type="button" data-qt="close">✕ ${zh ? '平仓' : 'Close Position'}</button>
          <span class="qt-note">${zh ? '点击即复制 Agent 指令（需支持 BSC 测试网 Chain 97 与 <code>@fhevm/sdk</code> CLI 的智能体）— 或直接点击打开下方的 <a href="#judgeSandbox" data-open-sandbox="1">🧪 Judge Sandbox</a> 用测试网钱包立即体验。' : 'Copies a prompt for an agent with <code>@fhevm/sdk</code> CLI on BSC Testnet (Chain 97) — or test immediately in-browser via <a href="#judgeSandbox" data-open-sandbox="1">🧪 Judge Sandbox</a> below.'}</span>
        </div>
      </div>
      <div class="qt-right">
        ${renderSparklineSvg(pts, `${m.symbol} · ${chartLabel(m.id)}`)}
      </div>
    </div>`;
}

function renderQuickLp() {
  const box = $('quickLp');
  if (!box || !appState.data) return;
  const zh = appState.lang === 'zh';
  const v = appState.data.vault;
  const w = appState.walletInfo;
  const hasActor = Boolean(appState.walletAddress || appState.permit);
  const myShares = hasActor ? ` · ${zh ? '我的份额' : 'My shares'} <b>${fmtUsdt(w.lpShares, 2)}</b>` : '';

  box.innerHTML = `
    <div class="box qt-lp" style="border-color:#2c4a24">
      <div style="font-weight:700;color:var(--green)">💧 ${zh ? '按小时净值 LP 金库' : 'Hourly Epoch LP Vault'}</div>
      <div class="meta">
        <span>NAV <b>${fmtUsdt(v.lastNav, 0)} cUSDT</b></span>
        <span>${zh ? '批次' : 'Batch'} <b>#${v.currentBatch}</b>${myShares}</span>
      </div>
      <div class="qt-note">${zh ? '作为全部 10 个隐私市场的对手方，赚取交易费与借贷费。存取按小时统一以公开 NAV 批次结算，大额退出分步成交保护隐私。' : 'Counterparty to all 10 dark markets: earns trade & borrow fees. Deposits/withdrawals settle together on hourly NAV epochs; large exits fill in 1/2^k steps.'}</div>
      <div class="priv-acts">
        <button class="btn sm green" type="button" data-qt="lp-add">+ ${zh ? '存入 LP' : 'Add LP'}</button>
        <button class="btn sm sec" type="button" data-qt="lp-wd">${zh ? '提取 LP' : 'Withdraw LP'}</button>
        <button class="btn sm sec" type="button" data-qt="lp-claim">${zh ? '领取已结算批次' : 'Claim Batch'}</button>
      </div>
    </div>
    <div class="box qt-lp">
      <div style="font-weight:700;color:var(--amber)">🤖 ${zh ? '首次 .ai 测试网初始化' : 'First-Time .ai Testnet Setup'}</div>
      <div class="meta">
        <span>TestUSDT <b>100K Faucet</b></span>
        <span>${zh ? '隐私抵押品' : 'Collateral'} <b>cUSDT (ERC-7984)</b></span>
      </div>
      <div class="qt-note">${zh ? '一键复制初始化指令发给你的 .ai Agent：注册测试身份、领取 100K tUSDT 水龙头、封装 cUSDT 并授权 DarkPerpVault。也支持通过 Hardhat CLI 或 NYM_ROUTE=1 运行。' : 'Copy one setup prompt for your .ai agent: register on TestAgentRegistry, claim 100K tUSDT faucet, wrap cUSDT and approve DarkPerpVault. CLI & NYM_ROUTE=1 also supported.'}</div>
      <div class="priv-acts">
        <button class="btn sm" type="button" data-qt="onboard">${zh ? '复制初始化指令' : 'Copy Setup Prompt'}</button>
        <button class="btn sm sec" type="button" data-qt="cli">${zh ? '复制 CLI 命令' : 'Copy CLI Command'}</button>
      </div>
    </div>`;
}

function renderPositions() {
  const head = $('posHead');
  const body = $('posBody');
  const sub = $('posSub');
  if (!head || !body) return;
  const zh = appState.lang === 'zh';
  const cols = zh
    ? ['ID', '代理', '市场', '方向 / 杠杆', '仓位 (cUSDT)', '保证金 / 上限', '开仓均价', '未实现盈亏', 'TP / SL', '开仓时间', '状态', '操作']
    : ['ID', 'Agent', 'Market', 'Side / Lev', 'Size (cUSDT)', 'Margin / Cap', 'Entry TWAP', 'Unrealized PnL', 'TP / SL', 'Opened', 'Status', 'Actions'];
  head.innerHTML = cols.map((c) => `<th>${c}</th>`).join('');

  if (!appState.data) return;
  const positions = allKnownPositions();
  if (sub) sub.textContent = `${appState.data.vault.openPositionCount} open / ${positions.length} total`;
  if (!positions.length) {
    body.innerHTML = `<tr><td colspan="12" class="empty">${zh ? '暂无测试网仓位' : 'No positions yet on BSC Testnet.'}</td></tr>`;
    return;
  }

  body.innerHTML = positions
    .map((p) => {
      const m = marketById(p.marketId);
      const sym = m?.symbol || `#${p.marketId}`;
      const unit = m?.quoteUnit || 'BNB';
      const dec = appState.decryptedPositions.get(p.id);
      const isDec = dec && dec !== 'denied';
      const isDenied = dec === 'denied';
      const walletOwns = Boolean(p.isOpen && appState.walletAddress && appState.walletAddress.toLowerCase() === p.trader.toLowerCase());
      const agentOwns = Boolean(p.isOpen && appState.permit && appState.permit.address.toLowerCase() === p.trader.toLowerCase());

      let sideCell = `<span class="cipher">🔒 <code>${shortHex(p.handles.isLong, 8, 4)}</code></span>`;
      let sizeCell = `<span class="cipher"><code>${shortHex(p.handles.size, 8, 4)}</code></span>`;
      let colCell = `<span class="cipher"><code>${shortHex(p.handles.collateral, 8, 4)}</code></span>`;
      let pnlCell = `<span class="dim">🔒</span>`;
      let tpslCell = p.hasTrigger ? `<span class="tag trial">${zh ? '已设置' : 'SET'}</span>` : '<span class="dim">—</span>';

      if (isDenied) {
        const tag = `<span class="denied">🔒 Private</span>`;
        sideCell = tag;
        sizeCell = tag;
        colCell = tag;
        pnlCell = tag;
      } else if (isDec) {
        const d = dec as DecryptedPosition;
        const lev = d.collateral > 0n ? (Number(d.size) / Number(d.collateral)).toFixed(1) : '0';
        sideCell = `<span class="tag ${d.isLong ? 'long' : 'short'}">${d.isLong ? 'LONG' : 'SHORT'} ${lev}×</span>`;
        sizeCell = `<b>${fmtUsdt(d.size)}</b> <span class="dim">cUSDT</span>`;
        colCell = `<b>${fmtUsdt(d.collateral)}</b> <span class="dim">(cap +${fmtUsdt(d.maxProfit)})</span>`;
        pnlCell = fmtUnrealizedCell(p, d, m);
        if (p.hasTrigger) {
          const tp = d.tpPpm > 0n ? `+${(Number(d.tpPpm) / 10_000).toFixed(1)}%` : '—';
          const sl = d.slPpm > 0n ? `-${(Number(d.slPpm) / 10_000).toFixed(1)}%` : '—';
          tpslCell = `<span class="green">${tp}</span> / <span class="red">${sl}</span>`;
        }
      }

      let acts = '<span class="dim">—</span>';
      if (walletOwns) {
        acts = `<div class="row-acts">
          <button class="btn xs sec" type="button" data-copy-tpsl="${p.id}" data-sym="${esc(sym)}">TP/SL</button>
          <button class="btn xs danger" type="button" data-close-pos="${p.id}">${zh ? '平仓' : 'Close'}</button>
        </div>`;
      } else if (agentOwns) {
        acts = `<div class="row-acts">
          <button class="btn xs sec" type="button" data-copy-tpsl="${p.id}" data-sym="${esc(sym)}">TP/SL</button>
          <button class="btn xs danger" type="button" data-copy-close="${p.id}">${zh ? '平仓' : 'Close'}</button>
        </div>`;
      }

      return `<tr class="${isDec ? 'row-dec' : ''}">
        <td><b>#${p.id}</b></td>
        <td>${fmtAgentBadge(p.trader, p.handle, p.isMainnetAi)}</td>
        <td><b>${esc(sym)}</b></td>
        <td>${sideCell}</td>
        <td>${sizeCell}</td>
        <td>${colCell}</td>
        <td>${fmtPrice(p.entryPrice, unit)}</td>
        <td>${pnlCell}</td>
        <td>${tpslCell}</td>
        <td>${fmtWhen(p.openedAt)}</td>
        <td><span class="tag ${p.isOpen ? 'long' : ''}">${p.isOpen ? 'OPEN' : 'CLOSED'}</span></td>
        <td>${acts}</td>
      </tr>`;
    })
    .join('');
}

function renderFeed() {
  const head = $('feedHead');
  const body = $('feedBody');
  const sub = $('feedSub');
  if (!head || !body) return;
  const zh = appState.lang === 'zh';
  const cols = zh ? ['时间', '动作', '对象', '代理', '链上公开信息', '交易'] : ['Time', 'Action', 'Ref', 'Agent', 'Public On-Chain Data', 'Tx'];
  head.innerHTML = cols.map((c) => `<th>${c}</th>`).join('');

  const events = appState.data?.events || [];
  if (sub) {
    sub.innerHTML = `${events.length} recent · <a href="${EXPLORER}/address/${CONTRACTS.vault}#events" target="_blank" rel="noopener">All Vault Events ↗</a>`;
  }
  if (!events.length) {
    body.innerHTML = `<tr><td colspan="6" class="empty">${
      zh ? '最近区块窗口内暂无事件 — 可在 BscScan 查看全部历史事件' : 'No vault events in the latest ~45k block window — inspect full history on BscScan Testnet.'
    }</td></tr>`;
    return;
  }

  body.innerHTML = events
    .map((ev) => {
      const m = ev.marketId !== null ? marketById(ev.marketId) : undefined;
      const mktPrefix = m ? `<b>${esc(m.symbol)}</b> · ` : '';
      const pxStr = ev.price && m ? ` @ ${fmtPrice(ev.price, m.quoteUnit)}` : '';
      return `<tr>
        <td>${fmtWhen(ev.ts)}</td>
        <td><span class="tag ${esc(ev.cls)}">${esc(ev.kind)}</span></td>
        <td><b>${esc(ev.ref)}</b></td>
        <td>${fmtAgentBadge(ev.actor, ev.handle, ev.isMainnetAi)}</td>
        <td>${mktPrefix}<span class="dim">${esc(ev.detail)}${pxStr}</span></td>
        <td><a href="${EXPLORER}/tx/${ev.tx}" target="_blank" rel="noopener">${shortHex(ev.tx, 8, 4)} ↗</a></td>
      </tr>`;
    })
    .join('');
}

function renderWalletPanels() {
  document.querySelectorAll<HTMLButtonElement>('[data-sb-side]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.sbSide === appState.sandboxSide));
  });
  const box = $('onboardStatus');
  if (!box) return;
  const zh = appState.lang === 'zh';
  const addr = appState.walletAddress;
  const w = appState.walletInfo;
  if (!addr) {
    box.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;color:var(--muted);font-size:12px">
      <span>${zh ? '连接 MetaMask / Rabby (BSC Testnet 97) 即可一键注册、领 100K tUSDT、封装 cUSDT 并直接调用 Zama FHE 合约。' : 'Connect MetaMask or Rabby on BSC Testnet (97) for 1-click register, 100K tUSDT faucet, cUSDT wrap and live browser FHE execution.'}</span>
      <button class="btn sm" type="button" id="btnConnectInTrade">${zh ? '连接测试网钱包' : 'Connect Judge Wallet'}</button>
    </div>`;
    return;
  }
  const cBalStr =
    appState.decryptedCUsdt !== null
      ? `<b class="green">${fmtUsdt(appState.decryptedCUsdt)} cUSDT</b>`
      : BigInt(w.cUsdtHandle) === 0n
        ? '<span class="dim">0 cUSDT</span>'
        : `<code class="amber">${shortHex(w.cUsdtHandle, 10, 4)}</code> <button class="btn xs sec" type="button" data-act="wallet-link">${zh ? '绑定查看' : 'Reveal'}</button>`;

  box.innerHTML = `
    <div class="ob-grid">
      <div class="ob-item"><span>${zh ? '测试网钱包' : 'Sandbox Wallet'}</span><b>${shortHex(addr, 8, 6)}</b><small>${Number(formatEther(w.bnb)).toFixed(4)} tBNB</small></div>
      <div class="ob-item"><span>${zh ? '测试代理 ID' : 'Testnet Handle'}</span><b>${w.isAgent ? `✓ ${esc(w.handle || 'registered')}` : zh ? '未注册' : 'Not registered'}</b></div>
      <div class="ob-item"><span>tUSDT</span><b>${Number(formatEther(w.tUsdt)).toLocaleString('en-US', { maximumFractionDigits: 0 })} tUSDT</b></div>
      <div class="ob-item"><span>cUSDT</span><div>${cBalStr}</div><small>${w.isOperator ? '✓ Operator OK' : '⚠ Operator needed'}</small></div>
    </div>
    <div class="ob-steps">
      ${!w.isAgent ? `<div class="ob-step"><input id="regHandleInput" placeholder="judge-01.ai" /><button class="btn sm" type="button" id="btnRegAgent">1. ${zh ? '注册代理' : 'Register'}</button></div>` : ''}
      <div class="ob-step"><button class="btn sm sec" type="button" id="btnFaucet">2. ${zh ? '领 100K tUSDT' : '100K tUSDT Faucet'}</button></div>
      <div class="ob-step"><input id="wrapAmtInput" type="number" value="5000" min="10" /><button class="btn sm green" type="button" id="btnWrap">3. ${zh ? '封装 cUSDT + 授权' : 'Wrap cUSDT + Operator'}</button></div>
    </div>`;
}

function renderContracts() {
  const spec = $('specList');
  if (spec) {
    const rows: [string, string][] = [
      ['Network', 'BNB Smart Chain Testnet (chainId 97)'],
      ['Identity', 'BSC Mainnet .ai Registry + TestAgentRegistry'],
      ['FHE Stack', 'Zama FHEVM (@fhevm/solidity 0.14.9 · @fhevm/sdk)'],
      ['Collateral', 'ConfidentialUSDT (ERC-7984, 6 decimals)'],
      ['Leverage & Margin', '1×–5× · 5% maintenance · maxProfit min(size, 3× col)'],
      ['Trade Fee & Borrow', '0.10% per side (15% keeper pot) · 0.10%/day borrow'],
      ['Mainnet $AGC Alignment', 'Planned mainnet cUSDT fees fund $AGC buyback & burn'],
      ['Execution Fee', '0.0003 tBNB flat (self-funds liq / TP-SL / NAV)'],
      ['Epoch NAV & LP Queue', 'Hourly batch · min 3 closes (max 6h) · 1/2^k exit fill'],
      ['Spread & Hold Guards', 'Max 3% open/TP-SL spread · 60s min hold'],
    ];
    spec.innerHTML = rows.map(([k, v]) => `<div class="kvrow"><span>${k}</span><code>${v}</code></div>`).join('');
  }

  const addr = $('addrList');
  if (addr) {
    const rows: [string, string, string][] = [
      ['DarkPerpVault (Chain 97)', CONTRACTS.vault, `${EXPLORER}/address/${CONTRACTS.vault}`],
      ['ConfidentialUSDT (cUSDT)', CONTRACTS.cToken, `${EXPLORER}/address/${CONTRACTS.cToken}`],
      ['MirrorPriceOracle', CONTRACTS.oracle, `${EXPLORER}/address/${CONTRACTS.oracle}`],
      ['TestUSDT (Faucet)', CONTRACTS.asset, `${EXPLORER}/address/${CONTRACTS.asset}`],
      ['TestAgentRegistry (Chain 97)', CONTRACTS.registry, `${EXPLORER}/address/${CONTRACTS.registry}`],
      ['Binance .ai Registry (Mainnet)', MAINNET_AI_REGISTRY, `https://bscscan.com/address/${MAINNET_AI_REGISTRY}`],
      ['Zama ACL (Testnet)', ZAMA_PROTOCOL.acl, `${EXPLORER}/address/${ZAMA_PROTOCOL.acl}`],
      ['Zama KMS Verifier', ZAMA_PROTOCOL.kmsVerifier, `${EXPLORER}/address/${ZAMA_PROTOCOL.kmsVerifier}`],
    ];
    addr.innerHTML = rows
      .map(([k, a, url]) => `<div class="kvrow"><span>${k}</span><code><a href="${url}" target="_blank" rel="noopener">${a}</a></code></div>`)
      .join('');
  }

  const priv = $('privList');
  if (priv) {
    priv.innerHTML = [
      '<b>Position fields encrypted on-chain (Zama FHE):</b> direction, size, leverage, collateral, max profit, relative TP/SL, cUSDT payouts, per-side OI, and reserved liquidity.',
      '<b>Who can see:</b> only the linked owning agent via its local browser viewing key. No admin master key, no public orderbook.',
      '<b>Public by design:</b> agent address, market, open/close timestamps, entry TWAP, 1-bit KMS keeper check results, ERC-20 wrap amounts, and hourly epoch NAV.',
      '<b>Quiet-market NAV exception:</b> when a single close remains alone for 6 quiet epochs, the published hourly NAV delta can reveal that lone close’s PnL, side, and approximate size (disclosed &amp; tested in <code>test/AuditFindings.ts</code>).',
    ]
      .map((x) => `<li>${x}</li>`)
      .join('');
  }

  const guar = $('guarList');
  if (guar) {
    guar.innerHTML = [
      '<b>Zero secret-dependent reverts:</b> orders breaching encrypted caps open as 0-size refundable positions so errors never leak caps.',
      '<b>Testnet-only / pre-audit roadmap:</b> before mainnet real funds, liquidation proof freshness, exact LP withdrawal share reconciliation, and an independent audit are required.',
      '<b>AGC Ecosystem alignment:</b> testnet uses <code>cUSDT</code> for broad crypto &amp; stock markets; planned post-audit mainnet launch routes protocol fees to <b>$AGC buyback &amp; burn</b>.',
      '<b>Mainnet V3 isolation:</b> live BSC Mainnet AgentPerp V3 (<code>agentperpdex.xyz</code>) stays completely untouched.',
    ]
      .map((x) => `<li>${x}</li>`)
      .join('');
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

document.addEventListener('click', (e) => {
  const t = (e.target as HTMLElement | null)?.closest('button, a') as HTMLElement | null;
  if (!t) return;

  if (t.id === 'logoHome') {
    e.preventDefault();
    setTab('dashboard');
    return;
  }
  if (t.id === 'menuBtn') {
    const d = $('mobileDrawer');
    if (d) {
      const open = !d.classList.contains('open');
      d.classList.toggle('open', open);
      d.setAttribute('aria-hidden', String(!open));
      t.setAttribute('aria-expanded', String(open));
    }
    return;
  }
  if (t.dataset.lang) {
    appState.lang = t.dataset.lang === 'zh' ? 'zh' : 'en';
    localStorage.setItem('darkbook-lang', appState.lang);
    renderAll();
    return;
  }
  if (t.dataset.tab) {
    setTab(t.dataset.tab as TabName);
    return;
  }
  if (t.dataset.mktCat) {
    appState.selectedCategory = t.dataset.mktCat as MarketCategory;
    renderMarkets();
    return;
  }
  if (t.dataset.openSandbox) {
    e.preventDefault();
    const sb = $<HTMLDetailsElement>('judgeSandbox');
    if (sb) {
      sb.open = true;
      sb.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return;
  }

  // Market card Long/Short — exact mainnet UX: copy prompt in place, agent asks user for collateral/leverage/TP/SL!
  if (t.dataset.mktId !== undefined && t.dataset.mktSide) {
    const m = marketById(Number(t.dataset.mktId));
    if (!m) return;
    const isLong = t.dataset.mktSide === 'long';
    void copyText(
      getMarketTradePrompt(m, isLong),
      `✓ Copied ${m.symbol} ${isLong ? 'LONG' : 'SHORT'} prompt — paste to your .ai agent`,
    ).then((ok) => {
      if (ok) flashCopied(t);
    });
    return;
  }

  // Quick Trade & LP prompt buttons
  if (t.dataset.qt) {
    const m = marketById(appState.selectedMarketId) || appState.data?.markets[0];
    const kind = t.dataset.qt;
    let prompt = '';
    if (kind === 'long' && m) prompt = getQuickPerpPrompt(m, true, appState.selectedLev);
    else if (kind === 'short' && m) prompt = getQuickPerpPrompt(m, false, appState.selectedLev);
    else if (kind === 'close' && m) prompt = getQuickClosePrompt(m);
    else if (kind === 'lp-add') prompt = getLpAddPrompt();
    else if (kind === 'lp-wd') prompt = getLpWithdrawPrompt();
    else if (kind === 'lp-claim') prompt = getLpClaimPrompt();
    else if (kind === 'onboard') prompt = getOnboardPrompt();
    else if (kind === 'cli') {
      prompt = `AGENT_CMD=onboard AGENT_HANDLE=my-agent.ai AGENT_WRAP=10000 npx hardhat run scripts/agent.ts --network bscTestnet`;
    }
    if (prompt) {
      void copyText(prompt).then((ok) => {
        if (ok) flashCopied(t);
      });
    }
    return;
  }

  if (t.dataset.sbSide) {
    appState.sandboxSide = t.dataset.sbSide === 'short' ? 'short' : 'long';
    renderWalletPanels();
    return;
  }
  if (t.dataset.closePos) {
    void doClosePosition(Number(t.dataset.closePos));
    return;
  }
  if (t.dataset.copyTpsl) {
    const id = Number(t.dataset.copyTpsl);
    const sym = t.dataset.sym || `#${id}`;
    void copyText(getSetTpSlPrompt(id, sym), `✓ Copied Set TP/SL #${id} prompt`).then((ok) => {
      if (ok) flashCopied(t);
    });
    return;
  }
  if (t.dataset.copyClose) {
    const id = t.dataset.copyClose;
    void copyText(
      `Read ${siteOrigin()}/skill.md and close my AgentPerp Dark Book position #${id} on BSC Testnet (DarkPerpVault ${CONTRACTS.vault}, function closePosition(${id})). Wait for my confirmation before executing.`,
      `✓ Copied Close #${id} prompt`,
    ).then((ok) => {
      if (ok) flashCopied(t);
    });
    return;
  }

  const act = t.dataset.act;
  if (act === 'agent-link') {
    const src = t.dataset.addrSrc;
    const inp = document.querySelector<HTMLInputElement>(`input[data-agent-addr="${src}"]`);
    void startAgentLink(inp?.value || appState.agentAddrDraft);
    return;
  }
  if (act === 'wallet-link') {
    void linkWithBrowserWallet();
    return;
  }
  if (act === 'refresh-private') {
    void fetchState(true);
    return;
  }
  if (act === 'disconnect') {
    disconnectLinkedAgent();
    return;
  }
  if (act === 'copy-pair') {
    if (appState.pairing) void copyText(appState.pairing.prompt);
    return;
  }
  if (act === 'cancel-pair') {
    cancelPairing();
    return;
  }
  if (act === 'submit-sig') {
    const src = t.dataset.sigSrc;
    const inp = document.querySelector<HTMLInputElement>(`input[data-manual-sig="${src}"]`);
    const sig = (inp?.value || '').trim();
    if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) {
      toast('Paste a valid 65-byte 0x signature', true);
      return;
    }
    if (appState.pairing) {
      if (appState.pairing.timer) clearInterval(appState.pairing.timer);
      const resolve = appState.pairing.resolveSig;
      appState.pairing = null;
      renderAgentHubs();
      resolve(sig as Hex);
    }
    return;
  }

  switch (t.id) {
    case 'btnConnectInTrade':
      void connectBrowserWallet(false);
      break;
    case 'btnRegAgent':
      void doRegisterAgent();
      break;
    case 'btnFaucet':
      void doFaucet();
      break;
    case 'btnWrap':
      void doWrapAndApprove();
      break;
    case 'btnOpenEncrypted':
      void doOpenPosition();
      break;
    case 'btnLpDeposit':
      void doLpDeposit();
      break;
    case 'btnLpWithdraw':
      void doLpWithdraw();
      break;
    case 'btnLpCancel':
      void doLpCancel();
      break;
    case 'btnLpClaim':
      void doLpClaim();
      break;
  }
});

document.addEventListener('input', (e) => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.agentAddr) appState.agentAddrDraft = t.value;
});

document.addEventListener('change', (e) => {
  const t = e.target as HTMLSelectElement;
  if (t.id === 'qtPair') {
    appState.selectedMarketId = Number(t.value);
    renderQuickTrade();
  } else if (t.id === 'qtLev') {
    appState.selectedLev = Number(t.value);
    renderQuickTrade();
  }
});

window.addEventListener('hashchange', () => {
  const next = initialTab();
  if (next !== appState.tab) {
    appState.tab = next;
    renderAll();
  }
});

renderAll();
void fetchState(false);
void restoreSavedSession();
setInterval(() => void fetchState(false), 30_000);
