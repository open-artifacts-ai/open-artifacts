import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Voice dictation reliability")
struct DictationReliabilityTests {
  @Test("mid-utterance pause resets preserve earlier spoken segments")
  func pauseResetPreservesSegments() {
    var d = DictationState()
    d.begin(base: "Note:")
    d.permission(granted: true)

    d.partial("Add the renewal chart")
    d.partial("Add the renewal chart and link the cohort")
    // Recognizer resets after a pause to a new shorter clause.
    d.partial("Please")
    d.partial("Please check slide 4")
    // Second pause reset.
    d.partial("Ship it")
    d.partial("Ship it by Friday")

    #expect(d.transcript == "Add the renewal chart and link the cohort Please check slide 4 Ship it by Friday")
    #expect(d.text == "Note: Add the renewal chart and link the cohort Please check slide 4 Ship it by Friday")
  }

  @Test("pause reset starting with an earlier stopword still commits prior segment")
  func pauseResetStartingWithStopword() {
    var d = DictationState()
    d.begin(base: "")
    d.permission(granted: true)

    d.partial("Add the renewal chart")
    d.partial("The")
    d.partial("The budget looks good")

    #expect(d.transcript == "Add the renewal chart The budget looks good")
  }

  @Test("normal recognizer revisions and retractions do not duplicate text")
  func normalRevisionsDoNotReset() {
    var d = DictationState()
    d.begin(base: "")
    d.permission(granted: true)

    d.partial("update slide 4")
    d.partial("Updated slide 4.")
    #expect(d.transcript == "Updated slide 4.")

    // Tail retraction followed by extension.
    d.partial("Updated slide")
    d.partial("Updated slide 4 today")
    #expect(d.transcript == "Updated slide 4 today")

    // Empty / whitespace finalization partial never wipes transcript.
    d.partial("")
    d.partial("   \n")
    #expect(d.transcript == "Updated slide 4 today")

    // Spoken number & spoken mention revisions.
    var num = DictationState()
    num.begin(base: "")
    num.permission(granted: true)
    num.partial("twenty five")
    num.partial("25")
    #expect(num.transcript == "25")

    var at = DictationState()
    at.begin(base: "")
    at.permission(granted: true)
    at.partial("at design")
    at.partial("@Design")
    #expect(at.transcript == "@Design")
  }

  @Test("contractions, compound merges, repeated words, and cumulative recovery never duplicate")
  func contractionsCompoundMergesAndCumulativeRecovery() {
    let pairs: [(String, String)] = [
      ("I am", "I'm"),
      ("I am", "I\u{2019}m"),
      ("do not", "don't"),
      ("it is", "it's"),
      ("we are", "we're"),
      ("will not", "won't"),
      ("to day", "today"),
      ("Q 4 memo", "Q4 memo"),
      ("a test test", "the test test"),
      ("I am going", "I'm going"),
    ]
    for (before, after) in pairs {
      var d = DictationState()
      d.begin(base: "")
      d.permission(granted: true)
      d.partial(before)
      d.partial(after)
      #expect(d.transcript == after, "Unexpected duplication for \(before) -> \(after): \(d.transcript)")
    }

    // Cumulative recovery after a transient reset clears committedTranscript instead of duplicating.
    var recovered = DictationState()
    recovered.begin(base: "")
    recovered.permission(granted: true)
    recovered.partial("Add the renewal chart")
    recovered.partial("Please")
    #expect(recovered.transcript == "Add the renewal chart Please")
    recovered.partial("Add the renewal chart, please check slide 4.")
    #expect(recovered.transcript == "Add the renewal chart, please check slide 4.")
  }

  @Test("compose preserves whitespace around committed mention tokens")
  func composePreservesMentionTokens() {
    let design = MentionTarget(name: "Design", key: "role:design")
    let product = MentionTarget(name: "Product", key: "role:product")

    // 1. Existing mention with trailing space from MentionComposer.
    var trailingDraft = CommentDraft()
    trailingDraft.insert(design)
    #expect(trailingDraft.text == "@Design ")
    var speech = DictationState()
    speech.begin(base: trailingDraft.text)
    speech.permission(granted: true)
    speech.partial("check slide 4")
    trailingDraft.update(speech.text)
    #expect(trailingDraft.text == "@Design check slide 4")
    #expect(trailingDraft.recipients.map(\.id) == ["role:design"])
    #expect(trailingDraft.tokens.count == 1)

    // 2. Existing mention with leading and trailing whitespace.
    var leadingDraft = CommentDraft(" ")
    leadingDraft.insert(design)
    #expect(leadingDraft.text == " @Design ")
    var leadingSpeech = DictationState()
    leadingSpeech.begin(base: leadingDraft.text)
    leadingSpeech.permission(granted: true)
    leadingSpeech.partial("check slide 4")
    leadingDraft.update(leadingSpeech.text)
    #expect(leadingDraft.text == " @Design check slide 4")
    #expect(leadingDraft.recipients.map(\.id) == ["role:design"])
    #expect(leadingDraft.tokens.count == 1)

    // 3. Existing mention followed by a newline.
    var newlineDraft = CommentDraft()
    newlineDraft.insert(design)
    newlineDraft.update("@Design\n")
    #expect(newlineDraft.recipients.map(\.id) == ["role:design"])
    var newlineSpeech = DictationState()
    newlineSpeech.begin(base: newlineDraft.text)
    newlineSpeech.permission(granted: true)
    newlineSpeech.partial("check slide 4")
    newlineDraft.update(newlineSpeech.text)
    #expect(newlineDraft.text == "@Design\ncheck slide 4")
    #expect(newlineDraft.recipients.map(\.id) == ["role:design"])

    // 4. Quick-mention chips tapped before speaking keep tokens intact once speech arrives.
    var quickDraft = CommentDraft()
    var quickSpeech = DictationState()
    quickSpeech.begin(base: quickDraft.text)
    quickSpeech.permission(granted: true)
    quickSpeech.mention(design, in: &quickDraft)
    #expect(quickDraft.text == "@Design ")
    #expect(quickSpeech.text == "@Design ")
    quickSpeech.mention(product, in: &quickDraft)
    #expect(quickDraft.text == "@Product @Design ")
    #expect(quickDraft.recipients.map(\.id) == ["role:design", "role:product"])
    quickSpeech.partial("review the deck")
    quickDraft.update(quickSpeech.text)
    #expect(quickDraft.text == "@Product @Design review the deck")
    #expect(quickDraft.recipients.map(\.id) == ["role:design", "role:product"])
  }

  @Test("resolving an unfinished dictated @word clears query while preserving earlier tokens")
  func resolvingTrailingAtWordKeepsTokens() {
    let design = MentionTarget(name: "Design", key: "role:design")
    var draft = CommentDraft()
    draft.insert(design)
    draft.update("@Design meet @3pm")
    #expect(draft.query == "3pm")
    #expect(draft.recipients.map(\.id) == ["role:design"])

    // "Keep as text" appends a trailing space so CommentDraft.query becomes nil.
    draft.update(draft.text + " ")
    #expect(draft.query == nil)
    #expect(draft.recipients.map(\.id) == ["role:design"])
  }

  @Test("denied reason and review notice are tracked and cleared on lifecycle transitions")
  func deniedReasonAndNoticeLifecycle() {
    var d = DictationState()
    d.begin(base: "draft")
    d.permission(granted: false, reason: .speech)
    #expect(d.phase == .denied)
    #expect(d.deniedReason == .speech)

    d.begin(base: "draft")
    #expect(d.deniedReason == nil)
    d.permission(granted: true)
    d.partial("hello")
    d.stop(notice: "Audio interrupted.")
    #expect(d.phase == .review)
    #expect(d.notice == "Audio interrupted.")

    d.resume()
    #expect(d.notice == nil)
    d.permission(granted: true)
    d.stop(notice: "Audio device changed.")
    #expect(d.notice == "Audio device changed.")
    d.typeInstead()
    #expect(d.notice == nil)
  }
}
