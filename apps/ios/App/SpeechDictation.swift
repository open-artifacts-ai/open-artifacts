import Foundation
import OpenArtifactsCore

#if canImport(UIKit)
import AVFoundation
import Speech
import UIKit

/// Live on-device dictation: SFSpeechRecognizer fed by AVAudioEngine. It only
/// fills `state.text`; posting is always the person's own tap.
@MainActor
@Observable
final class SpeechDictation {
  var state = DictationState()

  private let recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
  private let engine = AVAudioEngine()
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var clock: Task<Void, Never>?
  private var tapInstalled = false
  /// Bumped per run so a late callback from an earlier run is ignored.
  private var runId = 0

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
    let speech = await Self.speechAuthorized()
    guard !Task.isCancelled, runId == run else { return }
    let granted = speech ? await AVAudioApplication.requestRecordPermission() : false
    guard !Task.isCancelled, runId == run else { return }
    state.permission(granted: granted)
    guard granted else { return }
    guard let recognizer, recognizer.isAvailable else {
      state.fail("Speech recognition isn't available right now. You can type instead.")
      return
    }
    do {
      try startEngine(recognizer)
    } catch {
      teardown()
      state.fail("Couldn't start the microphone. You can type instead.")
    }
  }

  /// Stop & edit: keep the text, end the audio.
  func stop() {
    request?.endAudio()
    teardown()
    state.stop()
  }


  /// Cancel: end the audio and give back the text from before dictation.
  func cancel() -> String {
    task?.cancel()
    teardown()
    return state.cancel()
  }

  func typeInstead() {
    teardown()
    state.typeInstead()
  }

  static func openSystemSettings() {
    if let url = URL(string: UIApplication.openSettingsURLString) {
      UIApplication.shared.open(url)
    }
  }

  // MARK: - Engine

  private func startEngine(_ recognizer: SFSpeechRecognizer) throws {
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.record, mode: .measurement, options: .duckOthers)
    try session.setActive(true, options: .notifyOthersOnDeactivation)

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    if recognizer.supportsOnDeviceRecognition {
      request.requiresOnDeviceRecognition = true
    }
    self.request = request

    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw CocoaError(.featureUnsupported)
    }
    let tap = AudioTap(request: request) { [weak self] level in
      Task { @MainActor in self?.state.level(level) }
    }
    input.installTap(onBus: 0, bufferSize: 1024, format: format, block: tap.handle)
    tapInstalled = true
    engine.prepare()
    try engine.start()

    runId += 1
    let run = runId
    task = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
      let text = result?.bestTranscription.formattedString
      let isFinal = result?.isFinal ?? false
      let failed = error != nil
      Task { @MainActor in
        guard let self, self.runId == run else { return }
        if let text { self.state.partial(text) }
        if isFinal || failed {
          guard self.state.isListening else { return }
          self.request?.endAudio()
          self.teardown()
          self.state.recognizerEnded(error: failed && !isFinal)
        }
      }
    }

    let started = ContinuousClock.now
    clock = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .milliseconds(250))
        guard let self else { return }
        let elapsed = ContinuousClock.now - started
        self.state.tick(Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18)
      }
    }
  }

  private func teardown() {
    runId += 1
    task?.cancel()
    clock?.cancel()
    clock = nil
    if engine.isRunning { engine.stop() }
    if tapInstalled {
      engine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
    request = nil
    task = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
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
