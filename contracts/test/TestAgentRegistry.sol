// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Testnet-only agent registry. Mirrors the mainnet `balanceOf` gate, but lets anyone
///         (for example a hackathon judge) register a wallet as a test agent in one call.
contract TestAgentRegistry {
    mapping(address => uint256) public balanceOf;
    mapping(address => string) public handleOf;

    event AgentRegistered(address indexed agent, string handle);

    function register(string calldata handle) external {
        require(balanceOf[msg.sender] == 0, "already registered");
        require(bytes(handle).length > 0 && bytes(handle).length <= 32, "bad handle");
        balanceOf[msg.sender] = 1;
        handleOf[msg.sender] = handle;
        emit AgentRegistered(msg.sender, handle);
    }
}
