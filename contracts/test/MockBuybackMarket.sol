// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IPancakeV2Router, IPancakeV3Router, IChainlinkFeed} from "../AgcBuybackBurner.sol";

contract MockToken is ERC20 {
    constructor(string memory symbol_) ERC20(symbol_, symbol_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice Test-only stand-in for both PancakeSwap routers and the Chainlink feed, with settable prices.
contract MockBuybackMarket is IPancakeV3Router, IPancakeV2Router, IChainlinkFeed {
    int256 public bnbUsd = 400e8;
    uint256 public bnbUsdAt = block.timestamp;
    uint256 public agcPerBnb = 100_000_000;
    uint256 public lossBps = 300; // tax, fees and price impact together

    function setBnbUsd(int256 price, uint256 at) external {
        (bnbUsd, bnbUsdAt) = (price, at);
    }

    function setLossBps(uint256 bps) external {
        lossBps = bps;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (0, bnbUsd, 0, bnbUsdAt, 0);
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        IERC20(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn);
        out = (p.amountIn * 1e8) / 400e8;
        MockToken(p.tokenOut).mint(p.recipient, out);
    }

    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256
    ) external {
        IERC20(path[0]).transferFrom(msg.sender, address(this), amountIn);
        uint256 out = (amountIn * agcPerBnb * (10_000 - lossBps)) / 10_000;
        require(out >= amountOutMin, "PancakeRouter: INSUFFICIENT_OUTPUT_AMOUNT");
        MockToken(path[1]).mint(to, out);
    }
}
