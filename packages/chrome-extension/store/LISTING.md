# Open Artifacts Chrome Extension: Chrome Web Store Submission Kit

This document holds the store listing copy, permission justifications, privacy disclosures, and reviewer test walkthrough for the Chrome Web Store submission of `@oa/chrome-extension`.

## Store Listing Metadata

- **Extension Name:** `Open Artifacts` (14 / 75 chars)
- **Short Summary (104 / 132 chars):**
  `Capture web pages, selections, files, and local folders directly to Open Artifacts as private artifacts.`
- **Category:** Productivity (Workflow & Planning)
- **Primary Language:** English
- **Homepage URL:** `https://open-artifacts.com`
- **Privacy Policy URL:** `https://open-artifacts.com/privacy`
- **Support URL:** `https://github.com/open-artifacts-ai/open-artifacts/issues`

## Single-Purpose Description

Capture the active web page, selected text, visible screenshot, direct file tab, or a chosen local HTML folder and save it as a private artifact in the user's configured Open Artifacts workspace.

## Full Store Description

Save web pages, highlighted selections, visible screenshots, direct files (PDF, images, Markdown, CSV), and local HTML folders directly to your Open Artifacts workspace.

Every capture is saved privately (`Only me`) by default into your `Captures` folder (or any folder you choose), with clean Markdown clipping, sanitized HTML snapshots, and automatic version updates when you re-capture a page you saved earlier.

### Key Features

- **Clip Full Page, Selection, or Screenshot:** Open the popup from the toolbar or with `Alt+Shift+O` (`Option+Shift+O` on macOS) to preview and save cleanly formatted Markdown, highlighted quotes, or a PNG screenshot of the visible tab.
- **Private by Default:** New captures are always created with `Only me` visibility so drafts and research notes stay private until you choose to share them.
- **In-Place Versioning:** Re-capturing a URL you already saved updates it as the next version (`v2+`) by default, or check `Publish as new` to save a separate copy.
- **Right-Click Context Menu:** Save the current page, save highlighted text, or open the local folder publisher directly from the context menu.
- **Publish Local Folders:** Upload a local directory containing `index.html` and supporting assets as a multi-file private HTML artifact.
- **Works with Hosted or Self-Hosted Workspaces:** Connect one or more Open Artifacts workspaces using OAuth 2.1 with PKCE (`publish` scope) or a Personal Access Token.
- **Least-Privilege Design:** Zero background content scripts, zero broad host permissions, zero telemetry, and zero third-party tracking.

## Manifest Permission Justifications

### `activeTab`

Used only when the user explicitly clicks the toolbar icon, presses `Alt+Shift+O`, or triggers a context menu capture action. Grants temporary, single-tab access to read the active tab's URL, title, rendered content, or visible screenshot without requesting broad `tabs` or `<all_urls>` permissions.

### `contextMenus`

Registers three user-triggered right-click menu items: "Save selection to Open Artifacts", "Save page to Open Artifacts", and "Publish local folder...".

### `storage`

Uses `chrome.storage.local` strictly on the user's device to store configured Open Artifacts workspace URLs, scoped authentication credentials (OAuth 2.1 tokens or Personal Access Tokens), per-workspace default folder preferences, OAuth dynamic client registration IDs, and local URL-to-artifact version history (which users can clear at any time in Extension Options).

### `identity`

Uses `chrome.identity.getRedirectURL` and `chrome.identity.launchWebAuthFlow` to run an interactive OAuth 2.1 + PKCE sign-in flow against the user's chosen Open Artifacts workspace when the user clicks "Sign in with OAuth" in Extension Options.

### `scripting`

Used on demand via `chrome.scripting.executeScript` (scoped by `activeTab` when the user initiates a capture or previews a selection) to read the active tab's live DOM or text selection and sanitize it locally before upload. No persistent `content_scripts` are injected into pages.

### `optional_host_permissions` (`https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`)

Open Artifacts supports both hosted workspaces on custom domains and self-hosted or local development instances. Rather than requesting required `host_permissions` or `<all_urls>` at install time, the extension requests origin-scoped access (`https://<user-workspace>/*`) via `chrome.permissions.request` only for the specific workspace URL the user explicitly configures.

### Remote Code Declaration

**Are you using remote code?** No.

All extension JavaScript is compiled and bundled locally into the extension package at build time. The extension contains zero remote `<script>` tags, zero `eval()`, zero `new Function()`, and zero dynamically fetched executable code.

## Privacy Practices & Data Use Disclosures

- **Zero Telemetry & Zero Analytics:** The extension does not collect usage telemetry, analytics, crash reports, background browsing history, or advertising identifiers.
- **No Background Browsing Observation:** The extension never reads tabs in the background and has no always-on content scripts. It only accesses the active tab when the user clicks the extension icon, invokes the keyboard shortcut, or selects a context menu item.
- **User-Chosen Destination Only:** Captured content (active tab URL, page title, page text/HTML, selected text, visible screenshot PNG, direct file bytes, or chosen local folder files; URL is also recorded in the artifact source attribution and commit message) is transmitted solely to the Open Artifacts workspace URL explicitly configured and authorized by the user, with `credentials: "omit"` and `redirect: "manual"` so browser cookies are never sent and tokens are never leaked across redirects.
- **Authentication Data:** OAuth 2.1 tokens (`publish` scope) or optional Personal Access Tokens are stored locally in `chrome.storage.local` and sent only to the matching workspace origin. Users can sign out or remove a workspace at any time in Extension Options.
- **Chrome Web Store Data Usage Disclosures (Developer Dashboard Privacy Tab):**
  - **Website content:** Checked. User-initiated captures (page text/HTML, selections, visible tab screenshots, and direct files) are sent exclusively to the user's configured Open Artifacts workspace.
  - **Web history:** Checked. The active tab's URL and page title are sent to the user's configured workspace only when the user explicitly initiates a capture, and a local-only URL-to-artifact mapping is stored in `chrome.storage.local` to support v2+ updates (clearable anytime in Extension Options).
  - **Authentication information:** Checked. OAuth 2.1 tokens or Personal Access Tokens are stored locally in `chrome.storage.local` and sent only to the user's configured workspace origin.
  - **All other categories** (Personally identifiable information, Health information, Financial and payment information, Personal communications, Location, User activity): Unchecked.
- **Chrome Web Store Limited Use Certification:**
  - Data is never sold to third parties.
  - Data is never used or transferred for purposes unrelated to the extension's single purpose.
  - Data is never used or transferred to determine creditworthiness or for lending purposes.

## Reviewer Test Walkthrough

1. **Install & Open Options:**
   - Load the extension package and right-click the toolbar icon -> **Options** (or click the toolbar icon -> **Sign in**).
2. **Add a Workspace:**
   - Under **Add Instance**, enter a label (for example, `Review Workspace`) and your Open Artifacts workspace URL (`https://...` or `http://127.0.0.1:<port>` for local verification).
   - Either leave the Personal Access Token field blank to use OAuth 2.1 + PKCE, or paste a test Personal Access Token (`oa_pat_...`).
   - Click **Save Instance** and approve the Chrome per-origin site access prompt for that workspace origin.
3. **Authenticate & Verify Connection:**
   - If using OAuth, click **Sign in with OAuth** and complete the browser OAuth 2.1 + PKCE consent flow.
   - Click **Verify** on the saved instance card to confirm the authenticated connection (`Connected to ...`).
   - Optionally choose a default folder under **Capture destinations** and click **Save changes**.
4. **Test Popup Captures (Full Page, Selection, Screenshot):**
   - Navigate to any standard `https://` web page (for example, `https://example.com`).
   - Click the Open Artifacts toolbar icon (or press `Alt+Shift+O`).
   - Verify the popup shows **Clip to Library**, **Only me**, the page preview, workspace selector, and folder picker.
   - Click **Save** to clip the full page as Markdown, then click **Open page** to view the private artifact in a new tab.
   - Re-open the popup on the same page to verify the **Update existing page** banner (`Save v2` by default, or check **Publish as new** to save a separate copy).
   - Highlight text on the page, open the popup, switch to **Selection**, verify the quoted preview, and click **Save**.
   - Switch to **Screenshot**, verify the visible tab preview thumbnail, and click **Save**.
5. **Test Context Menu Actions:**
   - Right-click highlighted text -> **Save selection to Open Artifacts**.
   - Right-click the page -> **Save page to Open Artifacts**.
   - Right-click the page or toolbar icon -> **Publish local folder...**, choose a local directory containing `index.html`, and verify multi-file upload.
6. **Verify Sign-Out & Cleanup:**
   - Return to Extension Options, click **Clear URL-to-Artifact History**, click **Sign out**, and click **Remove** to confirm all local workspace data is cleanly removed.
