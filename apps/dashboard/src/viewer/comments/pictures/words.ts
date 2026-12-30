export const PICTURE_WORDS = {
  add: "Add a picture",
  drop: "Drop to attach",
  uploading: (i: number, n: number) => `Uploading ${i} of ${n}…`,
  didntUpload: "Didn't upload",
  /** OA Product: "Try again" is the button inside it. */
  failed: (n: number) =>
    n === 1
      ? (["1 picture didn't upload. ", ", or remove it to send."] as const)
      : ([
          `${n} pictures didn't upload. `,
          ", or remove them to send.",
        ] as const),
  tryAgain: "Try again",
  notPicture:
    "Only pictures can go in a comment: PNG, JPEG, GIF, WebP or HEIC.",
  tooBig: (name: string, mb: number) =>
    `"${name}" is ${mb} MB. The limit is 10 MB a picture.`,
  tooMany: "4 pictures is the most one comment holds. The fifth wasn't added.",
  heic: "This HEIC photo could not be decoded.",
  needWords: "Say what you want done; the picture alone isn't a request",
  gone: "This picture is no longer available.",
  openOriginal: "Open original",
  close: "Close",
  /** PLACEHOLDER (#2508, for OA Product): names for controls with no words in the design. */
  remove: (name?: string) =>
    name ? `Remove picture ${name}` : "Remove picture",
  open: (i: number, n: number) => `Picture ${i} of ${n}`,
  previous: "Previous picture",
  next: "Next picture",
} as const;

/** #6022 / #6078: Library @Assistant composer picture words (DoR chc6YYXmLRdwxfjy, SBbPPp5zbvPJM4JY v2). */
export const LIBRARY_PICTURE_WORDS = {
  ...PICTURE_WORDS,
  add: "Attach image (up to 5)",
  notPicture:
    "Only pictures can go in a message: PNG, JPEG, GIF, WebP or HEIC.",
  tooMany: "5 pictures is the most one message holds. The sixth wasn't added.",
  atMax: "5 pictures is the most one message holds. Remove one to add another.",
  atMaxTitle: "5 of 5 pictures attached",
  dropSub: "PNG, JPEG, WebP, or GIF. Up to 5 pictures, 10 MB each.",
  agentBlocked:
    "Pictures can only be sent to @Assistant. Remove the agent mention or the pictures to send.",
  agentBlockedTitle: "Pictures can only be sent to @Assistant",
} as const;
