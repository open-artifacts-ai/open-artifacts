// Keep this guard independent of the client so an opt-out prevents even
// downloading the capture bundle or the project configuration.
export function allowsTracking(browser: {
  doNotTrack: string | null;
  globalPrivacyControl?: boolean;
}) {
  return browser.doNotTrack !== "1" && browser.globalPrivacyControl !== true;
}
