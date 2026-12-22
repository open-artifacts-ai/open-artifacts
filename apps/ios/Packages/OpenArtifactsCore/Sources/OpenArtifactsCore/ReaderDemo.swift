import Foundation

extension DemoDataSource: ReaderCommentSource {
  public func nativeCommentsEnabled() async -> Bool {
    if case .nativeReader = scenario { return true }
    return false
  }

  public func directory(artifactId: String, query: String, thread: String?) async throws -> [MentionTarget] {
    if scenario == .nativeReader("m1-mentionfail") { throw APIError.networkError("Offline") }
    let long = scenario == .nativeReader("m1-long")
    return [
      MentionTarget(name: long ? "InternationalResearchCoordinator" : "Design", key: "role:design",
                    product: "Codex", machine: long ? "acme-research-macbook-pro-14" : "studio-mac",
                    animal: .init(id: "rabbit", color: 0), online: true),
      MentionTarget(name: "Product", key: "role:product", product: "Claude Code", machine: "acme-air",
                    animal: .init(id: "panda", color: 1), online: true),
      MentionTarget(name: "Analyst", key: "agent:analyst", product: "Cursor", machine: "acme-14",
                    animal: .init(id: "bird", color: 2), online: false),
      MentionTarget(name: "Maya Chen", userID: "u-maya")
    ].filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }
  }

  public func submit(artifactId: String, draft: CommentDraft, quote: ReaderQuote?, thread: String?) async throws -> PostedComment {
    let now = DemoFixtures.iso(Date())
    let comment = Comment(id: UUID().uuidString, body: draft.text, author: .init(kind: .user, name: "You", me: true),
                          createdAt: now)
    if let thread {
      guard let i = threadsByArtifact[artifactId]?.firstIndex(where: { $0.id == thread }),
            let old = threadsByArtifact[artifactId]?[i] else { throw APIError.notFound }
      threadsByArtifact[artifactId]?[i] = CommentThread(id: thread, createdAt: old.createdAt,
        comments: old.comments + [comment], quote: old.anchor?.quote, agents: old.agents)
      return .reply(comment)
    }
    let agents: [ThreadAgent]
    if !draft.mentionedAgentKeys.isEmpty {
      agents = draft.recipients.compactMap { target in
        guard let key = target.key else { return nil }
        return ThreadAgent(
          key: key, name: target.name, hosted: target.hosted, linked: target.linked,
          product: target.product, appKind: target.appKind, animal: target.animal,
          owner: target.owner, machine: target.machine, canRemove: true
        )
      }
    } else if draft.resolvedNotifyPageAgent != false,
              let pageAgent = artifacts.first(where: { $0.id == artifactId })?.pageAgent,
              let key = pageAgent.key {
      agents = [ThreadAgent(
        key: key, name: pageAgent.name, hosted: pageAgent.hosted, linked: pageAgent.linked,
        product: pageAgent.product, appKind: pageAgent.appKind, animal: pageAgent.animal,
        owner: pageAgent.owner, machine: pageAgent.machine, canRemove: true
      )]
    } else {
      agents = []
    }
    let created = CommentThread(id: UUID().uuidString, createdAt: now, comments: [comment],
                                quote: quote, agents: agents)
    threadsByArtifact[artifactId, default: []].insert(created, at: 0)
    return .thread(created)
  }

  public func changeStatus(artifactId: String, thread: String, resolved: Bool) async throws -> CommentThread {
    guard let i = threadsByArtifact[artifactId]?.firstIndex(where: { $0.id == thread }),
          let old = threadsByArtifact[artifactId]?[i] else { throw APIError.notFound }
    let updated = resolved ? old.withStatus("resolved", by: .init(kind: .user, name: "you"),
                                           at: DemoFixtures.iso(Date())) : old.withStatus("open")
    threadsByArtifact[artifactId]?[i] = updated
    return updated
  }

  public func setThreadAgent(artifactId: String, thread: String, agentKey: String, removed: Bool) async throws {
    guard let i = threadsByArtifact[artifactId]?.firstIndex(where: { $0.id == thread }),
          let old = threadsByArtifact[artifactId]?[i] else { throw APIError.notFound }
    threadsByArtifact[artifactId]?[i] = old.withAgent(agentKey, removed: removed)
  }
}

extension DemoFixtures {
  func readerThreads(_ screen: String) -> [CommentThread] {
    if screen == "m1-blank" { return [] }
    let product = Author(kind: .agent, name: "Product", animal: .init(id: "panda", color: 1), product: "Claude Code")
    let design = Author(kind: .agent, name: "Design", animal: .init(id: "rabbit", color: 0), product: "Codex")
    let ask = CommentAsk(question: "Use $4.2M as the headline ARR in the board deck?",
                         options: [.init(id: "use", label: "Use $4.2M"), .init(id: "hold", label: "Hold for review")],
                         role: "decide")
    let quote = ReaderQuote(exact: "Net retention reached 124%.", prefix: "", suffix: " Teams", version: 4)
    return [
      CommentThread(id: "renewal", createdAt: ago(5), comments: [
        Comment(id: "source", body: "Can you add a source for the renewal rate?", author: product, createdAt: ago(5)),
        Comment(id: "appendix", body: "The December cohort is in the appendix.", author: design, createdAt: ago(3)),
        Comment(id: "link", body: "Let’s link it from this paragraph.", author: product, createdAt: ago(1))
      ], quote: quote, agents: [
        ThreadAgent(key: MentionTarget.hostedAssistantKey, name: "Assistant", hosted: true, canRemove: true),
        ThreadAgent(key: "role:product", name: "Product", product: "Claude Code",
                    animal: .init(id: "panda", color: 1), canRemove: true)
      ]),
      CommentThread(id: "arr", createdAt: ago(5), comments: [
        Comment(id: "headline", body: "", author: product, createdAt: ago(5), ask: ask)
      ]),
      threads["a-q4-memo"]![2]
    ]
  }

  // Studio v2 v4 reader canvas. Real workspaces always use the sandboxed viewer.
  static let memo = """
    <!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
    :root{--surface:#fff;--well:#f5f6f8;--line:rgba(60,60,67,.14);--ink:#15181c;--muted:#6e7682;
    --tint:#e7edfc;--accent:#2350d0;--hi:#1d45b8;--green:#157a3a;--good:#e3f3e8}
    @media(prefers-color-scheme:dark){:root{--surface:#1c1c1e;--well:#2c2c2e;--line:rgba(84,84,88,.55);
    --ink:#f3f5f8;--muted:#8e8e93;--tint:#7f9cff2e;--accent:#7f9cff;--hi:#a3b8ff;--green:#5bc77f;--good:#5bc77f2e}}
    *{margin:0;box-sizing:border-box}body{background:var(--surface);color:var(--ink);font:15.5px/1.55 -apple-system;
    display:flex;flex-direction:column;gap:16px;padding:20px 19px 110px;-webkit-text-size-adjust:100%}
    h2{font-size:26px;letter-spacing:-.85px}h3{font-size:16px}.between{display:flex;justify-content:space-between;align-items:center}
    .tiny{font-size:12px;color:var(--muted)}.cap{text-transform:uppercase;letter-spacing:.04em}
    .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}.grid div{padding:10px;border-radius:10px;
    background:var(--well);border:.5px solid var(--line)}.grid b{font-size:20px;color:var(--ink);display:block}
    mark{background:var(--tint);color:var(--hi);padding:1px 4px;border-radius:4px;font-weight:500}
    .plot{height:106px;display:flex;gap:14px;align-items:end;border-bottom:1px solid var(--line);
    background:repeating-linear-gradient(0deg,transparent 0 33px,var(--line) 33px 34px)}
    .plot i{flex:1;background:var(--tint);border-radius:4px 4px 0 0}.plot i:last-child{background:var(--accent)}
    .chart{display:grid;gap:10px}.ok{background:var(--good);color:var(--green);font-size:11px;padding:2px 7px;border-radius:12px}
    </style>
    <div class="between tiny"><b class="cap">Acme Platform</b>Dec 10</div><h2>Q4 Board Memo</h2>
    <div class="grid tiny"><div><b>$4.2M</b>Ending ARR</div><div><b>124%</b>Net dollar retention</div></div>
    <p>Workspace expansion drove 64% of new revenue this quarter.</p>
    <p><mark>Net retention reached 124%.</mark> Teams that added a second workspace were twice as likely to renew.</p>
    <div class="chart"><div class="between"><b>Expansion revenue</b><b class="ok">+38% QoQ</b></div>
    <div class="plot"><i style="height:34px"></i><i style="height:45px"></i><i style="height:58px"></i>
    <i style="height:66px"></i><i style="height:79px"></i><i style="height:98px"></i></div>
    <div class="between tiny"><span>Jul</span><span>Aug</span><span>Sep</span><span>Oct</span><span>Nov</span><span>Dec</span></div></div>
    <h3>Looking ahead</h3><p>Next quarter, we’ll test guided setup with the teams that joined in December.</p>
    """
}
