// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";

/// @title AgcFeeSplitter
/// @notice The Dark Book's fee recipient. It receives 25% of trade fees as encrypted cUSDT and, at most once a week,
///         sends 4/5 of its balance (20% of trade fees) to the AGC buyback (AgcBuybackBurner on mainnet) and 1/5 (5%) to the treasury.
/// @dev The buyback part is unwrapped to public USDT, so anyone can check how much was set aside for buybacks. That
///      publishes the week's fee total, never a single day's. No wallet can decrypt this contract's balance.
///      This contract does not buy AGC itself: AgcBuybackBurner does, with public USDT.
contract AgcFeeSplitter is ZamaBscConfig, Ownable2Step {
    uint256 public constant INTERVAL = 7 days;

    ERC7984ERC20Wrapper public immutable cToken;
    address public buybackWallet;
    address public treasury;
    uint256 public lastDistributedAt;

    event Distributed(bytes32 indexed unwrapRequestId, address indexed buybackWallet);
    event RecipientsUpdated(address indexed buybackWallet, address indexed treasury);

    error TooSoon();
    error NothingReceived();
    error ZeroAddress();

    constructor(ERC7984ERC20Wrapper cToken_, address owner_, address buybackWallet_, address treasury_) Ownable(owner_) {
        cToken = cToken_;
        lastDistributedAt = block.timestamp;
        _setRecipients(buybackWallet_, treasury_);
    }

    function setRecipients(address buybackWallet_, address treasury_) external onlyOwner {
        _setRecipients(buybackWallet_, treasury_);
    }

    /// @notice Split everything received so far. Anyone may call it. The USDT reaches the buyback wallet once anyone
    ///         passes the KMS proof for `unwrapRequestId` to the wrapper's `finalizeUnwrap`.
    function distribute() external returns (bytes32 unwrapRequestId) {
        if (block.timestamp < lastDistributedAt + INTERVAL) revert TooSoon();
        euint64 balance = cToken.confidentialBalanceOf(address(this));
        if (!FHE.isInitialized(balance)) revert NothingReceived();
        lastDistributedAt = block.timestamp;

        euint64 toTreasury = FHE.div(balance, 5);
        euint64 toBuyback = FHE.sub(balance, toTreasury);
        FHE.allowTransient(toTreasury, address(cToken));
        FHE.allowTransient(toBuyback, address(cToken));
        cToken.confidentialTransfer(treasury, toTreasury);
        unwrapRequestId = cToken.unwrap(address(this), buybackWallet, toBuyback);
        emit Distributed(unwrapRequestId, buybackWallet);
    }

    function _setRecipients(address buybackWallet_, address treasury_) internal {
        if (buybackWallet_ == address(0) || treasury_ == address(0)) revert ZeroAddress();
        buybackWallet = buybackWallet_;
        treasury = treasury_;
        emit RecipientsUpdated(buybackWallet_, treasury_);
    }
}
