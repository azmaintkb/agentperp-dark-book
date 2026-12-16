// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IPriceOracle} from "./interfaces/IDarkBookExternal.sol";

/// @title MirrorPriceOracle
/// @notice Testnet price feed for Dark Book. The keeper mirrors the live AgentPerp mainnet oracle
///         (spot + TWAP, 1e30 precision) onto BSC testnet so the demo trades on real prices.
/// @dev Prices are public by design: only positions are confidential.
contract MirrorPriceOracle is IPriceOracle, Ownable2Step {
    struct Feed {
        uint256 spotPrice;
        uint256 twapPrice;
        uint256 lastUpdatedAt;
    }

    mapping(uint256 => Feed) private _feeds;
    mapping(address => bool) public isReporter;

    event ReporterSet(address indexed reporter, bool allowed);
    event PriceMirrored(uint256 indexed marketId, uint256 spotPrice, uint256 twapPrice);

    error NotReporter();
    error BadPrice();

    constructor(address owner_) Ownable(owner_) {}

    function setReporter(address reporter, bool allowed) external onlyOwner {
        isReporter[reporter] = allowed;
        emit ReporterSet(reporter, allowed);
    }

    /// @notice Mirror a price stamped now (local demos and tests).
    function push(uint256 marketId, uint256 spotPrice, uint256 twapPrice) external {
        _push(marketId, spotPrice, twapPrice, block.timestamp);
    }

    /// @notice Mirror a price with the source oracle's own update time, so a stale mainnet price stays stale here
    ///         even if the keeper keeps re-pushing it. Clamped to now (the two chains' clocks can differ slightly).
    function pushAt(uint256 marketId, uint256 spotPrice, uint256 twapPrice, uint256 sourceUpdatedAt) external {
        _push(marketId, spotPrice, twapPrice, sourceUpdatedAt < block.timestamp ? sourceUpdatedAt : block.timestamp);
    }

    function _push(uint256 marketId, uint256 spotPrice, uint256 twapPrice, uint256 updatedAt) internal {
        if (!isReporter[msg.sender]) revert NotReporter();
        if (spotPrice == 0 || twapPrice == 0) revert BadPrice();
        _feeds[marketId] = Feed(spotPrice, twapPrice, updatedAt);
        emit PriceMirrored(marketId, spotPrice, twapPrice);
    }

    function getPrices(uint256 marketId) external view returns (uint256, uint256, uint256) {
        Feed memory f = _feeds[marketId];
        return (f.spotPrice, f.twapPrice, f.lastUpdatedAt);
    }
}
