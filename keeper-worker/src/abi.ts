import { parseAbi } from 'viem';

export const VAULT_ABI = parseAbi([
  'function positionCount() view returns (uint256)',
  'function getPosition(uint256) view returns (address,uint32,uint64,bool,bool,uint256,bytes32,bytes32,bytes32,bytes32,bytes32,bytes32)',
  'function getPendingCheck(uint256,uint8) view returns (uint64 requestedAt, uint256 price, bytes32 handle, bool stillValid)',
  'function requestLiquidationCheck(uint256 positionId) returns (bytes32)',
  'function finalizeLiquidation(uint256 positionId, bool liquidatable, bytes decryptionProof)',
  'function requestTriggerCheck(uint256 positionId) returns (bytes32)',
  'function finalizeTrigger(uint256 positionId, bool triggered, bytes decryptionProof)',
  'function requestNavSnapshot() returns (bytes32)',
  'function finalizeNavSnapshot(uint128 packedClear, bytes decryptionProof)',
  'function navPending() view returns (bool)',
  'function navRequestedAt() view returns (uint256)',
  'function pendingNavHandle() view returns (bytes32)',
  'function pendingBatch() view returns (uint256)',
  'function NAV_REQUEST_TTL() view returns (uint256)',
  'function lastNav() view returns (uint64)',
  'function lastNavAt() view returns (uint256)',
  'error EpochNotOver()',
  'error NotEnoughActivity()',
  'error NavRequestPending()',
  'error NavRequestExpired()',
  'error CheckAlreadyPending()',
  'error CheckExpired()',
  'error StalePrice()',
]);

export const ORACLE_ABI = parseAbi([
  'function getPrices(uint256) view returns (uint256,uint256,uint256)',
  'function push(uint256 marketId, uint256 spotPrice, uint256 twapPrice)',
  'function pushAt(uint256 marketId, uint256 spotPrice, uint256 twapPrice, uint256 sourceUpdatedAt)',
]);

export const PROTOCOL_ABI = parseAbi([
  'function getCurrentKmsContextAndEpoch() view returns (uint256 contextId, uint256 epochId)',
]);

export const MAINNET_ORACLE_ABI = parseAbi(['function getPrices(uint256) view returns (uint256,uint256,uint256)']);
