import { SupportIssueType } from '../index';

describe('SupportIssueType through @dfx.swiss/react', () => {
  it('is exported from the package root with the security type', () => {
    expect(SupportIssueType.SECURITY_ISSUE).toBe('SecurityIssue');
  });
});
