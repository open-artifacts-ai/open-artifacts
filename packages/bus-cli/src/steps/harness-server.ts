// The same launcher and transport shapes for the CLI and Desktop.
// The command may include a pinned JS entry after the executable.
export const agyServer = (bin: string[]) => ({
  command: bin[0] as string,
  args: [...bin.slice(1), "mcp", "antigravity"],
});

export const claudeServer = (bin: string[], busHome?: string) => ({
  type: "stdio",
  command: bin[0] as string,
  args: [...bin.slice(1), "mcp", "claude"],
  env: busHome ? { OA_BUS_HOME: busHome } : {},
});

export const openCodeServer = (bin: string[], busHome?: string) => ({
  type: "local",
  command: [...bin, "mcp", "opencode"],
  ...(busHome ? { environment: { OA_BUS_HOME: busHome } } : {}),
});
