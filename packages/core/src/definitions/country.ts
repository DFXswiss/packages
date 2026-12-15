export const CountryUrl = { get: 'country' };

export interface Country {
  id: number;
  symbol: string;
  name: string;
  locationAllowed: boolean;
  kycAllowed: boolean;
  nationalityAllowed: boolean;
  bankAllowed: boolean;
  cardAllowed: boolean;
  cryptoAllowed: boolean;
  kycOrganizationAllowed: boolean;
  // a tax residence in this country must be declared with a TIN; implies tinAccepted
  tinRequired: boolean;
  // a TIN may be given for a tax residence in this country: required (tinRequired), voluntary (not tinRequired, may
  // stay empty) or, when false, not asked (no TIN is sent)
  tinAccepted: boolean;
  // regular expression a TIN of this country must match as a whole, ignoring whitespace and case; null: no format check
  tinFormat: string | null;
  // description of the expected TIN format
  tinFormatDescription: string | null;
}
