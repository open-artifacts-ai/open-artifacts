import XCTest
@testable import OpenArtifacts

@MainActor
private final class FakeSpeech: SpeechInput {
  var report: (@MainActor (String?, Bool, Bool) -> Void)?
  var onEnd: (() -> Void)?
  var cancelled = false

  func authorize() async -> Bool { true }
  func start(level: @escaping @MainActor (Double) -> Void,
             result: @escaping @MainActor (String?, Bool, Bool) -> Void) throws {
    report = result
  }
  func endAudio() { onEnd?() }
  func cancel() { cancelled = true }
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
      Task { @MainActor in input.report?("yes", true, false) }
    }
    let finished = await speech.stop()
    XCTAssertTrue(finished)
    XCTAssertTrue(input.cancelled)
    input.report?("late", true, false)
    XCTAssertEqual(speech.state.text, "Draft yes")
    XCTAssertEqual(speech.state.phase, .review)
  }

  @MainActor
  func testTimeoutPreservesPartial() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input, finalTimeout: .zero)
    await speech.start(base: "")
    input.report?("keep", false, false)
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
    input.report?("partial", false, false)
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
    input.report?(nil, false, true)
    guard case .failed(let reason) = speech.state.phase else { return XCTFail("Missing recovery message") }
    XCTAssertTrue(reason.contains("connection"))
    XCTAssertEqual(speech.state.text, "draft")
  }

  @MainActor
  func testEmptyFinalDoesNotSendOriginalDraft() async {
    let input = FakeSpeech()
    let speech = SpeechDictation(input: input)
    await speech.start(base: "draft")
    input.onEnd = { [weak input] in input?.report?("", true, false) }
    let finished = await speech.stop()
    XCTAssertFalse(finished)
    XCTAssertEqual(speech.state.text, "draft")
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
}
