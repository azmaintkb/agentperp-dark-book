import { concatHex, type Hex } from 'viem';

/** extraData v2: 0x02 || 32-byte contextId (0x07-tagged) || 32-byte epochId (0x08-tagged). */
export function extraDataV2(contextId: bigint, epochId: bigint): Hex {
  return `0x02${contextId.toString(16).padStart(64, '0')}${epochId.toString(16).padStart(64, '0')}`;
}

function strip0x(h: string): string {
  return h.startsWith('0x') || h.startsWith('0X') ? h.slice(2) : h;
}

function ensure0x(h: string): Hex {
  return (h.startsWith('0x') || h.startsWith('0X') ? h : `0x${h}`) as Hex;
}

/**
 * Pack the KMS proof the vault's FHE.checkSignatures expects:
 *   numSigners (1 byte) || 65-byte signatures || extraData
 * v0 extraData `0x00` is signed as empty bytes, matching @fhevm/sdk.
 */
export function assembleDecryptionProof(signatures: readonly string[], extraData: string): Hex {
  if (signatures.length === 0 || signatures.length > 255) throw new Error('invalid signature count');
  const parts: Hex[] = [`0x${signatures.length.toString(16).padStart(2, '0')}`];
  for (const sig of signatures) {
    const hex = strip0x(sig);
    if (hex.length !== 130) throw new Error(`KMS signature must be 65 bytes, got ${hex.length / 2}`);
    parts.push(`0x${hex}`);
  }
  const extra = extraData === '0x00' || extraData === '0x' || extraData === '' ? '0x' : ensure0x(extraData);
  if (extra !== '0x') parts.push(extra);
  return concatHex(parts);
}

/** Relayer `decryptedValue` is ABI-encoded cleartexts (32-byte words, no 0x). */
export function decodeAbiWord(decryptedValue: string): bigint {
  const hex = strip0x(decryptedValue);
  if (hex.length === 0) throw new Error('empty decryptedValue');
  return BigInt(`0x${hex}`);
}

export function decodeBool(decryptedValue: string): boolean {
  const v = decodeAbiWord(decryptedValue);
  if (v !== 0n && v !== 1n) throw new Error(`ebool cleartext must be 0 or 1, got ${v}`);
  return v === 1n;
}
