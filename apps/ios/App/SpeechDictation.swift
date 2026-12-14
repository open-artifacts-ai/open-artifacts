import Foundation
import OpenArtifactsCore

#if canImport(UIKit)
import AVFoundation
import Speech
import UIKit

@MainActor
protocol SpeechInput: AnyObject {
  func authorize() async -> Bool
  func start(level: @escaping @MainActor (Double) -> Void,
             result: @escaping @MainActor (String?, Bool, Bool) -> Void) throws
  func endAudio()
  func cancel()
}

/// Live dictation only fills the draft. Posting requires an explicit tap.
@MainActor
@Observable
final class SpeechDictation {
  var state = DictationState()

  private let input: any SpeechInput
  private let finalTimeout: Duration
  private var clock: Task<Void, Never>?
  private var finishing: CheckedContinuation<Bool, Never>?
  private var timeout: Task<Void, Never>?
  private var runId = 0

  init(input: any SpeechInput = AppleSpeechInput(), finalTimeout: Duration = .seconds(1)) {
    self.input = input
    self.finalTimeout = finalTimeout
  }

  var isFinishing: Bool { finishing != nil }

  /// Start (or resume) dictation on top of `base`.
  func start(base: String) async {
    state.begin(base: base)
    #if DEBUG
    if LaunchOptions.demoMode { return playDemo() }
    #endif
    await listen()
  }

  #if DEBUG
  /// Demo screenshots: the DoR's dictation states without a microphone
  /// (`-OADemoScreen voice|voice-review|voice-denied`).
  private func playDemo() {
    let screen = LaunchOptions.demoScreen
    guard screen != "voice-denied" else { return state.permission(granted: false) }
    state.permission(granted: true)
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
    state.resume()
    #if DEBUG
    if LaunchOptions.demoMode { state.permission(granted: true); return }
    #endif
    await listen()
  }

  private func listen() async {
    runId += 1
    let run = runId
    let granted = await input.authorize()
    guard !Task.isCancelled, runId == run else { return }
    state.permission(granted: granted)
    guard granted else { return }
    do {
      try input.start { [weak self] level in
        guard let self, self.runId == run else { return }
        self.state.level(level)
      } result: { [weak self] text, isFinal, failed in
        guard let self, self.runId == run else { return }
        if let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          self.state.partial(text)
        }
        if isFinal || failed { self.finish() }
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

  /// Stop capturing immediately, but keep the recognition task alive for the
  /// last words. Only the original tap may proceed to edit or send.
  func stop() async -> Bool {
    guard state.isListening, !isFinishing else { return false }
    #if DEBUG
    if LaunchOptions.demoMode { state.stop(); return true }
    #endif
    clock?.cancel()
    let completed = await withCheckedContinuation { continuation in
      finishing = continuation
      timeout = Task { [weak self, finalTimeout] in
        do { try await Task.sleep(for: finalTimeout) } catch { return }
        self?.finish()
      }
      input.endAudio()
    }
    return completed && state.phase == .review && !Task.isCancelled
  }

  private func finish() {
    guard state.isListening else { return }
    // Never send just the pre-existing draft on an empty final or timeout.
    state.recognizerEnded(error: state.transcript.isEmpty)
    teardown(completed: state.phase == .review)
  }

  func cancel() -> String {
    teardown()
    return state.cancel()
  }

  func typeInstead() {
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

  private let engine = AVAudioEngine()
  private var recognizer: SFSpeechRecognizer?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var tapInstalled = false
  private var sessionActive = false

  func authorize() async -> Bool {
    guard await Self.speechAuthorized(), !Task.isCancelled else { return false }
    return await AVAudioApplication.requestRecordPermission()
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

  func start(level: @escaping @MainActor (Double) -> Void,
             result: @escaping @MainActor (String?, Bool, Bool) -> Void) throws {
    let locales = Self.locales(current: .current, preferred: Locale.preferredLanguages,
                               supported: SFSpeechRecognizer.supportedLocales())
    guard let recognizer = locales.lazy.compactMap({ SFSpeechRecognizer(locale: $0) })
      .first(where: { $0.isAvailable }) else { throw Unavailable() }

    self.recognizer = recognizer
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.record, mode: .measurement)
    try session.setActive(true)
    sessionActive = true

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    // Hardware support does not guarantee that the language assets are installed.
    // Let Speech use Apple's service when local recognition is unavailable.
    request.requiresOnDeviceRecognition = false
    self.request = request

    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw CocoaError(.featureUnsupported)
    }
    let tap = AudioTap(request: request) { value in
      Task { @MainActor in level(value) }
    }
    input.installTap(onBus: 0, bufferSize: 1024, format: format, block: tap.handle)
    tapInstalled = true
    engine.prepare()
    try engine.start()

    task = recognizer.recognitionTask(with: request) { @Sendable response, error in
      let text = response?.bestTranscription.formattedString
      let isFinal = response?.isFinal ?? false
      let failed = error != nil
      Task { @MainActor in result(text, isFinal, failed) }
    }
  }

  func endAudio() {
    if engine.isRunning { engine.stop() }
    if tapInstalled {
      engine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
    request?.endAudio()
    request = nil
    if sessionActive {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
      sessionActive = false
    }
  }

  func cancel() {
    endAudio()
    task?.cancel()
    task = nil
    recognizer = nil
  }

  private nonisolated static func speechAuthorized() async -> Bool {
    await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
      // TCC can invoke this callback on a background queue.
      SFSpeechRecognizer.requestAuthorization { @Sendable status in
        c.resume(returning: status == .authorized)
      }
    }
  }
}

/// The audio-thread tap: feeds the recognizer and reports a 0...1 level.
private final class AudioTap: @unchecked Sendable {
  private let request: SFSpeechAudioBufferRecognitionRequest
  private let onLevel: @Sendable (Double) -> Void
  private var lastReport = DispatchTime.now()

  init(request: SFSpeechAudioBufferRecognitionRequest, onLevel: @escaping @Sendable (Double) -> Void) {
    self.request = request
    self.onLevel = onLevel
  }

  func handle(_ buffer: AVAudioPCMBuffer, _ when: AVAudioTime) {
    request.append(buffer)
    let now = DispatchTime.now()
    guard now.uptimeNanoseconds - lastReport.uptimeNanoseconds > 80_000_000,
          let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
    lastReport = now
    var sum: Float = 0
    for i in 0..<Int(buffer.frameLength) { sum += samples[i] * samples[i] }
    let meanSquare = Double(sum) / Double(buffer.frameLength)
    let db = meanSquare > 0 ? 10 * log10(meanSquare) : -.infinity
    onLevel(DictationState.normalizedLevel(decibels: db))
  }
}
#endif
