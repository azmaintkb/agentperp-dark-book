// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IPriceOracle} from "./interfaces/IDarkBookExternal.sol";

/// @notice PancakeSwap v3 SwapRouter (USDT -> WBNB).
interface IPancakeV3Router {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice PancakeSwap v2 router (WBNB -> AGC). AGC takes a 2% tax on trades through this pair.
interface IPancakeV2Router {
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external;
}

/// @notice Chainlink BNB/USD (8 decimals).
interface IChainlinkFeed {
    function latestRoundData() external view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80);
}

/// @title AgcBuybackBurner
/// @notice Holds the Dark Book's AGC buyback share in USDT. Anyone can make it buy AGC, which goes straight to the
///         burn address. It has no owner and no withdraw function: USDT sent here can only become burned AGC.
/// @dev Each buy must return at least 95% of the fair amount, priced from Chainlink (BNB/USD) and AgentPerp's TWAP
///      (AGC/BNB), never from the pool's spot price, which can be moved within one transaction. A normal 500 USDT buy
///      loses about 3% (2% AGC tax, pool fees, price impact). Small, spaced-out buys keep the impact and the profit
///      from sandwiching low.
contract AgcBuybackBurner is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @dev AGC has no burn(); AgentPerp V3 burns the same way.
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant MAX_BUY = 500e18; // USDT
    uint256 public constant MIN_INTERVAL = 1 hours;
    uint256 public constant MIN_RETURN_BPS = 9_500;
    uint24 private constant USDT_WBNB_FEE = 500; // 0.05% pool
    uint256 private constant MAX_BNB_PRICE_AGE = 1 hours;
    /// @dev The oracle's timestamp is when its TWAP window started, saved at least every 12 hours by the keeper.
    uint256 private constant MAX_TWAP_AGE = 1 days;
    uint256 private constant AGC_ORACLE_MARKET = 0;

    IERC20 public immutable usdt;
    IERC20 public immutable wbnb;
    IERC20 public immutable agc;
    IPancakeV3Router public immutable v3Router;
    IPancakeV2Router public immutable v2Router;
    IChainlinkFeed public immutable bnbUsd;
    IPriceOracle public immutable agcOracle;

    uint256 public lastBuyAt;
    uint256 public totalUsdtSpent;
    uint256 public totalAgcBurned;

    event BoughtAndBurned(address indexed caller, uint256 usdtSpent, uint256 agcBurned);

    error TooSoon();
    error NothingToSpend();
    error StalePrice();

    constructor(
        IERC20 usdt_,
        IERC20 wbnb_,
        IERC20 agc_,
        IPancakeV3Router v3Router_,
        IPancakeV2Router v2Router_,
        IChainlinkFeed bnbUsd_,
        IPriceOracle agcOracle_
    ) {
        usdt = usdt_;
        wbnb = wbnb_;
        agc = agc_;
        v3Router = v3Router_;
        v2Router = v2Router_;
        bnbUsd = bnbUsd_;
        agcOracle = agcOracle_;
    }

    /// @notice Spend up to 500 USDT on AGC and burn it. Reverts, and keeps the USDT, if the price is bad or stale.
    function buyAndBurn() external nonReentrant returns (uint256 agcBurned) {
        if (block.timestamp < lastBuyAt + MIN_INTERVAL) revert TooSoon();
        uint256 amount = Math.min(usdt.balanceOf(address(this)), MAX_BUY);
        if (amount == 0) revert NothingToSpend();
        lastBuyAt = block.timestamp;
        uint256 minAgc = minAgcFor(amount);

        usdt.forceApprove(address(v3Router), amount);
        uint256 bnb = v3Router.exactInputSingle(
            IPancakeV3Router.ExactInputSingleParams({
                tokenIn: address(usdt),
                tokenOut: address(wbnb),
                fee: USDT_WBNB_FEE,
                recipient: address(this),
                deadline: block.timestamp,
                amountIn: amount,
                amountOutMinimum: 0, // the AGC minimum below covers both swaps
                sqrtPriceLimitX96: 0
            })
        );

        wbnb.forceApprove(address(v2Router), bnb);
        address[] memory path = new address[](2);
        path[0] = address(wbnb);
        path[1] = address(agc);
        uint256 before = agc.balanceOf(BURN_ADDRESS);
        // The router checks minAgc against what the burn address really received, after AGC's tax.
        v2Router.swapExactTokensForTokensSupportingFeeOnTransferTokens(bnb, minAgc, path, BURN_ADDRESS, block.timestamp);
        agcBurned = agc.balanceOf(BURN_ADDRESS) - before;

        totalUsdtSpent += amount;
        totalAgcBurned += agcBurned;
        emit BoughtAndBurned(msg.sender, amount, agcBurned);
    }

    /// @notice Least AGC a buy of `usdtAmount` must burn at current oracle prices.
    function minAgcFor(uint256 usdtAmount) public view returns (uint256) {
        (, int256 bnbPrice, , uint256 bnbAt, ) = bnbUsd.latestRoundData();
        (, uint256 twap, uint256 twapAt) = agcOracle.getPrices(AGC_ORACLE_MARKET); // BNB per AGC, 1e30
        if (bnbPrice <= 0 || block.timestamp > bnbAt + MAX_BNB_PRICE_AGE) revert StalePrice();
        if (twap == 0 || block.timestamp > twapAt + MAX_TWAP_AGE) revert StalePrice();
        uint256 fairBnb = Math.mulDiv(usdtAmount, 1e8, uint256(bnbPrice));
        return Math.mulDiv(Math.mulDiv(fairBnb, 1e30, twap), MIN_RETURN_BPS, 10_000);
    }
}
