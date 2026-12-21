import { createContext, useContext } from 'react';
import { useStore, type StoreApi } from 'zustand';
import { defaultAppStore, type AppStoreFull } from './app-store.js';

export const AppStoreContext = createContext<StoreApi<AppStoreFull>>(defaultAppStore);

export function useAppStore<T>(selector: (state: AppStoreFull) => T): T {
  const store = useContext(AppStoreContext);
  return useStore(store, selector);
}
