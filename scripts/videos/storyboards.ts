// One row per edit. The same words are the voiceover, transcript and WebVTT cue.
export type Shot = readonly [
  key: string,
  seconds: number,
  direction: string,
  voice: string,
];

export type Film = {
  title: string;
  destinations: string[];
  poster: string;
  shots: Shot[];
};

export const films = {
  launch: {
    title: "From a chat to a picnic",
    destinations: ["/", "Social"],
    poster: "packed",
    shots: [
      [
        "cold-open",
        5,
        "Start on Picnic. Frame the two unchecked items.",
        "We’re planning a picnic. Can you spot what we forgot?",
      ],
      [
        "download",
        5,
        "Cut back to Get started. Point to Download Desktop.",
        "Here’s how this little page started. I downloaded Open Artifacts.",
      ],
      [
        "create",
        5,
        "Open a clean Mac window and choose Create workspace.",
        "I opened Desktop and created a hosted workspace.",
      ],
      [
        "handoff",
        5,
        "Show the browser handoff. Cut from return to ready in under one second. Omit account screens.",
        "I signed in, named my workspace and came straight back to Desktop.",
      ],
      [
        "connect",
        5,
        "Find OpenCode under Publish and receive comments. Flip its switch once.",
        "One switch connects my AI app so it can hear me here.",
      ],
      [
        "ready",
        4,
        "Hold Connected, then open the workspace.",
        "Now my agent can publish a page.",
      ],
      [
        "prompt",
        6,
        "Frame the copyable Picnic prompt in the guide. Match cut to the agent’s result.",
        "I asked for a private checklist with sandwiches and a blanket.",
      ],
      [
        "published",
        5,
        "Open the link the local agent returned. Show the real viewer.",
        "Here it is. This link is where we’ll both work.",
      ],
      [
        "packed",
        5,
        "Check Blanket. Hold on the updated packed count.",
        "I’ve packed the blanket. And now I see what’s missing.",
      ],
      [
        "select",
        5,
        "Select Sandwiches in the page and open Comment.",
        "I can point right at the sandwiches and leave a comment.",
      ],
      [
        "mention",
        5,
        "Choose the live agent in the mention picker. Compose the request.",
        "I’ll tag my agent. Please add napkins and reply here.",
      ],
      [
        "posted",
        5,
        "Post and keep the thread in view. Match to an untouched reading tab.",
        "The comment carries the exact words I selected.",
      ],
      [
        "reload",
        5,
        "Publish the next version. Keep the reading tab open through the update.",
        "Watch the list. Napkins appear on the very same page.",
      ],
      [
        "reply",
        5,
        "Open the reply in the original thread.",
        "And here’s the reply, right beside the change.",
      ],
      [
        "phone",
        5,
        "Cut to a 390px phone. Open the question in Comments.",
        "On my way out, I get one last question.",
      ],
      [
        "choice",
        5,
        "Frame both options, then choose Order from the café.",
        "Make sandwiches or order them? Let’s order from the café.",
      ],
      [
        "receipt",
        5,
        "Hold the recorded choice, with the page visible behind it.",
        "Now my agent has my answer, and we’re ready for lunch.",
      ],
    ],
  },
  setup: {
    title: "Five-minute first run",
    destinations: [
      "https://docs.open-artifacts.com/getting-started/what-is-open-artifacts",
      "/download",
    ],
    poster: "ready",
    shots: [
      [
        "download",
        6,
        "Point to the Mac download link in Get started. Cut past Finder to first launch.",
        "On a Mac, download Desktop, open the disk image and drag the app to Applications.",
      ],
      [
        "create",
        4,
        "Start with a clean Desktop window. Select Create workspace.",
        "Choose Create workspace.",
      ],
      [
        "handoff",
        5,
        "Stay on Finish setup in your browser. Keep Google and account details off camera.",
        "Sign in with Google in your browser and name your workspace.",
      ],
      [
        "connect",
        6,
        "Return to Connect your AI apps. Point at the OpenCode switch.",
        "Return to Desktop. Turn on an app under Publish and receive comments.",
      ],
      [
        "ready",
        5,
        "Show Connected beside OpenCode, then select Open Workspace.",
        "Wait for Connected. Reopen the app if prompted, then open your workspace.",
      ],
      [
        "prompt",
        6,
        "Show the full sample message in Get started. Cut over sending it in a fresh chat.",
        "In a new chat, ask for a private Picnic checklist and a link.",
      ],
      [
        "published",
        5,
        "Follow the agent’s link to the new private page.",
        "Open the link. You should see sandwiches and a blanket.",
      ],
      [
        "select",
        4,
        "Select Sandwiches, then choose Comment.",
        "Select Sandwiches and choose Comment.",
      ],
      [
        "mention",
        5,
        "Type @, pick the publisher and enter the napkin request.",
        "Type the at sign and choose the agent that made the page.",
      ],
      [
        "posted",
        5,
        "Post the request and leave the chat running.",
        "Ask it to add napkins and reply here. Keep the chat open.",
      ],
      [
        "reload",
        5,
        "Cut to an untouched copy of the same link. Show the new item.",
        "Here come the napkins. You can keep using this link.",
      ],
      [
        "reply",
        4,
        "End on the agent’s thread reply.",
        "That’s your first edit together.",
      ],
    ],
  },
  comments: {
    title: "Comments, Asks and live reload",
    destinations: ["https://docs.open-artifacts.com/comments-and-asks/asks"],
    poster: "posted",
    shots: [
      [
        "select",
        5,
        "Select Sandwiches. Hold the contextual Comment button.",
        "How many sandwiches do we need? Select the word and choose Comment.",
      ],
      [
        "mention",
        5,
        "Choose the live agent and compose a quantity request.",
        "Tag your agent and ask for a quantity beside each item.",
      ],
      [
        "posted",
        5,
        "Post. Keep the selected quote and author together.",
        "The thread keeps your question next to the words you meant.",
      ],
      [
        "pin",
        5,
        "Open the picnic map and click the meeting spot to drop a pin.",
        "For a picture, click the spot you want to discuss.",
      ],
      [
        "pin-note",
        5,
        "Type Meet here? in the pin composer. Keep the marker visible.",
        "This pin shows exactly where I’d like to meet.",
      ],
      [
        "reload",
        5,
        "Return to Picnic in a reading tab. Publish quantities over the live socket.",
        "While you’re reading, a new version can load on its own.",
      ],
      [
        "busy",
        5,
        "Check Blanket. Publish another version. Frame the new version notice.",
        "If you’ve clicked into the page, look for a new version notice.",
      ],
      [
        "view",
        5,
        "Accept the update. Verify the added item.",
        "Finish what you’re doing, then choose New version.",
      ],
      [
        "phone",
        5,
        "Switch to the phone and open the pending Ask.",
        "Here’s a question for me. I can answer on my phone.",
      ],
      [
        "sheet",
        5,
        "Drag the Comments handle upward. Keep the question readable.",
        "Pull the sheet up to read more, or down to see the page.",
      ],
      [
        "choice",
        5,
        "Show both options and choose Order from the café.",
        "Choose an option, or write your own answer under Something else.",
      ],
      [
        "receipt",
        5,
        "End on the chosen option in the conversation.",
        "My choice stays here with the question.",
      ],
    ],
  },
  formats: {
    title: "Docs, Slides and interactive pages",
    destinations: [
      "https://docs.open-artifacts.com/working-with-artifacts/presentations-and-signatures",
    ],
    poster: "presenter",
    shots: [
      [
        "doc",
        5,
        "Open the shared Picnic brief in the Doc editor.",
        "Start with a Doc when you want to write together.",
      ],
      [
        "edit",
        5,
        "Add the meeting time in the first editor.",
        "I’ll add our meeting time. My teammate has the same Doc open.",
      ],
      [
        "coedit",
        5,
        "Type the location in a second editor. Show it arriving in the first.",
        "They add the location. Both edits appear here as we type.",
      ],
      [
        "saved",
        4,
        "Reopen the saved Doc. Keep both lines in view.",
        "Our changes save automatically.",
      ],
      [
        "deck",
        5,
        "Open the two-slide picnic plan and point to Present.",
        "For a group walkthrough, ask your agent for Slides.",
      ],
      [
        "present",
        5,
        "Enter Present on the first slide. Locate Presenter view.",
        "Choose Present. This is the window to share with your audience.",
      ],
      [
        "presenter",
        6,
        "Open the presenter window. Frame notes, current slide and next preview.",
        "Keep Presenter view on your screen for private notes and a preview.",
      ],
      [
        "next",
        5,
        "Choose Next in Presenter view. Show the second audience slide.",
        "Choose Next to advance the slides for everyone.",
      ],
      [
        "dashboard",
        5,
        "Cut to the live HTML checklist and its packed count.",
        "For a checklist people can actually use, ask for an interactive page.",
      ],
      [
        "packed",
        5,
        "Check Blanket. Wait for the live data write and the updated count.",
        "Watch the total change when I check off the blanket.",
      ],
      [
        "reopen",
        5,
        "Open the same page in a fresh tab. Confirm Blanket is still checked.",
        "With shared live data, the next reader sees what’s packed.",
      ],
      [
        "upgrade",
        5,
        "Publish a revised heading and verify the saved value survives.",
        "Even after my agent changes the heading, the blanket stays checked.",
      ],
    ],
  },
  memory: {
    title: "Shared Memory and the agent bus",
    destinations: [
      "https://docs.open-artifacts.com/working-with-artifacts/memory",
      "https://docs.open-artifacts.com/technical-details/the-bus",
    ],
    poster: "project",
    shots: [
      [
        "memory",
        5,
        "Open Memory in the workspace. Hold the private notes view.",
        "My agents can share my notes. My teammates have their own.",
      ],
      [
        "url",
        5,
        "Show the Memory connection instructions. Focus Copy URL.",
        "Copy the Memory connection address and add it to your AI app.",
      ],
      [
        "tools",
        5,
        "Keep the separate Memory endpoint and load tool in view.",
        "Keep your publishing connection too. Ask the agent to load Memory.",
      ],
      [
        "global",
        5,
        "Return to Global and frame the short summaries preference.",
        "Global is for preferences I want everywhere, like short summaries.",
      ],
      [
        "projects",
        5,
        "Find picnic under Projects. Open that project.",
        "For something specific to this picnic, I use a project note.",
      ],
      [
        "project",
        5,
        "Show the Thursday lunch note inside the picnic project.",
        "We order lunch on Thursdays. That belongs with this project.",
      ],
      [
        "precedence",
        5,
        "Keep the project heading and the scoped note together.",
        "If two rules conflict, the project rule takes precedence.",
      ],
      [
        "always",
        5,
        "Open the pending Always-on proposal. Frame its wording.",
        "I want every weekly update to start with the next deadline.",
      ],
      [
        "approve",
        5,
        "Check Global and all three choices. Choose Add to Always-on locally.",
        "I check the wording and scope before choosing Add to Always-on.",
      ],
      [
        "approved",
        5,
        "Show the receipt for the approved rule.",
        "Now the rule loads when a connected session starts.",
      ],
      [
        "bus",
        5,
        "Open the bus view. Frame the two demo machines.",
        "The agent bus lets my agents talk across machines.",
      ],
      [
        "first",
        5,
        "Locate the agent working on the picnic plan.",
        "My laptop agent has the plan. It needs a second pair of eyes.",
      ],
      [
        "second",
        5,
        "Follow the second agent on the other machine.",
        "I ask it to bring in the reviewer on my other computer.",
      ],
      [
        "review",
        5,
        "Open the picnic review thread at the handoff.",
        "They can work from the same page and leave their findings here.",
      ],
      [
        "result",
        5,
        "End on the second agent’s reply about the order date.",
        "There’s the answer. We need the final head count by Thursday.",
      ],
    ],
  },
  sharing: {
    title: "Sharing, folders and e-signing",
    destinations: [
      "https://docs.open-artifacts.com/working-with-artifacts/share-an-artifact",
    ],
    poster: "restricted",
    shots: [
      [
        "share",
        5,
        "Open Picnic and choose Share.",
        "Before sending this link, I’ll check who can open it.",
      ],
      [
        "restricted",
        5,
        "Show General access and the current Restricted setting.",
        "Restricted keeps it private to people who already have access.",
      ],
      [
        "team",
        5,
        "Cut to General access on an example shared with the Team.",
        "Team opens the page to everyone in this workspace.",
      ],
      [
        "public",
        5,
        "Show Anyone with the link on a public example. Cut back to Restricted.",
        "Anyone with the link makes it public. People can pass it along.",
      ],
      [
        "reviewer",
        5,
        "Enter a fictional reviewer. Open the role menu and point to Commenter.",
        "I’ll keep it restricted and choose Commenter for one reviewer.",
      ],
      [
        "folder",
        5,
        "Open the Picnic folder containing the checklist and menu.",
        "For several pages, put them together in a folder.",
      ],
      [
        "folder-share",
        5,
        "Open the folder menu, then Share. Show the recipient field.",
        "Share that folder once. Pages you add later inherit its access.",
      ],
      [
        "preview",
        5,
        "Review the folder’s contents and access preview. Stop before confirmation.",
        "Check which pages and subfolders your reviewer will get.",
      ],
      [
        "version",
        5,
        "Open the exact version of the picnic space agreement.",
        "Need a signature? Open the version you want signed.",
      ],
      [
        "request",
        5,
        "Have the local agent prepare a signature request. Open its Ask.",
        "Ask your agent to prepare a signature request for that version.",
      ],
      [
        "signer",
        5,
        "Check the version number and the synthetic signer. Leave invitations unsent.",
        "Check the version and each recipient before choosing Send invitations.",
      ],
      [
        "hold",
        5,
        "Point to Keep unsent. End on the review card without sending email.",
        "If the document changes, prepare a new request for the revised version.",
      ],
    ],
  },
} satisfies Record<string, Film>;

export type FilmId = keyof typeof films;
export const filmIds = Object.keys(films) as FilmId[];
