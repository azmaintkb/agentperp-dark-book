// Real Zama FHEVM browser client on BSC Testnet (chain 97) via @fhevm/sdk/viem.
// Supports:
//  1. Zero-code .ai Agent-Link decryption: generates ephemeral TransportKeyPair in RAM,
//     captures the exact Zama EIP-712 UserDecryptRequestVerification payload for the agent
//     to sign via baw sign-message (0 gas), and feeds the signature into Zama KMS decryption.
//  2. Browser Wallet (EIP-1193) encryption & decryption for 1-click judge testing.

import { createFhevmClient, setFhevmRuntimeConfig, hasFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { bscTestnet, sepolia } from '@fhevm/sdk/chains';
import { createPublicClient, fallback, http, getAddress, type Address, type Hex } from 'viem';
import { BSC_TESTNET_RPCS, CONTRACTS, SEPOLIA_RPC } from './abi.ts';

let clientPromise: Promise<any> | null = null;

export function getPublicClient() {
  return createPublicClient({
    transport: fallback(BSC_TESTNET_RPCS.map((u) => http(u, { timeout: 12_000 }))),
  });
}

export function getFheClient(): Promise<any> {
  if (clientPromise) return clientPromise;
  clientPromise = (async () => {
    if (!hasFhevmRuntimeConfig()) {
      setFhevmRuntimeConfig({
        locateFile: (filename: string) => new URL(`/wasm/${filename}`, window.location.origin),
        singleThread: true,
      });
    }
    const pc = getPublicClient();
    const sepoliaClient = createPublicClient({
      transport: http(SEPOLIA_RPC, { timeout: 12_000 }),
    });
    return createFhevmClient({
      publicClient: pc,
      chain: bscTestnet,
      options: {
        keyVerification: { chain: sepolia, client: sepoliaClient },
      },
    });
  })();
  return clientPromise;
}

export type ActivePermit = {
  address: Address;
  transportKeyPair: any;
  signedPermit: any;
  expiresAt: number;
};

export type SerializedPermitSession = {
  address: Address;
  expiresAt: number;
  keyPair: { publicKey: string; privateKey: string; tkmsVersion?: string };
  permit: any;
};

export async function serializePermitSession(active: ActivePermit): Promise<SerializedPermitSession> {
  const client = await getFheClient();
  const [keyPair, permit] = await Promise.all([
    client.serializeTransportKeyPair({ transportKeyPair: active.transportKeyPair }),
    client.serializeSignedDecryptionPermit({ signedPermit: active.signedPermit }),
  ]);
  return {
    address: active.address,
    expiresAt: active.expiresAt,
    keyPair,
    permit,
  };
}

export async function restorePermitSession(saved: SerializedPermitSession): Promise<ActivePermit | null> {
  if (!saved || !saved.address || !saved.keyPair || !saved.permit) return null;
  if (saved.expiresAt <= Math.floor(Date.now() / 1000) + 60) return null;
  const client = await getFheClient();
  try {
    const transportKeyPair = await client.parseTransportKeyPair(saved.keyPair);
    const signedPermit = await client.parseSignedDecryptionPermit({
      serializedPermit: saved.permit,
      transportKeyPair,
    });
    return {
      address: getAddress(saved.address),
      transportKeyPair,
      signedPermit,
      expiresAt: saved.expiresAt,
    };
  } catch {
    return null;
  }
}

/**
 * Create a real Zama signed decryption permit covering BOTH DarkPerpVault and ConfidentialUSDT
 * using a custom async signTypedData callback (works for both .ai Agent-Link & EIP-1193 wallets!).
 */
export async function createPermitWithSigner(
  signerAddress: Address,
  signTypedDataFn: (typedData: {
    account: Address;
    domain: Record<string, unknown>;
    types: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
  }) => Promise<Hex>,
): Promise<ActivePermit> {
  const client = await getFheClient();
  const addr = getAddress(signerAddress);
  const transportKeyPair = await client.generateTransportKeyPair();
  const startTimestamp = Math.floor(Date.now() / 1000) - 60;
  const durationDays = 30;
  const durationSeconds = durationDays * 86_400;

  const customSigner = {
    signTypedData: async (params: any) => signTypedDataFn(params),
  };

  const signedPermit = await client.signLegacyDecryptionPermit({
    contractAddresses: [CONTRACTS.vault, CONTRACTS.cToken],
    startTimestamp,
    durationSeconds,
    signerAddress: addr,
    signer: customSigner,
    transportKeyPair,
  });

  return {
    address: addr,
    transportKeyPair,
    signedPermit,
    expiresAt: startTimestamp + durationSeconds,
  };
}

/**
 * Create a real Zama signed decryption permit WITHOUT requiring the signer's address upfront
 * (auto-detect mode for .ai Agent-Link: generates TransportKeyPair + unsigned EIP-712 payload,
 * awaits the agent's { address, signature } from /api/pair/status, then parses the signed V1 permit).
 */
export async function createAutoDetectPermit(
  awaitAgentSignature: (eip712: {
    domain: Record<string, unknown>;
    types: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
  }) => Promise<{ address: Address; signature: Hex; handle?: string; isMainnetAi?: boolean }>,
): Promise<{ permit: ActivePermit; handle: string; isMainnetAi: boolean }> {
  const client = await getFheClient();
  const transportKeyPair = await client.generateTransportKeyPair();
  const startTimestamp = Math.floor(Date.now() / 1000) - 60;
  const durationDays = 30;
  const durationSeconds = durationDays * 86_400;

  let capturedEip712: any = null;
  const SENTINEL = '__CAPTURED_EIP712__';
  try {
    await client.signLegacyDecryptionPermit({
      contractAddresses: [CONTRACTS.vault, CONTRACTS.cToken],
      startTimestamp,
      durationSeconds,
      signerAddress: '0x0000000000000000000000000000000000000001' as Address,
      signer: {
        signTypedData: async (params: any) => {
          capturedEip712 = {
            domain: params.domain,
            types: params.types,
            primaryType: params.primaryType,
            message: params.message,
          };
          throw new Error(SENTINEL);
        },
      },
      transportKeyPair,
    });
  } catch (err: any) {
    if (err?.message !== SENTINEL || !capturedEip712) throw err;
  }

  const completed = await awaitAgentSignature(capturedEip712);
  const signerAddress = getAddress(completed.address);
  const signedPermit = await client.parseSignedDecryptionPermit({
    serializedPermit: {
      version: 1,
      eip712: capturedEip712,
      signature: completed.signature,
      signerAddress,
    },
    transportKeyPair,
  });

  return {
    permit: {
      address: signerAddress,
      transportKeyPair,
      signedPermit,
      expiresAt: startTimestamp + durationSeconds,
    },
    handle: completed.handle || '',
    isMainnetAi: Boolean(completed.isMainnetAi),
  };
}

/**
 * Decrypt a batch of handles for a single contract using an already-signed Zama permit.
 * Returns null if the user has no ACL permission on one or more handles.
 */
export async function decryptContractHandles(
  permit: ActivePermit,
  contractAddress: Address,
  handles: Hex[],
): Promise<unknown[] | null> {
  const nonZero = handles.filter((h) => h && BigInt(h) !== 0n);
  if (!nonZero.length) return handles.map(() => 0n);
  const client = await getFheClient();
  try {
    const res = await client.decryptValues({
      encryptedValues: nonZero,
      contractAddress: getAddress(contractAddress),
      transportKeyPair: permit.transportKeyPair,
      signedPermit: permit.signedPermit,
    });
    const byHandle = new Map<string, unknown>();
    nonZero.forEach((h, i) => byHandle.set(h.toLowerCase(), res[i]?.value));
    return handles.map((h) => (!h || BigInt(h) === 0n ? 0n : byHandle.get(h.toLowerCase()) ?? 0n));
  } catch {
    return null;
  }
}

export async function encryptOpenOrder(
  userAddress: Address,
  isLong: boolean,
  collateralUnits: bigint,
  leverage: number,
): Promise<{ handles: Hex[]; inputProof: Hex }> {
  const client = await getFheClient();
  const res = await client.encryptValues({
    values: [
      { type: 'bool', value: isLong },
      { type: 'uint64', value: collateralUnits },
      { type: 'uint8', value: leverage },
    ],
    contractAddress: CONTRACTS.vault,
    userAddress: getAddress(userAddress),
  });
  return {
    handles: [...res.encryptedValues] as unknown as Hex[],
    inputProof: res.inputProof as Hex,
  };
}

export async function encryptTpSlInputs(
  userAddress: Address,
  tpPpm: bigint,
  slPpm: bigint,
): Promise<{ handles: Hex[]; inputProof: Hex }> {
  const client = await getFheClient();
  const res = await client.encryptValues({
    values: [
      { type: 'uint64', value: tpPpm },
      { type: 'uint64', value: slPpm },
    ],
    contractAddress: CONTRACTS.vault,
    userAddress: getAddress(userAddress),
  });
  return {
    handles: [...res.encryptedValues] as unknown as Hex[],
    inputProof: res.inputProof as Hex,
  };
}
