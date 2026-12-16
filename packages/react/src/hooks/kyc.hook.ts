import { useCallback, useMemo } from 'react';
import {
  buildKycUrl,
  KycFileData,
  KycContactData,
  KycFinancialQuestions,
  KycFinancialResponses,
  KycInfo,
  KycLegalEntityData,
  KycNationalityData,
  KycPersonalData,
  KycSession,
  KycStepName,
  KycStepType,
  LimitRequest,
  TfaSetup,
  UserData,
  UserName,
  KycSignatoryPowerData,
  KycManualIdentData,
  TfaLevel,
  KycFile,
  KycStepBase,
  KycBeneficialData,
  KycOperationalData,
  PaymentData,
  RecallData,
  KycRecommendationData,
  KycChangeAddressData,
  KycChangeNameData,
  KycChangePhoneData,
  KycTaxResidenceData,
  KycTaxResidenceInfo,
} from '../definitions/kyc';
import { Utils } from '../utils';
import { useApi } from './api.hook';

export interface CallConfig {
  url: string;
  code: string;
  method: 'GET' | 'PUT' | 'POST' | 'DELETE';
  data?: any;
}

export interface KycInterface {
  // KYC data
  setName: (name: UserName) => Promise<void>;
  setData: (data: UserData) => Promise<void>;

  // process
  getKycInfo: (code: string) => Promise<KycInfo>;
  continueKyc: (code: string, autoStep?: boolean) => Promise<KycSession>;
  startStep: (code: string, name: KycStepName, type?: KycStepType, sequence?: number) => Promise<KycSession>;

  // updates
  setContactData: (code: string, url: string, data: KycContactData) => Promise<KycStepBase>;
  setPersonalData: (code: string, url: string, data: KycPersonalData) => Promise<KycStepBase>;
  setManualIdentData: (code: string, url: string, data: KycManualIdentData) => Promise<KycStepBase>;
  setLegalEntityData: (code: string, url: string, data: KycLegalEntityData) => Promise<KycStepBase>;
  setSoleProprietorshipData: (code: string, url: string, data: KycFileData) => Promise<KycStepBase>;
  setNationalityData: (code: string, url: string, data: KycNationalityData) => Promise<KycStepBase>;
  setRecommendationData: (code: string, url: string, data: KycRecommendationData) => Promise<KycStepBase>;
  setFileData: (code: string, url: string, data: KycFileData) => Promise<KycStepBase>;
  setSignatoryPowerData: (code: string, url: string, data: KycSignatoryPowerData) => Promise<KycStepBase>;
  setBeneficialData: (code: string, url: string, data: KycBeneficialData) => Promise<KycStepBase>;
  setOperationalData: (code: string, url: string, data: KycOperationalData) => Promise<KycStepBase>;
  getTaxResidenceData: (code: string, url: string) => Promise<KycTaxResidenceInfo>;
  setTaxResidenceData: (code: string, url: string, data: KycTaxResidenceData) => Promise<KycStepBase>;
  getFinancialData: (code: string, url: string, lang?: string) => Promise<KycFinancialQuestions>;
  setFinancialData: (code: string, url: string, data: KycFinancialResponses) => Promise<KycStepBase>;
  setPaymentData: (code: string, url: string, data: PaymentData) => Promise<KycStepBase>;
  setRecallData: (code: string, url: string, data: RecallData) => Promise<KycStepBase>;
  setAddressChangeData: (code: string, url: string, data: KycChangeAddressData) => Promise<KycStepBase>;
  setNameChangeData: (code: string, url: string, data: KycChangeNameData) => Promise<KycStepBase>;
  setPhoneChangeData: (code: string, url: string, data: KycChangePhoneData) => Promise<KycStepBase>;
  getFile: (kycFileId: string) => Promise<KycFile>;

  // 2fa
  check2fa: (level?: TfaLevel) => Promise<TfaSetup>;
  setup2fa: (code: string, level?: TfaLevel) => Promise<TfaSetup>;
  verify2fa: (code: string, token: string) => Promise<void>;

  // limit
  increaseLimit: (code: string, request: LimitRequest) => Promise<void>;

  // transfer
  addTransferClient: (code: string, client: string) => Promise<void>;
  removeTransferClient: (code: string, client: string) => Promise<void>;

  // cancel step
  cancelStep: (code: string, url: string) => Promise<void>;
}

export function useKyc(): KycInterface {
  const { call: callApi, defaultUrl } = useApi();
  const kycUrl = useMemo(() => buildKycUrl(defaultUrl), [defaultUrl]);

  // --- HELPER METHODS --- //
  const buildInit = useCallback(({ code, method, data }: CallConfig): RequestInit => {
    return {
      method: method,
      headers: {
        'Content-Type': 'application/json',
        'x-kyc-code': code,
      },
      // fetch forwards custom headers on a cross-origin redirect: never follow one with the KYC code
      redirect: 'error',
      body: JSON.stringify(data),
    };
  }, []);

  const call = useCallback(
    async <T>(config: CallConfig): Promise<T> => {
      // Never send the x-kyc-code credential anywhere but the configured API origin: some setters
      // take their URL from a previous step response, so a tampered URL must not exfiltrate it.
      if (!Utils.isSameOrigin(config.url, defaultUrl)) {
        throw new Error('Refusing to send KYC credentials to a non-API origin');
      }

      return fetch(config.url, buildInit(config)).then((response) => {
        if (response.ok) {
          return response.json().catch(() => undefined);
        }
        return response.json().then((body) => {
          throw body;
        });
      });
    },
    [buildInit, defaultUrl],
  );

  const setName = useCallback(
    async (data: UserName): Promise<void> => {
      return callApi({
        url: kycUrl.setName,
        method: 'PUT',
        data,
      });
    },
    [callApi, kycUrl],
  );

  const setData = useCallback(
    async (data: UserData): Promise<void> => {
      return callApi({
        url: kycUrl.setData,
        method: 'POST',
        data,
      });
    },
    [callApi, kycUrl],
  );

  const getKycInfo = useCallback(
    async (code: string): Promise<KycInfo> => {
      return call({ url: kycUrl.base, code, method: 'GET' });
    },
    [call, kycUrl],
  );

  const continueKyc = useCallback(
    async (code: string, autoStep = true): Promise<KycSession> => {
      const url = `${kycUrl.base}?autoStep=${autoStep.toString()}`;
      return call({ url, code, method: 'PUT' });
    },
    [call, kycUrl],
  );

  const startStep = useCallback(
    async (code: string, name: KycStepName, type?: KycStepType, sequence?: number): Promise<KycSession> => {
      const params = new URLSearchParams();
      type && params.set('type', type);
      sequence != null && params.set('sequence', `${sequence}`);

      const url = `${kycUrl.base}/${name}?${params.toString()}`;

      return call({ url, code, method: 'GET' });
    },
    [call, kycUrl],
  );

  const setContactData = useCallback(
    async (code: string, url: string, data: KycContactData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setPersonalData = useCallback(
    async (code: string, url: string, data: KycPersonalData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setManualIdentData = useCallback(
    async (code: string, url: string, data: KycManualIdentData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setLegalEntityData = useCallback(
    (code: string, url: string, data: KycLegalEntityData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setSoleProprietorshipData = useCallback(
    (code: string, url: string, data: KycFileData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setNationalityData = useCallback(
    async (code: string, url: string, data: KycNationalityData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setRecommendationData = useCallback(
    async (code: string, url: string, data: KycRecommendationData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setFileData = useCallback(
    async (code: string, url: string, data: KycFileData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setSignatoryPowerData = useCallback(
    (code: string, url: string, data: KycSignatoryPowerData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setBeneficialData = useCallback(
    (code: string, url: string, data: KycBeneficialData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setOperationalData = useCallback(
    (code: string, url: string, data: KycOperationalData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const getTaxResidenceData = useCallback(
    async (code: string, url: string): Promise<KycTaxResidenceInfo> => {
      return call({ url, code, method: 'GET' });
    },
    [call],
  );

  const setTaxResidenceData = useCallback(
    async (code: string, url: string, data: KycTaxResidenceData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const getFinancialData = useCallback(
    async (code: string, url: string, lang?: string): Promise<KycFinancialQuestions> => {
      lang && (url += `?lang=${lang}`);
      return call({ url, code, method: 'GET' });
    },
    [call],
  );

  const setPaymentData = useCallback(
    async (code: string, url: string, data: PaymentData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setRecallData = useCallback(
    async (code: string, url: string, data: RecallData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setAddressChangeData = useCallback(
    async (code: string, url: string, data: KycChangeAddressData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setNameChangeData = useCallback(
    async (code: string, url: string, data: KycChangeNameData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const setPhoneChangeData = useCallback(
    async (code: string, url: string, data: KycChangePhoneData): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const getFile = useCallback(
    async (kycFileId: string): Promise<KycFile> => {
      return callApi({
        url: `${kycUrl.file}/${kycFileId}`,
        method: 'GET',
        version: 'v2',
      });
    },
    [callApi, kycUrl],
  );

  const setFinancialData = useCallback(
    async (code: string, url: string, data: KycFinancialResponses): Promise<KycStepBase> => {
      return call({ url, code, method: 'PUT', data });
    },
    [call],
  );

  const check2fa = useCallback(
    async (level?: TfaLevel): Promise<TfaSetup> => {
      const url = level ? `${kycUrl.checkTfa}?level=${level}` : kycUrl.checkTfa;
      return callApi({ url, version: 'v2', method: 'GET' });
    },
    [callApi, kycUrl],
  );

  const setup2fa = useCallback(
    async (code: string, level?: TfaLevel): Promise<TfaSetup> => {
      const url = level ? `${kycUrl.tfa}?level=${level}` : kycUrl.tfa;
      return call({ url, code, method: 'POST' });
    },
    [call, kycUrl],
  );

  const verify2fa = useCallback(
    async (code: string, token: string): Promise<void> => {
      return call({ url: `${kycUrl.tfa}/verify`, code, method: 'POST', data: { token } });
    },
    [call, kycUrl],
  );

  const increaseLimit = useCallback(
    async (code: string, request: LimitRequest): Promise<void> => {
      return call({ url: kycUrl.limit, code, method: 'POST', data: request });
    },
    [call, kycUrl],
  );

  const addTransferClient = useCallback(
    async (code: string, client: string): Promise<void> => {
      return call({ url: kycUrl.transfer(client), code, method: 'POST' });
    },
    [call, kycUrl],
  );

  const removeTransferClient = useCallback(
    async (code: string, client: string): Promise<void> => {
      return call({ url: kycUrl.transfer(client), code, method: 'DELETE' });
    },
    [call, kycUrl],
  );

  const cancelStep = useCallback(
    async (code: string, url: string): Promise<void> => {
      return call({ url, code, method: 'DELETE' });
    },
    [call],
  );

  return useMemo(
    () => ({
      setName,
      setData,
      getKycInfo,
      continueKyc,
      startStep,
      setContactData,
      setPersonalData,
      setManualIdentData,
      setLegalEntityData,
      setSoleProprietorshipData,
      setNationalityData,
      setRecommendationData,
      setFileData,
      setSignatoryPowerData,
      setBeneficialData,
      setOperationalData,
      getTaxResidenceData,
      setTaxResidenceData,
      getFinancialData,
      getFile,
      setFinancialData,
      setPaymentData,
      setRecallData,
      setAddressChangeData,
      setNameChangeData,
      setPhoneChangeData,
      check2fa,
      setup2fa,
      verify2fa,
      increaseLimit,
      addTransferClient,
      removeTransferClient,
      cancelStep,
    }),
    [
      setName,
      setData,
      getKycInfo,
      continueKyc,
      startStep,
      setContactData,
      setPersonalData,
      setManualIdentData,
      setLegalEntityData,
      setSoleProprietorshipData,
      setNationalityData,
      setRecommendationData,
      setFileData,
      setSignatoryPowerData,
      setBeneficialData,
      setOperationalData,
      getTaxResidenceData,
      setTaxResidenceData,
      getFinancialData,
      getFile,
      setFinancialData,
      setPaymentData,
      setRecallData,
      setAddressChangeData,
      setNameChangeData,
      setPhoneChangeData,
      check2fa,
      setup2fa,
      verify2fa,
      increaseLimit,
      addTransferClient,
      removeTransferClient,
      cancelStep,
    ],
  );
}
