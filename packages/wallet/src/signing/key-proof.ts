const KEY_PROOF_MESSAGE = /^DFX Web Wallet key proof ([a-z0-9]{8}) [0-9a-f]{32}$/;

/**
 * Whether `message` is a proof request for the registration of `descriptor`, in the one form wallet-api asks for:
 * `DFX Web Wallet key proof <checksum> <nonce>` with the eight characters of the descriptor's own checksum and 32
 * lower-case hexadecimal characters. `descriptor` is the text this package computed (`…#checksum`), never one of the
 * request. A signer hands no other message to a key, so a proof can be neither a sign-in nor an ownership statement.
 */
export function isKeyProofMessage(message: unknown, descriptor: string): message is string {
  if (typeof message !== 'string') return false;
  const match = KEY_PROOF_MESSAGE.exec(message);
  return match !== null && `#${match[1]}` === descriptor.slice(-9);
}
