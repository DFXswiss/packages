import { createContext, PropsWithChildren, useContext, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  AssignPaymentLink,
  CreatePaymentLink,
  CreatePaymentLinkPayment,
  PaymentLink,
  PaymentLinkConfig,
  PaymentRoute,
  PaymentRoutes,
  PaymentRouteType,
  UpdatePaymentLink,
  UpdatePaymentLinkConfig,
} from '../definitions/route';
import { usePaymentRoutes } from '../hooks/payment-routes.hook';
import { ApiError } from '../definitions/error';
import { useUserContext } from './user.context';

interface PaymentRoutesInterface {
  paymentRoutes?: PaymentRoutes;
  paymentRoutesLoading: boolean;
  paymentLinks?: PaymentLink[];
  paymentLinksLoading: boolean;
  userPaymentLinksConfig?: PaymentLinkConfig;
  userPaymentLinksConfigLoading: boolean;
  createPaymentLink: (request: CreatePaymentLink) => Promise<PaymentLink | undefined>;
  updatePaymentLink: (
    request: UpdatePaymentLink,
    linkId?: string,
    externalLinkId?: string,
    externalPaymentId?: string,
  ) => Promise<void>;
  assignPaymentLink: (request: AssignPaymentLink, linkId?: string, externalLinkId?: string) => Promise<void>;
  updateUserPaymentLinksConfig: (config: UpdatePaymentLinkConfig) => Promise<void>;
  createPaymentLinkPayment: (
    request: CreatePaymentLinkPayment,
    linkId?: string,
    externalLinkId?: string,
  ) => Promise<void>;
  cancelPaymentLinkPayment: (linkId?: string, externalLinkId?: string, externalPaymentId?: string) => Promise<void>;
  deletePaymentRoute: (id: number, type: PaymentRouteType) => Promise<void>;
  error?: string;
}

const PaymentRoutesContext = createContext<PaymentRoutesInterface>(undefined as any);

export function usePaymentRoutesContext(): PaymentRoutesInterface {
  return useContext(PaymentRoutesContext);
}

export function PaymentRoutesContextProvider(props: PropsWithChildren): JSX.Element {
  const { user } = useUserContext();
  const {
    getPaymentRoutes,
    getPaymentLinks,
    createPaymentLink: createPaymentLinkApi,
    updatePaymentLink: updatePaymentLinkApi,
    assignPaymentLink: assignPaymentLinkApi,
    createPaymentLinkPayment: createPaymentLinkPaymentApi,
    cancelPaymentLinkPayment: cancelPaymentLinkPaymentApi,
    deletePaymentRoute: deletePaymentRouteApi,
    getUserPaymentLinksConfig: getUserPaymentLinksConfigApi,
    updateUserPaymentLinksConfig: updateUserPaymentLinksConfigApi,
  } = usePaymentRoutes();
  const [error, setError] = useState<string | undefined>();
  const [paymentRoutes, setPaymentRoutes] = useState<PaymentRoutes>();
  const [paymentLinks, setPaymentLinks] = useState<PaymentLink[]>();
  const [paymentRoutesLoading, setPaymentRoutesLoading] = useState<boolean>(true);
  const [paymentLinksLoading, setPaymentLinksLoading] = useState<boolean>(true);
  const [userPaymentLinksConfig, setUserPaymentLinksConfig] = useState<PaymentLinkConfig>();
  const [userPaymentLinksConfigLoading, setUserPaymentLinksConfigLoading] = useState<boolean>(false);

  // Every load belongs to one generation; an answer of an older generation (another account, or payment links
  // switched on or off meanwhile) changes nothing.
  const generation = useRef(0);
  const scope = useRef<string | undefined>(undefined);
  const linksActive = user?.paymentLink.active === true;

  useEffect(() => {
    const current = ++generation.current;
    const nextScope = user ? `${user.accountId}:${linksActive}` : undefined;
    if (nextScope !== scope.current) {
      scope.current = nextScope;
      setError(undefined);
      setPaymentRoutes(undefined);
      setPaymentLinks(undefined);
      setUserPaymentLinksConfig(undefined);
      setPaymentRoutesLoading(true);
      setPaymentLinksLoading(true);
      setUserPaymentLinksConfigLoading(false);
    }
    if (!user) return;

    loadPaymentRoutes(current);
    loadPaymentLinks(current);
    loadUserPaymentLinksConfig(current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  function isCurrent(load: number): boolean {
    return load === generation.current;
  }

  // An action (create, update, delete) belongs to the account and active state it started in: its answer and its
  // end change the state only while they are unchanged; a reload of the same account keeps them. Its errors go
  // back to the caller.
  function isSameScope(actionScope: string | undefined): boolean {
    return actionScope === scope.current;
  }

  async function withPaymentLinks(action: () => Promise<PaymentLink>): Promise<PaymentLink> {
    const actionScope = scope.current;
    setPaymentLinksLoading(true);
    try {
      const paymentLink = await action();
      if (isSameScope(actionScope)) updatePaymentLinks(paymentLink);
      return paymentLink;
    } finally {
      if (isSameScope(actionScope)) setPaymentLinksLoading(false);
    }
  }

  async function createPaymentLink(request: CreatePaymentLink): Promise<PaymentLink | undefined> {
    if (!user) return;

    return withPaymentLinks(() => createPaymentLinkApi(request));
  }

  async function updatePaymentLink(
    request: UpdatePaymentLink,
    linkId?: string,
    externalLinkId?: string,
    externalPaymentId?: string,
  ): Promise<void> {
    if (!user) return;

    await withPaymentLinks(() => updatePaymentLinkApi(request, linkId, externalLinkId, externalPaymentId));
  }

  async function assignPaymentLink(
    request: AssignPaymentLink,
    linkId?: string,
    externalLinkId?: string,
  ): Promise<void> {
    await withPaymentLinks(() => assignPaymentLinkApi(request, linkId, externalLinkId));
  }

  async function createPaymentLinkPayment(
    request: CreatePaymentLinkPayment,
    linkId?: string,
    externalLinkId?: string,
  ): Promise<void> {
    if (!user) return;

    await withPaymentLinks(() => createPaymentLinkPaymentApi(request, linkId, externalLinkId));
  }

  async function cancelPaymentLinkPayment(
    linkId?: string,
    externalLinkId?: string,
    externalPaymentId?: string,
  ): Promise<void> {
    if (!user) return;

    await withPaymentLinks(() => cancelPaymentLinkPaymentApi(linkId, externalLinkId, externalPaymentId));
  }

  async function deletePaymentRoute(id: number, type: PaymentRouteType): Promise<void> {
    if (!user) return;

    const actionScope = scope.current;
    setPaymentRoutesLoading(true);
    return deletePaymentRouteApi(id, type)
      .then(() => {
        if (!isSameScope(actionScope)) return;
        setPaymentRoutes((routes) => {
          if (!routes) return;
          if (type === 'buy') return { ...routes, buy: routes.buy.filter((route) => route.id !== id) };
          if (type === 'sell') return { ...routes, sell: routes.sell.filter((route) => route.id !== id) };
          if (type === 'swap') return { ...routes, swap: routes.swap.filter((route) => route.id !== id) };
          return routes;
        });
      })
      .then(() => (isSameScope(actionScope) ? loadPaymentLinks() : undefined))
      .finally(() => {
        if (isSameScope(actionScope)) setPaymentRoutesLoading(false);
      });
  }

  async function loadPaymentRoutes(load: number): Promise<void> {
    setPaymentRoutesLoading(true);
    return getPaymentRoutes()
      .then((routes: PaymentRoutes) => {
        if (!isCurrent(load)) return;
        // the API leaves out the list of a switched-off product (e.g. swap); the context shows it as no routes
        routes.buy = activeRoutes(routes.buy);
        routes.sell = activeRoutes(routes.sell);
        routes.swap = activeRoutes(routes.swap);
        setPaymentRoutes(routes);
      })
      .catch((error: ApiError) => {
        if (isCurrent(load)) setError(error.message ?? 'Unknown error');
      })
      .finally(() => {
        if (isCurrent(load)) setPaymentRoutesLoading(false);
      });
  }

  async function loadPaymentLinks(load = generation.current): Promise<void> {
    if (!linksActive) {
      setPaymentLinksLoading(false);
      return;
    }

    setPaymentLinksLoading(true);
    return getPaymentLinks()
      .then((links) => {
        if (isCurrent(load)) setPaymentLinks(links as PaymentLink[]);
      })
      .catch((error: ApiError) => {
        if (!isCurrent(load)) return;
        if (error.message === 'permission denied') {
          setPaymentLinks([]);
        } else {
          setError(error.message ?? 'Unknown error');
        }
      })
      .finally(() => {
        if (isCurrent(load)) setPaymentLinksLoading(false);
      });
  }

  // The payment link config is asked only for an account whose payment links are active, as the payment links
  // above. For any other account the call is not needed: where the backend has payment links switched off the
  // route does not exist (404), and where they are on an inactive account gets Forbidden (403). Errors of a call
  // that is made still reach the context.
  async function loadUserPaymentLinksConfig(load: number): Promise<void> {
    if (!linksActive) {
      setUserPaymentLinksConfigLoading(false);
      return;
    }

    setUserPaymentLinksConfigLoading(true);
    return getUserPaymentLinksConfigApi()
      .then((config) => {
        if (isCurrent(load)) setUserPaymentLinksConfig(config);
      })
      .catch((error: ApiError) => {
        if (isCurrent(load)) setError(error.message ?? 'Unknown error');
      })
      .finally(() => {
        if (isCurrent(load)) setUserPaymentLinksConfigLoading(false);
      });
  }

  // A new list, so that React sees the change.
  function updatePaymentLinks(paymentLink: PaymentLink): void {
    setPaymentLinks((links) => {
      if (!links) return [paymentLink];
      const index = links.findIndex((l) => l.id === paymentLink.id);
      if (index === -1) return [...links, paymentLink];
      return links.map((link, i) => (i === index ? paymentLink : link));
    });
  }

  async function updateUserPaymentLinksConfig(config: UpdatePaymentLinkConfig): Promise<void> {
    if (!user) return;

    const actionScope = scope.current;
    setUserPaymentLinksConfigLoading(true);
    return updateUserPaymentLinksConfigApi(config)
      .then(() => {
        if (isSameScope(actionScope)) setUserPaymentLinksConfig((prevConfig) => ({ ...prevConfig, ...config }));
      })
      .then(() => (isSameScope(actionScope) ? loadPaymentLinks() : undefined))
      .finally(() => {
        if (isSameScope(actionScope)) setUserPaymentLinksConfigLoading(false);
      });
  }

  function activeRoutes<T extends PaymentRoute>(routes: T[] | undefined): T[] {
    return (routes ?? []).filter((route) => route.active).sort(sortRoutes);
  }

  function sortRoutes(a: PaymentRoute, b: PaymentRoute): number {
    if ('asset' in a && 'asset' in b) {
      return a.asset.blockchain.localeCompare(b.asset.blockchain);
    } else if ('currency' in a && 'currency' in b) {
      return a.currency.name.localeCompare(b.currency.name);
    } else {
      return 0;
    }
  }

  const context: PaymentRoutesInterface = useMemo(
    () => ({
      paymentRoutes,
      paymentRoutesLoading,
      paymentLinksLoading,
      paymentLinks,
      userPaymentLinksConfig,
      userPaymentLinksConfigLoading,
      createPaymentLink,
      updatePaymentLink,
      assignPaymentLink,
      updateUserPaymentLinksConfig,
      createPaymentLinkPayment,
      cancelPaymentLinkPayment,
      deletePaymentRoute,
      error,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      paymentRoutes,
      paymentRoutesLoading,
      paymentLinks,
      paymentLinksLoading,
      userPaymentLinksConfig,
      userPaymentLinksConfigLoading,
      error,
    ],
  );

  return <PaymentRoutesContext.Provider value={context}>{props.children}</PaymentRoutesContext.Provider>;
}
