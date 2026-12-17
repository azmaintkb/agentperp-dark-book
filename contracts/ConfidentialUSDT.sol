// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title ConfidentialUSDT (cUSDT)
/// @notice ERC-7984 confidential wrapper around BEP-20 USDT, the Dark Book's default collateral. Balances and
///         transfer amounts are FHE-encrypted.
/// @dev 6 confidential decimals (rate 1e12 for 18-decimal BSC USDT), the usual ERC-7984 choice. With positions
///      capped at 1e12 units (1M USDT) every PnL product stays inside euint64.
contract ConfidentialUSDT is ZamaBscConfig, ERC7984ERC20Wrapper {
    constructor(
        IERC20 usdt
    ) ERC7984("Confidential USDT", "cUSDT", "https://agentperpdex.xyz/dark") ERC7984ERC20Wrapper(usdt) {}

    function _maxDecimals() internal pure override returns (uint8) {
        return 6;
    }
}
