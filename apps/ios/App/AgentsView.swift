import OpenArtifactsCore
import SwiftUI

struct AgentsView: View {
  @Environment(StudioEnvironment.self) private var env
  @Environment(\.scenePhase) private var scenePhase
  @State private var searchPresented = false
  @State private var searchFocused = false
  @State private var opening: FolderRef?
  @State private var error: String?

  private var visible: Bool { scenePhase == .active && env.tab == .agents && env.agentsPath.isEmpty }
  private var searchActive: Bool {
    let query = env.triage?.agents.query.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return searchPresented || searchFocused || !query.isEmpty
  }

  var body: some View {
    @Bindable var env = env
    NavigationStack(path: $env.agentsPath) {
      Group {
        if let studio = env.triage {
          list(studio.agents)
            .background {
              SearchStateBridge { searchFocused = $0 }
            }
            .searchable(
              text: Binding(get: { studio.agents.query }, set: { studio.agents.query = $0 }),
              isPresented: $searchPresented,
              placement: .navigationBarDrawer(displayMode: .always),
              prompt: "Search agents"
            )
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
            .task(id: visible) {
              guard visible else { return }
              // Match desktop presence polling. Refresh the more expensive
              // folder / ask / publication joins every third tick.
              var tick = 0
              while !Task.isCancelled {
                await studio.agents.refresh(details: tick.isMultiple(of: 3))
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
                tick += 1
              }
            }
            .task(id: opening) {
              guard let opening else { return }
              do {
                let folder = try await studio.client.linkedFolder(opening)
                guard !Task.isCancelled, visible else { return }
                env.agentsPath.append(.folder(folder, backTitle: "Agents"))
              } catch {
                guard !Task.isCancelled else { return }
                self.error = "Couldn’t open this folder. Refresh Agents and try again."
              }
              self.opening = nil
            }
            .onChange(of: visible) { _, visible in if !visible { opening = nil } }
        } else {
          ScrollView {
            StateMessage(systemImage: "hammer", title: "Coming soon",
                         message: "Your agents and their status land in a later slice.", tint: OA.muted, tintSoft: OA.fill)
          }
        }
      }
      .background(OA.bg.ignoresSafeArea())
      .navigationTitle("Agents")
      .navigationBarTitleDisplayMode(.large)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          WorkspaceToolbarButton(label: env.workspaceLabel, action: env.showWorkspaces)
        }
      }
      .onChange(of: searchActive, initial: true) { _, active in
        env.setSearching(active, for: .agents)
      }
      .onAppear { env.setSearching(searchActive, for: .agents) }
      .onDisappear { searchFocused = false }
      .navigationDestination(for: StudioRoute.self) { $0.destination(env: env) }
    }
  }

  private func list(_ model: AgentsModel) -> some View {
    let visibleGroups = model.filteredGroups
    let hasQuery = !model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return ScrollView {
      LazyVStack(alignment: .leading, spacing: 11) {
        if let error { ActionErrorBanner(message: error) { self.error = nil } }
        if model.unavailable || model.incomplete {
          Button { Task { await model.refresh() } } label: {
            Text(retryLabel(model)).triageText(13).multilineTextAlignment(.leading)
              .frame(maxWidth: .infinity, alignment: .leading).padding(12)
              .foregroundStyle(OA.danger).background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 12))
          }
          .buttonStyle(.plain)
          .accessibilityHint("Double tap to retry")
        }
        if !model.unavailable && model.lastSeen == nil {
          if env.workspace?.features.libraryActions == true {
            StudioSkeleton(surface: .agents)
          } else {
            ProgressView().frame(maxWidth: .infinity).padding(.top, 48)
          }
        } else if !model.unavailable && model.groups.isEmpty {
          TriageEmpty(icon: "dot.radiowaves.left.and.right", title: "No agents connected",
                      message: "Connected agents will appear here when they join \(env.workspaceLabel).")
        } else if hasQuery && visibleGroups.isEmpty {
          TriageEmpty(icon: "magnifyingglass", title: "No matching agents",
                      message: "Try another name or project.", button: "Clear search") {
            model.query = ""
          }
        }
        ForEach(visibleGroups) { group in
          TriageCaption(text: group.title)
          ForEach(group.cards) { card in
            AgentStatusCard(card: card, stale: model.unavailable, opening: opening?.id == card.folder?.id) {
              opening = card.folder
            }
          }
        }
      }
      .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 18)
    }
    .scrollDismissesKeyboard(.interactively)
    .refreshable { await model.refresh() }
    .announceChanges(model.unavailable || model.incomplete ? retryLabel(model) : error)
    .announceChanges(opening.map { "Opening folder \($0.name)" })
  }

  private func retryLabel(_ model: AgentsModel) -> String {
    if !model.unavailable { return "Some links unavailable · Retry" }
    guard let last = model.lastSeen else { return "Status unavailable · Retry" }
    return "Status unavailable · Last seen at \(last.formatted(date: .omitted, time: .shortened)) · Retry"
  }
}

private struct AgentStatusCard: View {
  let card: AgentCard
  let stale: Bool
  let opening: Bool
  let openFolder: () -> Void
  private var agent: BusAgent { card.agent }

  var body: some View {
    OACard(spacing: 10) {
      HStack(spacing: 10) {
        ReaderFace(name: agent.displayName, animal: agent.animal)
        VStack(alignment: .leading, spacing: 2) {
          Text(agent.displayName).font(.subheadline.bold()).foregroundStyle(OA.text)
          HStack(spacing: 4) {
            ReaderGlyph(name: agent.harness.replacingOccurrences(of: " ", with: "-"), size: 14)
              .foregroundStyle(agent.harness == "Claude Code" ? Color(red: 0.85, green: 0.47, blue: 0.34) : OA.text2)
            Text([agent.harness, agent.machine].compactMap { $0 }.joined(separator: " · "))
              .font(.caption).foregroundStyle(OA.text2)
          }
        }
        .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        if stale {
          Text("Last seen").font(.oa(12)).foregroundStyle(OA.muted).fixedSize()
        } else {
          HStack(spacing: 5) {
            Circle().frame(width: 7, height: 7)
            Text(agent.online ? "Online" : "Away").font(.oa(12))
          }.foregroundStyle(agent.online ? OA.success : OA.muted).fixedSize()
        }
      }.accessibilityElement(children: .combine)
      if let activity {
        Text(activity).triageText(14, lineHeight: 1.35).foregroundStyle(OA.text2)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let folder = card.folder {
        Button(action: openFolder) {
          HStack(spacing: 8) {
            if opening { ProgressView().controlSize(.small) } else { OAIcon(.folder, size: 15) }
            Text(folder.name).triageText(12).multilineTextAlignment(.leading)
          }.foregroundStyle(OA.accentFg).contentShape(OAHitArea())
        }.buttonStyle(.plain).disabled(opening).accessibilityLabel("Folder, \(folder.name)")
      }
      if let page = card.artifact {
        OAHairline()
        HStack(spacing: 8) {
          NavigationLink(value: target(page)) {
            HStack(spacing: 8) {
              Image(systemName: "doc.text").font(.oa(14))
              Text(page.title).triageText(12, 700).multilineTextAlignment(.leading)
            }.foregroundStyle(OA.text).contentShape(OAHitArea())
          }.buttonStyle(.plain)
          Spacer(minLength: 0)
          if let ask = card.pending.first, let page = ask.artifact {
            NavigationLink(value: target(page, ask: ask)) {
              Text(card.pending.count == 1 ? "1 pending ask" : "\(card.pending.count) pending asks")
            }
            .buttonStyle(OAButtonStyle(kind: .amber, minimumHitSize: 44)).fixedSize()
            .accessibilityHint("Opens the latest pending ask on \(page.title)")
          }
        }
      }
    }
  }

  private var activity: String? {
    if let activity = agent.activity { return activity }
    guard !agent.online, let time = agent.lastActive else { return nil }
    let day = time.formatted(.dateTime.month(.abbreviated).day())
    let when = Calendar.current.isDateInYesterday(time) ? "yesterday" : Calendar.current.isDateInToday(time) ? "today" : day
    return "Last active \(when) at \(time.formatted(date: .omitted, time: .shortened))"
  }

  private func target(_ page: ArtifactRef, ask: InboxItem? = nil) -> StudioRoute {
    .reader(ReaderTarget(artifactId: page.id, title: page.title, version: 0,
                         backTitle: "Agents", openSheet: ask != nil, linkedComment: ask?.commentLink))
  }
}
