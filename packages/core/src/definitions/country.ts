export const CountryUrl = { get: 'country' };

// whether a TIN is asked for a tax residence in a country
export enum TaxTinRequirement {
  // a TIN must be given
  REQUIRED = 'Required',
  // either a TIN or "no TIN received" (KycTaxResidenceEntry.noTin) is given
  OPTIONAL = 'Optional',
  // the country issues no TIN: none is asked or sent
  NOT_ISSUED = 'NotIssued',
}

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
  // TIN rule for a tax residence of an individual or a sole proprietorship (any account other than
  // AccountType.ORGANIZATION) and of every controlling person
  tinIndividual: TaxTinRequirement;
  // TIN rule for a tax residence of an organization account (AccountType.ORGANIZATION)
  tinEntity: TaxTinRequirement;
  // regular expression a TIN of this country must match as a whole, ignoring whitespace and case; null: no format check
  tinFormat: string | null;
  // description of the expected TIN format
  tinFormatDescription: string | null;
}
