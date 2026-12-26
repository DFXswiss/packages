import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

// Nothing here mocks React: the provider renders through react-dom, and the consumer reads the context with
// usePaymentRoutesContext. renderToString runs no effects, so no API is called.
jest.mock('../contexts/user.context', () => ({
  useUserContext: () => ({ user: undefined }),
}));

jest.mock('../hooks/payment-routes.hook', () => ({
  usePaymentRoutes: () => ({}),
}));

import { PaymentRoutesContextProvider, usePaymentRoutesContext } from '../contexts/payment-routes.context';

describe('PaymentRoutesContextProvider with real React', () => {
  it('hands its value to a consumer of usePaymentRoutesContext', () => {
    function Consumer() {
      const { paymentRoutes, paymentRoutesLoading, paymentLinksLoading, userPaymentLinksConfigLoading, error } =
        usePaymentRoutesContext();
      return createElement(
        'span',
        null,
        `${paymentRoutes === undefined}|${paymentRoutesLoading}|${paymentLinksLoading}|${userPaymentLinksConfigLoading}|${error === undefined}`,
      );
    }

    expect(renderToString(createElement(PaymentRoutesContextProvider, null, createElement(Consumer)))).toBe(
      '<span>true|true|true|false|true</span>',
    );
  });
});
