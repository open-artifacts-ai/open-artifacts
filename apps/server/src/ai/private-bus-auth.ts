// #6205: Server-side authorization for oa_bus send_message targets on
// privateThread turns. Only a peer affirmatively requested for outreach in the
// member's verified current typed prompt may receive send_message; untrusted
// page content, prior comments, non-outreach noun phrases ("product spec",
// "tell me about the product"), and negated/declined outreach ("don't ask
// Product", "no need to check with Product") never authorize a send.

const OUTREACH_RE =
  /(?:^|[\s,;:.!?("'])(?:ask|message|dm|ping|tell|notify|contact|alert|query|wake|summon|loop\s+in|bring\s+in|check\s+in\s+with|check\s+with|sync\s+with|coordinate\s+with|follow\s+up\s+with|talk\s+to|speak\s+(?:to|with)|chat\s+with|reach\s+out\s+to|confirm\s+with|verify\s+with|escalate\s+to|delegate\s+to|hand\s+(?:(?:this|it|that)\s+)?off\s+to|send\s+(?:(?:exactly|literally)\s+)?(?:"[^"\n]{1,240}"|'[^'\n]{1,240}'|“[^”\n]{1,240}”)\s+to|send\s+(?:an?\s+)?(?:message|note|ping|question|update)\s+to|send\s+to|send|forward\s+(?:(?:this|it|that)\s+)?to|pass\s+(?:(?:this|it|that)\s+)?to|run\s+(?:this|it|that)\s+by|get\s+(?:input|feedback|confirmation|approval|an?\s+answer|an?\s+update)\s+from)\s+/gi;

const LET_KNOW_RE =
  /(?:^|[\s,;:.!?("'])let\s+([^.!?\n;:]{1,120}?)\s+know(?=$|[\s,;:.!?)"'])/gi;

const CLAUSE_RESET_RE = /[.!?;:\n,()—–]|\b(?:but|so|however)\b/gi;

// Negation/decline cues governing the clause immediately preceding an outreach
// verb. Evaluated back to the nearest clause reset so "Ask Product, don't ask
// Security" authorizes only Product while "Do not ask Product or ping Design"
// rejects both.
const NEGATION_CUE_RE =
  /(?:^|[\s"'])(?:don['’]t|do\s+not|didn['’]t|did\s+not|won['’]t|will\s+not|wouldn['’]t|would\s+not|shouldn['’]t|should\s+not|couldn['’]t|could\s+not|can['’]t|cannot|mustn['’]t|must\s+not|needn['’]t|need\s+not|never|nor|neither|without|avoid(?:ing)?|skip(?:ping)?|stop(?:ping)?|refrain(?:ing)?\s+from|hold(?:ing)?\s+off(?:\s+on)?|instead\s+of|rather\s+than|no\s+(?:need|reason)\s+to|not(?:\s+to)?)\b/i;

const CLAUSE_STOP_RE =
  /(?:\.(?=\s|$)|[!?;:\n()"']|['’]s\b|(?:^|\s)(?:about|to|for|if|whether|that|on|in|regarding|with|from|before|after|how|what|why|when|where|once|using|via|a|an|the|this|these|those|my|our|your|their|please|then|also|tell|let|show|give|report|return|summarize|i|we|you|he|she|it|they|me|us|them|there|here|not|never|do|does|did|is|are|was|were|can|could|will|would|should|has|have|had)\b)/i;

const LEADING_DELIM_RE = /^[\s,;:.!?("']/;
const PEER_NOUN_PREFIX_RE = /^(?:(?:my|our|the)\s+)?(?:agent|peer|bot)\s+/i;

function normalizeTarget(raw: string): string {
  return raw
    .trim()
    .replace(/^@+/, "")
    .replace(/['’]s$/i, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function precedingClause(text: string, verbStart: number): string {
  const before = text.slice(0, verbStart);
  let lastBoundary = 0;
  CLAUSE_RESET_RE.lastIndex = 0;
  for (
    let m = CLAUSE_RESET_RE.exec(before);
    m !== null;
    m = CLAUSE_RESET_RE.exec(before)
  ) {
    lastBoundary = m.index + m[0].length;
  }
  return before.slice(lastBoundary);
}

function isNegatedBefore(text: string, match: RegExpExecArray): boolean {
  const verbStart = LEADING_DELIM_RE.test(match[0])
    ? match.index + 1
    : match.index;
  return NEGATION_CUE_RE.test(precedingClause(text, verbStart));
}

function collectTargets(segment: string, out: Set<string>): void {
  const unquoted = segment
    .replace(PEER_NOUN_PREFIX_RE, "")
    .replace(/^["']+/, "");
  const stopIdx = unquoted.search(CLAUSE_STOP_RE);
  const phrase = (stopIdx >= 0 ? unquoted.slice(0, stopIdx) : unquoted).trim();
  if (!phrase) return;
  for (const part of phrase.split(
    /\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+|\s*&\s*/i,
  )) {
    const clean = normalizeTarget(part);
    if (clean) out.add(clean);
  }
}

/**
 * Extracts normalized bus peer/role names affirmatively targeted for outreach
 * in the member's verified current typed prompt.
 */
export function extractPrivateBusTargets(
  typedPrompt: string | undefined,
): Set<string> {
  const targets = new Set<string>();
  const declined = new Set<string>();
  if (!typedPrompt) return targets;
  const text = typedPrompt.trim();
  if (!text) return targets;

  OUTREACH_RE.lastIndex = 0;
  for (let m = OUTREACH_RE.exec(text); m !== null; m = OUTREACH_RE.exec(text)) {
    const start = m.index + m[0].length;
    collectTargets(
      text.slice(start, start + 160),
      isNegatedBefore(text, m) ? declined : targets,
    );
  }

  LET_KNOW_RE.lastIndex = 0;
  for (let m = LET_KNOW_RE.exec(text); m !== null; m = LET_KNOW_RE.exec(text)) {
    if (m[1])
      collectTargets(m[1], isNegatedBefore(text, m) ? declined : targets);
  }

  for (const name of declined) targets.delete(name);
  return targets;
}

/**
 * True iff `targetName` was affirmatively requested for peer outreach in the
 * member's verified current typed prompt.
 */
export function isPrivateBusTargetRequested(
  allowedTargets: ReadonlySet<string>,
  targetName: unknown,
): boolean {
  if (typeof targetName !== "string" || allowedTargets.size === 0) return false;
  const norm = normalizeTarget(targetName);
  return norm.length > 0 && allowedTargets.has(norm);
}
