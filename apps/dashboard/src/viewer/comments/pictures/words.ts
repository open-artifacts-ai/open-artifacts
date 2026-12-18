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
