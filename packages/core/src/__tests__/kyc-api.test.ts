import {
  AccountType,
  AmlReason,
  ControllingPersonRole,
  DfxApiClient,
  KycStepCancelable,
  KycStepName,
  KycStepStatus,
  KycStepType,
  MaxControllingPersons,
  MaxTaxResidences,
  MaxTinLength,
  TaxEntityCriteria,
  TaxEntityCriterion,
  TaxEntityType,
  TaxTinRequirement,
  TfaLevel,
  TransactionError,
  TransactionFailureReason,
  buildKycUrl,
  isStepDone,
} from '../index';
import type { Country, KycStepBase, KycTaxResidenceData, KycTaxResidenceInfo } from '../index';

type KycApi = DfxApiClient['kyc'];

// Every KYC call as a consumer reaches it: client.kyc of a DfxApiClient from the package root, through the real HTTP
// client. Absolute URL, method, body and the authentication that goes out (session token or x-kyc-code) are checked.

const API = 'https://api.dfx.swiss/v1';
const V2 = 'https://api.dfx.swiss/v2';
const CODE = 'kyc-code';
const TAX_URL = `${V2}/kyc/data/tax/17`;

const individual: KycTaxResidenceData = {
  taxResidences: [{ country: { id: 41 } }, { country: { id: 276 }, tin: '12345678901' }],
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
      address: { street: 'Bahnhofstrasse', houseNumber: '1', zip: '8001', city: 'Zürich', country: { id: 41 } },
      birthday: '1980-01-31',
      roles: [ControllingPersonRole.OWNERSHIP, ControllingPersonRole.SENIOR_MANAGING_OFFICIAL],
      taxResidences: [{ country: { id: 41 } }],
    },
  ],
  confirmed: true,
};

const activeEntity: KycTaxResidenceData = {
  taxResidences: [{ country: { id: 41 } }],
  entityType: TaxEntityType.ACTIVE_ENTITY,
  entityCriterion: TaxEntityCriterion.START_UP,
  confirmed: true,
};

type Auth = 'session' | 'code';
type Case = [string, (kyc: KycApi) => Promise<unknown>, string, string, unknown, Auth];

const url = `${V2}/kyc/data/step/9`;
const file = { file: 'data:application/pdf;base64,AA==', fileName: 'a.pdf' };
const address = { street: 'S', houseNumber: '1', city: 'C', zip: '1', country: { id: 41 } as Country };

const cases: Case[] = [
  [
    'setName',
    (k) => k.setName({ firstName: 'A', lastName: 'B' }),
    'PUT',
    `${API}/user/name`,
    { firstName: 'A', lastName: 'B' },
    'session',
  ],
  ['setData', (k) => k.setData({ mail: 'a@b.c' } as never), 'POST', `${API}/user/data`, { mail: 'a@b.c' }, 'session'],
  ['getFile', (k) => k.getFile('f1'), 'GET', `${V2}/kyc/file/f1`, undefined, 'session'],
  ['check2fa', (k) => k.check2fa(), 'GET', `${V2}/kyc/2fa`, undefined, 'session'],
  [
    'check2fa with level',
    (k) => k.check2fa(TfaLevel.STRICT),
    'GET',
    `${V2}/kyc/2fa?level=Strict`,
    undefined,
    'session',
  ],
  ['getInfo', (k) => k.getInfo(CODE), 'GET', `${V2}/kyc`, undefined, 'code'],
  ['continue', (k) => k.continue(CODE), 'PUT', `${V2}/kyc`, undefined, 'code'],
  ['continue with auto step', (k) => k.continue(CODE, true), 'PUT', `${V2}/kyc?autoStep=true`, undefined, 'code'],
  [
    'startStep',
    (k) => k.startStep(CODE, KycStepName.TAX_RESIDENCE),
    'GET',
    `${V2}/kyc/TaxResidence`,
    undefined,
    'code',
  ],
  [
    'startStep with type and sequence',
    (k) => k.startStep(CODE, KycStepName.IDENT, KycStepType.SUMSUB_AUTO, 2),
    'GET',
    `${V2}/kyc/Ident?type=SumsubAuto&sequence=2`,
    undefined,
    'code',
  ],
  ['setContactData', (k) => k.setContactData(CODE, url, { mail: 'a@b.c' }), 'PUT', url, { mail: 'a@b.c' }, 'code'],
  [
    'setPersonalData',
    (k) =>
      k.setPersonalData(CODE, url, {
        accountType: AccountType.PERSONAL,
        firstName: 'A',
        lastName: 'B',
        phone: '+41',
        address,
      }),
    'PUT',
    url,
    { accountType: 'Personal', firstName: 'A', lastName: 'B', phone: '+41', address },
    'code',
  ],
  [
    'setManualIdentData',
    (k) => k.setManualIdentData(CODE, url, { firstName: 'A' } as never),
    'PUT',
    url,
    { firstName: 'A' },
    'code',
  ],
  [
    'setLegalEntityData',
    (k) => k.setLegalEntityData(CODE, url, { file: 'x' } as never),
    'PUT',
    url,
    { file: 'x' },
    'code',
  ],
  ['setSoleProprietorshipData', (k) => k.setSoleProprietorshipData(CODE, url, file), 'PUT', url, file, 'code'],
  [
    'setNationalityData',
    (k) => k.setNationalityData(CODE, url, { country: address.country }),
    'PUT',
    url,
    { country: address.country },
    'code',
  ],
  ['setRecommendationData', (k) => k.setRecommendationData(CODE, url, { key: 'K' }), 'PUT', url, { key: 'K' }, 'code'],
  ['setFileData', (k) => k.setFileData(CODE, url, file), 'PUT', url, file, 'code'],
  [
    'setSignatoryPowerData',
    (k) => k.setSignatoryPowerData(CODE, url, { signatoryPower: 'Single' } as never),
    'PUT',
    url,
    { signatoryPower: 'Single' },
    'code',
  ],
  [
    'setBeneficialData',
    (k) => k.setBeneficialData(CODE, url, { hasBeneficialOwners: false, isAccountHolderInvolved: true }),
    'PUT',
    url,
    { hasBeneficialOwners: false, isAccountHolderInvolved: true },
    'code',
  ],
  [
    'setOperationalData',
    (k) => k.setOperationalData(CODE, url, { isOperational: true }),
    'PUT',
    url,
    { isOperational: true },
    'code',
  ],
  ['getTaxResidenceData', (k) => k.getTaxResidenceData(CODE, TAX_URL), 'GET', TAX_URL, undefined, 'code'],
  [
    'setTaxResidenceData of an individual',
    (k) => k.setTaxResidenceData(CODE, TAX_URL, individual),
    'PUT',
    TAX_URL,
    individual,
    'code',
  ],
  [
    'setTaxResidenceData of a passive entity',
    (k) => k.setTaxResidenceData(CODE, TAX_URL, passiveEntity),
    'PUT',
    TAX_URL,
    passiveEntity,
    'code',
  ],
  [
    'setTaxResidenceData of an active entity',
    (k) => k.setTaxResidenceData(CODE, TAX_URL, activeEntity),
    'PUT',
    TAX_URL,
    activeEntity,
    'code',
  ],
  ['getFinancialData', (k) => k.getFinancialData(CODE, url), 'GET', url, undefined, 'code'],
  [
    'getFinancialData with language',
    (k) => k.getFinancialData(CODE, url, 'de'),
    'GET',
    `${url}?lang=de`,
    undefined,
    'code',
  ],
  ['setFinancialData', (k) => k.setFinancialData(CODE, url, { responses: [] }), 'PUT', url, { responses: [] }, 'code'],
  ['setPaymentData', (k) => k.setPaymentData(CODE, url, { name: 'N' } as never), 'PUT', url, { name: 'N' }, 'code'],
  ['setRecallData', (k) => k.setRecallData(CODE, url, { accepted: true }), 'PUT', url, { accepted: true }, 'code'],
  [
    'setAddressChangeData',
    (k) => k.setAddressChangeData(CODE, url, { ...file, fileName: 'a.pdf', address }),
    'PUT',
    url,
    { ...file, address },
    'code',
  ],
  [
    'setNameChangeData',
    (k) => k.setNameChangeData(CODE, url, { ...file, fileName: 'a.pdf', firstName: 'A', lastName: 'B' }),
    'PUT',
    url,
    { ...file, firstName: 'A', lastName: 'B' },
    'code',
  ],
  [
    'setPhoneChangeData',
    (k) => k.setPhoneChangeData(CODE, url, { phone: '+41' }),
    'PUT',
    url,
    { phone: '+41' },
    'code',
  ],
  ['setup2fa', (k) => k.setup2fa(CODE), 'POST', `${V2}/kyc/2fa`, undefined, 'code'],
  [
    'setup2fa with level',
    (k) => k.setup2fa(CODE, TfaLevel.BASIC),
    'POST',
    `${V2}/kyc/2fa?level=Basic`,
    undefined,
    'code',
  ],
  ['verify2fa', (k) => k.verify2fa(CODE, '123456'), 'POST', `${V2}/kyc/2fa/verify`, { token: '123456' }, 'code'],
  [
    'increaseLimit',
    (k) => k.increaseLimit(CODE, { limit: 500000 } as never),
    'POST',
    `${V2}/kyc/limit`,
    { limit: 500000 },
    'code',
  ],
  [
    'addTransferClient',
    (k) => k.addTransferClient(CODE, 'a b'),
    'POST',
    `${V2}/kyc/transfer?client=a%20b`,
    undefined,
    'code',
  ],
  [
    'removeTransferClient',
    (k) => k.removeTransferClient(CODE, 'x'),
    'DELETE',
    `${V2}/kyc/transfer?client=x`,
    undefined,
    'code',
  ],
  ['cancelStep', (k) => k.cancelStep(CODE, TAX_URL), 'DELETE', TAX_URL, undefined, 'code'],
];

function createClient(body: unknown = {}, ok = true, status = 200) {
  const fetchFn = jest
    .fn()
    .mockResolvedValue({ ok, status, statusText: 'Bad Request', json: jest.fn().mockResolvedValue(body) });
  const client = new DfxApiClient({ apiUrl: API, fetchFn });
  client.setToken('session');
  return { client, fetchFn };
}

describe('client.kyc through the package root', () => {
  it.each(cases)('%s', async (_name, run, method, expectedUrl, body, auth) => {
    const { client, fetchFn } = createClient();

    await run(client.kyc);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchFn.mock.calls[0];
    expect(calledUrl).toBe(expectedUrl);
    expect(init.method).toBe(method);
    if (auth === 'session') {
      expect(init.headers.Authorization).toBe('Bearer session');
      expect(init.headers['x-kyc-code']).toBeUndefined();
    } else {
      expect(init.headers.Authorization).toBeUndefined();
      expect(init.headers['x-kyc-code']).toBe(CODE);
      expect(init.redirect).toBe('error');
    }
    expect(init.body === undefined ? undefined : JSON.parse(init.body)).toEqual(
      body === undefined ? undefined : JSON.parse(JSON.stringify(body)),
    );
  });

  it('returns the form info of the TaxResidence step', async () => {
    const info: KycTaxResidenceInfo = { accountType: AccountType.ORGANIZATION, birthdayRequired: false };
    const { client } = createClient(info);

    await expect(client.kyc.getTaxResidenceData(CODE, TAX_URL)).resolves.toEqual(info);
  });

  it('returns the step after a TaxResidence update', async () => {
    const step: KycStepBase = { name: KycStepName.TAX_RESIDENCE, status: KycStepStatus.IN_REVIEW, sequenceNumber: 0 };
    const { client } = createClient(step);

    await expect(client.kyc.setTaxResidenceData(CODE, TAX_URL, individual)).resolves.toEqual(step);
  });

  it('passes the findings of a refused TaxResidence update through', async () => {
    const { client } = createClient(
      { statusCode: 400, message: ['taxResidences.1.tin is required for DE'] },
      false,
      400,
    );

    // the API answers the findings as a list; the exception carries them as its message
    await expect(client.kyc.setTaxResidenceData(CODE, TAX_URL, individual)).rejects.toMatchObject({
      statusCode: 400,
      message: 'taxResidences.1.tin is required for DE',
    });
  });

  it('returns the TIN rule of each country for the tax residences', async () => {
    const country = (id: number, symbol: string, tin: Partial<Country>): Country => ({
      id,
      symbol,
      name: symbol,
      locationAllowed: true,
      kycAllowed: true,
      nationalityAllowed: true,
      bankAllowed: true,
      cardAllowed: true,
      cryptoAllowed: true,
      kycOrganizationAllowed: true,
      tinIndividual: TaxTinRequirement.NOT_ISSUED,
      tinEntity: TaxTinRequirement.NOT_ISSUED,
      tinFormat: null,
      tinFormatDescription: null,
      ...tin,
    });
    const countries: Country[] = [
      country(276, 'DE', {
        tinIndividual: TaxTinRequirement.REQUIRED,
        tinEntity: TaxTinRequirement.OPTIONAL,
        tinFormat: '^\\d{11}$',
        tinFormatDescription: '11 digits',
      }),
      country(40, 'AT', { tinIndividual: TaxTinRequirement.OPTIONAL, tinEntity: TaxTinRequirement.REQUIRED }),
      country(41, 'CH', {}),
    ];
    const { client, fetchFn } = createClient(countries);

    const result = await client.country.list();

    expect(fetchFn.mock.calls[0][0]).toBe(`${API}/country`);
    expect(result.map(({ symbol, tinIndividual, tinEntity }) => [symbol, tinIndividual, tinEntity])).toEqual([
      ['DE', 'Required', 'Optional'],
      ['AT', 'Optional', 'Required'],
      ['CH', 'NotIssued', 'NotIssued'],
    ]);
  });

  it('sends a TIN, "no TIN received" or neither per tax residence', async () => {
    const data: KycTaxResidenceData = {
      taxResidences: [
        { country: { id: 276 }, tin: '12345678901' },
        { country: { id: 40 }, noTin: true },
        { country: { id: 41 } },
      ],
      birthday: '1990-04-01',
      confirmed: true,
    };
    const { client, fetchFn } = createClient({});

    await client.kyc.setTaxResidenceData(CODE, TAX_URL, data);

    expect(JSON.parse(fetchFn.mock.calls[0][1].body).taxResidences).toEqual([
      { country: { id: 276 }, tin: '12345678901' },
      { country: { id: 40 }, noTin: true },
      { country: { id: 41 } },
    ]);
  });

  it.each([
    ['a foreign host', 'https://evil.example/v2/kyc/data/contact/1'],
    ['a look-alike host', 'https://api.dfx.swiss.evil.example/v2/kyc/data/contact/1'],
    ['another scheme', 'http://api.dfx.swiss/v2/kyc/data/contact/1'],
    ['an unparsable URL', 'not a url'],
  ])('never sends the KYC code to %s', async (_name, stepUrl) => {
    const { client, fetchFn } = createClient();

    await expect(client.kyc.setContactData(CODE, stepUrl, { mail: 'a@b.c' })).rejects.toThrow(
      'Refusing to send KYC credentials to a non-API origin',
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('builds the KYC URLs from the API URL of the client', () => {
    const { client } = createClient();

    expect(client.kyc.buildKycUrl()).toEqual(expect.objectContaining({ base: `${V2}/kyc`, tfa: `${V2}/kyc/2fa` }));
  });
});

describe('KYC definitions', () => {
  it('builds the KYC URLs', () => {
    const urls = buildKycUrl(`${API}/`);

    expect(urls).toEqual(
      expect.objectContaining({
        setName: 'user/name',
        setData: 'user/data',
        file: 'kyc/file',
        base: `${V2}/kyc`,
        tfa: `${V2}/kyc/2fa`,
        checkTfa: 'kyc/2fa',
        limit: `${V2}/kyc/limit`,
      }),
    );
    expect(urls.transfer('a&b')).toBe(`${V2}/kyc/transfer?client=a%26b`);
  });

  it('tells which step results are done', () => {
    const step = (status: KycStepStatus): KycStepBase => ({
      name: KycStepName.TAX_RESIDENCE,
      status,
      sequenceNumber: 0,
    });

    expect(isStepDone(step(KycStepStatus.IN_REVIEW))).toBe(true);
    expect(isStepDone(step(KycStepStatus.ON_HOLD))).toBe(true);
    expect(isStepDone(step(KycStepStatus.COMPLETED))).toBe(true);
    expect(isStepDone(step(KycStepStatus.IN_PROGRESS))).toBe(false);
    expect(isStepDone(step(KycStepStatus.DATA_REQUESTED))).toBe(false);
  });

  it('names the TaxResidence step as the API does and lets it be canceled', () => {
    expect(KycStepName.TAX_RESIDENCE).toBe('TaxResidence');
    expect(KycStepCancelable).toContain(KycStepName.TAX_RESIDENCE);
  });

  it('mirrors the entity types, criteria and roles of the API', () => {
    expect(Object.values(TaxEntityType)).toEqual(['ActiveEntity', 'ExcludedPerson', 'PassiveEntity']);
    expect(TaxEntityCriteria[TaxEntityType.ACTIVE_ENTITY]).toEqual([
      'PassiveIncomeBelowHalf',
      'NonFinancialGroupHolding',
      'StartUp',
      'LiquidationOrReorganization',
      'GroupFinancing',
      'NonProfit',
    ]);
    expect(TaxEntityCriteria[TaxEntityType.EXCLUDED_PERSON]).toEqual([
      'ListedEntity',
      'ListedEntityRelated',
      'GovernmentalEntity',
      'InternationalOrganization',
      'CentralBank',
      'FinancialInstitution',
    ]);
    expect(TaxEntityCriteria[TaxEntityType.PASSIVE_ENTITY]).toEqual([]);
    expect(Object.values(TaxEntityCriterion).sort()).toEqual(
      [...TaxEntityCriteria.ActiveEntity, ...TaxEntityCriteria.ExcludedPerson].sort(),
    );
    expect(Object.values(ControllingPersonRole)).toEqual([
      'Ownership',
      'OtherMeans',
      'SeniorManagingOfficial',
      'TrustSettlor',
      'TrustTrustee',
      'TrustProtector',
      'TrustBeneficiary',
      'TrustOther',
      'ArrangementSettlor',
      'ArrangementTrustee',
      'ArrangementProtector',
      'ArrangementBeneficiary',
      'ArrangementOther',
    ]);
    expect([MaxTaxResidences, MaxControllingPersons, MaxTinLength]).toEqual([10, 20, 64]);
    expect(Object.values(TaxTinRequirement)).toEqual(['Required', 'Optional', 'NotIssued']);
  });

  it('mirrors the quote error of a missing tax self-certification', () => {
    expect(TransactionError.TAX_RESIDENCE_REQUIRED).toBe('TaxResidenceRequired');
  });

  it('mirrors the reason of a transaction held for a missing tax self-certification', () => {
    expect(TransactionFailureReason.TAX_RESIDENCE_NEEDED).toBe('TaxResidenceNeeded');
    expect(AmlReason.TAX_RESIDENCE_NEEDED).toBe('TaxResidenceNeeded');
  });
});
