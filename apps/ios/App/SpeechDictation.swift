import Foundation
import OpenArtifactsCore

#if canImport(UIKit)
import AVFoundation
import os
import Speech
import UIKit

enum SpeechAuthorization: Sendable, Equatable {
  case authorized
  case microphoneDenied
  case speechDenied
  case speechRestricted

  var deniedReason: DictationState.DeniedReason? {
    switch self {
    case .authorized: nil
    case .microphoneDenied: .microphone
    case .speechDenied: .speech
    case .speechRestricted: .restricted
    }
  }
}

enum SpeechErrorKind: Sendable, Equatable {
  case noSpeechDetected
  case cancelled
  case networkUnavailable
  case restrictedOrDisabled
  case timeLimitReached
  case other

  static func classify(_ error: any Error, elapsed: TimeInterval = 0) -> Self {
    let ns = error as NSError
    let domain = ns.domain
    let code = ns.code

    if domain == "kAFAssistantErrorDomain" {
      switch code {
      case 1110: return .noSpeechDetected
      case 216: return .cancelled
      case 1700: return .restrictedOrDisabled
      case 203 where elapsed >= 55: return .timeLimitReached
      case 4, 209, 1101, 1107: return elapsed >= 55 ? .timeLimitReached : .networkUnavailable
      default: return elapsed >= 55 ? .timeLimitReached : .other
      }
    }

    if domain == "kLSRErrorDomain" {
      switch code {
      case 301: return .cancelled
      case 201: return .restrictedOrDisabled
      case 102: return .networkUnavailable
      default: return elapsed >= 55 ? .timeLimitReached : .other
      }
    }

    if domain == NSURLErrorDomain {
      if code == NSURLErrorCancelled { return .cancelled }
      return .networkUnavailable
    }

    return elapsed >= 55 ? .timeLimitReached : .other
  }
}

enum SpeechRecognitionAvailability: Sendable, Equatable {
  case onDevice
  case serverFallbackRequired
  case unavailable
}

enum VoiceNoticeKind: Sendable, Equatable {
  case info
  case silence
  case interrupted
}

enum SpeechInputEvent: Sendable {
  case result(text: String?, isFinal: Bool, error: (any Error)?)
  case interrupted(notice: String)
}

@MainActor
protocol SpeechInput: AnyObject {
  var recognitionAvailability: SpeechRecognitionAvailability { get }
  func authorizationStatus() -> SpeechAuthorization?
  func authorize() async -> SpeechAuthorization
  func start(allowNetworkFallback: Bool,
             level: @escaping @MainActor (Double) -> Void,
             event: @escaping @MainActor (SpeechInputEvent) -> Void) throws
  func start(level: @escaping @MainActor (Double) -> Void,
             event: @escaping @MainActor (SpeechInputEvent) -> Void) throws
  func endAudio()
  func cancel()
}

extension SpeechInput {
  var recognitionAvailability: SpeechRecognitionAvailability { .onDevice }

  func start(allowNetworkFallback: Bool,
             level: @escaping @MainActor (Double) -> Void,
             event: @escaping @MainActor (SpeechInputEvent) -> Void) throws {
    try start(level: level, event: event)
  }
}

/// Live dictation only fills the draft. Posting requires an explicit tap.
@MainActor
@Observable
final class SpeechDictation {
  var state = DictationState()
  private(set) var isFinishing = false
  private(set) var awaitingPermissionPrompt = false
  private(set) var awaitingNetworkFallback = false
  private(set) var noticeKind: VoiceNoticeKind = .info

  private let input: any SpeechInput
  private let finalTimeout: Duration
  private var clock: Task<Void, Never>?
  private var finishing: CheckedContinuation<Bool, Never>?
  private var timeout: Task<Void, Never>?
  private var runId = 0
  private var allowNetworkFallback = false

  init(input: any SpeechInput = AppleSpeechInput(), finalTimeout: Duration = .seconds(2)) {
    self.input = input
    self.finalTimeout = finalTimeout
  }

  /// Prepare dictation on sheet appear. When microphone or speech permission is
  /// undetermined (`authorizationStatus() == nil`), pause on the in-context
  /// explanation card (`Continue` / `Type instead`) instead of auto-triggering
  /// the OS system prompt.
  func prepare(base: String) async {
    teardown()
    noticeKind = .info
    awaitingPermissionPrompt = false
    awaitingNetworkFallback = false
    state.begin(base: base)
    #if DEBUG
    if LaunchOptions.demoMode { return playDemo() }
    #endif
    switch input.authorizationStatus() {
    case nil:
      awaitingPermissionPrompt = true
    case .authorized:
      await listen()
    case .microphoneDenied:
      state.permission(granted: false, reason: .microphone)
    case .speechDenied:
      state.permission(granted: false, reason: .speech)
    case .speechRestricted:
      state.permission(granted: false, reason: .restricted)
    }
  }

  /// Continue from the in-context permission explanation to request OS access
  /// and start dictation.
  func confirmPermissionPrompt() async {
    guard awaitingPermissionPrompt else { return }
    awaitingPermissionPrompt = false
    #if DEBUG
    if LaunchOptions.demoMode {
      state.permission(granted: true)
      state.partial("@Product highlight the 2.8x conversion rate in Slide 4 and add a quick note on iPhone beta timing.")
      for v in [1.0, 13, 6, 17, 3, 11, 0] { state.level(v / 19) }
      state.tick(6)
      return
    }
    #endif
    await listen()
  }

  /// Start (or restart) dictation on top of `base`.
  func start(base: String) async {
    teardown()
    noticeKind = .info
    awaitingPermissionPrompt = false
    awaitingNetworkFallback = false
    state.begin(base: base)
    #if DEBUG
    if LaunchOptions.demoMode { return playDemo() }
    #endif
    await listen()
  }

  #if DEBUG
  /// Demo screenshots: the DoR's dictation states without a microphone
  /// (`-OADemoScreen voice|voice-permission|voice-fallback|voice-listening-empty|voice-listening-long|voice-finishing|voice-review|voice-denied|voice-interrupted|voice-silence`).
  private func playDemo() {
    let screen = LaunchOptions.demoScreen
    if screen == "voice-permission" || screen == "m1-permission" {
      awaitingPermissionPrompt = true
      return
    }
    if screen == "voice-fallback" {
      state.begin(base: "Keep the December cohort in the renewal chart.")
      awaitingNetworkFallback = true
      return
    }
    guard screen != "voice-denied" else {
      state.permission(granted: false, reason: .microphone)
      return
    }
    state.permission(granted: true)
    if screen == "voice-listening-empty" {
      for v in [0.0, 2, 1, 3, 1, 2, 0] { state.level(v / 19) }
      state.tick(1)
      return
    }
    if screen == "voice-listening-long" {
      state.partial(
        "@Product highlight the 2.8x conversion rate in Slide 4, compare Q3 and Q4 enterprise renewal cohorts side by side, call out the self-serve upgrade lag in December, note our iPhone beta rollout schedule for next Friday, and confirm the final line stays visible."
      )
      for v in [1.0, 13, 6, 17, 3, 11, 0] { state.level(v / 19) }
      state.tick(18)
      return
    }
    if screen == "voice-finishing" {
      state.partial("@Product highlight the 2.8x conversion rate in Slide 4.")
      state.tick(6)
      isFinishing = true
      return
    }
    if screen == "voice-interrupted" {
      state.partial("Keep the December cohort in the renewal chart.")
      noticeKind = .interrupted
      state.stop(notice: "Dictation interrupted. Your draft is saved.")
      return
    }
    if screen == "voice-silence" {
      state.partial("Keep the December cohort in the renewal chart.")
      noticeKind = .silence
      state.stop(notice: "Your draft is still here. Try again or type your comment.")
      return
    }
    if screen.hasPrefix("m1-") {
      state.partial("Add the renewal chart and link the December cohort.")
      state.tick(6)
      if screen == "m1-review" { state.stop() }
      if screen == "m1-voicefail" { state.fail("Dictation stopped. Check microphone and speech access or finish typing.") }
      return
    }
    state.partial("@Product highlight the 2.8x conversion rate in Slide 4 and add a quick note on iPhone beta timing.")
    // The DoR's bar heights: 10, 22, 15, 26, 12, 20, 9 (9 + 19 * level).
    for v in [1.0, 13, 6, 17, 3, 11, 0] { state.level(v / 19) }
    state.tick(6)
    if screen == "voice-review" { state.stop() }
  }
  #endif

  /// "Dictate more" from review.
  func resume() async {
    teardown()
    noticeKind = .info
    awaitingPermissionPrompt = false
    awaitingNetworkFallback = false
    state.resume()
    #if DEBUG
    if LaunchOptions.demoMode { state.permission(granted: true); return }
    #endif
    await listen()
  }

  /// Acknowledge Apple online speech processing when on-device recognition is
  /// unavailable, then start capturing audio.
  func confirmNetworkFallback() async {
    guard awaitingNetworkFallback else { return }
    allowNetworkFallback = true
    awaitingNetworkFallback = false
    #if DEBUG
    if LaunchOptions.demoMode {
      state.permission(granted: true)
      state.tick(1)
      return
    }
    #endif
    runId += 1
    beginAudioCapture(run: runId)
  }

  /// Stop capturing immediately on audio interruption, route change, or app
  /// backgrounding. Always preserves the partial transcript in editable review
  /// and never auto-sends even if finalization was in flight.
  func handleInterruption(notice: String = "Dictation interrupted. Your draft is saved.") {
    guard state.isListening else { return }
    noticeKind = .interrupted
    state.stop(notice: notice)
    teardown(completed: false)
  }

  /// Re-check permissions when returning from iOS Settings after a denial.
  func recheckIfDenied(base: String) async {
    guard state.phase == .denied else { return }
    #if DEBUG
    if LaunchOptions.demoMode { return }
    #endif
    let status = input.authorizationStatus()
    if status == .authorized || status == nil || status?.deniedReason != state.deniedReason {
      await start(base: base)
    }
  }

  private func listen() async {
    runId += 1
    let run = runId
    let authorization = await input.authorize()
    guard !Task.isCancelled, runId == run else { return }
    guard authorization == .authorized else {
      state.permission(granted: false, reason: authorization.deniedReason)
      return
    }
    if input.recognitionAvailability == .serverFallbackRequired && !allowNetworkFallback {
      awaitingNetworkFallback = true
      return
    }
    beginAudioCapture(run: run)
  }

  private func beginAudioCapture(run: Int) {
    state.permission(granted: true, reason: nil)
    do {
      try input.start(allowNetworkFallback: allowNetworkFallback) { [weak self] level in
        guard let self, self.runId == run else { return }
        self.state.level(level)
      } event: { [weak self] event in
        guard let self, self.runId == run else { return }
        self.handle(event)
      }
    } catch {
      teardown()
      if error is AppleSpeechInput.Unavailable {
        state.fail("Speech recognition is unavailable. Check your connection and Dictation language in Settings, or type instead.")
      } else {
        state.fail("Couldn’t start the microphone. Close other recording apps and try again, or type instead.")
      }
      return
    }

    let started = ContinuousClock.now
    clock = Task { [weak self] in
      while !Task.isCancelled {
        do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
        guard let self, self.runId == run else { return }
        let elapsed = ContinuousClock.now - started
        self.state.tick(Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18)
      }
    }
  }

  private func handle(_ event: SpeechInputEvent) {
    switch event {
    case .interrupted(let notice):
      handleInterruption(notice: notice)
    case .result(let text, let isFinal, let error):
      if let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        state.partial(text)
      }
      if isFinal || error != nil {
        finish(error: error)
      }
    }
  }

  /// Stop capturing immediately, but keep the recognition task alive for the
  /// last words. Only the original tap may proceed to edit or send.
  /// Pass `requireTranscript: true` for "Send now" so an empty run never sends
  /// a pre-existing draft, while "Stop & edit" always transitions cleanly to review.
  func stop(requireTranscript: Bool = false) async -> Bool {
    guard state.isListening, !isFinishing else { return false }
    #if DEBUG
    if LaunchOptions.demoMode {
      noticeKind = .info
      state.stop()
      return !requireTranscript || !state.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    #endif
    clock?.cancel()
    clock = nil
    isFinishing = true
    let completed = await withCheckedContinuation { continuation in
      finishing = continuation
      timeout = Task { [weak self, finalTimeout] in
        do { try await Task.sleep(for: finalTimeout) } catch { return }
        self?.finish()
      }
      input.endAudio()
    }
    guard completed, state.phase == .review, !Task.isCancelled else { return false }
    if requireTranscript {
      return !state.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    return true
  }

  private func finish(error: (any Error)? = nil, notice: String? = nil) {
    guard state.isListening else { return }
    let userStopped = isFinishing
    let hasTranscript = !state.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

    if userStopped {
      noticeKind = .info
      state.stop(notice: notice)
      teardown(completed: state.phase == .review)
      return
    }

    if let error {
      switch SpeechErrorKind.classify(error, elapsed: state.elapsed) {
      case .noSpeechDetected:
        noticeKind = .silence
        let note = hasTranscript
          ? "Dictation paused after silence. Review your transcript or record again."
          : "No speech detected. Your draft is still here. Tap Record again to dictate or type below."
        state.stop(notice: notice ?? note)
      case .timeLimitReached:
        if hasTranscript {
          noticeKind = .info
          state.stop(notice: notice ?? "Reached the 60-second dictation limit. Review your transcript or record again to add more.")
        } else {
          noticeKind = .info
          state.recognizerEnded(
            error: true,
            message: "Reached the 60-second dictation limit. Tap Record again to continue, or type instead."
          )
        }
      case .networkUnavailable:
        if hasTranscript {
          noticeKind = .interrupted
          state.stop(notice: notice ?? "Connection interrupted. Review what was captured or record again.")
        } else {
          noticeKind = .info
          state.recognizerEnded(
            error: true,
            message: "Speech recognition needs a network connection or downloaded dictation language. Check your connection and try again, or type instead."
          )
        }
      case .restrictedOrDisabled:
        if hasTranscript {
          noticeKind = .interrupted
          state.stop(notice: notice ?? "Speech recognition stopped because Dictation is turned off or restricted in Settings.")
        } else {
          noticeKind = .info
          state.recognizerEnded(
            error: true,
            message: "Speech recognition is turned off or restricted in iOS Settings. Enable Dictation in Settings, or type instead."
          )
        }
      case .cancelled:
        if hasTranscript {
          noticeKind = .info
          state.stop(notice: notice)
        } else {
          noticeKind = .info
          state.recognizerEnded(
            error: true,
            message: "Dictation stopped. Tap Record again, or type instead."
          )
        }
      case .other:
        if hasTranscript {
          noticeKind = .interrupted
          state.stop(notice: notice ?? "Dictation stopped early. Review what was captured or record again.")
        } else {
          noticeKind = .info
          state.recognizerEnded(
            error: true,
            message: "Speech recognition couldn't finish. Check your connection and try again, or type instead."
          )
        }
      }
    } else {
      noticeKind = .info
      state.stop(notice: notice)
    }
    teardown(completed: state.phase == .review)
  }

  func cancel() -> String {
    awaitingPermissionPrompt = false
    awaitingNetworkFallback = false
    noticeKind = .info
    teardown()
    return state.cancel()
  }

  func typeInstead() {
    awaitingPermissionPrompt = false
    awaitingNetworkFallback = false
    noticeKind = .info
    teardown()
    state.typeInstead()
  }

  private func teardown(completed: Bool = false) {
    runId += 1
    clock?.cancel()
    clock = nil
    timeout?.cancel()
    timeout = nil
    input.cancel()
    isFinishing = false
    finishing?.resume(returning: completed)
    finishing = nil
  }

  static func openSystemSettings() {
    if let url = URL(string: UIApplication.openSettingsURLString) {
      UIApplication.shared.open(url)
    }
  }
}

@MainActor
final class AppleSpeechInput: SpeechInput {
  struct Unavailable: Error {}

  private var engine: AVAudioEngine?
  private var recognizer: SFSpeechRecognizer?
  private var tap: AudioTap?
  private var task: SFSpeechRecognitionTask?
  private var tapInstalled = false
  private var sessionActive = false
  private var observers: [NotificationToken] = []
  private var runToken = 0

  func authorizationStatus() -> SpeechAuthorization? {
    let speech = SFSpeechRecognizer.authorizationStatus()
    let mic = AVAudioApplication.shared.recordPermission
    if speech == .authorized && mic == .granted { return .authorized }
    if speech == .restricted { return .speechRestricted }
    if speech == .denied { return .speechDenied }
    if mic == .denied { return .microphoneDenied }
    return nil
  }

  func authorize() async -> SpeechAuthorization {
    let speech = await Self.requestSpeechAuthorization()
    guard !Task.isCancelled else { return .speechDenied }
    switch speech {
    case .authorized:
      break
    case .restricted:
      return .speechRestricted
    case .denied, .notDetermined:
      return .speechDenied
    @unknown default:
      return .speechDenied
    }
    let micGranted = await AVAudioApplication.requestRecordPermission()
    guard !Task.isCancelled else { return .microphoneDenied }
    return micGranted ? .authorized : .microphoneDenied
  }

  static func locales(current: Locale, preferred: [String], supported: Set<Locale>) -> [Locale] {
    let choices = supported.sorted { $0.identifier < $1.identifier }
    var result: [Locale] = []
    for locale in [current] + (preferred + ["en-US"]).map({ Locale(identifier: $0) }) {
      // Ignore user overrides (calendar, numbering system) and region separators.
      let match = choices.first { $0.language == locale.language }
        ?? choices.first { $0.language.isEquivalent(to: locale.language) }
      if let match, !result.contains(match) { result.append(match) }
    }
    return result
  }

  var recognitionAvailability: SpeechRecognitionAvailability {
    let locales = Self.locales(current: .current, preferred: Locale.preferredLanguages,
                               supported: SFSpeechRecognizer.supportedLocales())
    guard let recognizer = locales.lazy.compactMap({ SFSpeechRecognizer(locale: $0) })
      .first(where: { $0.isAvailable }) else {
      return .unavailable
    }
    return recognizer.supportsOnDeviceRecognition ? .onDevice : .serverFallbackRequired
  }

  func start(level: @escaping @MainActor (Double) -> Void,
             event: @escaping @MainActor (SpeechInputEvent) -> Void) throws {
    try start(allowNetworkFallback: false, level: level, event: event)
  }

  func start(allowNetworkFallback: Bool,
             level: @escaping @MainActor (Double) -> Void,
             event: @escaping @MainActor (SpeechInputEvent) -> Void) throws {
    cancel()
    runToken += 1
    let token = runToken

    let locales = Self.locales(current: .current, preferred: Locale.preferredLanguages,
                               supported: SFSpeechRecognizer.supportedLocales())
    guard let recognizer = locales.lazy.compactMap({ SFSpeechRecognizer(locale: $0) })
      .first(where: { $0.isAvailable }) else { throw Unavailable() }

    do {
      self.recognizer = recognizer
      let session = AVAudioSession.sharedInstance()
      #if compiler(>=6.2)
      let bluetooth: AVAudioSession.CategoryOptions = .allowBluetoothHFP
      #else
      let bluetooth: AVAudioSession.CategoryOptions = .allowBluetooth
      #endif
      try session.setCategory(
        .playAndRecord,
        mode: .spokenAudio,
        options: [bluetooth, .duckOthers, .defaultToSpeaker]
      )
      try session.setActive(true)
      sessionActive = true

      let request = SFSpeechAudioBufferRecognitionRequest()
      request.shouldReportPartialResults = true
      request.addsPunctuation = true
      // Prefer on-device recognition when supported; only fall back to Apple's
      // online service after explicit user confirmation.
      request.requiresOnDeviceRecognition = !allowNetworkFallback && recognizer.supportsOnDeviceRecognition

      // Use a fresh AVAudioEngine per recording run so stale hardware graphs
      // across Bluetooth/AirPods route changes never crash installTap.
      let engine = AVAudioEngine()
      self.engine = engine
      let input = engine.inputNode
      let format = input.outputFormat(forBus: 0)
      guard format.sampleRate > 0, format.channelCount > 0 else {
        throw CocoaError(.featureUnsupported)
      }
      input.removeTap(onBus: 0)
      let tap = AudioTap(sink: request) { value in
        Task { @MainActor in level(value) }
      }
      self.tap = tap
      // Mark `@Sendable` explicitly so Swift 6 (SE-0423) never injects a
      // `@MainActor` runtime queue assertion on CoreAudio's real-time IO thread.
      input.installTap(onBus: 0, bufferSize: 1024, format: nil) { @Sendable buffer, when in
        tap.tap(buffer, when)
      }
      tapInstalled = true
      engine.prepare()
      try engine.start()

      installObservers(for: engine, session: session, token: token, event: event)

      task = recognizer.recognitionTask(with: request) { @Sendable [weak self] response, error in
        let text = response?.bestTranscription.formattedString
        let isFinal = response?.isFinal ?? false
        guard let self else { return }
        Task { @MainActor [weak self] in
          guard let self, self.runToken == token else { return }
          event(.result(text: text, isFinal: isFinal, error: error))
        }
      }
    } catch {
      cancel()
      throw error
    }
  }

  func endAudio() {
    removeObservers()
    if let engine {
      if engine.isRunning { engine.stop() }
      if tapInstalled {
        engine.inputNode.removeTap(onBus: 0)
        tapInstalled = false
      }
    }
    tap?.endAudio()
    tap = nil
    // Keep AVAudioSession active until cancel() after finalization so
    // SFSpeechRecognitionTask can flush trailing words cleanly.
  }

  func cancel() {
    runToken += 1
    endAudio()
    task?.cancel()
    task = nil
    engine?.reset()
    engine = nil
    recognizer = nil
    if sessionActive {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
      sessionActive = false
    }
  }

  private func installObservers(
    for engine: AVAudioEngine,
    session: AVAudioSession,
    token: Int,
    event: @escaping @MainActor (SpeechInputEvent) -> Void
  ) {
    removeObservers()
    let center = NotificationCenter.default

    let interruption = center.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: session,
      queue: nil
    ) { @Sendable [weak self] notification in
      guard let typeRaw = (notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue,
            let type = AVAudioSession.InterruptionType(rawValue: typeRaw),
            type == .began,
            let self else { return }
      Task { @MainActor [weak self] in
        guard let self, self.runToken == token, self.tap != nil else { return }
        event(.interrupted(notice: "Dictation paused because audio was interrupted. Review your transcript or record again."))
      }
    }

    let routeChange = center.addObserver(
      forName: AVAudioSession.routeChangeNotification,
      object: session,
      queue: nil
    ) { @Sendable [weak self] notification in
      guard let reasonRaw = (notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? NSNumber)?.uintValue,
            let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw),
            let self else { return }
      switch reason {
      case .oldDeviceUnavailable, .newDeviceAvailable, .noSuitableRouteForCategory, .wakeFromSleep:
        Task { @MainActor [weak self] in
          guard let self, self.runToken == token, self.tap != nil else { return }
          event(.interrupted(notice: "Audio device changed. Review your transcript or record again."))
        }
      default:
        break
      }
    }

    let engineConfig = center.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: nil
    ) { @Sendable [weak self] _ in
      guard let self else { return }
      // Hop off AVAudioEngine's internal queue before touching the engine.
      Task { @MainActor [weak self] in
        guard let self, self.runToken == token, self.tap != nil else { return }
        event(.interrupted(notice: "Audio input changed. Review your transcript or record again."))
      }
    }

    let mediaReset = center.addObserver(
      forName: AVAudioSession.mediaServicesWereResetNotification,
      object: session,
      queue: nil
    ) { @Sendable [weak self] _ in
      guard let self else { return }
      Task { @MainActor [weak self] in
        guard let self, self.runToken == token, self.tap != nil else { return }
        event(.interrupted(notice: "Audio services restarted. Review your transcript or record again."))
      }
    }

    observers = [
      NotificationToken(interruption),
      NotificationToken(routeChange),
      NotificationToken(engineConfig),
      NotificationToken(mediaReset),
    ]
  }

  private func removeObservers() {
    for token in observers { token.remove() }
    observers.removeAll()
  }

  private nonisolated static func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
    await withCheckedContinuation { (c: CheckedContinuation<SFSpeechRecognizerAuthorizationStatus, Never>) in
      // TCC can invoke this callback on a background queue.
      SFSpeechRecognizer.requestAuthorization { @Sendable status in
        c.resume(returning: status)
      }
    }
  }
}

/// RAII wrapper so NotificationCenter observers are removed both on explicit
/// teardown and automatically on deinit without violating Swift 6 isolation.
private final class NotificationToken: @unchecked Sendable {
  private let observer: OSAllocatedUnfairLock<(any NSObjectProtocol)?>

  init(_ observer: any NSObjectProtocol) {
    self.observer = OSAllocatedUnfairLock(uncheckedState: observer)
  }

  func remove() {
    let token = observer.withLockUnchecked { current -> (any NSObjectProtocol)? in
      defer { current = nil }
      return current
    }
    if let token {
      NotificationCenter.default.removeObserver(token)
    }
  }

  deinit {
    remove()
  }
}

protocol AudioBufferSink: AnyObject {
  func appendAudio(_ buffer: AVAudioPCMBuffer)
  func finishAudio()
}

extension SFSpeechAudioBufferRecognitionRequest: AudioBufferSink {
  func appendAudio(_ buffer: AVAudioPCMBuffer) { append(buffer) }
  func finishAudio() { endAudio() }
}

/// The audio-thread tap: feeds the recognizer and reports a 0...1 level.
/// Synchronized with an unfair lock so an in-flight CoreAudio callback can
/// never call `append` concurrently with or after `endAudio`.
final class AudioTap: @unchecked Sendable {
  private struct State {
    var sink: (any AudioBufferSink)?
    var ended = false
    var lastReport = DispatchTime.now()
  }

  private let state: OSAllocatedUnfairLock<State>
  private let onLevel: @Sendable (Double) -> Void

  init(sink: any AudioBufferSink, onLevel: @escaping @Sendable (Double) -> Void) {
    self.state = OSAllocatedUnfairLock(uncheckedState: State(sink: sink))
    self.onLevel = onLevel
  }

  @discardableResult
  func handle(_ buffer: AVAudioPCMBuffer, _ when: AVAudioTime?) -> Bool {
    let (appended, shouldReport): (Bool, Bool) = state.withLockUnchecked { state in
      guard !state.ended, let sink = state.sink else { return (false, false) }
      sink.appendAudio(buffer)
      let now = DispatchTime.now()
      if now.uptimeNanoseconds - state.lastReport.uptimeNanoseconds > 80_000_000 {
        state.lastReport = now
        return (true, true)
      }
      return (true, false)
    }
    if shouldReport, let db = Self.decibels(of: buffer) {
      onLevel(DictationState.normalizedLevel(decibels: db))
    }
    return appended
  }

  func tap(_ buffer: AVAudioPCMBuffer, _ when: AVAudioTime) {
    _ = handle(buffer, when)
  }

  func endAudio() {
    state.withLockUnchecked { state in
      guard !state.ended else { return }
      state.ended = true
      let sink = state.sink
      state.sink = nil
      sink?.finishAudio()
    }
  }

  private static func decibels(of buffer: AVAudioPCMBuffer) -> Double? {
    let count = Int(buffer.frameLength)
    guard count > 0 else { return nil }
    if let samples = buffer.floatChannelData?[0] {
      var sum: Double = 0
      for i in 0..<count {
        let sample = Double(samples[i])
        sum += sample * sample
      }
      let meanSquare = sum / Double(count)
      return meanSquare > 0 ? 10 * log10(meanSquare) : -.infinity
    }
    if let samples = buffer.int16ChannelData?[0] {
      var sum: Double = 0
      let scale = Double(Int16.max)
      for i in 0..<count {
        let sample = Double(samples[i]) / scale
        sum += sample * sample
      }
      let meanSquare = sum / Double(count)
      return meanSquare > 0 ? 10 * log10(meanSquare) : -.infinity
    }
    return nil
  }
}
#endif
