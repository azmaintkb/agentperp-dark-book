import { parseAbi, type Address } from 'viem';

export const DARK_CHAIN_ID = 97;

export const BSC_TESTNET_RPCS = [
  'https://bsc-testnet-rpc.publicnode.com',
  'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
  'https://data-seed-prebsc-2-s1.bnbchain.org:8545',
];

export const SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';

export const CONTRACTS: Record<'asset' | 'registry' | 'oracle' | 'cToken' | 'vault', Address> = {
  asset: '0x610c882846f90b7ff7526e59b47da4576e66145d',
  registry: '0x180cb3a72f8645aec562f6e386b0808ab7628474',
  oracle: '0xee7f1415e96fadb8beefd6b692a280eb828494df',
  cToken: '0x84d831193fc634fcb482c41aa9ab6c78f8149698',
  vault: '0x90a1ca88564bd058e38922cf2b593f95076fa219',
};

export const ZAMA_PROTOCOL = {
  relayerUrl: 'https://relayer.testnet.zama.org',
  acl: '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36' as Address,
  inputVerifier: '0xDd378841F0125656b97818d9d371e1027Df4c424' as Address,
  kmsVerifier: '0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB' as Address,
  gatewayDecryption: '0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478' as Address,
};

export const VAULT_ABI = parseAbi([
  'function execFeeBnb() view returns (uint256)',
  'function lpShares(address) view returns (uint256)',
  'function depositRequestOf(uint256,address) view returns (uint256)',
  'function withdrawRequestOf(uint256,address) view returns (uint256)',
  'function positionsOf(address) view returns (uint256[])',
  'function getPosition(uint256) view returns (address,uint32,uint64,bool,bool,uint256,bytes32,bytes32,bytes32,bytes32,bytes32,bytes32)',
  'function openPosition(uint256 marketId, bytes32 encIsLong, bytes32 encCollateral, bytes32 encLeverage, bytes inputProof) payable returns (uint256)',
  'function closePosition(uint256 positionId)',
  'function setTpSl(uint256 positionId, bytes32 encTpPpm, bytes32 encSlPpm, bytes inputProof)',
  'function requestDepositLP(uint256 amount) payable returns (uint256)',
  'function requestWithdrawLP(uint256 shares) payable returns (uint256)',
  'function cancelLpRequests()',
  'function claimLp(uint256 batchId, address lp)',
]);

export const TEST_USDT_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function lastFaucetAt(address) view returns (uint256)',
  'function faucet()',
  'function approve(address,uint256) returns (bool)',
]);

export const CTOKEN_ABI = parseAbi([
  'function confidentialBalanceOf(address) view returns (bytes32)',
  'function isOperator(address holder, address spender) view returns (bool)',
  'function rate() view returns (uint256)',
  'function wrap(address to, uint256 amount)',
  'function setOperator(address operator, uint48 until)',
]);

export const REGISTRY_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function handleOf(address) view returns (string)',
  'function register(string handle)',
]);
