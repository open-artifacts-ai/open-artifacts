import Testing
import Foundation
@testable import OpenArtifactsCore

private func client(_ t: MockHTTPTransport) async throws -> APIClient {
  let creds = InMemoryCredentialStore()
  let ws = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
  try await creds.save(interactiveCredential(for: ws), for: ws.origin)
  return APIClient(workspace: ws, credentialStore: creds, transport: t)
}

private func json(_ r: MockHTTPTransport.RecordedRequest) -> [String: Any] {
  (try? JSONSerialization.jsonObject(with: r.body ?? Data())) as? [String: Any] ?? [:]
}

private var publishOK: [String: Any] { ["id": "a9", "version": 1, "url": "https://test.open-artifacts.app/a/a9", "title": "T"] }

// MARK: - App Group

@Suite("App Group storage")
struct AppGroupTests {
  @Test("workspace list round-trips through shared defaults")
  func defaultsPersistence() async throws {
    let suite = "oa.test.\(UUID().uuidString)"
    defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
    let p = UserDefaultsWorkspaceListPersistence(suiteName: suite)
    let ws = Workspace(id: "w1", address: try WorkspaceAddress(raw: "hq.open-artifacts.app"), displayName: "HQ")
    try await p.save([ws])
    try await p.saveActiveId("w1")

    // A second reader (the extension) sees the same list.
    let other = UserDefaultsWorkspaceListPersistence(suiteName: suite)
    #expect(try await other.load() == [ws])
    #expect(try await other.loadActiveId() == "w1")

    let store = WorkspaceStore(credentialStore: InMemoryCredentialStore(), persistence: other)
    await store.load()
    #expect(await store.active?.address.origin == "https://hq.open-artifacts.app")
  }

  @Test("empty defaults load as no workspaces")
  func emptyDefaults() async throws {
    let suite = "oa.test.\(UUID().uuidString)"
    defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
    let p = UserDefaultsWorkspaceListPersistence(suiteName: suite)
    #expect(try await p.load().isEmpty)
    #expect(try await p.loadActiveId() == nil)
  }

  @Test("keychain access group needs a real team prefix")
  func accessGroup() {
    #expect(AppGroup.keychainAccessGroup(bundle: Bundle(for: BundleToken.self)) == nil)
    #expect(AppGroup.identifier == "group.app.openartifacts.ios")
  }

  final class BundleToken {}
}

// MARK: - Share composer

@Suite("Share composer")
struct ShareComposerTests {
  let newArtifact = ShareDestination(mode: .newArtifact(folderId: "f1"))

  @Test("a Safari link becomes a private Markdown artifact in the folder")
  func link() throws {
    let plan = try ShareComposer.plan(
      .url(URL(string: "https://openartifacts.com/docs?x=1")!, title: "Docs"), destination: newArtifact
    )
    guard case .inline(let r) = plan else { Issue.record("expected inline"); return }
    #expect(r.title == "Docs")
    #expect(r.format == "markdown")
    #expect(r.visibility == "private")
    #expect(r.folderId == "f1")
    #expect(r.content == "# Docs\n\n<https://openartifacts.com/docs?x=1>\n")
  }

  @Test("a link without a title uses its host; non-web links are refused")
  func linkFallbacks() throws {
    let plan = try ShareComposer.plan(.url(URL(string: "https://example.com/a")!, title: "  "), destination: newArtifact)
    guard case .inline(let r) = plan else { Issue.record("expected inline"); return }
    #expect(r.title == "example.com")
    #expect(throws: ShareError.self) {
      try ShareComposer.plan(.url(URL(string: "file:///etc/passwd")!, title: nil), destination: newArtifact)
    }
  }

  @Test("text titles come from the first line without heading marks")
  func textTitle() throws {
    #expect(ShareComposer.title(fromText: "## Launch plan\n- one") == "Launch plan")
    #expect(ShareComposer.title(fromText: "   ") == "Shared note")
    #expect(ShareComposer.title(fromText: String(repeating: "a", count: 100)).count == 80)
    let plan = try ShareComposer.plan(.text("# Notes\nhello"), destination: newArtifact)
    guard case .inline(let r) = plan else { Issue.record("expected inline"); return }
    #expect(r.title == "Notes")
    #expect(r.content == "# Notes\nhello\n")
    #expect(throws: ShareError.empty) { try ShareComposer.plan(.text(" \n "), destination: newArtifact) }
  }

  @Test("images and PDFs go through an upload")
  func binary() throws {
    let data = Data(repeating: 7, count: 2048)
    let plan = try ShareComposer.plan(
      .file(data: data, filename: "Q4-Vendor-Contract.pdf", contentType: ""), destination: newArtifact
    )
    guard case .upload(let path, let type, let bytes, let attachTo, _, let r) = plan else {
      Issue.record("expected upload"); return
    }
    #expect(path == "Q4-Vendor-Contract.pdf")
    #expect(type == "application/pdf")
    #expect(bytes == data)
    #expect(attachTo == nil)
    #expect(r.format == "pdf")
    #expect(r.entry == "Q4-Vendor-Contract.pdf")
    #expect(r.title == "Q4-Vendor-Contract")
  }

  @Test("attach always uploads, with the parent and a label (#4363)")
  func attach() throws {
    let plan = try ShareComposer.plan(.text("hello"), destination: .init(mode: .attach(toArtifactId: "p1")))
    guard case .upload(_, _, _, let attachTo, let label, let r) = plan else { Issue.record("expected upload"); return }
    #expect(attachTo == "p1")
    #expect(label == "hello")
    #expect(r.folderId == nil)
  }

  @Test("unsupported, empty and oversized files are refused")
  func refusals() {
    #expect(throws: ShareError.unsupported("ZIP")) {
      try ShareComposer.plan(.file(data: Data([1]), filename: "a.zip", contentType: ""), destination: newArtifact)
    }
    #expect(throws: ShareError.empty) {
      try ShareComposer.plan(.file(data: Data(), filename: "a.png", contentType: ""), destination: newArtifact)
    }
    let big = Data(count: ShareComposer.maxUploadBytes + 1)
    #expect(throws: ShareError.tooLarge(limitMB: 25)) {
      try ShareComposer.plan(.file(data: big, filename: "a.png", contentType: ""), destination: newArtifact)
    }
  }

  @Test("filenames are made safe")
  func filenames() {
    #expect(ShareComposer.sanitizeFilename("../../etc/pass wd.md") == "pass wd.md")
    #expect(ShareComposer.sanitizeFilename("...hidden.png") == "hidden.png")
    #expect(ShareComposer.sanitizeFilename("a/b\\c?.png") == "b-c-.png")
    #expect(ShareComposer.sanitizeFilename("") == "shared")
    #expect(ShareComposer.sanitizeFilename(String(repeating: "x", count: 300) + ".pdf").count == 114)
  }

  @Test("item labels")
  func labels() {
    let pdf = SharedItem.file(data: Data(count: 1_468_006), filename: "Q4-Vendor-Contract.pdf", contentType: "application/pdf")
    #expect(pdf.displayName == "Q4-Vendor-Contract.pdf")
    #expect(pdf.detail == "PDF Document · 1.4 MB")
    #expect(pdf.detail(source: "Mail") == "PDF Document · 1.4 MB · From Mail")
    #expect(pdf.detail(source: nil) == "PDF Document · 1.4 MB")
    #expect(pdf.detail(source: "  ") == "PDF Document · 1.4 MB")
    #expect(SharedItem.text("one two three").detail == "Text · 3 words")
    #expect(SharedItem.url(URL(string: "https://a.com/x")!, title: nil).detail == "Link · a.com")
    #expect(ShareComposer.byteLabel(10) == "1 KB")
  }
}

// MARK: - Share service over HTTP

@Suite("Share service")
struct ShareServiceTests {
  @Test("inline share publishes once, then posts the note")
  func inlineWithNote() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: publishOK, statusCode: 201))
    t.enqueue(.init(json: ["id": "t1"], statusCode: 201))
    let api = try await client(t)
    let out = try await ShareService.save(
      .text("# Hello"), to: .init(mode: .newArtifact(folderId: nil)), note: "@Product summarize", using: api
    )
    #expect(out.artifactId == "a9")
    #expect(t.requests.map(\.url.path) == ["/api/v1/artifacts", "/api/v1/artifacts/a9/comments"])
    let body = json(t.requests[0])
    #expect(body["visibility"] as? String == "private")
    #expect(body["folderId"] == nil)
  }

  @Test("a blank note posts nothing")
  func blankNote() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: publishOK, statusCode: 201))
    let api = try await client(t)
    _ = try await ShareService.save(.text("x"), to: .init(mode: .newArtifact(folderId: nil)), note: "  ", using: api)
    #expect(t.requests.count == 1)
  }

  @Test("upload share reserves, PUTs without a token, then publishes into the id")
  func upload() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["uploadId": "u1", "artifactId": "a7", "url": "https://test.open-artifacts.app/api/v1/uploads/u1?sig=s", "expiresAt": "2026-12-12T00:00:00Z"], statusCode: 201))
    t.enqueue(.init(data: Data(), statusCode: 204))
    t.enqueue(.init(json: publishOK, statusCode: 201))
    let api = try await client(t)
    let png = Data(repeating: 1, count: 512)
    _ = try await ShareService.save(
      .file(data: png, filename: "shot.png", contentType: "image/png"),
      to: .init(mode: .newArtifact(folderId: "f2")), note: nil, using: api
    )
    let create = json(t.requests[0])
    #expect(create["path"] as? String == "shot.png")
    #expect(create["size"] as? Int == 512)
    #expect(t.requests[1].method == "PUT")
    #expect(t.requests[1].headers["Authorization"] == nil)
    #expect(t.requests[1].body == png)
    let publish = json(t.requests[2])
    #expect(publish["id"] as? String == "a7")
    #expect(publish["format"] as? String == "image")
    #expect(publish["folderId"] as? String == "f2")
    #expect((publish["files"] as? [String: Any])?["shot.png"] as? [String: String] == ["uploadId": "u1"])
  }

  @Test("attach sends attachTo and label on the upload")
  func attach() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["uploadId": "u1", "artifactId": "a7", "url": "https://test.open-artifacts.app/u", "expiresAt": "x"], statusCode: 201))
    t.enqueue(.init(data: Data(), statusCode: 204))
    t.enqueue(.init(json: publishOK, statusCode: 201))
    let api = try await client(t)
    _ = try await ShareService.save(.text("Terms"), to: .init(mode: .attach(toArtifactId: "p1")), note: nil, using: api)
    let create = json(t.requests[0])
    #expect(create["attachTo"] as? String == "p1")
    #expect(create["label"] as? String == "Terms")
  }

  @Test("a failed PUT stops before publishing")
  func putFails() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["uploadId": "u1", "artifactId": "a7", "url": "https://test.open-artifacts.app/u", "expiresAt": "x"], statusCode: 201))
    t.enqueue(.init(data: Data(), statusCode: 500))
    let api = try await client(t)
    await #expect(throws: APIError.serverError(500)) {
      _ = try await ShareService.save(
        .file(data: Data([1]), filename: "a.png", contentType: "image/png"),
        to: .init(mode: .newArtifact(folderId: nil)), note: nil, using: api
      )
    }
    #expect(t.requests.count == 2)
  }

  @Test("non-https upload URLs are refused")
  func insecureUpload() async throws {
    let api = try await client(MockHTTPTransport())
    await #expect(throws: APIError.self) {
      try await api.putUpload(url: "http://evil.example/u", data: Data([1]), contentType: "image/png")
    }
  }
}

// MARK: - APNs and prefs

@Suite("APNs registration")
struct ApnsTests {
  let token = Data((0..<32).map { UInt8($0) })

  @Test("token hex and validation")
  func hex() {
    let hex = Apns.hexToken(token)
    #expect(hex.count == 64)
    #expect(hex.hasPrefix("000102"))
    #expect(Apns.isValidToken(hex))
    #expect(!Apns.isValidToken("abc"))
    #expect(!Apns.isValidToken(String(repeating: "z", count: 64)))
    #expect(Apns.environment(isDebug: true) == .sandbox)
    #expect(Apns.environment(isDebug: false) == .production)
  }

  @Test("register posts the Slice 2 body and returns the id")
  func register() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["id": "dev1"], statusCode: 201))
    let api = try await client(t)
    let body = ApnsRegisterBody(
      deviceToken: Apns.hexToken(token), environment: .sandbox, bundleId: "app.openartifacts.ios",
      label: String(repeating: "L", count: 100), installationId: "6F9619FF-8B86-D011-B42D-00C04FC964FF"
    )
    #expect(try await api.registerApnsDevice(body) == .registered(id: "dev1"))
    let sent = json(t.requests[0])
    #expect(t.requests[0].url.path == "/api/v1/me/push/apns")
    #expect(Set(sent.keys) == ["deviceToken", "environment", "bundleId", "label", "installationId"])
    #expect(sent["environment"] as? String == "sandbox")
    #expect((sent["label"] as? String)?.count == 80)
  }

  @Test("404 means push for iPhone is off, not an error")
  func flagOff() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["error": "not_found"], statusCode: 404))
    t.enqueue(.init(json: ["error": "not_found"], statusCode: 404))
    let api = try await client(t)
    let body = ApnsRegisterBody(deviceToken: Apns.hexToken(token), environment: .production, bundleId: "a.b", label: nil, installationId: nil)
    #expect(try await api.registerApnsDevice(body) == .unavailable)
    #expect(try await api.apnsDevices() == nil)
  }

  @Test("other failures still throw")
  func serverError() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: [:] as [String: Any], statusCode: 500))
    let api = try await client(t)
    let body = ApnsRegisterBody(deviceToken: Apns.hexToken(token), environment: .production, bundleId: "a.b", label: nil, installationId: nil)
    await #expect(throws: APIError.serverError(500)) { try await api.registerApnsDevice(body) }
  }
}

@Suite("Notification prefs")
struct PrefsTests {
  let prefsJSON: [String: Any] = [
    "interrupt": "mentions", "pausedUntil": NSNull(),
    "needsYou": ["inApp": true, "browser": true], "updates": ["inApp": true, "browser": false],
    "browserAllAsks": false, "quietHours": ["start": "22:00", "end": "08:00"],
    "timeZone": "America/New_York", "lockScreenDetail": false,
  ]

  @Test("push levels leave asks in Needs you and other activity in Updates")
  func pushCopy() {
    #expect(NotifyLevel.summary == "Controls what sends push notifications. Asks show in Inbox > Needs you; @-mentions, replies, and shares show in Updates.")
    #expect(NotifyLevel.displayOrder.map(\.detail) == [
      "Asks, @-mentions, replies in threads I'm part of, and shares.",
      "Asks, and when a person or agent @-mentions you. Other replies and shares stay silent in Updates.",
      "No push notifications. Asks still show in Inbox > Needs you; @-mentions, replies, and shares stay in Updates.",
    ])
  }

  @Test("decode, labels and PUT body keep quietHours")
  func roundTrip() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: prefsJSON))
    var none = prefsJSON
    none["quietHours"] = NSNull()
    none["interrupt"] = "everything"
    t.enqueue(.init(json: none))
    let api = try await client(t)
    var prefs = try await api.notificationPrefs()
    #expect(prefs.level == .mentions)
    #expect(prefs.quietHoursLabel() == "10:00 PM - 8:00 AM")
    prefs.interrupt = "everything"
    prefs.quietHours = nil
    let saved = try await api.updateNotificationPrefs(prefs)
    #expect(saved.level == .everything)
    #expect(saved.quietHoursLabel() == "Off")
    let body = json(t.requests[1])
    #expect(t.requests[1].method == "PUT")
    #expect(body.keys.contains("quietHours"))
    #expect(body["quietHours"] is NSNull)
    #expect(body["pausedUntil"] == nil)
    // The default is the middle row in Studio v4.
    #expect(NotifyLevel.displayOrder == [.everything, .mentions, .none])
    #expect(NotifyLevel.displayOrder.map(\.title)
      == ["Everything for me", "Asks and @-mentions", "Nothing (Inbox only)"])
    #expect(Set(NotifyLevel.displayOrder) == Set(NotifyLevel.allCases))
  }
}

@Suite("Settings model")
@MainActor
struct SettingsModelTests {
  @Test("loads prefs and treats a registered device as on")
  func load() async throws {
    let source = DemoDataSource()
    let m = SettingsModel(source: source)
    await m.load(systemAuthorized: true)
    #expect(m.prefs?.level == .mentions)
    #expect(m.push == .notDetermined)
    await m.register(token: Data(repeating: 0xAB, count: 32), bundleId: "app.openartifacts.ios", label: "iPhone", installationId: nil, isDebug: true)
    #expect(m.push == .on)
    #expect(m.pushPill.text == "On")
    #expect(m.headerPill?.text == "APNs Active")
    await m.load(systemAuthorized: true)
    #expect(m.push == .on)
    #expect(m.deviceCount == 1)
  }

  @Test("iOS-level off wins, and a bad token never reaches the server")
  func systemOff() async {
    let m = SettingsModel(source: DemoDataSource())
    await m.load(systemAuthorized: false)
    #expect(m.push == .systemOff)
    await m.register(token: Data([1, 2]), bundleId: "a.b", label: nil, installationId: nil, isDebug: true)
    #expect(m.push == .failed("iOS gave an invalid device token."))
  }

  @Test("flag off shows Not available")
  func unavailable() async throws {
    let t = MockHTTPTransport()
    t.respond(to: "/api/v1/me/push/apns", with: .init(json: ["error": "not_found"], statusCode: 404))
    t.respond(to: "/api/v1/me/notification-prefs", with: .init(json: PrefsTests().prefsJSON))
    let m = SettingsModel(source: try await client(t))
    await m.load(systemAuthorized: true)
    #expect(m.push == .unavailable)
    #expect(m.pushPill.text == "Not available")
    await m.register(token: Data(repeating: 1, count: 32), bundleId: "a.b", label: nil, installationId: nil, isDebug: false)
    #expect(m.push == .unavailable)
  }

  @Test("changing the level saves, and rolls back on failure")
  func level() async throws {
    let source = DemoDataSource()
    let m = SettingsModel(source: source)
    await m.load(systemAuthorized: nil)
    await m.setLevel(.everything)
    #expect(m.prefs?.level == .everything)
    #expect(try await source.notificationPrefs().level == .everything)

    let t = MockHTTPTransport()
    t.respond(to: "/api/v1/me/notification-prefs", with: .init(json: PrefsTests().prefsJSON))
    t.respond(to: "/api/v1/me/push/apns", with: .init(json: ["items": [] as [Any]]))
    let failing = SettingsModel(source: try await client(t))
    await failing.load(systemAuthorized: nil)
    t.respond(to: "/api/v1/me/notification-prefs", with: .init(json: [:] as [String: Any], statusCode: 500))
    await failing.setLevel(.none)
    #expect(failing.prefs?.level == .mentions)
    #expect(failing.prefsError != nil)
  }
}

// MARK: - Dictation

@Suite("Voice-to-Comment dictation")
struct DictationTests {
  @Test("permission, live transcript, stop to edit; never posts on its own")
  func flow() {
    var d = DictationState()
    d.begin(base: "Re slide 4:")
    #expect(d.phase == .requestingPermission)
    #expect(!d.canPost)
    d.partial("ignored before permission")
    #expect(d.text == "Re slide 4:")
    d.permission(granted: true)
    #expect(d.isListening)
    d.partial("highlight the 2.8x")
    d.partial("highlight the 2.8x conversion rate")
    #expect(d.text == "Re slide 4: highlight the 2.8x conversion rate")
    #expect(!d.canPost)
    d.tick(6.7)
    #expect(d.elapsedLabel == "0:06")
    d.stop()
    #expect(d.phase == .review)
    #expect(d.canPost)
    d.text += " Thanks."
    d.partial("late result")
    #expect(d.text.hasSuffix("Thanks."))
  }

  @Test("dictate more keeps the edited text as the base")
  func resume() {
    var d = DictationState()
    d.begin(base: "")
    d.permission(granted: true)
    d.partial("first")
    d.stop()
    d.text = "first, edited"
    d.resume()
    d.permission(granted: true)
    d.partial("second")
    #expect(d.text == "first, edited second")
  }

  @Test("denied offers type instead; cancel restores the draft")
  func deniedAndCancel() {
    var d = DictationState()
    d.begin(base: "draft")
    d.permission(granted: false)
    #expect(d.phase == .denied)
    d.typeInstead()
    #expect(d.phase == .review)
    #expect(d.text == "draft")
    #expect(d.cancel() == "draft")
    #expect(d.phase == .idle)
    #expect(d.text == "")
  }

  @Test("waveform keeps the last seven levels, clamped")
  func levels() {
    var d = DictationState()
    d.begin(base: "")
    d.level(0.5)
    #expect(d.levels.allSatisfy { $0 == 0 })
    d.permission(granted: true)
    for v in [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 2.0] { d.level(v) }
    #expect(d.levels == [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 1.0])
    #expect(d.barHeights.last == 28)
    #expect(DictationState.normalizedLevel(decibels: -60) == 0)
    #expect(DictationState.normalizedLevel(decibels: -30) == 0.5)
    #expect(DictationState.normalizedLevel(decibels: 3) == 1)
    #expect(DictationState.normalizedLevel(decibels: -.infinity) == 0)
  }

  @Test("mention chips prefix once, also while listening")
  func mentions() {
    var d = DictationState()
    d.begin(base: "")
    d.permission(granted: true)
    d.partial("add a note")
    d.mention("Product")
    #expect(d.text == "@Product add a note")
    d.partial("add a note on timing")
    #expect(d.text == "@Product add a note on timing")
    d.mention("Product")
    #expect(d.text == "@Product add a note on timing")
    d.stop()
    d.mention("Design")
    #expect(d.text == "@Design @Product add a note on timing")
  }

  @Test("recognizer failure is shown, not posted")
  func failure() {
    var d = DictationState()
    d.begin(base: "x")
    d.permission(granted: true)
    d.fail("Speech recognition isn't available right now.")
    #expect(d.phase == .failed("Speech recognition isn't available right now."))
  }
}

@Suite("Reader mention chips")
@MainActor
struct MentionChipTests {
  @Test("agents on the page's threads, in order, once each")
  func agents() async {
    let m = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: DemoDataSource())
    await m.load()
    #expect(m.mentionableAgents == ["Product", "Design", "Manager"])
  }
}

@Suite("#4498 review fixes")
struct Slice4ReviewFixTests {
  @Test("file names never double their extension")
  func filenames() {
    #expect(ShareComposer.filename(suggested: "Contract.pdf", ext: "pdf", fallback: "Shared.pdf") == "Contract.pdf")
    #expect(ShareComposer.filename(suggested: "IMG_1234.HEIC", ext: "jpg", fallback: "Photo.jpg") == "IMG_1234.jpg")
    #expect(ShareComposer.filename(suggested: "Notes", ext: "md", fallback: "Shared.md") == "Notes.md")
    #expect(ShareComposer.filename(suggested: "Notes", ext: nil, fallback: "Shared.md") == "Notes")
    #expect(ShareComposer.filename(suggested: "  ", ext: "pdf", fallback: "Shared.pdf") == "Shared.pdf")
    #expect(ShareComposer.filename(suggested: nil, ext: "png", fallback: "Photo.png") == "Photo.png")
    #expect(ShareComposer.filename(suggested: "a.", ext: "png", fallback: "x") == "a.png")
    #expect(ShareComposer.filename(suggested: ".", ext: "png", fallback: "Photo.png") == "Photo.png")
  }

  @Test("oversized files are refused before reading")
  func sizeGuard() throws {
    try ShareComposer.checkSize(nil)
    try ShareComposer.checkSize(ShareComposer.maxUploadBytes)
    #expect(throws: ShareError.tooLarge(limitMB: 25)) { try ShareComposer.checkSize(200 * 1024 * 1024) }
  }

  @Test("an attachment's note goes on the parent page")
  func attachNoteOnParent() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["uploadId": "u1", "artifactId": "a7", "url": "https://test.open-artifacts.app/u", "expiresAt": "x"], statusCode: 201))
    t.enqueue(.init(data: Data(), statusCode: 204))
    t.enqueue(.init(json: ["id": "a7", "version": 1, "url": "https://test.open-artifacts.app/a/a7", "title": "T"], statusCode: 201))
    t.enqueue(.init(json: ["id": "t1"], statusCode: 201))
    let api = try await client(t)
    _ = try await ShareService.save(
      .text("Terms"), to: .init(mode: .attach(toArtifactId: "p1")), note: "@Product summarize terms", using: api
    )
    #expect(t.requests.last?.url.path == "/api/v1/artifacts/p1/comments")
  }

  @Test("a recognizer error with nothing heard fails; with words it goes to review")
  func recognizerEnded() {
    var empty = DictationState()
    empty.begin(base: "draft")
    empty.permission(granted: true)
    empty.recognizerEnded(error: true)
    #expect(empty.phase == .failed("No speech was transcribed. Check your connection and try again, or type instead."))
    empty.typeInstead()
    #expect(empty.text == "draft")

    var heard = DictationState()
    heard.begin(base: "")
    heard.permission(granted: true)
    heard.partial("hello")
    heard.recognizerEnded(error: true)
    #expect(heard.phase == .review)
    #expect(heard.text == "hello")

    var finished = DictationState()
    finished.begin(base: "")
    finished.permission(granted: true)
    finished.recognizerEnded(error: false)
    #expect(finished.phase == .review)

    var idle = DictationState()
    idle.recognizerEnded(error: true)
    #expect(idle.phase == .idle)
  }
}
