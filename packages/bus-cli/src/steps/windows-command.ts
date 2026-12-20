/** cmd expands percent variables even inside quotes. Reject unsafe hook paths. */
export function windowsCommand(argv: string[]): string {
  return argv
    .map((arg) => {
      if (/["%\r\n\0]/.test(arg))
        throw new Error(
          "Use a Windows path without quotes, line breaks or percent signs.",
        );
      return /^[\w./:-]+$/.test(arg)
        ? arg
        : `"${arg.replace(/(\\+)$/, "$1$1")}"`;
    })
    .join(" ");
}
