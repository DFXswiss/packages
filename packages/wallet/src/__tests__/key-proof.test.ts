import { isKeyProofMessage } from '../signing/key-proof';
import { ACCOUNT } from './hardware/fixtures';

const DESCRIPTOR = ACCOUNT.descriptor();
const CHECKSUM = DESCRIPTOR.slice(-8);
const NONCE = '0123456789abcdef0123456789abcdef';
const MESSAGE = `DFX Web Wallet key proof ${CHECKSUM} ${NONCE}`;

describe('isKeyProofMessage', () => {
  it('takes the one form with the checksum of the own registration', () => {
    expect(isKeyProofMessage(MESSAGE, DESCRIPTOR)).toBe(true);
  });

  it.each([
    ['no text', undefined],
    ['another checksum', `DFX Web Wallet key proof ${CHECKSUM === 'qqqqqqqq' ? 'pppppppp' : 'qqqqqqqq'} ${NONCE}`],
    ['a short nonce', MESSAGE.slice(0, -1)],
    ['a long nonce', `${MESSAGE}0`],
    ['an upper-case nonce', `DFX Web Wallet key proof ${CHECKSUM} ${NONCE.toUpperCase()}`],
    ['a nonce that is not hexadecimal', `${MESSAGE.slice(0, -1)}g`],
    ['a line feed behind it', `${MESSAGE}\n`],
    ['a text in front', ` ${MESSAGE}`],
    ['another title', MESSAGE.replace('key proof', 'login')],
    ['a DFX login message', 'By_signing_this_message,_you_confirm_that_you_are_the_sole_owner'],
    ['nothing', ''],
  ])('refuses %s', (_name, message) => {
    expect(isKeyProofMessage(message, DESCRIPTOR)).toBe(false);
  });
});
