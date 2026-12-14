import type { Me } from "@oa/shared";

export const isHostedSolo = (me: Me | null | undefined): boolean => {
  const tier = me?.instance?.billing?.tier;
  return !!me?.instance?.hosted && (tier === "solo" || tier === "free");
};
