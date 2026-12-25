import type { Hono } from "hono";
import { mountLinkConfirm } from "../bus/link-confirm.js";
import { mountBusPage } from "../bus/page.js";
import { mountReachConfirm } from "../bus/reach-confirm.js";
import { mountRoleConfirm } from "../bus/role-confirm.js";
import { mountBus } from "../bus/routes.js";
import { mountStreamKeyRequests } from "../bus/stream-key-requests.js";
import { mountEsigning } from "../esigning/routes.js";
import type { AppEnv } from "../http/middleware.js";
import { mountOAuth } from "../mcp/oauth.js";
import { mountRuntime } from "../runtime/routes.js";
import { busMachine, busView, revokeBusMachine } from "../services/bus.js";
import { mountStreams } from "../streams/routes.js";
import { mountAdmin } from "./admin.js";
import { mountAgentActions } from "./agent-actions.js";
import { mountAgentRequests } from "./agent-requests.js";
import { mountAi } from "./ai.js";
import { mountArtifacts } from "./artifacts.js";
import { mountAttachments } from "./attachments.js";
import { mountAudit } from "./audit.js";
import { mountAuth } from "./auth.js";
import { mountBilling } from "./billing.js";
import { mountCaptureEmail } from "./capture-email.js";
import { mountCaptureMeetings } from "./capture-meetings.js";
import { mountCodes } from "./codes.js";
import { mountCommentPictures } from "./comment-pictures.js";
import { mountCommentUnsub } from "./comment-unsub.js";
import { mountComments } from "./comments.js";
import { mountConnectors } from "./connectors.js";
import { mountDesktopAuth } from "./desktop-auth.js";
import { mountDesktopFeed } from "./desktop-feed.js";
import { mountDirectory } from "./directory.js";
import { mountDocImages } from "./doc-images.js";
import { mountFolders } from "./folders.js";
import { mountGithub } from "./github.js";
import { mountInboxSearch } from "./inbox-search.js";
import { mountKnowledgeGraph } from "./knowledge-graph.js";
import { mountMe } from "./me.js";
import { mountMembers } from "./members.js";
import { mountMemoryProposals } from "./memory-proposals.js";
import { mountOnboarding } from "./onboarding.js";
import { mountPasskeys } from "./passkeys.js";
import { mountPins } from "./pins.js";
import { mountPush } from "./push.js";
import { mountReferrals } from "./referrals.js";
import { mountSearch } from "./search.js";
import { mountSettings } from "./settings.js";
import { mountRemindOff } from "./setup-reminder-off.js";
import { mountShareOptout } from "./share-optout.js";
import { mountShares } from "./shares.js";
import { mountShell } from "./shell.js";
import { mountSites } from "./sites.js";
import { mountSlugs } from "./slugs.js";
import { mountSpaces } from "./spaces.js";
import { mountSystemAsks } from "./system-asks.js";
import { mountTokens } from "./tokens.js";
import { mountUploads } from "./uploads.js";
import { mountUsage } from "./usage.js";

import { mountXShare } from "./xshare.js";
export type AppType = Hono<AppEnv>;

// Route groups (one file per R.* group) are mounted here by later tasks.
// Called before the SPA fallback, which is always registered last.
export function mountRoutes(app: AppType): void {
  mountAuth(app);
  mountDesktopAuth(app);
  mountCodes(app);
  mountCommentUnsub(app);
  mountRemindOff(app);
  mountShareOptout(app);
  mountMe(app);
  mountInboxSearch(app);
  mountDesktopFeed(app);
  mountPush(app);
  mountMembers(app);
  mountSettings(app);
  mountCaptureEmail(app);
  mountCaptureMeetings(app);
  mountSites(app);
  mountOnboarding(app);
  mountSpaces(app);
  mountDirectory(app);
  mountGithub(app);
  mountArtifacts(app);
  mountPins(app);
  mountAttachments(app);
  mountKnowledgeGraph(app);
  mountDocImages(app);
  mountEsigning(app);
  mountFolders(app);
  mountUploads(app);
  mountShares(app);
  mountXShare(app);
  mountSearch(app);
  mountRuntime(app);
  mountStreams(app);
  mountComments(app);
  mountCommentPictures(app);
  mountPasskeys(app);
  mountAgentActions(app);
  mountAgentRequests(app);
  mountAi(app);
  mountMemoryProposals(app);
  mountConnectors(app);
  mountSystemAsks(app);
  mountTokens(app);
  mountUsage(app);
  mountAudit(app);
  mountBilling(app);
  mountReferrals(app);
  mountAdmin(app);
  mountOAuth(app);
  mountBus(app);
  mountStreamKeyRequests(app);
  mountRoleConfirm(app);
  mountLinkConfirm(app);
  mountReachConfirm(app);
  mountBusPage(app, {
    busView,
    busMachine,
    revokeBusMachine,
  });
  // /a/:id(/v/:v) OG shells; other /a/* paths fall to the SPA fallback.
  mountShell(app);
  // #3997 Slice 2: /@:handle/:slug and /api/v1/resolve-slug/:handle/:slug.
  mountSlugs(app);
}
