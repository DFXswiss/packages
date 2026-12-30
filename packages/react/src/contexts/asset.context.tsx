import { createContext, PropsWithChildren, useContext, useEffect, useMemo, useState, type JSX } from 'react';
import { Asset } from '../definitions/asset';
import { Blockchain } from '../definitions/blockchain';
import { useAsset } from '../hooks/asset.hook';
import { Utils } from '../utils';
import { useApiSession } from '../hooks/api-session.hook';

interface AssetInterface {
  assets: Map<Blockchain, Asset[]>;
  assetsLoading: boolean;
  getAssets: (
    blockchains: Blockchain[],
    filter?: { buyable?: boolean; sellable?: boolean; comingSoon?: boolean },
  ) => Asset[];
}

const AssetContext = createContext<AssetInterface>(undefined as any);

export function useAssetContext(): AssetInterface {
  return useContext(AssetContext);
}

export interface AssetContextProviderProps extends PropsWithChildren {
  includePrivateAssets?: boolean;
}

export function AssetContextProvider(props: AssetContextProviderProps): JSX.Element {
  const { isLoggedIn } = useApiSession();
  const { getAssets: getApiAssets } = useAsset();
  const [assets, setAssets] = useState<Asset[]>([]);
  const [assetsLoading, setAssetsLoading] = useState<boolean>(false);

  useEffect(() => {
    setAssetsLoading(true);
    // A failed list (for example a 503 of the API) keeps the list loaded before and is logged, as the fiat and language
    // contexts do, instead of an unhandled rejection that every page of an app would report as an uncaught error.
    getApiAssets(undefined, props.includePrivateAssets ?? false)
      .then(updateAssets)
      // eslint-disable-next-line no-console
      .catch(console.error)
      .finally(() => setAssetsLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn]);

  function updateAssets(assets: Asset[]) {
    setAssets(
      assets
        .filter((a) => a.buyable || a.sellable || a.comingSoon)
        .sort((a, b) => (a.sortOrder ?? 1) - (b.sortOrder ?? 1)),
    );
  }

  function getAssets(
    blockchains: Blockchain[],
    filter?: { buyable?: boolean; sellable?: boolean; comingSoon?: boolean },
  ) {
    return assets
      .filter((a) => blockchains.includes(a.blockchain))
      .filter(
        (a) =>
          filter == null ||
          ((filter.buyable == null || filter.buyable === a.buyable) &&
            (filter.sellable == null || filter.sellable === a.sellable) &&
            (filter.comingSoon == null || filter.comingSoon === a.comingSoon)),
      );
  }

  const context: AssetInterface = useMemo(
    () => ({
      assets: Utils.groupBy(assets, 'blockchain'),
      assetsLoading,
      getAssets,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [assets, assetsLoading],
  );

  return <AssetContext.Provider value={context}>{props.children}</AssetContext.Provider>;
}
