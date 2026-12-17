import fhevmPlugin from '@fhevm/hardhat-plugin-v3';
import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import { configVariable, defineConfig } from 'hardhat/config';

import darkBookTasks from './tasks/index.js';

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin, fhevmPlugin, darkBookTasks],
  solidity: {
    profiles: {
      default: {
        version: '0.8.27',
        // Optional local compiler binary (e.g. when the solc download host is blocked).
        ...(process.env.SOLC_PATH ? { path: process.env.SOLC_PATH } : {}),
        settings: { optimizer: { enabled: true, runs: 50 }, viaIR: true, evmVersion: 'cancun' },
      },
      production: {
        version: '0.8.27',
        ...(process.env.SOLC_PATH ? { path: process.env.SOLC_PATH } : {}),
        settings: { optimizer: { enabled: true, runs: 50 }, viaIR: true, evmVersion: 'cancun' },
      },
    },
  },
  networks: {
    hardhatMainnet: {
      type: 'edr-simulated',
      chainType: 'l1',
    },
    localhost: {
      type: 'http',
      chainType: 'l1',
      chainId: 31337,
      url: 'http://127.0.0.1:8545',
    },
    bscTestnet: {
      type: 'http',
      chainType: 'l1',
      chainId: 97,
      url: configVariable('BSC_TESTNET_RPC_URL'),
      accounts: [configVariable('DARK_DEPLOYER_PRIVATE_KEY')],
      // BSC testnet rejects tips below 0.1 gwei, and the automatic fee estimate can come out lower.
      gasPrice: Number(process.env.BSC_TESTNET_GAS_PRICE_WEI ?? 100_000_000),
    },
    bscMainnet: {
      type: 'http',
      chainType: 'l1',
      chainId: 56,
      url: configVariable('BSC_MAINNET_RPC_URL'),
      accounts: [configVariable('DARK_DEPLOYER_PRIVATE_KEY')],
    },
  },
  verify: {
    etherscan: {
      apiKey: configVariable('BSCSCAN_API_KEY'),
    },
  },
});
