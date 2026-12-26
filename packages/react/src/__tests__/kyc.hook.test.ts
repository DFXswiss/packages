const mockGetAuthToken = jest.fn();

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
}));

jest.mock('../contexts/auth.context', () => ({
  useAuthContext: () => ({ getAuthToken: mockGetAuthToken, setAuthToken: jest.fn() }),
}));

import {
  AccountType,
  AmlReason,
  ControllingPersonRole,
  KycStepName,
  KycStepStatus,
  KycStepType,
  TaxEntityCriterion,
  TaxEntityType,
  TaxTinRequirement,
  TfaLevel,
  TransactionFailureReason,
  useKyc,
} from '../index';
import type { KycStepBase, KycTaxResidenceData, KycTaxResidenceInfo } from '../index';

type KycInterface = ReturnType<typeof useKyc>;

const mockFetch = jest.fn();
const originalFetch = globalThis.fetch;

const API = 'https://api.dfx.swiss';
const V1 = `${API}/v1`;
const V2 = `${API}/v2`;
const CODE = 'kyc-code';
const TAX_URL = `${V2}/kyc/data/tax/17`;
const url = `${V2}/kyc/data/step/9`;

function lastCall(): [string, RequestInit] {
  return mockFetch.mock.calls[mockFetch.mock.calls.length - 1] as [string, RequestInit];
}

function headers(init: RequestInit): Record<string, string> {
  return init.headers as Record<string, string>;
}

beforeEach(() => {
  mockGetAuthToken.mockReset().mockReturnValue('customer-session');
  mockFetch.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const individual: KycTaxResidenceData = {
  taxResidences: [
    { country: { id: 41 } },
    { country: { id: 276 }, tin: '12345678901' },
    { country: { id: 40 }, noTin: true },
  ],
  birthday: '1990-04-01',
  confirmed: true,
};

const passiveEntity: KycTaxResidenceData = {
  taxResidences: [{ country: { id: 41 } }],
  entityType: TaxEntityType.PASSIVE_ENTITY,
  controllingPersons: [
    {
      firstName: 'Ada',
      lastName: 'Muster',
      address: { street: 'Bahnhofstrasse', zip: '8001', city: 'Zürich', country: { id: 41 } },
      birthday: '1980-01-31',
      roles: [ControllingPersonRole.TRUST_SETTLOR],
      taxResidences: [{ country: { id: 41 } }],
    },
  ],
  confirmed: true,
};

const excludedPerson: KycTaxResidenceData = {
  taxResidences: [{ country: { id: 41 } }],
  entityType: TaxEntityType.EXCLUDED_PERSON,
  entityCriterion: TaxEntityCriterion.LISTED_ENTITY,
  confirmed: true,
};

type Case = [string, (kyc: KycInterface) => Promise<unknown>, string, string, unknown];

// calls with the KYC code: the absolute URL, the method, the body and the x-kyc-code header
const codeCases: Case[] = [
  ['getKycInfo', (k) => k.getKycInfo(CODE), 'GET', `${V2}/kyc`, undefined],
  ['continueKyc', (k) => k.continueKyc(CODE), 'PUT', `${V2}/kyc?autoStep=true`, undefined],
  ['continueKyc without auto step', (k) => k.continueKyc(CODE, false), 'PUT', `${V2}/kyc?autoStep=false`, undefined],
  ['startStep', (k) => k.startStep(CODE, KycStepName.TAX_RESIDENCE), 'GET', `${V2}/kyc/TaxResidence?`, undefined],
  [
    'startStep with type and sequence',
    (k) => k.startStep(CODE, KycStepName.IDENT, KycStepType.VIDEO, 0),
    'GET',
    `${V2}/kyc/Ident?type=Video&sequence=0`,
    undefined,
  ],
  ['setContactData', (k) => k.setContactData(CODE, url, { mail: 'a@b.c' }), 'PUT', url, { mail: 'a@b.c' }],
  [
    'setPersonalData',
    (k) => k.setPersonalData(CODE, url, { accountType: AccountType.PERSONAL } as never),
    'PUT',
    url,
    { accountType: 'Personal' },
  ],
  [
    'setManualIdentData',
    (k) => k.setManualIdentData(CODE, url, { firstName: 'A' } as never),
    'PUT',
    url,
    { firstName: 'A' },
  ],
  ['setLegalEntityData', (k) => k.setLegalEntityData(CODE, url, { file: 'x' } as never), 'PUT', url, { file: 'x' }],
  [
    'setSoleProprietorshipData',
    (k) => k.setSoleProprietorshipData(CODE, url, { file: 'x' }),
    'PUT',
    url,
    { file: 'x' },
  ],
  [
    'setNationalityData',
    (k) => k.setNationalityData(CODE, url, { country: { id: 41 } } as never),
    'PUT',
    url,
    { country: { id: 41 } },
  ],
  ['setRecommendationData', (k) => k.setRecommendationData(CODE, url, { key: 'K' }), 'PUT', url, { key: 'K' }],
  ['setFileData', (k) => k.setFileData(CODE, url, { file: 'x' }), 'PUT', url, { file: 'x' }],
  [
    'setSignatoryPowerData',
    (k) => k.setSignatoryPowerData(CODE, url, { signatoryPower: 'None' } as never),
    'PUT',
    url,
    { signatoryPower: 'None' },
  ],
  [
    'setBeneficialData',
    (k) => k.setBeneficialData(CODE, url, { hasBeneficialOwners: true, isAccountHolderInvolved: false }),
    'PUT',
    url,
    { hasBeneficialOwners: true, isAccountHolderInvolved: false },
  ],
  [
    'setOperationalData',
    (k) => k.setOperationalData(CODE, url, { isOperational: false }),
    'PUT',
    url,
    { isOperational: false },
  ],
  ['getTaxResidenceData', (k) => k.getTaxResidenceData(CODE, TAX_URL), 'GET', TAX_URL, undefined],
  [
    'setTaxResidenceData of an individual',
    (k) => k.setTaxResidenceData(CODE, TAX_URL, individual),
    'PUT',
    TAX_URL,
    individual,
  ],
  [
    'setTaxResidenceData of a passive entity',
    (k) => k.setTaxResidenceData(CODE, TAX_URL, passiveEntity),
    'PUT',
    TAX_URL,
    passiveEntity,
  ],
  [
    'setTaxResidenceData of an excluded person',
    (k) => k.setTaxResidenceData(CODE, TAX_URL, excludedPerson),
    'PUT',
    TAX_URL,
    excludedPerson,
  ],
  ['getFinancialData', (k) => k.getFinancialData(CODE, url), 'GET', url, undefined],
  ['getFinancialData with language', (k) => k.getFinancialData(CODE, url, 'fr'), 'GET', `${url}?lang=fr`, undefined],
  ['setFinancialData', (k) => k.setFinancialData(CODE, url, { responses: [] }), 'PUT', url, { responses: [] }],
  ['setPaymentData', (k) => k.setPaymentData(CODE, url, { name: 'N' } as never), 'PUT', url, { name: 'N' }],
  ['setRecallData', (k) => k.setRecallData(CODE, url, { accepted: false }), 'PUT', url, { accepted: false }],
  ['setAddressChangeData', (k) => k.setAddressChangeData(CODE, url, { file: 'x' } as never), 'PUT', url, { file: 'x' }],
  ['setNameChangeData', (k) => k.setNameChangeData(CODE, url, { file: 'x' } as never), 'PUT', url, { file: 'x' }],
  ['setPhoneChangeData', (k) => k.setPhoneChangeData(CODE, url, { phone: '+41' }), 'PUT', url, { phone: '+41' }],
  ['setup2fa', (k) => k.setup2fa(CODE), 'POST', `${V2}/kyc/2fa`, undefined],
  ['setup2fa with level', (k) => k.setup2fa(CODE, TfaLevel.STRICT), 'POST', `${V2}/kyc/2fa?level=Strict`, undefined],
  ['verify2fa', (k) => k.verify2fa(CODE, '123456'), 'POST', `${V2}/kyc/2fa/verify`, { token: '123456' }],
  [
    'increaseLimit',
    (k) => k.increaseLimit(CODE, { limit: 1000000 } as never),
    'POST',
    `${V2}/kyc/limit`,
    { limit: 1000000 },
  ],
  ['addTransferClient', (k) => k.addTransferClient(CODE, 'a b'), 'POST', `${V2}/kyc/transfer?client=a%20b`, undefined],
  [
    'removeTransferClient',
    (k) => k.removeTransferClient(CODE, 'x'),
    'DELETE',
    `${V2}/kyc/transfer?client=x`,
    undefined,
  ],
  ['cancelStep', (k) => k.cancelStep(CODE, TAX_URL), 'DELETE', TAX_URL, undefined],
];

// calls with the customer session
const sessionCases: Case[] = [
  [
    'setName',
    (k) => k.setName({ firstName: 'A', lastName: 'B' }),
    'PUT',
    `${V1}/user/name`,
    { firstName: 'A', lastName: 'B' },
  ],
  ['setData', (k) => k.setData({ mail: 'a@b.c' } as never), 'POST', `${V1}/user/data`, { mail: 'a@b.c' }],
  ['getFile', (k) => k.getFile('f1'), 'GET', `${V2}/kyc/file/f1`, undefined],
  ['check2fa', (k) => k.check2fa(), 'GET', `${V2}/kyc/2fa`, undefined],
  ['check2fa with level', (k) => k.check2fa(TfaLevel.BASIC), 'GET', `${V2}/kyc/2fa?level=Basic`, undefined],
];

describe('useKyc', () => {
  it.each(codeCases)('%s sends the KYC code', async (_name, run, method, expectedUrl, body) => {
    await run(useKyc());

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = lastCall();
    expect(calledUrl).toBe(expectedUrl);
    expect(init.method).toBe(method);
    expect(headers(init)).toEqual({ 'Content-Type': 'application/json', 'x-kyc-code': CODE });
    expect(init.redirect).toBe('error');
    expect(init.body === undefined ? undefined : JSON.parse(init.body as string)).toEqual(body);
  });

  it.each(sessionCases)('%s sends the customer session', async (_name, run, method, expectedUrl, body) => {
    await run(useKyc());

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = lastCall();
    expect(calledUrl).toBe(expectedUrl);
    expect(init.method).toBe(method);
    expect(headers(init).Authorization).toBe('Bearer customer-session');
    expect(headers(init)['x-kyc-code']).toBeUndefined();
    expect(init.body === undefined ? undefined : JSON.parse(init.body as string)).toEqual(body);
  });

  it('returns the form info of the TaxResidence step', async () => {
    const info: KycTaxResidenceInfo = { accountType: AccountType.SOLE_PROPRIETORSHIP, birthdayRequired: true };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => info });

    await expect(useKyc().getTaxResidenceData(CODE, TAX_URL)).resolves.toEqual(info);
  });

  it('returns the step after a TaxResidence update', async () => {
    const step: KycStepBase = { name: KycStepName.TAX_RESIDENCE, status: KycStepStatus.COMPLETED, sequenceNumber: 0 };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => step });

    await expect(useKyc().setTaxResidenceData(CODE, TAX_URL, individual)).resolves.toEqual(step);
  });

  it('throws the error body of a refused call, with the findings of the API', async () => {
    const body = { statusCode: 400, message: ['taxResidences.0.tin must not be given for CH'] };
    mockFetch.mockResolvedValueOnce({ ok: false, status: 400, json: async () => body });

    await expect(useKyc().setTaxResidenceData(CODE, TAX_URL, individual)).rejects.toEqual(body);
  });

  it.each([
    ['a foreign host', 'https://evil.example/v2/kyc/data/contact/1'],
    ['a look-alike host', 'https://api.dfx.swiss.evil.example/v2/kyc/data/contact/1'],
    ['another scheme', 'http://api.dfx.swiss/v2/kyc/data/contact/1'],
    ['an unparsable URL', 'not a url'],
  ])('never sends the KYC code to %s', async (_name, stepUrl) => {
    await expect(useKyc().setContactData(CODE, stepUrl, { mail: 'a@b.c' })).rejects.toThrow(
      'Refusing to send KYC credentials to a non-API origin',
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('answers undefined for a successful call without a JSON body', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.reject(new Error('empty')) });

    await expect(useKyc().cancelStep(CODE, TAX_URL)).resolves.toBeUndefined();
  });

  it('exports the TIN rule of a country with the values of the API', () => {
    expect(Object.values(TaxTinRequirement)).toEqual(['Required', 'Optional', 'NotIssued']);
  });

  it('exports the reason of a transaction held for a missing tax self-certification', () => {
    expect(TransactionFailureReason.TAX_RESIDENCE_NEEDED).toBe('TaxResidenceNeeded');
    expect(AmlReason.TAX_RESIDENCE_NEEDED).toBe('TaxResidenceNeeded');
  });
});
