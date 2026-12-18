import { createContext, useContext, useSyncExternalStore } from "react";
import type { Controller, AppState, MarketState } from "../data/controller.ts";
import type { Deployment } from "../config/deployments.ts";

export const Ctx = createContext<Controller | null>(null);

export function useController(): Controller {
  const c = useContext(Ctx);
  if (!c) throw new Error("no controller");
  return c;
}
export function useApp(): AppState {
  const c = useController();
  return useSyncExternalStore(c.state.sub, c.state.get);
}
export function useMarket(): MarketState {
  const c = useController();
  return useSyncExternalStore(c.market.sub, c.market.get);
}
export function useDeployment(): Deployment {
  return useController().dep;
}
