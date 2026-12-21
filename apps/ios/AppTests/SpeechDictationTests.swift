import AVFoundation
import os
import XCTest
@testable import OpenArtifacts

@MainActor
private final class FakeSpeech: SpeechInput {
  var recognitionAvailability: SpeechRecognitionAvailability = .onDevice
  var status: SpeechAuthorization? = .authorized
  var authResult: SpeechAuthorization = .authorized
  var emit: (@MainActor (SpeechInputEvent) -> Void)?
  var onEnd: (() -> Void)?
  var authorizeCount = 0
  var startCount = 0
  var lastAllowNetworkFallback: Bool?
  var endAudioCount = 0
  var cancelCount = 0
  var cancelled = false
  var startError: (any Error)?

  func authorizationStatus() -> SpeechAuthorization? { status }
  func authorize() async -> SpeechAuthorization {
    authorizeCount += 1
    return authResult
  }

  func start(allowNetworkFallback: Bool,
             level: @escaping @MainActor (Double) -> Void,
             event: @escaping @MainActor (SpeechInputEvent) -> Void) throws {
    lastAllowNetworkFallback = allowNetworkFallback
    try start(level: level, event: event)
  }

  func start(level: @escaping @MainActor (Double) -> Void,
             event: @escaping @MainActor (SpeechInputEvent) -> Void) throws {
    if let startError { throw startError }
    startCount += 1
    cancelled = false
    emit = event
  }

  func endAudio() {
    endAudioCount += 1
    onEnd?()
  }

  func cancel() {
    cancelCount += 1
    cancelled = true
  }
}

private final class RecordingAudioSink: AudioBufferSink, @unchecked Sendable {
  struct Snapshot: Sendable {
    var appendCount = 0
    var finishCount = 0
    var appendedAfterFinish = false
  }

  private let lock = OSAllocatedUnfairLock(initialState: Snapshot())

  func appendAudio(_ buffer: AVAudioPCMBuffer) {
    lock.withLock { state in
      if state.finishCount > 0 {
        state.appendedAfterFinish = true
      }
      state.appendCount += 1
    }
  }

  func finishAudio() {
    lock.withLock { state in
      state.finishCount += 1
    }
  }

  var snapshot: Snapshot {
    lock.withLock { $0 }
  }
}

final class SpeechDictationTests: XCTestCase {
  @MainActor
  func testStopAcceptsFinalAndRejectsLateWords() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "Draft")
    input.onEnd = {
      input.onEnd = nil
      XCTAssertFalse(input.cancelled)
      XCTAssertTrue(speech.isFinishing)
      Task { @MainActor in input.emit?(.result(text: "yes", isFinal: true, error: nil)) }
    }
    let finished = await speech.stop()
    XCTAssertTrue(finished)
    XCTAssertTrue(input.cancelled)
    input.emit?(.result(text: "late", isFinal: true, error: nil))
    XCTAssertEqual(speech.state.text, "Draft yes")
    XCTAssertEqual(speech.state.phase, .review)
  }

  @MainActor
  func testTimeoutPreservesPartial() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input, finalTimeout: .zero)
    await speech.start(base: "")
    input.emit?(.result(text: "keep", isFinal: false, error: nil))
    let finished = await speech.stop()
    XCTAssertTrue(finished)
    XCTAssertTrue(input.cancelled)
    XCTAssertEqual(speech.state.text, "keep")
  }

  @MainActor
  func testCancellationWhileFinishingPreventsSend() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "original")
    input.emit?(.result(text: "partial", isFinal: false, error: nil))
    input.onEnd = { XCTAssertEqual(speech.cancel(), "original") }
    defer { input.onEnd = nil }
    let finished = await speech.stop()
    XCTAssertFalse(finished)
    XCTAssertFalse(speech.isFinishing)
    XCTAssertEqual(speech.state.phase, .idle)
  }

  @MainActor
  func testFailureKeepsDraftAndOffersRecovery() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "draft")
    let offline = NSError(domain: NSURLErrorDomain, code: NSURLErrorNotConnectedToInternet)
    input.emit?(.result(text: nil, isFinal: false, error: offline))
    guard case .failed(let reason) = speech.state.phase else { return XCTFail("Missing recovery message") }
    XCTAssertTrue(reason.contains("connection"))
    XCTAssertFalse(reason.contains("\u{2014}"))
    XCTAssertEqual(speech.state.text, "draft")
  }

  @MainActor
  func testEarlyStopAndEditTransitionsCleanlyToReviewWithoutError() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "")
    input.onEnd = { [weak input] in
      let noSpeech = NSError(domain: "kAFAssistantErrorDomain", code: 1110)
      input?.emit?(.result(text: "", isFinal: false, error: noSpeech))
    }
    let finished = await speech.stop()
    XCTAssertTrue(finished)
    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertNil(speech.state.notice)
    XCTAssertEqual(speech.state.text, "")
  }

  @MainActor
  func testEmptyFinalSendNowDoesNotSendOriginalDraft() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "draft")
    input.onEnd = { [weak input] in input?.emit?(.result(text: "", isFinal: true, error: nil)) }
    let finished = await speech.stop(requireTranscript: true)
    XCTAssertFalse(finished)
    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(speech.state.text, "draft")
  }

  @MainActor
  func testSilenceError1110NeverFailsHardAndPreservesTranscript() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)

    // 1. Empty transcript + code 1110 -> calm review notice, not red error card.
    await speech.start(base: "draft")
    let silence = NSError(domain: "kAFAssistantErrorDomain", code: 1110)
    input.emit?(.result(text: nil, isFinal: false, error: silence))
    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(speech.state.text, "draft")
    XCTAssertNotNil(speech.state.notice)
    XCTAssertFalse(speech.state.notice?.contains("\u{2014}") == true)

    // 2. Captured transcript + code 1110 -> preserves transcript cleanly in review.
    await speech.start(base: "")
    input.emit?(.result(text: "Keep these words", isFinal: false, error: nil))
    input.emit?(.result(text: "", isFinal: false, error: silence))
    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(speech.state.text, "Keep these words")
    XCTAssertNotNil(speech.state.notice)
  }

  @MainActor
  func testAudioInterruptionAndRouteChangePreserveTranscriptInReview() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "")
    input.emit?(.result(text: "Captured before call", isFinal: false, error: nil))
    input.emit?(.interrupted(notice: "Dictation paused because audio was interrupted. Review your transcript or record again."))

    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(speech.state.text, "Captured before call")
    XCTAssertEqual(speech.state.notice, "Dictation paused because audio was interrupted. Review your transcript or record again.")
    XCTAssertTrue(input.cancelled)
    // Late partials after interruption are ignored.
    input.emit?(.result(text: "stale", isFinal: false, error: nil))
    XCTAssertEqual(speech.state.text, "Captured before call")
  }

  @MainActor
  func testDoubleStartAndResumeTearDownPreviousRun() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)

    await speech.start(base: "first")
    let firstEmit = input.emit
    XCTAssertEqual(input.startCount, 1)
    let cancelsAfterFirstStart = input.cancelCount

    await speech.start(base: "second")
    XCTAssertEqual(input.startCount, 2)
    XCTAssertGreaterThan(input.cancelCount, cancelsAfterFirstStart)
    // Stale callback from run 1 is rejected.
    firstEmit?(.result(text: "from run 1", isFinal: false, error: nil))
    XCTAssertEqual(speech.state.text, "second")

    input.emit?(.result(text: "from run 2", isFinal: false, error: nil))
    XCTAssertEqual(speech.state.text, "second from run 2")

    let cancelsBeforeResume = input.cancelCount
    await speech.resume()
    XCTAssertEqual(input.startCount, 3)
    XCTAssertGreaterThan(input.cancelCount, cancelsBeforeResume)
    XCTAssertEqual(speech.state.base, "second from run 2")
  }

  @MainActor
  func testPauseResetPreservesEarlierSegmentsDuringLiveRun() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "")
    input.emit?(.result(text: "Add the renewal chart", isFinal: false, error: nil))
    input.emit?(.result(text: "Please", isFinal: false, error: nil))
    input.emit?(.result(text: "Please check slide 4", isFinal: true, error: nil))

    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(speech.state.text, "Add the renewal chart Please check slide 4")
  }

  @MainActor
  func testErrorCodeClassificationAndDiagnostics() async {
    XCTAssertEqual(
      SpeechErrorKind.classify(NSError(domain: "kAFAssistantErrorDomain", code: 1110)),
      .noSpeechDetected
    )
    XCTAssertEqual(
      SpeechErrorKind.classify(NSError(domain: NSURLErrorDomain, code: NSURLErrorNotConnectedToInternet)),
      .networkUnavailable
    )
    XCTAssertEqual(
      SpeechErrorKind.classify(NSError(domain: "kAFAssistantErrorDomain", code: 1101)),
      .networkUnavailable
    )
    XCTAssertEqual(
      SpeechErrorKind.classify(NSError(domain: "kLSRErrorDomain", code: 201)),
      .restrictedOrDisabled
    )
    XCTAssertEqual(
      SpeechErrorKind.classify(NSError(domain: "kAFAssistantErrorDomain", code: 1700)),
      .restrictedOrDisabled
    )
    XCTAssertEqual(
      SpeechErrorKind.classify(NSError(domain: "kLSRErrorDomain", code: 301)),
      .cancelled
    )
    XCTAssertEqual(
      SpeechErrorKind.classify(NSError(domain: "kAFAssistantErrorDomain", code: 203), elapsed: 60),
      .timeLimitReached
    )

    // Restricted error shows Settings/Dictation guidance when nothing was captured.
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "")
    input.emit?(.result(text: nil, isFinal: false, error: NSError(domain: "kLSRErrorDomain", code: 201)))
    guard case .failed(let restrictedMessage) = speech.state.phase else {
      return XCTFail("Expected .failed for restricted recognizer")
    }
    XCTAssertTrue(restrictedMessage.contains("Settings"))
    XCTAssertFalse(restrictedMessage.contains("\u{2014}"))

    // 60s limit with captured transcript preserves everything in review with a notice.
    await speech.start(base: "")
    speech.state.tick(60)
    input.emit?(.result(text: "Long dictated note", isFinal: false, error: nil))
    input.emit?(.result(text: nil, isFinal: false, error: NSError(domain: "kAFAssistantErrorDomain", code: 203)))
    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(speech.state.text, "Long dictated note")
    XCTAssertTrue(speech.state.notice?.contains("60-second") == true)
    XCTAssertFalse(speech.state.notice?.contains("\u{2014}") == true)
  }

  @MainActor
  func testDeniedReasonDistinctionAndRecheckOnActive() async {
    let input = FakeSpeech()
    input.authResult = .microphoneDenied
    input.status = .microphoneDenied
    let speech = SpeechDictation(input: input)

    await speech.start(base: "draft")
    XCTAssertEqual(speech.state.phase, .denied)
    XCTAssertEqual(speech.state.deniedReason, .microphone)
    XCTAssertEqual(input.startCount, 0)

    // Returning from Settings with the same denial does not restart or flicker.
    await speech.recheckIfDenied(base: "draft")
    XCTAssertEqual(speech.state.phase, .denied)
    XCTAssertEqual(input.startCount, 0)

    // Enabling permissions in Settings resumes cleanly on scenePhase == .active.
    input.status = .authorized
    input.authResult = .authorized
    await speech.recheckIfDenied(base: "draft")
    XCTAssertEqual(speech.state.phase, .listening)
    XCTAssertNil(speech.state.deniedReason)
    XCTAssertEqual(input.startCount, 1)

    // Speech restriction is reported distinctly.
    input.authResult = .speechRestricted
    input.status = .speechRestricted
    await speech.start(base: "draft")
    XCTAssertEqual(speech.state.phase, .denied)
    XCTAssertEqual(speech.state.deniedReason, .restricted)
  }

  func testAudioTapAtomicShutdownPreventsAppendAfterEndAudio() throws {
    let sink = RecordingAudioSink()
    let tap = AudioTap(sink: sink) { _ in }
    let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
    let first = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 64))
    first.frameLength = 64

    XCTAssertTrue(tap.handle(first, nil))
    XCTAssertEqual(sink.snapshot.appendCount, 1)

    // Race concurrent audio callbacks against endAudio() shutdown.
    DispatchQueue.concurrentPerform(iterations: 64) { index in
      if index == 16 {
        tap.endAudio()
      } else if index == 32 {
        tap.endAudio()
      } else {
        guard let fmt = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1),
              let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 64) else { return }
        buf.frameLength = 64
        _ = tap.handle(buf, nil)
      }
    }
    tap.endAudio()

    // Any append after endAudio must be rejected.
    XCTAssertFalse(tap.handle(first, nil))
    let final = sink.snapshot
    XCTAssertEqual(final.finishCount, 1)
    XCTAssertFalse(final.appendedAfterFinish)
  }

  @MainActor
  func testSupportedLocaleOrder() {
    let english = Locale(identifier: "en_US")
    let french = Locale(identifier: "fr_FR")
    let supported: Set<Locale> = [french, english]
    XCTAssertEqual(AppleSpeechInput.locales(current: Locale(identifier: "xx-ZZ"),
      preferred: ["xx", "fr-FR"], supported: supported), [french, english])
    XCTAssertEqual(AppleSpeechInput.locales(current: Locale(identifier: "en-US"),
      preferred: ["fr-FR"], supported: supported), [english, french])
  }

  @MainActor
  func testInterruptionDuringSendNowNeverAutoSends() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "")
    input.emit?(.result(text: "Keep the December cohort", isFinal: false, error: nil))
    input.onEnd = { [weak input] in
      Task { @MainActor in
        input?.emit?(.interrupted(notice: "Dictation interrupted. Your draft is saved."))
      }
    }

    let shouldSend = await speech.stop(requireTranscript: true)
    XCTAssertFalse(shouldSend, "Interruption during Send now finalization must return to review without auto-sending")
    XCTAssertFalse(speech.isFinishing)
    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(speech.noticeKind, .interrupted)
    XCTAssertEqual(speech.state.text, "Keep the December cohort")
    XCTAssertTrue(input.cancelled)
  }

  @MainActor
  func testBackgroundInterruptionStopsAudioAndPreservesPartial() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "Draft")
    input.emit?(.result(text: "with partial words", isFinal: false, error: nil))

    speech.handleInterruption()

    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(speech.noticeKind, .interrupted)
    XCTAssertEqual(speech.state.text, "Draft with partial words")
    XCTAssertEqual(speech.state.notice, "Dictation interrupted. Your draft is saved.")
    XCTAssertTrue(input.cancelled)

    input.emit?(.result(text: "late audio", isFinal: false, error: nil))
    XCTAssertEqual(speech.state.text, "Draft with partial words")
  }

  @MainActor
  func testNetworkFallbackRequiresConfirmationBeforeStartingAudio() async {
    let input = FakeSpeech()
    input.recognitionAvailability = .serverFallbackRequired
    let speech = SpeechDictation(input: input)

    await speech.start(base: "Manual draft")
    XCTAssertTrue(speech.awaitingNetworkFallback)
    XCTAssertFalse(speech.state.isListening)
    XCTAssertEqual(input.startCount, 0)
    XCTAssertEqual(speech.state.text, "Manual draft")

    // Choosing "Type instead" preserves draft without starting audio.
    speech.typeInstead()
    XCTAssertFalse(speech.awaitingNetworkFallback)
    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(input.startCount, 0)
    XCTAssertEqual(speech.state.text, "Manual draft")

    // Starting again still asks until confirmed; confirming starts with fallback allowed.
    await speech.start(base: "Manual draft")
    XCTAssertTrue(speech.awaitingNetworkFallback)
    XCTAssertEqual(input.startCount, 0)

    await speech.confirmNetworkFallback()
    XCTAssertFalse(speech.awaitingNetworkFallback)
    XCTAssertEqual(speech.state.phase, .listening)
    XCTAssertEqual(input.startCount, 1)
    XCTAssertEqual(input.lastAllowNetworkFallback, true)
  }

  @MainActor
  func testSilenceAndInterruptionSetDistinctNoticeKinds() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)

    await speech.start(base: "draft")
    let silence = NSError(domain: "kAFAssistantErrorDomain", code: 1110)
    input.emit?(.result(text: nil, isFinal: false, error: silence))
    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(speech.noticeKind, .silence)

    await speech.start(base: "draft")
    input.emit?(.interrupted(notice: "Audio device changed. Review your transcript or record again."))
    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(speech.noticeKind, .interrupted)
  }

  @MainActor
  func testUndeterminedPermissionShowsPrePromptBeforeRequestingSystemAccess() async {
    let input = FakeSpeech()
    input.status = nil
    input.authResult = .authorized
    let speech = SpeechDictation(input: input)

    await speech.prepare(base: "Typed draft")
    XCTAssertTrue(speech.awaitingPermissionPrompt)
    XCTAssertFalse(speech.state.isListening)
    XCTAssertEqual(input.authorizeCount, 0)
    XCTAssertEqual(input.startCount, 0)
    XCTAssertEqual(speech.state.text, "Typed draft")

    // Choosing "Type instead" never prompts OS or starts mic and preserves draft.
    speech.typeInstead()
    XCTAssertFalse(speech.awaitingPermissionPrompt)
    XCTAssertEqual(speech.state.phase, .review)
    XCTAssertEqual(input.authorizeCount, 0)
    XCTAssertEqual(input.startCount, 0)
    XCTAssertEqual(speech.state.text, "Typed draft")

    // Continuing triggers OS authorization once and starts listening.
    await speech.prepare(base: "Typed draft")
    XCTAssertTrue(speech.awaitingPermissionPrompt)
    await speech.confirmPermissionPrompt()
    XCTAssertFalse(speech.awaitingPermissionPrompt)
    XCTAssertEqual(input.authorizeCount, 1)
    XCTAssertEqual(input.startCount, 1)
    XCTAssertEqual(speech.state.phase, .listening)

    // Already-denied permission transitions straight to denied without prompting again.
    input.status = .microphoneDenied
    await speech.prepare(base: "Typed draft")
    XCTAssertFalse(speech.awaitingPermissionPrompt)
    XCTAssertEqual(speech.state.phase, .denied)
    XCTAssertEqual(speech.state.deniedReason, .microphone)
    XCTAssertEqual(input.authorizeCount, 1)
  }
}
