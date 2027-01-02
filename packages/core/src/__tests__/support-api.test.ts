import { SupportApi } from '../client/SupportApi';
import { DfxHttpClient, ResponseType } from '../client/DfxHttpClient';
import { ApiException } from '../definitions/error';
import { SupportIssueType } from '../index';

function createMockHttpClient(response: { resolve?: any; reject?: any }) {
  const requestMock = jest
    .fn()
    .mockImplementation(() => (response.reject ? Promise.reject(response.reject) : Promise.resolve(response.resolve)));

  return {
    request: requestMock,
    requestAbsolute: jest.fn(),
    getBaseUrl: jest.fn().mockReturnValue('https://api.dfx.swiss'),
    getApiUrl: jest.fn().mockReturnValue('https://api.dfx.swiss/v1'),
    setToken: jest.fn(),
    getToken: jest.fn(),
  } as unknown as DfxHttpClient & { request: jest.Mock };
}

describe('SupportIssueType', () => {
  it('holds exactly the values the API takes', () => {
    expect(Object.values(SupportIssueType)).toEqual([
      'GenericIssue',
      'TransactionIssue',
      'VerificationCall',
      'KycIssue',
      'LimitRequest',
      'PartnershipRequest',
      'NotificationOfChanges',
      'BugReport',
      'SecurityIssue',
    ]);
  });
});

describe('SupportApi', () => {
  describe('tickets', () => {
    it.each([
      ['the whole ticket', undefined, 'support/issue/I1'],
      ['the messages from a given one on', 7, 'support/issue/I1?fromMessageId=7'],
    ])('loads %s', async (_, fromMessageId, url) => {
      const response = { uid: 'I1' };
      const mockHttp = createMockHttpClient({ resolve: response });

      await expect(new SupportApi(mockHttp).getIssue('I1', fromMessageId)).resolves.toBe(response);

      expect(mockHttp.request).toHaveBeenCalledWith({ url, method: 'GET' });
    });

    it('sends a message to its ticket', async () => {
      const response = { id: 3 };
      const data = { author: 'Customer', message: 'Hello' };
      const mockHttp = createMockHttpClient({ resolve: response });

      await expect(new SupportApi(mockHttp).createMessage('I1', data)).resolves.toBe(response);

      expect(mockHttp.request).toHaveBeenCalledWith({ url: 'support/issue/I1/message', method: 'POST', data });
    });

    it('loads the file of a message as a blob', async () => {
      const response = { contentType: 'image/png' };
      const mockHttp = createMockHttpClient({ resolve: response });

      await expect(new SupportApi(mockHttp).getFileData('I1', 7)).resolves.toBe(response);

      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'support/issue/I1/message/7/file',
        method: 'GET',
        responseType: ResponseType.BLOB,
      });
    });
  });

  describe('setProvisionalApproval', () => {
    it('sends the account-access update and returns its response', async () => {
      const response = {
        id: 42,
        provisionalApprovalDate: '2026-10-30T08:00:00.000Z',
        vipUserIds: [7],
      };
      const mockHttp = createMockHttpClient({ resolve: response });
      const api = new SupportApi(mockHttp);

      await expect(api.setProvisionalApproval(42, true)).resolves.toBe(response);

      expect(mockHttp.request).toHaveBeenCalledTimes(1);
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'support/42/provisionalApproval',
        method: 'PUT',
        data: { enabled: true },
      });
    });

    it('passes a rejection through', async () => {
      const error = new ApiException(403, 'Forbidden');
      const mockHttp = createMockHttpClient({ reject: error });
      const api = new SupportApi(mockHttp);

      await expect(api.setProvisionalApproval(42, false)).rejects.toBe(error);
    });
  });

  describe('setVip', () => {
    it('sends the account-access update and returns its response', async () => {
      const response = { id: 42, vipUserIds: [7, 8] };
      const mockHttp = createMockHttpClient({ resolve: response });
      const api = new SupportApi(mockHttp);

      await expect(api.setVip(42, false)).resolves.toBe(response);

      expect(mockHttp.request).toHaveBeenCalledTimes(1);
      expect(mockHttp.request).toHaveBeenCalledWith({
        url: 'support/42/vip',
        method: 'PUT',
        data: { enabled: false },
      });
    });

    it('passes a rejection through', async () => {
      const error = new ApiException(403, 'Forbidden');
      const mockHttp = createMockHttpClient({ reject: error });
      const api = new SupportApi(mockHttp);

      await expect(api.setVip(42, true)).rejects.toBe(error);
    });
  });
});
