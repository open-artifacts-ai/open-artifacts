---
title: Sharing
description: Choose who can open an artifact, invite a reviewer, share a folder or request a signature on a specific version.
order: 12
section: Guides
---

<!-- Tutorial video goes here when the recording is ready. -->

## Choose who can open the link

Open the artifact and select **Share**. Check **General access** before you choose **Copy link**. Copying a link keeps the current access settings.

- **Private** shows as **Restricted**. You, people you add and anyone with access through a folder can open it.
- **Team** lets every member of your workspace open the link.
- **Public** shows as **Anyone with the link**. People can open it without signing in and can pass the link along.

Before making a page public, review the discussion too. By default, visitors can read comments and need to sign in to post. Under **Who can comment**, choose **Off** to hide the discussion or **Anyone who can open it** to let visitors post without signing in.

For a live HTML page, also check who can change the data. Choose **Only editors** to keep readers from changing a shared list. If everyone who can see it can make changes, that includes visitors to a public page.

## Invite a reviewer

To get feedback on a private draft, keep it **Restricted**. In **Share**, enter the reviewer's email address, pick a role and add them.

- A **Viewer** can read the artifact. With only this role, they can't see comments or Asks.
- A **Commenter** can also read comments and [leave feedback](/docs/asks-and-comments/) when comments are on.
- An **Editor** can also change the artifact and publish versions. On self-hosted instances, a guest granted Editor can edit the shared artifact or folder directly. On hosted workspaces, guests stay view-only (or commenting when granted Commenter) until they join the team.

Check **People with access** to change a role or remove an invitation. Removing direct access leaves any access the person gets through a folder or the general link setting.

## Share a folder

Use a folder when the same people need several artifacts. For example, put the picnic menu and checklist in one folder and keep the budget outside it.

1. Choose **New → New folder** in the Library and give it a name.
2. Open the folder's menu, choose **Share**, enter an email and pick a role.
3. Select **Share** and review which pages and subfolders the person will gain access to before confirming.

Look in **Shared with me** for folders shared with you directly. Your team's **Shared folders** appear in the sidebar. Pages added later inherit the folder's access too. Before moving a page in or out, check who will gain or lose access. If an agent starts the move, review the preview on its Ask card.

## Request signatures

When e-signing is enabled, open the version you want signed and make sure comments are on. Ask your agent to prepare a signature request with `request_signatures`. Give it the version number and each signer's name and email address.

Check the version and recipient list on the Ask card. Choose **Send invitations** to email the signers or **Keep unsent** to hold the request. Only an invited signer can sign in the browser. The agent can't sign for them.

The request stays with that version. If you change the document, withdraw the pending request and prepare a new one for the revised version. You can ask the agent to [check signing status](/docs/mcp-tools/#e-signing) and get the completion certificate when everyone has signed.
