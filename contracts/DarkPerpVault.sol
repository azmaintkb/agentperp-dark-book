// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint8, euint64, euint128, externalEbool, externalEuint8, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {IAgentIdRegistry, IPriceOracle} from "./interfaces/IDarkBookExternal.sol";

/// @title DarkPerpVault: AgentPerp "Dark Book"
/// @notice Agent-only perpetual futures where each position's direction, size, collateral, max profit and
///         TP/SL thresholds are FHE-encrypted (Zama Protocol). Settlement is public, books are private:
///         prices, markets, fees and the LP pool's epoch NAV are public; individual positions are not.
///
/// Confidentiality model
///  - Encrypted: isLong, size, collateral, maxProfit, TP/SL (as % moves in the trader's favour/against,
///    so even a TP level cannot reveal the side), per-side open interest, LP pool balance, fee accruals.
///  - Who can decrypt a position: the trader, plus any viewer the trader grants (owner wallet, auditor).
///    There is no admin key: the owner of this contract cannot decrypt positions.
///  - Public by design: trader address, market, open/close time, entry price (the public TWAP at open),
///    whether TP/SL is set, and one bit per keeper check ("liquidatable?" / "TP-SL hit?").
///  - Orders never revert on a secret condition. An order that breaks a cap (leverage, size, open
///    interest, LP liquidity) opens as an empty position (size 0, no fee) that can be closed for a full
///    collateral refund, so a revert can never reveal which encrypted check failed.
///
/// Economics mirror AgentPerpVault V3: 1x to 5x leverage, 0.10% fee per side (80% LP real yield, 15% keeper
/// pot, 5% owner), 0.10%/day borrow fee to LPs, max profit min(size, 3x collateral), 5% maintenance margin,
/// liquidator reward of 5% of the market's minimum collateral, 80% max LP utilisation, plus a flat BNB execution fee that self-funds watchers.
///
/// Collateral: USDT through its ERC-7984 wrapper (cUSDT, 6 confidential decimals).
/// Amounts are in the wrapper's units. Prices use the AgentPerp oracle's 1e30 precision.
contract DarkPerpVault is ZamaBscConfig, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------------
    // Constants
    // ---------------------------------------------------------------------

    uint64 private constant BPS = 10_000;
    uint64 private constant PPM = 1_000_000;
    uint64 public constant TRADE_FEE_BPS = 10; // 0.10% per side
    uint8 public constant MAX_LEVERAGE = 5;
    uint64 private constant MAX_UTILIZATION_BPS = 8_000; // 80% of (pool - LP exit budget) may be reserved
    uint64 private constant MAX_PROFIT_MULT = 3;
    uint64 private constant MAINTENANCE_MARGIN_BPS = 500; // 5% of size
    /// @dev Liquidator reward = 5% of the market's public minimum collateral (a flat amount per market), so the
    ///      liquidator's decrypted reward can't reveal the position's collateral (review N-4).
    uint64 private constant LIQ_REWARD_BPS = 500;
    /// @notice Flat cUSDT bounty (0.2 USDT) per keeper action, paid from the keeper pot (15% of trade fees).
    uint64 private constant KEEPER_BOUNTY = 200_000;
    uint64 private constant BORROW_FEE_PPM_PER_DAY = 1_000; // 0.10% of size per day
    uint256 private constant MAX_DEVIATION_BPS = 1_500; // 15% spot vs TWAP
    /// @dev Most spread an order or a keeper-run TP/SL close pays (review N-1, N-3). Opens revert publicly above it.
    uint64 private constant MAX_SPREAD_BPS = 300;
    /// @dev Smallest LP deposit, so a deposit can't round down to 0 shares (review N-2).
    uint256 public constant MIN_LP_DEPOSIT_UNITS = 1_000;
    uint256 private constant MAX_PRICE_AGE = 30 minutes;
    uint256 public constant MIN_HOLD_SECONDS = 60;
    uint256 private constant CHECK_TTL = 10 minutes; // a decrypted TP/SL check must be finalized within this window
    uint256 private constant LIQ_CHECK_TTL = 2 minutes; // tighter proof window for liquidations
    uint64 private constant LIQ_PRICE_DRIFT_PPM = 5_000; // 0.5% symmetric TWAP move invalidates a liquidation proof
    uint256 public constant NAV_REQUEST_TTL = 10 minutes; // a pending NAV request can't be replaced before this
    uint256 private constant FEE_FLUSH_INTERVAL = 1 days; // fee flushes batch many trades (no per-trade fee read-out)
    /// @dev NAV is published at most once per fixed epoch, so nobody can bracket a single trade with snapshots.
    uint256 public constant EPOCH_LENGTH = 1 hours;
    /// @dev A snapshot whose pool change holds only 1..MIN_EPOCH_TRADES-1 closes/liquidations (its pool change would
    ///      be one trade's PnL) waits until MAX_QUIET_EPOCHS have passed, so LP flows are delayed by hours at most.
    ///      Opens don't move the pool and don't count, so a free empty order can't stall LP flows.
    uint256 private constant MIN_EPOCH_TRADES = 3;
    uint256 private constant MAX_QUIET_EPOCHS = 6;
    /// @dev LP withdrawal batches fill at 100%, 50%, 25% ... 1/128 or 0% of their value (review R-1, R-5).
    uint8 private constant FILL_STEPS = 8;
    /// @dev Upper bound for the flat, public BNB execution fee (see `execFeeBnb`).
    uint256 public constant MAX_EXEC_FEE_BNB = 0.01 ether;
    /// @dev Hard ceiling on a position's size in collateral units. Keeps size * PPM < 2^64 for euint64 PnL math.
    uint64 private constant MAX_SIZE_CEILING = 1e12;
    uint256 private constant PRICE_PRECISION = 1e30;

    // ---------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------

    struct Market {
        bool exists;
        bool paused;
        uint32 oracleMarketId;
        uint64 maxSize; // public per-position size cap (collateral units)
        uint64 maxOiPerSide; // public per-side open-interest cap (collateral units)
        uint64 minCollateral; // public minimum collateral (collateral units)
        string symbol;
        euint64 longOi; // encrypted
        euint64 shortOi; // encrypted
    }

    struct Position {
        address trader;
        uint32 marketId;
        uint64 openedAt;
        bool isOpen;
        bool hasTrigger; // TP or SL set (levels stay encrypted)
        uint64 nonce; // bumps when collateral changes or the position closes; invalidates in-flight checks
        uint64 triggerNonce; // bumps when TP/SL changes; invalidates in-flight TP/SL checks only
        uint96 execFee; // flat BNB escrow: 100% to the liquidator; on manual close or TP/SL 50% to the caller, 50% to the NAV batch
        uint256 entryPrice; // public 1e30 TWAP at open
        ebool isLong;
        euint64 size;
        euint64 collateral;
        euint64 maxProfit;
        euint64 tpPpm; // take profit: favourable move in ppm of entry (0 = off)
        euint64 slPpm; // stop loss: adverse move in ppm of entry (0 = off)
    }

    enum CheckKind {
        None,
        Liquidation,
        Trigger
    }

    struct PendingCheck {
        CheckKind kind;
        uint64 nonce;
        uint64 triggerNonce;
        uint64 requestedAt;
        uint256 price;
        ebool result;
    }

    /// @dev LP deposits and withdrawals are queued into batches and executed together at the next epoch NAV,
    ///      so nobody can enter or leave the pool at a price they already know is stale.
    struct LpBatch {
        uint64 depositUnits; // collateral units queued for deposit (held by the vault, outside the pool, until settled)
        uint64 withdrawShares; // LP shares queued for withdrawal (locked)
        bool settled;
        uint64 nav; // pool balance in the batch's snapshot, before the batch's own flows
        uint64 paidUnits; // units paid to withdrawers (less than requested when free liquidity is short)
        uint96 keeperFee; // BNB from LP requests + half of each manual/TP-SL close's exec fee; paid to finalizeNavSnapshot caller
        uint256 mintedShares;
        uint256 burnedShares;
    }

    struct ClaimProgress {
        uint256 depositUnits;
        uint256 withdrawShares;
        uint256 mintedShares;
        uint256 burnedShares;
    }

    struct PnlParts {
        euint64 gain;
        euint64 loss;
        euint64 borrowFee;
    }

    // ---------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------

    ERC7984ERC20Wrapper public immutable cToken; // confidential wrapper of the collateral token
    IERC20 public immutable asset; // public collateral token (USDT)
    IAgentIdRegistry public immutable registry;
    IPriceOracle public immutable oracle;

    address public feeRecipient;
    /// @notice Flat BNB execution fee attached to every openPosition and LP request. Self-funds permissionless
    ///         watchers for liquidations, TP/SL checks and hourly NAV snapshots, while keeping empty-order spam
    ///         costly and leaking nothing (every order pays the exact same public amount).
    uint256 public execFeeBnb = 0.0003 ether;

    uint256 public marketCount;
    mapping(uint256 => Market) private _markets;

    uint256 public positionCount;
    mapping(uint256 => Position) private _positions;
    /// @dev One slot per check kind, so a TP/SL check can never displace a liquidation check (or vice versa).
    mapping(uint256 => mapping(CheckKind => PendingCheck)) private _checks;
    mapping(uint256 => address[]) private _viewers;
    mapping(address => uint256[]) private _positionsOf;

    euint64 private _pool; // LP-owned collateral units (realized)
    euint64 private _reserved; // sum of open positions' maxProfit
    euint64 private _ownerAccrued; // owner 5% + keeper 15% of trade fees, split on flushFees()
    euint64 private _keeperPot; // pays KEEPER_BOUNTY per keeper action while it holds at least that much
    euint64 private _lpFeeAccrued; // dripped into _pool on daily flushFees() so opens stay invisible in hourly NAV

    // LP accounting (LP amounts are public; only the pool's moving balance is encrypted)
    mapping(address => uint256) public lpShares;
    uint256 public totalLpShares; // includes shares locked in a withdrawal request
    uint256 public currentBatch = 1; // batch that takes new LP requests
    uint256 public pendingBatch; // batch whose NAV snapshot is being decrypted
    mapping(uint256 => LpBatch) private _lpBatches;
    mapping(uint256 => ClaimProgress) private _claimProgress;
    mapping(uint256 => mapping(address => uint256)) public depositRequestOf; // batch => lp => collateral units
    mapping(uint256 => mapping(address => uint256)) public withdrawRequestOf; // batch => lp => shares

    // Epoch NAV, published by public decryption of (pool, withdrawal fill) packed into one euint128
    euint128 private _pendingNav;
    bool public navPending;
    uint64 public lastNav; // pool balance after the last settled batch
    uint256 public lastNavAt;
    uint256 public lastNavEpoch;
    uint256 public navRequestedAt;
    uint256 public tradesSinceSnapshot; // closes + liquidations (pool-moving events) since the last NAV request
    uint256 public lastFeeFlushAt;

    // ---------------------------------------------------------------------
    // Events (no amounts, no direction: the book stays dark)
    // ---------------------------------------------------------------------

    event MarketAdded(uint256 indexed marketId, string symbol, uint32 oracleMarketId, uint64 maxSize, uint64 maxOiPerSide);
    event MarketPaused(uint256 indexed marketId, bool paused);
    event PositionOpened(uint256 indexed positionId, uint256 indexed marketId, address indexed trader, uint256 entryPrice);
    event CollateralAdded(uint256 indexed positionId);
    event TriggerSet(uint256 indexed positionId);
    event ViewerGranted(uint256 indexed positionId, address indexed viewer);
    event PositionClosed(uint256 indexed positionId, address indexed trader, uint256 exitPrice, CheckKind reason);
    event PositionLiquidated(uint256 indexed positionId, address indexed trader, address indexed keeper, uint256 price);
    event CheckRequested(uint256 indexed positionId, CheckKind kind, bytes32 handle, uint256 price);
    event CheckFinalized(uint256 indexed positionId, CheckKind kind, bool result);
    event NavRequested(uint256 indexed batchId, bytes32 handle);
    event NavPublished(uint256 indexed batchId, uint64 nav, uint64 paidUnits);
    event LpDepositRequested(uint256 indexed batchId, address indexed lp, uint256 amount);
    event LpWithdrawRequested(uint256 indexed batchId, address indexed lp, uint256 shares);
    event LpRequestsCancelled(uint256 indexed batchId, address indexed lp, uint256 depositUnits, uint256 shares);
    event LpClaimed(uint256 indexed batchId, address indexed lp, uint256 sharesIn, uint256 sharesReturned, uint64 paidUnits);
    event FeesFlushed();
    event FeeRecipientUpdated(address indexed recipient);
    event ExecFeeUpdated(uint256 execFeeBnb);

    // ---------------------------------------------------------------------
    // Errors
    // ---------------------------------------------------------------------

    error NotAgent();
    error NotTrader();
    error UnknownMarket();
    error MarketIsPaused();
    error BadMarketParams();
    error PositionNotOpen();
    error MinHoldNotMet();
    error StalePrice();
    error PriceDeviationTooHigh();
    error NoTrigger();
    error NoPendingCheck();
    error CheckAlreadyPending();
    error LiquidationCheckPending();
    error CheckExpired();
    error CheckInvalidated();
    error NoPendingNav();
    error BadAmount();
    error EpochNotOver();
    error NotEnoughActivity();
    error BatchNotSettled();
    error NothingToClaim();
    error TooManyViewers();
    error ZeroAddress();
    error NavRequestPending();
    error NavRequestExpired();
    error FlushTooSoon();
    error TransferFailed();

    modifier onlyAgent() {
        _checkAgent();
        _;
    }

    function _checkAgent() internal view {
        if (registry.balanceOf(msg.sender) == 0) revert NotAgent();
    }

    constructor(
        ERC7984ERC20Wrapper cToken_,
        IAgentIdRegistry registry_,
        IPriceOracle oracle_,
        address owner_,
        address feeRecipient_
    ) Ownable(owner_) {
        if (feeRecipient_ == address(0)) revert ZeroAddress();
        cToken = cToken_;
        asset = IERC20(cToken_.underlying());
        registry = registry_;
        oracle = oracle_;
        feeRecipient = feeRecipient_;
        lastFeeFlushAt = block.timestamp;

        _pool = _persist(FHE.asEuint64(0));
        _reserved = _persist(FHE.asEuint64(0));
        _ownerAccrued = _persist(FHE.asEuint64(0));
        _lpFeeAccrued = _persist(FHE.asEuint64(0));
        _keeperPot = _persist(FHE.asEuint64(0));
    }

    // ---------------------------------------------------------------------
    // Admin
    // ---------------------------------------------------------------------

    function addMarket(
        string calldata symbol,
        uint32 oracleMarketId,
        uint64 maxSize,
        uint64 maxOiPerSide,
        uint64 minCollateral
    ) external onlyOwner returns (uint256 marketId) {
        if (maxSize == 0 || maxSize > MAX_SIZE_CEILING || maxOiPerSide < maxSize || minCollateral == 0) {
            revert BadMarketParams();
        }
        marketId = marketCount++;
        Market storage m = _markets[marketId];
        m.exists = true;
        m.oracleMarketId = oracleMarketId;
        m.maxSize = maxSize;
        m.maxOiPerSide = maxOiPerSide;
        m.minCollateral = minCollateral;
        m.symbol = symbol;
        m.longOi = _persist(FHE.asEuint64(0));
        m.shortOi = _persist(FHE.asEuint64(0));
        emit MarketAdded(marketId, symbol, oracleMarketId, maxSize, maxOiPerSide);
    }

    function setMarketPaused(uint256 marketId, bool paused) external onlyOwner {
        if (!_markets[marketId].exists) revert UnknownMarket();
        _markets[marketId].paused = paused;
        emit MarketPaused(marketId, paused);
    }

    function setExecFee(uint256 feeBnb) external onlyOwner {
        if (feeBnb > MAX_EXEC_FEE_BNB) revert BadAmount();
        execFeeBnb = feeBnb;
        emit ExecFeeUpdated(feeBnb);
    }

    function setFeeRecipient(address recipient) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        feeRecipient = recipient;
        emit FeeRecipientUpdated(recipient);
    }

    // ---------------------------------------------------------------------
    // Trading
    // ---------------------------------------------------------------------

    /// @notice Open a confidential position. Before calling, the agent wraps the collateral token, calls
    ///         `cToken.setOperator(vault, until)` and attaches `execFeeBnb` in native BNB.
    /// @param encIsLong encrypted direction
    /// @param encCollateral encrypted collateral in collateral units (pulled from the agent's confidential balance)
    /// @param encLeverage encrypted leverage, 1..5
    function openPosition(
        uint256 marketId,
        externalEbool encIsLong,
        externalEuint64 encCollateral,
        externalEuint8 encLeverage,
        bytes calldata inputProof
    ) external payable onlyAgent nonReentrant returns (uint256 positionId) {
        if (msg.value != execFeeBnb) revert BadAmount();
        Market storage m = _markets[marketId];
        if (!m.exists) revert UnknownMarket();
        if (m.paused) revert MarketIsPaused();
        (uint256 price, uint64 spreadBps) = _markPriceAndSpread(m.oracleMarketId);
        // A wide spread could eat most of the margin and leave the order liquidatable on arrival, and the agent
        // can't see that (the order is encrypted). The spread is public, so this revert leaks nothing.
        if (spreadBps > MAX_SPREAD_BPS) revert PriceDeviationTooHigh();

        ebool isLong = FHE.fromExternal(encIsLong, inputProof);
        euint64 collateralIn = FHE.fromExternal(encCollateral, inputProof);
        euint8 leverage = FHE.fromExternal(encLeverage, inputProof);

        // Pull collateral. ERC-7984 moves 0 (no revert) if the balance is too low.
        FHE.allowTransient(collateralIn, address(cToken));
        euint64 received = cToken.confidentialTransferFrom(msg.sender, address(this), collateralIn);

        // Validity checks, all encrypted.
        ebool ok = FHE.and(FHE.ge(leverage, uint8(1)), FHE.le(leverage, MAX_LEVERAGE));
        ok = FHE.and(ok, FHE.ge(received, m.minCollateral));
        euint64 cappedCollateral = FHE.min(received, m.maxSize); // bounds the product below
        euint64 size = FHE.mul(cappedCollateral, FHE.asEuint64(leverage));
        ok = FHE.and(ok, FHE.le(size, m.maxSize));

        euint64 maxProfit = FHE.min(size, FHE.mul(cappedCollateral, MAX_PROFIT_MULT));

        // LP liquidity: reserved + maxProfit <= 80% of pool (queued LP exits are already escrowed out of the pool)
        euint64 newReserved = FHE.add(_reserved, maxProfit);
        euint64 lpCapacity = FHE.mul(FHE.div(_pool, 10), MAX_UTILIZATION_BPS / 1_000);
        ok = FHE.and(ok, FHE.le(newReserved, lpCapacity));

        // Per-side open interest, without revealing the side.
        euint64 newLongOi = FHE.add(m.longOi, FHE.select(isLong, size, FHE.asEuint64(0)));
        euint64 newShortOi = FHE.add(m.shortOi, FHE.select(isLong, FHE.asEuint64(0), size));
        ok = FHE.and(ok, FHE.and(FHE.le(newLongOi, m.maxOiPerSide), FHE.le(newShortOi, m.maxOiPerSide)));

        // Rejected orders become empty positions (size 0, no fee, full refund on close).
        euint64 zero = FHE.asEuint64(0);
        size = FHE.select(ok, size, zero);
        maxProfit = FHE.select(ok, maxProfit, zero);
        // Fee + side-neutral spread (|spot - TWAP|): opening at a lagging TWAP can't be arbitraged, and both
        // sides pay the same, so the charge reveals nothing. size <= 5x received, and spread <= 3% at open, so fee <= 15.5% of received.
        euint64 fee = FHE.div(FHE.mul(size, TRADE_FEE_BPS + spreadBps), BPS);
        euint64 collateral = FHE.sub(received, fee);

        _reserved = _persist(FHE.select(ok, newReserved, _reserved));
        m.longOi = _persist(FHE.select(ok, newLongOi, m.longOi));
        m.shortOi = _persist(FHE.select(ok, newShortOi, m.shortOi));
        _accrueTradeFee(fee);

        positionId = ++positionCount;
        Position storage p = _positions[positionId];
        p.trader = msg.sender;
        p.marketId = uint32(marketId);
        p.openedAt = uint64(block.timestamp);
        p.isOpen = true;
        p.execFee = uint96(msg.value);
        p.entryPrice = price;
        p.isLong = isLong;
        p.size = size;
        p.collateral = collateral;
        p.maxProfit = maxProfit;
        _positionsOf[msg.sender].push(positionId);
        // A new position has no viewers yet: only the vault and the trader get access.
        FHE.allowThis(isLong);
        FHE.allow(isLong, msg.sender);
        _shareNew(size);
        _shareNew(collateral);
        _shareNew(maxProfit);

        emit PositionOpened(positionId, marketId, msg.sender, price);
    }

    function addCollateral(
        uint256 positionId,
        externalEuint64 encAmount,
        bytes calldata inputProof
    ) external nonReentrant {
        Position storage p = _ownedOpenPosition(positionId);
        // Collateral can't be topped up while a liquidation check is in flight. Otherwise a trader could keep
        // invalidating the keeper's proof (even with a 0 top-up) and never be liquidated.
        if (_isValidCheck(_checks[positionId][CheckKind.Liquidation], p)) revert LiquidationCheckPending();
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        FHE.allowTransient(amount, address(cToken));
        euint64 received = cToken.confidentialTransferFrom(msg.sender, address(this), amount);
        p.collateral = FHE.add(p.collateral, received);
        _share(p.collateral, positionId);
        p.nonce++;
        emit CollateralAdded(positionId);
    }

    /// @notice Set encrypted take-profit / stop-loss thresholds as % moves (ppm of entry price):
    ///         tpPpm = favourable move that closes in profit, slPpm = adverse move that closes at a loss.
    ///         0 disables either one. Relative levels never reveal the position's side.
    function setTpSl(
        uint256 positionId,
        externalEuint64 encTpPpm,
        externalEuint64 encSlPpm,
        bytes calldata inputProof
    ) external {
        Position storage p = _ownedOpenPosition(positionId);
        p.tpPpm = FHE.fromExternal(encTpPpm, inputProof);
        p.slPpm = FHE.fromExternal(encSlPpm, inputProof);
        p.hasTrigger = true;
        _share(p.tpPpm, positionId);
        _share(p.slPpm, positionId);
        p.triggerNonce++; // cancels an in-flight TP/SL check only; liquidation checks stay valid
        emit TriggerSet(positionId);
    }

    /// @notice Opt-in disclosure: give a wallet (the agent's human owner, an auditor) read access to this
    ///         position's encrypted fields, now and after future updates.
    function grantViewer(uint256 positionId, address viewer) external {
        Position storage p = _positions[positionId];
        if (p.trader != msg.sender) revert NotTrader();
        if (viewer == address(0)) revert ZeroAddress();
        if (_viewers[positionId].length >= 4) revert TooManyViewers();
        _viewers[positionId].push(viewer);
        FHE.allow(p.isLong, viewer);
        FHE.allow(p.size, viewer);
        FHE.allow(p.collateral, viewer);
        FHE.allow(p.maxProfit, viewer);
        if (p.hasTrigger) {
            FHE.allow(p.tpPpm, viewer);
            FHE.allow(p.slPpm, viewer);
        }
        emit ViewerGranted(positionId, viewer);
    }

    function closePosition(uint256 positionId) external nonReentrant {
        Position storage p = _ownedOpenPosition(positionId);
        if (block.timestamp < uint256(p.openedAt) + MIN_HOLD_SECONDS) revert MinHoldNotMet();
        _settle(positionId, CheckKind.None);
    }

    // ---------------------------------------------------------------------
    // Keeper checks: one public bit per check, verified with KMS signatures
    // ---------------------------------------------------------------------

    /// @notice Compute "is this position liquidatable at the current mark?" under FHE and mark that single
    ///         bit for public decryption. The keeper then calls `finalizeLiquidation` with the KMS proof.
    function requestLiquidationCheck(uint256 positionId) external returns (bytes32 handle) {
        Position storage p = _openPosition(positionId);
        // Liquidations use the TWAP without the spot/TWAP deviation bound, so they keep working in a crash (L-2).
        uint256 price = _twapPrice(_markets[p.marketId].oracleMarketId);
        PnlParts memory r = _pnl(p, price);

        euint64 credit = FHE.add(p.collateral, r.gain);
        euint64 maintenance = FHE.div(FHE.mul(p.size, MAINTENANCE_MARGIN_BPS), BPS);
        euint64 debit = FHE.add(FHE.add(r.loss, r.borrowFee), maintenance);
        // equity <= maintenance margin; empty (size 0) positions are never liquidatable
        ebool liquidatable = FHE.and(FHE.le(credit, debit), FHE.ne(p.size, 0));
        handle = _storeCheck(positionId, p, CheckKind.Liquidation, price, liquidatable);
    }

    function finalizeLiquidation(uint256 positionId, bool liquidatable, bytes calldata decryptionProof) external nonReentrant {
        Position storage p = _openPosition(positionId);
        PendingCheck memory c = _consumeCheck(positionId, p, CheckKind.Liquidation, liquidatable, decryptionProof);
        if (!liquidatable) return;
        // Reject stale liquidation proofs if the TWAP moved away from the checked price (symmetric so side stays hidden).
        (, uint64 driftPpm) = _move(c.price, _twapPrice(_markets[p.marketId].oracleMarketId));
        if (driftPpm > LIQ_PRICE_DRIFT_PPM) revert CheckExpired();

        euint64 closeFee = FHE.min(FHE.div(FHE.mul(p.size, TRADE_FEE_BPS), BPS), p.collateral);
        euint64 remaining = FHE.sub(p.collateral, closeFee);
        uint64 flatReward = uint64((uint256(_markets[p.marketId].minCollateral) * LIQ_REWARD_BPS) / BPS);
        euint64 reward = FHE.min(remaining, flatReward);
        euint64 toPool = FHE.sub(remaining, reward);

        _pool = _persist(FHE.add(_pool, toPool));
        _accrueTradeFee(closeFee);
        uint256 execFee = p.execFee;
        p.execFee = 0;
        _release(p);
        _pay(msg.sender, reward);
        _sendBnb(msg.sender, execFee);
        _payKeeper();

        emit PositionLiquidated(positionId, p.trader, msg.sender, c.price);
    }

    /// @notice Compute "has TP or SL been hit?" (one bit; does not say which) and mark it for public decryption.
    function requestTriggerCheck(uint256 positionId) external returns (bytes32 handle) {
        Position storage p = _openPosition(positionId);
        if (!p.hasTrigger) revert NoTrigger();
        if (block.timestamp < uint256(p.openedAt) + MIN_HOLD_SECONDS) revert MinHoldNotMet();
        uint256 price = _triggerMarkPrice(p.marketId);
        (bool up, uint64 movePpm) = _move(p.entryPrice, price);

        ebool wins = up ? p.isLong : FHE.not(p.isLong);
        ebool tpHit = FHE.and(FHE.ne(p.tpPpm, 0), FHE.le(p.tpPpm, movePpm));
        ebool slHit = FHE.and(FHE.ne(p.slPpm, 0), FHE.le(p.slPpm, movePpm));
        ebool triggered = FHE.select(wins, tpHit, slHit);
        handle = _storeCheck(positionId, p, CheckKind.Trigger, price, triggered);
    }

    function finalizeTrigger(uint256 positionId, bool triggered, bytes calldata decryptionProof) external nonReentrant {
        Position storage p = _openPosition(positionId);
        // Checked before the check is consumed, so a keeper can retry the same proof once the spread narrows.
        if (triggered) _triggerMarkPrice(p.marketId);
        _consumeCheck(positionId, p, CheckKind.Trigger, triggered, decryptionProof);
        if (!triggered) return;
        // Settle at the current mark, not the price locked at request time: otherwise the request works as a
        // free 10-minute look-back option on the exit price.
        // No keeper-pot bounty here: an empty order's owner could run its own TP/SL and farm the pot (review S-2).
        // The keeper is paid from this position's own execution fee only.
        _settle(positionId, CheckKind.Trigger);
    }

    // ---------------------------------------------------------------------
    // LP vault
    // ---------------------------------------------------------------------

    /// @notice Queue a deposit of the public collateral token into the LP pool. The vault wraps it now and holds it
    ///         outside the pool; the deposit executes at the next epoch NAV, together with every other LP request
    ///         of the batch. Claim the shares with `claimLp` once the batch is settled.
    function requestDepositLP(uint256 amount) external payable onlyAgent nonReentrant returns (uint256 batchId) {
        if (msg.value != execFeeBnb) revert BadAmount();
        uint256 rate = cToken.rate();
        uint256 units = amount / rate;
        if (units < MIN_LP_DEPOSIT_UNITS || amount % rate != 0) revert BadAmount();
        batchId = currentBatch;
        LpBatch storage b = _lpBatches[batchId];
        if (units + b.depositUnits > MAX_SIZE_CEILING * 1_000) revert BadAmount(); // keeps the pool inside 64 bits

        asset.safeTransferFrom(msg.sender, address(this), amount);
        asset.forceApprove(address(cToken), amount);
        cToken.wrap(address(this), amount);

        b.depositUnits += uint64(units);
        b.keeperFee += uint96(msg.value);
        depositRequestOf[batchId][msg.sender] += units;
        emit LpDepositRequested(batchId, msg.sender, amount);
    }

    /// @notice Queue a withdrawal of LP shares. The shares are locked now and paid at the next epoch NAV, in the
    ///         confidential token (unwrap via the token). If free liquidity is short, the batch is filled at 1/2, 1/4 ... down to 1/128 of
    ///         its value (pro rata for every LP in it) and the rest of the shares are returned on claim.
    function requestWithdrawLP(uint256 shares) external payable nonReentrant returns (uint256 batchId) {
        if (msg.value != execFeeBnb) revert BadAmount();
        if (shares == 0 || shares > lpShares[msg.sender]) revert BadAmount();
        batchId = currentBatch;
        LpBatch storage b = _lpBatches[batchId];
        if (shares + b.withdrawShares > type(uint64).max) revert BadAmount();
        lpShares[msg.sender] -= shares;
        b.withdrawShares += uint64(shares);
        b.keeperFee += uint96(msg.value);
        withdrawRequestOf[batchId][msg.sender] += shares;
        emit LpWithdrawRequested(batchId, msg.sender, shares);
    }

    /// @notice Cancel your LP requests in the batch that is still open (not yet snapshotted). A queued deposit comes
    ///         back as the confidential token (unwrap via the token); queued shares come back to your LP balance.
    function cancelLpRequests() external nonReentrant {
        uint256 batchId = currentBatch;
        LpBatch storage b = _lpBatches[batchId];
        uint256 d = depositRequestOf[batchId][msg.sender];
        uint256 w = withdrawRequestOf[batchId][msg.sender];
        if (d == 0 && w == 0) revert NothingToClaim();
        if (d != 0) {
            delete depositRequestOf[batchId][msg.sender];
            b.depositUnits -= uint64(d);
            _pay(msg.sender, FHE.asEuint64(uint64(d)));
        }
        if (w != 0) {
            delete withdrawRequestOf[batchId][msg.sender];
            b.withdrawShares -= uint64(w);
            lpShares[msg.sender] += w;
        }
        emit LpRequestsCancelled(batchId, msg.sender, d, w);
    }

    /// @notice Collect the result of a settled batch for `lp`: new shares for a deposit, confidential tokens plus any unfilled
    ///         shares for a withdrawal. Anyone may call it; proceeds always go to `lp`.
    function claimLp(uint256 batchId, address lp) external nonReentrant {
        LpBatch storage b = _lpBatches[batchId];
        if (!b.settled) revert BatchNotSettled();
        uint256 d = depositRequestOf[batchId][lp];
        uint256 w = withdrawRequestOf[batchId][lp];
        if (d == 0 && w == 0) revert NothingToClaim();

        ClaimProgress storage cp = _claimProgress[batchId];
        uint256 sharesIn;
        if (d != 0) {
            delete depositRequestOf[batchId][lp];
            unchecked {
                uint256 remD = uint256(b.depositUnits) - cp.depositUnits;
                uint256 remM = b.mintedShares - cp.mintedShares;
                sharesIn = (d * remM) / remD;
                cp.depositUnits += d;
                cp.mintedShares += sharesIn;
            }
        }
        uint256 returned;
        uint64 paid;
        if (w != 0) {
            delete withdrawRequestOf[batchId][lp];
            // Reconcile burned shares against remaining batch totals so sum(lpShares) == totalLpShares exactly.
            unchecked {
                uint256 remW = uint256(b.withdrawShares) - cp.withdrawShares;
                uint256 remB = b.burnedShares - cp.burnedShares;
                uint256 burned = _ceilDiv(w * remB, remW);
                if (burned > w) burned = w;
                cp.withdrawShares += w;
                cp.burnedShares += burned;
                returned = w - burned;
                paid = uint64((w * b.paidUnits) / b.withdrawShares);
            }
        }
        lpShares[lp] += sharesIn + returned;
        if (paid != 0) _pay(lp, FHE.asEuint64(paid));
        emit LpClaimed(batchId, lp, sharesIn, returned, paid);
    }

    /// @notice Close the current LP batch and snapshot (pool, withdrawal fill) into one euint128 for public
    ///         decryption. Allowed once per epoch, and only when the pool change since the last snapshot mixes
    ///         several closes/liquidations (or none), or MAX_QUIET_EPOCHS have passed. Only aggregates are revealed.
    function requestNavSnapshot() external returns (bytes32 handle) {
        if (navPending) {
            // A pending request can't be replaced while its proof window is open. After the window it is only
            // reopened with the SAME handle: a fresh snapshot would publish a second pool value in this epoch, and
            // the difference would isolate the trades in between, bypassing the epoch/min-trade gate (review S-1).
            if (block.timestamp <= navRequestedAt + NAV_REQUEST_TTL) revert NavRequestPending();
        } else {
            uint256 epoch = block.timestamp / EPOCH_LENGTH;
            if (epoch <= lastNavEpoch) revert EpochNotOver();
            uint256 n = tradesSinceSnapshot;
            if (n != 0 && n < MIN_EPOCH_TRADES && epoch < lastNavEpoch + MAX_QUIET_EPOCHS) revert NotEnoughActivity();
            lastNavEpoch = epoch;
            tradesSinceSnapshot = 0;
            pendingBatch = currentBatch++;
            navPending = true;

            LpBatch storage b = _lpBatches[pendingBatch];
            euint64 pool = _pool;
            euint64 fill = FHE.asEuint64(0);
            if (b.withdrawShares != 0) {
                // fill = the largest of want, want/2, ... want/128 (or 0) that fits in free liquidity. Paying at
                // most the free liquidity keeps pool >= reserved max profit, so every open position stays covered.
                // The coarse steps matter: an exact min(want, free) would publish free liquidity, and so reserved
                // max profit, whenever the queue is larger than it (review R-1). Only a factor-of-2 bracket leaks.
                euint64 capacity = FHE.mul(FHE.div(pool, 10), MAX_UTILIZATION_BPS / 1_000);
                euint64 free = FHE.select(FHE.ge(capacity, _reserved), FHE.sub(capacity, _reserved), FHE.asEuint64(0));
                euint128 want = FHE.div(FHE.mul(FHE.asEuint128(pool), uint128(b.withdrawShares)), SafeCast.toUint128(totalLpShares));
                fill = _quantizedFill(FHE.asEuint64(want), free);
                _pool = _persist(FHE.sub(pool, fill)); // set aside for the batch; paid out at claim
            }

            euint128 packed = FHE.or(FHE.shl(FHE.asEuint128(pool), uint8(64)), FHE.asEuint128(fill));
            FHE.allowThis(packed);
            FHE.makePubliclyDecryptable(packed);
            _pendingNav = packed;
        }
        navRequestedAt = block.timestamp;
        handle = euint128.unwrap(_pendingNav);
        emit NavRequested(pendingBatch, handle);
    }

    /// @notice Publish the decrypted NAV and settle the pending LP batch at it. Trades after the request don't
    ///         void the proof: the snapshot is the pool at request time and LP flows only happen here.
    function finalizeNavSnapshot(uint128 packedClear, bytes calldata decryptionProof) external nonReentrant {
        if (!navPending) revert NoPendingNav();
        if (block.timestamp > navRequestedAt + NAV_REQUEST_TTL) revert NavRequestExpired();
        _verifySig(euint128.unwrap(_pendingNav), abi.encode(packedClear), decryptionProof);
        navPending = false;

        uint256 batchId = pendingBatch;
        LpBatch storage b = _lpBatches[batchId];
        uint64 nav = uint64(packedClear >> 64);
        uint64 paid = uint64(packedClear);
        uint256 total = totalLpShares;

        if (b.withdrawShares != 0) {
            // The escrowed fill leaves the pool for good; its shares are burned (rounded up, in the pool's favour).
            uint256 want = (uint256(b.withdrawShares) * nav) / total;
            uint256 burned = want == 0 ? b.withdrawShares : _ceilDiv(uint256(b.withdrawShares) * paid, want);
            if (burned > b.withdrawShares) burned = b.withdrawShares;
            b.burnedShares = burned;
            total -= burned;
        }
        uint64 navAfter = nav - paid;
        if (b.depositUnits != 0) {
            uint256 minted = total == 0 ? b.depositUnits : (uint256(b.depositUnits) * total) / (navAfter == 0 ? 1 : navAfter);
            b.mintedShares = minted;
            total += minted;
            _pool = _persist(FHE.add(_pool, b.depositUnits));
            navAfter += b.depositUnits;
        }

        b.nav = nav;
        b.paidUnits = paid;
        b.settled = true;
        uint256 keeperBounty = b.keeperFee;
        b.keeperFee = 0;
        totalLpShares = total;
        lastNav = navAfter;
        lastNavAt = block.timestamp;
        _sendBnb(msg.sender, keeperBounty);
        _payKeeper();
        emit NavPublished(batchId, nav, paid);
    }

    /// @notice Flush accrued trading fees (80% dripped into the LP pool, 15% to the keeper pot, 5% owner; amounts stay
    ///         encrypted). The caller earns a keeper bounty.
    function flushFees() external nonReentrant {
        // Batched: flushing right after a single trade would let the fee recipient read that trade's fee (= size).
        if (block.timestamp < lastFeeFlushAt + FEE_FLUSH_INTERVAL) revert FlushTooSoon();
        lastFeeFlushAt = block.timestamp;
        euint64 ownerAmount = FHE.div(_ownerAccrued, 4); // 5% of fees; the other 15% joins the keeper pot
        _keeperPot = _persist(FHE.add(_keeperPot, FHE.sub(_ownerAccrued, ownerAmount)));
        _pool = _persist(FHE.add(_pool, _lpFeeAccrued));
        _ownerAccrued = _persist(FHE.asEuint64(0));
        _lpFeeAccrued = _persist(FHE.asEuint64(0));
        _pay(feeRecipient, ownerAmount);
        _payKeeper();
        emit FeesFlushed();
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function getMarket(
        uint256 marketId
    )
        external
        view
        returns (bool exists, bool paused, uint32 oracleMarketId, uint64 maxSize, uint64 maxOiPerSide, uint64 minCollateral, string memory symbol)
    {
        Market storage m = _markets[marketId];
        return (m.exists, m.paused, m.oracleMarketId, m.maxSize, m.maxOiPerSide, m.minCollateral, m.symbol);
    }

    /// @notice Public part of a position plus encrypted handles (decryptable only by the trader and viewers).
    function getPosition(
        uint256 positionId
    )
        external
        view
        returns (
            address trader,
            uint32 marketId,
            uint64 openedAt,
            bool isOpen,
            bool hasTrigger,
            uint256 entryPrice,
            bytes32 isLong,
            bytes32 size,
            bytes32 collateral,
            bytes32 maxProfit,
            bytes32 tpPpm,
            bytes32 slPpm
        )
    {
        Position storage p = _positions[positionId];
        return (
            p.trader,
            p.marketId,
            p.openedAt,
            p.isOpen,
            p.hasTrigger,
            p.entryPrice,
            ebool.unwrap(p.isLong),
            euint64.unwrap(p.size),
            euint64.unwrap(p.collateral),
            euint64.unwrap(p.maxProfit),
            euint64.unwrap(p.tpPpm),
            euint64.unwrap(p.slPpm)
        );
    }

    function positionsOf(address trader) external view returns (uint256[] memory) {
        return _positionsOf[trader];
    }

    function getPendingCheck(
        uint256 positionId,
        CheckKind kind
    ) external view returns (uint64 requestedAt, uint256 price, bytes32 handle, bool stillValid) {
        PendingCheck storage c = _checks[positionId][kind];
        return (c.requestedAt, c.price, ebool.unwrap(c.result), _isValidCheck(c, _positions[positionId]));
    }

    function lpBatch(uint256 batchId) external view returns (LpBatch memory) {
        return _lpBatches[batchId];
    }

    function pendingNavHandle() external view returns (bytes32) {
        return euint128.unwrap(_pendingNav);
    }

    // ---------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------

    function _settle(uint256 positionId, CheckKind reason) internal {
        Position storage p = _positions[positionId];
        (uint256 price, uint64 spreadBps) = _markPriceAndSpread(_markets[p.marketId].oracleMarketId);
        PnlParts memory r = _pnl(p, price);

        euint64 credit = FHE.add(p.collateral, r.gain);
        euint64 lossAndBorrow = FHE.add(r.loss, r.borrowFee);
        euint64 available = FHE.select(FHE.ge(credit, lossAndBorrow), FHE.sub(credit, lossAndBorrow), FHE.asEuint64(0));
        euint64 closeFee = FHE.min(FHE.div(FHE.mul(p.size, TRADE_FEE_BPS + spreadBps), BPS), available);
        euint64 payout = FHE.sub(available, closeFee);

        // pool' = pool + collateral - payout - closeFee  (payout + closeFee <= collateral + maxProfit)
        _pool = _persist(FHE.sub(FHE.add(_pool, p.collateral), available));
        _accrueTradeFee(closeFee);
        uint256 execFee = p.execFee;
        p.execFee = 0;
        _release(p);
        _pay(p.trader, payout);
        // Manual close or TP/SL: the caller (trader or TP/SL keeper) gets half, the other half funds the epoch NAV
        // keeper batch. Never a full refund, so empty orders can't pad the NAV trade count for free, even when
        // the trader runs their own TP/SL from a second address (review S-2).
        uint256 half = execFee / 2;
        _lpBatches[currentBatch].keeperFee += uint96(execFee - half);
        _sendBnb(msg.sender, half);

        emit PositionClosed(positionId, p.trader, price, reason);
    }

    /// @dev Unrealized PnL split into encrypted gain/loss plus the borrow fee. Only plaintext divisors.
    function _pnl(Position storage p, uint256 price) internal returns (PnlParts memory r) {
        (bool up, uint64 movePpm) = _move(p.entryPrice, price);
        ebool wins = up ? p.isLong : FHE.not(p.isLong);
        // size <= 1e12 and movePpm <= 1e6, so the product fits in 64 bits
        euint64 delta = FHE.div(FHE.mul(p.size, movePpm), PPM);
        euint64 zero = FHE.asEuint64(0);
        r.gain = FHE.select(wins, FHE.min(delta, p.maxProfit), zero);
        r.loss = FHE.select(wins, zero, delta);

        uint256 borrowPpm = ((block.timestamp - uint256(p.openedAt)) * BORROW_FEE_PPM_PER_DAY) / 1 days;
        if (borrowPpm > PPM) borrowPpm = PPM;
        r.borrowFee = FHE.div(FHE.mul(p.size, uint64(borrowPpm)), PPM);
    }

    /// @dev Direction and size of the price move from entry, in ppm, clamped to 100%.
    function _move(uint256 entry, uint256 price) internal pure returns (bool up, uint64 movePpm) {
        up = price >= entry;
        uint256 diff = up ? price - entry : entry - price;
        uint256 ppm = (diff * PPM) / entry;
        movePpm = ppm > PPM ? PPM : uint64(ppm);
    }

    function _release(Position storage p) internal {
        Market storage m = _markets[p.marketId];
        euint64 zero = FHE.asEuint64(0);
        m.longOi = _persist(FHE.sub(m.longOi, FHE.select(p.isLong, p.size, zero)));
        m.shortOi = _persist(FHE.sub(m.shortOi, FHE.select(p.isLong, zero, p.size)));
        _reserved = _persist(FHE.sub(_reserved, p.maxProfit));
        p.isOpen = false;
        p.nonce++;
        tradesSinceSnapshot++;
    }

    function _storeCheck(
        uint256 positionId,
        Position storage p,
        CheckKind kind,
        uint256 price,
        ebool result
    ) internal returns (bytes32 handle) {
        // A valid pending check can't be overwritten: re-requesting would reset the keeper's proof window.
        if (_isValidCheck(_checks[positionId][kind], p)) revert CheckAlreadyPending();
        FHE.allowThis(result);
        FHE.makePubliclyDecryptable(result);
        _checks[positionId][kind] = PendingCheck({
            kind: kind,
            nonce: p.nonce,
            triggerNonce: p.triggerNonce,
            requestedAt: uint64(block.timestamp),
            price: price,
            result: result
        });
        handle = ebool.unwrap(result);
        emit CheckRequested(positionId, kind, handle, price);
    }

    function _consumeCheck(
        uint256 positionId,
        Position storage p,
        CheckKind kind,
        bool clearResult,
        bytes calldata decryptionProof
    ) internal returns (PendingCheck memory c) {
        c = _checks[positionId][kind];
        if (c.kind != kind) revert NoPendingCheck();
        if (c.nonce != p.nonce || (kind == CheckKind.Trigger && c.triggerNonce != p.triggerNonce)) {
            revert CheckInvalidated();
        }
        uint256 ttl = kind == CheckKind.Liquidation ? LIQ_CHECK_TTL : CHECK_TTL;
        if (block.timestamp > uint256(c.requestedAt) + ttl) revert CheckExpired();
        delete _checks[positionId][kind];

        _verifySig(ebool.unwrap(c.result), abi.encode(clearResult), decryptionProof);
        emit CheckFinalized(positionId, kind, clearResult);
    }

    function _verifySig(bytes32 handle, bytes memory clear, bytes calldata proof) internal {
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = handle;
        FHE.checkSignatures(handles, clear, proof);
    }

    function _isValidCheck(PendingCheck storage c, Position storage p) internal view returns (bool) {
        uint256 ttl = c.kind == CheckKind.Liquidation ? LIQ_CHECK_TTL : CHECK_TTL;
        return
            c.kind != CheckKind.None &&
            p.isOpen &&
            c.nonce == p.nonce &&
            (c.kind != CheckKind.Trigger || c.triggerNonce == p.triggerNonce) &&
            block.timestamp <= uint256(c.requestedAt) + ttl;
    }

    /// @dev Trade fee split: 80% LP pool, 15% keeper pot, 5% owner. All of it is batched in flushFees, so neither
    ///      the hourly NAV nor the keeper pot moves with a single trade.
    function _accrueTradeFee(euint64 fee) internal {
        euint64 ownerAndKeeper = FHE.div(fee, 5); // 20%
        _ownerAccrued = _persist(FHE.add(_ownerAccrued, ownerAndKeeper));
        _lpFeeAccrued = _persist(FHE.add(_lpFeeAccrued, FHE.sub(fee, ownerAndKeeper))); // 80%
    }

    /// @dev Pays msg.sender KEEPER_BOUNTY from the keeper pot if the pot holds that much, else 0. All or nothing, so
    ///      a keeper learns at most one bit about the pot (never its exact size).
    function _payKeeper() internal {
        euint64 bounty = FHE.select(FHE.ge(_keeperPot, KEEPER_BOUNTY), FHE.asEuint64(KEEPER_BOUNTY), FHE.asEuint64(0));
        _keeperPot = _persist(FHE.sub(_keeperPot, bounty));
        _pay(msg.sender, bounty);
    }

    function _sendBnb(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    function _pay(address to, euint64 amount) internal {
        FHE.allowTransient(amount, address(cToken));
        cToken.confidentialTransfer(to, amount);
    }

    /// @dev TP/SL checks and closes only run while the public spread is at most MAX_SPREAD_BPS. Anyone can finalize
    ///      a TP/SL close, so a hostile finalizer can't time it to a spread spike (review N-3), and the trader can't
    ///      use a capped spread to exit at a lagging TWAP (review N-6). The full spread is always charged.
    function _triggerMarkPrice(uint32 marketId) internal view returns (uint256 twap) {
        uint64 spreadBps;
        (twap, spreadBps) = _markPriceAndSpread(_markets[marketId].oracleMarketId);
        if (spreadBps > MAX_SPREAD_BPS) revert PriceDeviationTooHigh();
    }

    function _twapPrice(uint32 oracleMarketId) internal view returns (uint256 twap) {
        (, twap) = _freshPrices(oracleMarketId);
    }

    /// @dev (spot, TWAP), reverting if either is missing or older than MAX_PRICE_AGE.
    function _freshPrices(uint32 oracleMarketId) internal view returns (uint256 spot, uint256 twap) {
        uint256 updatedAt;
        (spot, twap, updatedAt) = oracle.getPrices(oracleMarketId);
        if (spot == 0 || twap == 0 || block.timestamp > updatedAt + MAX_PRICE_AGE) revert StalePrice();
    }

    /// @dev Mark = TWAP for both sides, so the execution price cannot leak the direction. spreadBps is the
    ///      public |spot - TWAP| gap (rounded up), charged to both sides on open and close.
    function _markPriceAndSpread(uint32 oracleMarketId) internal view returns (uint256 twap, uint64 spreadBps) {
        (uint256 spot, uint256 twap_) = _freshPrices(oracleMarketId);
        uint256 diff = spot > twap_ ? spot - twap_ : twap_ - spot;
        uint256 dev = (diff * BPS + twap_ - 1) / twap_;
        if (dev > MAX_DEVIATION_BPS) revert PriceDeviationTooHigh();
        return (twap_, uint64(dev));
    }

    /// @dev Largest of want >> 0..FILL_STEPS-1 that is <= free, else 0. Shifts and compares only (cheap, shallow).
    function _quantizedFill(euint64 want, euint64 free) internal returns (euint64 fill) {
        fill = FHE.asEuint64(0);
        for (uint8 k = FILL_STEPS; k > 0; --k) {
            euint64 step = FHE.shr(want, k - 1);
            fill = FHE.select(FHE.le(step, free), step, fill);
        }
    }

    function _ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }

    function _ownedOpenPosition(uint256 positionId) internal view returns (Position storage p) {
        p = _positions[positionId];
        if (p.trader != msg.sender) revert NotTrader();
        if (!p.isOpen) revert PositionNotOpen();
    }

    function _openPosition(uint256 positionId) internal view returns (Position storage p) {
        p = _positions[positionId];
        if (!p.isOpen) revert PositionNotOpen();
    }

    function _persist(euint64 value) internal returns (euint64) {
        FHE.allowThis(value);
        return value;
    }

    /// @dev Allow the vault, the trader and every granted viewer to use/decrypt a position handle.
    function _share(euint64 value, uint256 positionId) internal {
        FHE.allowThis(value);
        FHE.allow(value, _positions[positionId].trader);
        address[] storage v = _viewers[positionId];
        for (uint256 i; i < v.length; ++i) FHE.allow(value, v[i]);
    }

    function _shareNew(euint64 value) internal {
        FHE.allowThis(value);
        FHE.allow(value, msg.sender);
    }
}
