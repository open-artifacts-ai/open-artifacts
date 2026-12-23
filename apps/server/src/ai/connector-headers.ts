const RESERVED =
  /^(?:authorization|host|cookie|set-cookie|origin|referer|forwarded|x-forwarded-.*|proxy-.*|cf-.*|sec-.*|connection|transfer-encoding|content-.*|accept|upgrade|te|trailer|mcp-.*)$/i;

/** Headers the connection itself sets. A connector may never supply one. */
export const isReservedHeader = (name: string): boolean => RESERVED.test(name);
