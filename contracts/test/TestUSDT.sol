// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Testnet-only USDT stand-in (18 decimals, like BEP-20 USDT on BSC) with a capped public faucet.
contract TestUSDT is ERC20 {
    uint256 public constant FAUCET_AMOUNT = 100_000e18;
    mapping(address => uint256) public lastFaucetAt;

    constructor() ERC20("Test USDT", "tUSDT") {}

    function faucet() external {
        require(block.timestamp >= lastFaucetAt[msg.sender] + 1 hours, "faucet cooldown");
        lastFaucetAt[msg.sender] = block.timestamp;
        _mint(msg.sender, FAUCET_AMOUNT);
    }
}
