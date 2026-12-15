// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Same shape as the AgentPerp agent registry (Binance .ai Agentic Wallets).
interface IAgentIdRegistry {
    function balanceOf(address owner) external view returns (uint256);
}

/// @notice Same shape as AgentPerp's AgentTwapOracle price view. Prices use 1e30 precision.
interface IPriceOracle {
    function getPrices(
        uint256 marketId
    ) external view returns (uint256 spotPrice, uint256 twapPrice, uint256 lastUpdatedAt);
}
