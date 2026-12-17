// FHE client for Dark Book scripts.
//
// Local (hardhat / in-process): the @fhevm/hardhat-plugin-v3 cleartext client, `conn.fhevm.client`.
// BSC testnet (chain 97): the real Zama relayer + KMS through @fhevm/sdk, which the Hardhat plugin does not
// support yet. Both are the same SDK `FhevmClient`, so encryption, public decryption (with KMS signatures for
// `FHE.checkSignatures`) and user decryption go through one code path.
//
// Testnet settings (environment variables, all optional):
//   ZAMA_SEPOLIA_RPC_URL   Ethereum Sepolia RPC. BSC has no KMSGeneration contract, so the SDK checks the FHE
//                          public key and CRS against Sepolia's (default: a public Sepolia endpoint).
//   ZAMA_RELAYER_API_KEY   relayer API key, if the relayer asks for one (sent as the x-api-key header).
import { createFhevmClient, setFhevmRuntimeConfig, hasFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { bscTestnet, sepolia } from '@fhevm/sdk/chains';
import type { NetworkConnection } from 'hardhat/types/network';
import { createPublicClient, createWalletClient, custom, http, type Address, type Hex } from 'viem';

const DEFAULT_SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const PERMIT_DAYS = 365;

type Client = NetworkConnection['fhevm']['client'];

const clients = new WeakMap<NetworkConnection, Promise<Client>>();

/** The FHE client for this connection: the plugin's cleartext client locally, the Zama relayer on BSC testnet. */
export function fheClient(conn: NetworkConnection): Promise<Client> {
  let c = clients.get(conn);
  if (!c) {
    c = createClient(conn);
    clients.set(conn, c);
  }
  return c;
}

async function createClient(conn: NetworkConnection): Promise<Client> {
  const pc = await conn.viem.getPublicClient();
  const chainId = await pc.getChainId();
  if (chainId !== bscTestnet.id) return conn.fhevm.client;

  if (!hasFhevmRuntimeConfig()) {
    const apiKey = process.env.ZAMA_RELAYER_API_KEY;
    setFhevmRuntimeConfig(apiKey ? { auth: { type: 'ApiKeyHeader', value: apiKey } } : {});
  }
  const sepoliaClient = createPublicClient({
    transport: http(process.env.ZAMA_SEPOLIA_RPC_URL ?? DEFAULT_SEPOLIA_RPC),
  });
  const client = createFhevmClient({
    publicClient: pc,
    chain: bscTestnet,
    options: { keyVerification: { chain: sepolia, client: sepoliaClient } },
  });
  return client as unknown as Client;
}

export type EncryptInput = { type: 'bool' | 'uint8' | 'uint64'; value: boolean | number | bigint };

/** Encrypt several values under one input proof, bound to (contract, user). */
export async function encryptInputs(
  conn: NetworkConnection,
  values: EncryptInput[],
  contractAddress: Address,
  userAddress: Address,
): Promise<{ handles: Hex[]; inputProof: Hex }> {
  const client = await fheClient(conn);
  const res = await client.encryptValues({ values: values as never, contractAddress, userAddress });
  return { handles: [...res.encryptedValues] as unknown as Hex[], inputProof: res.inputProof as Hex };
}

/** Publicly decrypt one handle (marked publicly decryptable on-chain) with the KMS proof for checkSignatures. */
export async function publicDecrypt(conn: NetworkConnection, handle: Hex): Promise<{ value: unknown; proof: Hex }> {
  const client = await fheClient(conn);
  const res = await client.decryptPublicValuesWithSignatures({ encryptedValues: [handle] });
  return { value: res.clearValues[0].value, proof: res.checkSignaturesArgs.decryptionProof as Hex };
}

/**
 * User-decrypt handles of one contract as `user` (who must have ACL access), with one signed permit. The user signs
 * through the connection's provider, so `user` must be one of the connection's accounts.
 */
export async function userDecrypt(
  conn: NetworkConnection,
  handles: Hex[],
  contractAddress: Address,
  user: Address,
): Promise<unknown[]> {
  const client = await fheClient(conn);
  const signer = createWalletClient({ account: user, transport: custom(conn.provider) });
  const transportKeyPair = await client.generateTransportKeyPair();
  const signedPermit = await client.signLegacyDecryptionPermit({
    contractAddresses: [contractAddress],
    startTimestamp: Math.floor(Date.now() / 1000) - 60,
    durationSeconds: PERMIT_DAYS * 86_400,
    signerAddress: user,
    signer,
    transportKeyPair,
  });
  const values = await client.decryptValues({
    encryptedValues: handles,
    contractAddress,
    transportKeyPair,
    signedPermit,
  });
  return values.map((v) => v.value);
}
