import vectors from '../fixtures/lightning-address-v1.json';
import {
  checkLightningAddressRegister,
  isLnurlServerMessage,
  isSparkIdentityProofText,
  LIGHTNING_ADDRESS_DOMAINS,
  LIGHTNING_ADDRESS_NAME_LABEL,
  lightningAddressDescription,
  lightningAddressName,
  lightningAddressOf,
  lightningAddressRegisterMessage,
  LNURL_MESSAGE_VALIDITY_SECONDS,
  normalizeLightningAddressDomain,
  SPARK_IDENTITY_PROOF_TITLE,
} from '../../index';
import { LOGIN_TEMPLATES } from '../../signing/login-messages';
import { utf8ToBytes } from '../../util/bytes';
import { WalletError } from '../../util/errors';

/** The byte order mark U+FEFF (EF BB BF in UTF-8). */
const BOM = String.fromCharCode(0xfeff);

/** 2026-12-01T12:00:00Z. */
const NOW_S = 1796126400;
const NOW_MS = NOW_S * 1000;
const OWN = vectors.vectors[0];
const OTHER = vectors.vectors[1];
const OTHER_DOMAIN = vectors.vectors[4];
/** The identity of `OWN` on the DEV domain. */
const DEV_OWN = vectors.vectors[8];
const DOMAIN = OWN.domain;
const NAME = OWN.name;
const IDENTITY = OWN.identityPublicKey;
const OTHER_IDENTITY = OTHER.identityPublicKey;

/** The register message of the own name, written out field by field (section 4). */
const REGISTER = ['breez-lnurl:v2', 'register', DOMAIN, NAME, OWN.descriptionHash, String(NOW_S)].join('\n');

const bytes = (text: string) => utf8ToBytes(text);
const check = (text: string | Uint8Array, nowMs = NOW_MS) =>
  checkLightningAddressRegister(typeof text === 'string' ? bytes(text) : text, { domain: DOMAIN, name: NAME }, nowMs);

describe('Lightning address: name derivation v1 (section 5)', () => {
  it.each(vectors.vectors)('derives $name for $identityPublicKey on $domain', (vector) => {
    expect(vectors.label).toBe(LIGHTNING_ADDRESS_NAME_LABEL);
    expect(lightningAddressName(vector.domain, vector.identityPublicKey)).toBe(vector.name);
    expect(lightningAddressOf(vector.domain, vector.identityPublicKey)).toBe(`${vector.name}@${vector.domain}`);
    expect(vector.name).toMatch(/^[0-9a-f]{16}$/);
  });

  it('gives one identity a different name on every domain', () => {
    expect(OWN.identityPublicKey).toBe(OTHER_DOMAIN.identityPublicKey);
    expect(OWN.name).not.toBe(OTHER_DOMAIN.name);
    expect(DEV_OWN).toMatchObject({ domain: 'dev.dfx.swiss', identityPublicKey: OWN.identityPublicKey });
    expect(DEV_OWN.name).not.toBe(OWN.name);
  });

  it('reads the domain and the identity in lower case', () => {
    expect(lightningAddressName('DFX.Swiss', IDENTITY.toUpperCase())).toBe(NAME);
    expect(lightningAddressOf('DFX.SWISS', IDENTITY)).toBe(`${NAME}@dfx.swiss`);
    expect(normalizeLightningAddressDomain('Sub.Example.COM')).toBe('sub.example.com');
  });

  it.each([
    ['an empty domain', ''],
    ['a domain with a scheme', 'https://dfx.swiss'],
    ['a domain with a port', 'dfx.swiss:443'],
    ['a domain with a path', 'dfx.swiss/x'],
    ['a domain with a trailing dot', 'dfx.swiss.'],
    ['a label with a leading hyphen', '-dfx.swiss'],
    ['a domain with white space', 'dfx .swiss'],
    ['a domain longer than 253 characters', `${'a'.repeat(63)}.`.repeat(4) + 'swiss'],
    ['a domain that is no string', 7 as unknown as string],
  ])('refuses %s', (_label, domain) => {
    expect(() => lightningAddressName(domain, IDENTITY)).toThrow(WalletError);
    expect(() => normalizeLightningAddressDomain(domain)).toThrow('Not a Lightning-address domain');
  });

  it.each([
    ['an uncompressed key', `04${'1'.repeat(128)}`],
    ['a key with a wrong prefix', `05${IDENTITY.slice(2)}`],
    ['a short key', IDENTITY.slice(0, 64)],
    ['a key with a 0x prefix', `0x${IDENTITY}`],
    ['a key that is no string', 1 as unknown as string],
  ])('refuses %s as identity', (_label, identity) => {
    expect(() => lightningAddressName(DOMAIN, identity)).toThrow('Not a compressed Spark identity public key in hex');
  });

  it('pins the address domain per environment in the client', () => {
    expect(LIGHTNING_ADDRESS_DOMAINS).toEqual({ prd: 'dfx.swiss', dev: 'dev.dfx.swiss', stg: null, loc: null });
    expect(Object.isFrozen(LIGHTNING_ADDRESS_DOMAINS)).toBe(true);
  });

  it('has known-answer vectors for every identity on every pinned domain', () => {
    const identities = new Set(vectors.vectors.map((vector) => vector.identityPublicKey));
    for (const domain of Object.values(LIGHTNING_ADDRESS_DOMAINS)) {
      if (domain === null) continue;
      const onDomain = vectors.vectors.filter((vector) => vector.domain === domain);
      expect(new Set(onDomain.map((vector) => vector.identityPublicKey))).toEqual(identities);
    }
  });
});

describe('Lightning address: the register message (section 4)', () => {
  it('builds the register message as the LNURL server verifies it', () => {
    expect(lightningAddressDescription(NAME, DOMAIN)).toBe(`Pay to ${NAME}@${DOMAIN}`);
    expect(lightningAddressRegisterMessage({ domain: DOMAIN, name: NAME, timestamp: NOW_S })).toBe(REGISTER);
    for (const vector of vectors.vectors) {
      const message = lightningAddressRegisterMessage({ domain: vector.domain, name: vector.name, timestamp: 1 });
      expect(message.split('\n')[4]).toBe(vector.descriptionHash);
    }
  });

  it('accepts exactly the own register message with a fresh timestamp', () => {
    expect(check(REGISTER)).toBeUndefined();
    const at = (seconds: number) => REGISTER.replace(String(NOW_S), String(seconds));
    expect(check(at(NOW_S - LNURL_MESSAGE_VALIDITY_SECONDS))).toBeUndefined();
    expect(check(at(NOW_S + LNURL_MESSAGE_VALIDITY_SECONDS))).toBeUndefined();
    expect(check(at(0), 0)).toBeUndefined();
  });

  const fields = (change: Record<number, string>) => {
    const parts = ['breez-lnurl:v2', 'register', DOMAIN, NAME, OWN.descriptionHash, String(NOW_S)];
    return parts.map((field, index) => (index in change ? change[index] : field)).join('\n');
  };

  it.each([
    ['a final line end', `${REGISTER}\n`, 'message-format'],
    ['a further field', `${REGISTER}\nx`, 'message-format'],
    ['five fields', REGISTER.split('\n').slice(0, 5).join('\n'), 'message-format'],
    ['a BOM', `${BOM}${REGISTER}`, 'message-format'],
    ['CR LF line ends', REGISTER.split('\n').join('\r\n'), 'message-format'],
    ['another version', fields({ 0: 'breez-lnurl:v3' }), 'message-format'],
    ['the version in upper case', fields({ 0: 'BREEZ-LNURL:v2' }), 'message-format'],
    ['unregister in the action field', fields({ 1: 'unregister' }), 'message-format'],
    ['another domain', fields({ 2: OTHER_DOMAIN.domain }), 'message-domain'],
    ['the domain in upper case', fields({ 2: 'DFX.SWISS' }), 'message-domain'],
    ['the name of another identity', fields({ 3: OTHER.name }), 'message-name'],
    ['the name in upper case', fields({ 3: NAME.toUpperCase() }), 'message-name'],
    ['another description hash', fields({ 4: OTHER.descriptionHash }), 'message-description'],
    ['the description hash in upper case', fields({ 4: OWN.descriptionHash.toUpperCase() }), 'message-description'],
    ['an empty description hash (optional in 0.28.3)', fields({ 4: '' }), 'message-description'],
    ['a stale timestamp', fields({ 5: String(NOW_S - LNURL_MESSAGE_VALIDITY_SECONDS - 1) }), 'message-timestamp'],
    ['a future timestamp', fields({ 5: String(NOW_S + LNURL_MESSAGE_VALIDITY_SECONDS + 1) }), 'message-timestamp'],
    ['a timestamp in milliseconds', fields({ 5: String(NOW_MS) }), 'message-timestamp'],
    ['a negative timestamp', fields({ 5: `-${NOW_S}` }), 'message-timestamp'],
    ['a timestamp with a sign', fields({ 5: `+${NOW_S}` }), 'message-timestamp'],
    ['a timestamp with a leading zero', fields({ 5: `0${NOW_S}` }), 'message-timestamp'],
    ['a timestamp with a fraction', fields({ 5: `${NOW_S}.5` }), 'message-timestamp'],
    ['a timestamp with white space', fields({ 5: ` ${NOW_S}` }), 'message-timestamp'],
    ['an empty timestamp', fields({ 5: '' }), 'message-timestamp'],
  ])('refuses a register with %s', (_label, text, reason) => {
    expect(check(text)).toBe(reason);
  });

  it('accepts the register only for the pinned domain of its environment', () => {
    const prd = { domain: LIGHTNING_ADDRESS_DOMAINS.prd as string, name: OWN.name };
    const dev = { domain: LIGHTNING_ADDRESS_DOMAINS.dev as string, name: DEV_OWN.name };
    expect(prd.domain).toBe('dfx.swiss');
    expect(dev.domain).toBe('dev.dfx.swiss');
    const registerOf = (own: typeof prd) => bytes(lightningAddressRegisterMessage({ ...own, timestamp: NOW_S }));
    for (const [own, other] of [
      [prd, dev],
      [dev, prd],
    ]) {
      expect(checkLightningAddressRegister(registerOf(own), own, NOW_MS)).toBeUndefined();
      // The register of the other environment, with its own name and description, is refused for its domain.
      expect(checkLightningAddressRegister(registerOf(other), own, NOW_MS)).toBe('message-domain');
    }
  });

  it('refuses every timestamp against a clock that is no finite number', () => {
    for (const nowMs of [NaN, Infinity, -Infinity]) expect(check(REGISTER, nowMs)).toBe('message-timestamp');
  });

  it('refuses bytes that are no valid UTF-8', () => {
    const broken = new Uint8Array([...bytes(REGISTER), 0xff]);
    expect(check(broken)).toBe('message-format');
  });

  it.each([
    ['unregister', ['breez-lnurl:v2', 'unregister', DOMAIN, NAME, String(NOW_S)]],
    ['recover', ['breez-lnurl:v2', 'recover', DOMAIN, IDENTITY, String(NOW_S)]],
    ['available', ['breez-lnurl:v2', 'available', DOMAIN, IDENTITY, NAME, String(NOW_S)]],
    ['metadata', ['breez-lnurl:v2', 'metadata', DOMAIN, IDENTITY, String(NOW_S)]],
    ['transfer-from', ['breez-lnurl:v2', 'transfer-from', DOMAIN, NAME, IDENTITY, OTHER_IDENTITY, String(NOW_S)]],
    [
      'transfer-to',
      ['breez-lnurl:v2', 'transfer-to', DOMAIN, NAME, OTHER_IDENTITY, IDENTITY, OWN.descriptionHash, String(NOW_S)],
    ],
  ])('never takes %s for a register', (_label, parts) => {
    expect(check(parts.join('\n'))).toBe('message-format');
  });
});

describe('Lightning address: every LNURL server message form', () => {
  const forms: [string, string][] = [
    ['register', REGISTER],
    ['unregister', ['breez-lnurl:v2', 'unregister', DOMAIN, NAME, String(NOW_S)].join('\n')],
    ['recover', ['breez-lnurl:v2', 'recover', DOMAIN, IDENTITY, String(NOW_S)].join('\n')],
    ['available', ['breez-lnurl:v2', 'available', DOMAIN, IDENTITY, NAME, String(NOW_S)].join('\n')],
    ['metadata', ['breez-lnurl:v2', 'metadata', DOMAIN, IDENTITY, String(NOW_S)].join('\n')],
    [
      'transfer-from',
      ['breez-lnurl:v2', 'transfer-from', DOMAIN, NAME, IDENTITY, OTHER_IDENTITY, String(NOW_S)].join('\n'),
    ],
    ['another breez-lnurl text', 'breez-lnurl:v9 anything'],
    ['the bare prefix', 'breez-lnurl:'],
    ['the prefix after a BOM', `${BOM}breez-lnurl:v2\nregister`],
    ['a register from before v2', `${NAME}-${NOW_S}`],
    ['an unregister from before v2', `unregister:${NAME}-${NOW_S}`],
    ['a recover or metadata read from before v2', `${IDENTITY}-${NOW_S}`],
    ['a transfer from before v2', `transfer:${NAME}-${OTHER_IDENTITY}`],
    ['an old form with an e-mail style name', `alice.o'neil+tips-${NOW_S}`],
    ['a register from before v2 after a BOM', `${BOM}${NAME}-${NOW_S}`],
    ['a transfer from before v2 after a BOM', `${BOM}transfer:${NAME}-${OTHER_IDENTITY}`],
    ['the prefix after two BOMs', `${BOM}${BOM}breez-lnurl:v2\nregister`],
    ['the prefix after three BOMs', `${BOM}${BOM}${BOM}breez-lnurl:v2\nregister`],
    ['a transfer from before v2 after two BOMs', `${BOM}${BOM}transfer:${NAME}-${OTHER_IDENTITY}`],
    ['a register from before v2 with a BOM inside and at the end', `${NAME}-${BOM}${NOW_S}${BOM}`],
  ];

  it.each(forms)('recognizes %s', (_label, text) => {
    expect(isLnurlServerMessage(bytes(text))).toBe(true);
  });

  it('recognizes the prefix even when the rest is no valid UTF-8', () => {
    expect(isLnurlServerMessage(new Uint8Array([...bytes('breez-lnurl:'), 0xff]))).toBe(true);
  });

  it.each([
    ['an operator challenge (protocol bytes)', new Uint8Array([0x08, 0x01, 0x12, 0x20, ...new Array(32).fill(0x2d)])],
    ['random bytes', new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x2d, 0x00])],
    ['bytes that are no valid UTF-8 around a hyphen', new Uint8Array([0xff, 0x2d, 0xfe])],
    ['a text without a hyphen', bytes('spark protocol message')],
    ['a text with white space around a hyphen', bytes('a - b')],
    ['a text with a line end around a hyphen', bytes('a-b\nc')],
    ['a text with a BOM and white space around a hyphen', bytes(`${BOM}a - b`)],
    ['BOMs only', bytes(`${BOM}${BOM}`)],
    ['an empty statement', new Uint8Array()],
    ['the first byte of a BOM only', new Uint8Array([0xef, 0x00, ...bytes('breez-lnurl:')])],
    ['the first two bytes of a BOM only', new Uint8Array([0xef, 0xbb, 0x00, ...bytes('breez-lnurl:')])],
    ['a prefix without its colon and with a line end', bytes('breez-lnurl\nv2')],
  ])('does not take %s for one', (_label, value) => {
    expect(isLnurlServerMessage(value)).toBe(false);
  });
});

describe('Lightning address: the identity proof title', () => {
  it('finds the title anywhere in the bytes', () => {
    expect(isSparkIdentityProofText(bytes(SPARK_IDENTITY_PROOF_TITLE))).toBe(true);
    expect(isSparkIdentityProofText(bytes(`x\n${SPARK_IDENTITY_PROOF_TITLE}\npurpose: session`))).toBe(true);
    expect(isSparkIdentityProofText(new Uint8Array([0xff, ...bytes(SPARK_IDENTITY_PROOF_TITLE)]))).toBe(true);
    expect(isSparkIdentityProofText(bytes(REGISTER))).toBe(false);
    expect(isSparkIdentityProofText(bytes(`${LOGIN_TEMPLATES.general}bc1q`))).toBe(false);
  });
});
