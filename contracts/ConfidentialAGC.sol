// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title ConfidentialAGC (cAGC)
/// @notice ERC-7984 confidential wrapper around AGC. Balances and transfer amounts are FHE-encrypted.
/// @dev One cAGC unit = one whole AGC (0 decimals, rate 1e18). AGC trades in large whole-token amounts,
///      and whole units keep every Dark Book PnL product inside euint64 without wider ciphertexts.
contract ConfidentialAGC is ZamaBscConfig, ERC7984ERC20Wrapper {
    constructor(
        IERC20 agc
    ) ERC7984("Confidential AGC", "cAGC", "https://agentperpdex.xyz/dark") ERC7984ERC20Wrapper(agc) {}

    function _maxDecimals() internal pure override returns (uint8) {
        return 0;
    }
}
