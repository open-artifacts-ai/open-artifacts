import { BUSINESS_CONTACT_URL, type Me } from "@oa/shared";

export function businessContactHref(me?: Me | null): string {
  const url = new URL(BUSINESS_CONTACT_URL);
  url.searchParams.set("source", "dashboard");
  if (me) {
    const host = new URL(me.instance.appUrl).hostname;
    if (host.endsWith(".open-artifacts-staging.app")) {
      url.hostname = "signup.open-artifacts-staging.app";
    }
    url.searchParams.set("instance", host);
    url.searchParams.set("email", me.user.email);
    if (me.user.name) url.searchParams.set("name", me.user.name);
  }
  return url.href;
}
