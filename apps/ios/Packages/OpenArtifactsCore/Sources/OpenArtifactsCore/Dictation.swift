import Foundation

/// The Voice-to-Comment state (DoR screen 5), kept free of Speech and
/// AVFoundation so it is testable. The recognizer feeds it events; the sheet
/// reads it. Nothing here posts: only an explicit Send/Post tap does.
public struct DictationState: Sendable, Equatable {
  public enum Phase: Sendable, Equatable {
    case idle
    case requestingPermission
    case listening
    /// Stopped; the text is editable before posting.
    case review
    /// Microphone or speech recognition is off for this app.
    case denied
    case failed(String)
  }

  public enum DeniedReason: Sendable, Equatable {
    case microphone
    case speech
    case restricted
  }

  public static let barCount = 7

  public private(set) var phase: Phase = .idle
  /// What was in the composer before this dictation began.
  public private(set) var base = ""
  /// Earlier speech segments committed when the recognizer resets after a pause.
  private var committedTranscript = ""
  /// The recognizer's current streaming segment for this run.
  private var activeSegment = ""
  /// The recognizer's best transcription for the current run.
  public private(set) var transcript = ""
  /// The editable text (base + transcript), what Post sends.
  public var text = ""
  public private(set) var elapsed: TimeInterval = 0
  /// Optional non-error status note shown in review (interruption, route change, silence, limit).
  public private(set) var notice: String? = nil
  /// Which permission blocked dictation when `phase == .denied`.
  public private(set) var deniedReason: DeniedReason? = nil
  /// The last levels, 0...1, oldest first, for the waveform.
  public private(set) var levels: [Double] = Array(repeating: 0, count: barCount)

  public init() {}

  public var isListening: Bool { phase == .listening }

  /// "Listening... 0:06".
  public var elapsedLabel: String {
    let s = Int(elapsed.rounded(.down))
    return String(format: "%d:%02d", s / 60, s % 60)
  }

  /// Bar heights in points for the waveform (9...28).
  public var barHeights: [Double] { levels.map { 9 + 19 * $0 } }

  public var canPost: Bool {
    phase != .listening && phase != .requestingPermission && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  public mutating func begin(base: String) {
    self.base = base
    committedTranscript = ""
    activeSegment = ""
    transcript = ""
    text = base
    elapsed = 0
    notice = nil
    deniedReason = nil
    levels = Array(repeating: 0, count: Self.barCount)
    phase = .requestingPermission
  }

  /// "Dictate more" from review: keep the edited text as the new base.
  public mutating func resume() {
    begin(base: text)
  }

  public mutating func permission(granted: Bool, reason: DeniedReason? = nil) {
    guard phase == .requestingPermission else { return }
    if granted {
      deniedReason = nil
      phase = .listening
    } else {
      deniedReason = reason
      phase = .denied
    }
  }

  public mutating func partial(_ words: String) {
    guard phase == .listening else { return }
    let trimmed = words.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }

    if !committedTranscript.isEmpty {
      let committedKey = Self.alphanumericKey(committedTranscript)
      let incomingKey = Self.alphanumericKey(trimmed)
      if !committedKey.isEmpty, incomingKey.hasPrefix(committedKey) {
        // Recognizer recovered the full cumulative hypothesis; drop committed prefix to avoid duplication.
        committedTranscript = ""
        activeSegment = trimmed
        transcript = trimmed
        text = Self.compose(base: base, transcript: transcript)
        return
      }
    }

    if !activeSegment.isEmpty, Self.isSegmentReset(previous: activeSegment, incoming: trimmed) {
      committedTranscript = Self.compose(base: committedTranscript, transcript: activeSegment)
    }
    activeSegment = trimmed
    transcript = Self.compose(base: committedTranscript, transcript: activeSegment)
    text = Self.compose(base: base, transcript: transcript)
  }

  public mutating func level(_ value: Double) {
    guard phase == .listening else { return }
    levels.removeFirst()
    levels.append(min(1, max(0, value)))
  }

  public mutating func tick(_ seconds: TimeInterval) {
    guard phase == .listening else { return }
    elapsed = seconds
  }

  /// Stop & edit (also when the recognizer finishes or audio is interrupted).
  public mutating func stop(notice: String? = nil) {
    guard phase == .listening || phase == .requestingPermission else { return }
    self.notice = notice
    phase = .review
    levels = Array(repeating: 0, count: Self.barCount)
  }

  /// The recognizer finished or errored on its own. An error with nothing
  /// heard is a failure (with Type instead); otherwise keep the words to edit.
  public mutating func recognizerEnded(error: Bool, message: String? = nil, notice: String? = nil) {
    guard phase == .listening else { return }
    if error && transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      self.notice = nil
      phase = .failed(message ?? "No speech was transcribed. Check your connection and try again, or type instead.")
      levels = Array(repeating: 0, count: Self.barCount)
    } else {
      stop(notice: notice)
    }
  }

  public mutating func fail(_ message: String) {
    notice = nil
    levels = Array(repeating: 0, count: Self.barCount)
    phase = .failed(message)
  }

  /// "Type instead": keep whatever text there is, editable, with no mic.
  public mutating func typeInstead() {
    notice = nil
    deniedReason = nil
    levels = Array(repeating: 0, count: Self.barCount)
    phase = .review
  }

  /// Cancel: what the composer should go back to (the text before dictation).
  public mutating func cancel() -> String {
    let restored = base
    self = DictationState()
    return restored
  }

  /// Add a mention chip ("@Product ") at the start unless it is already there.
  public mutating func mention(_ name: String) {
    let tag = "@\(name)"
    for range in text.ranges(of: tag) {
      let before = text[..<range.lowerBound].last
      let after = text[range.upperBound...].first
      if before?.isWhitespace != false && after?.isWhitespace != false { return }
    }
    prepend(tag)
  }

  /// A committed voice recipient is identified by its key or member ID.
  /// A spoken string or a longer handle is never evidence of a prior pick.
  public mutating func mention(_ target: MentionTarget, in draft: inout CommentDraft) {
    guard isListening, !draft.recipients.contains(where: { $0.id == target.id }) else { return }
    draft.update(text)
    draft.selection = NSRange(location: 0, length: 0)
    draft.insert(target)
    prepend(target.token)
    draft.update(text)
  }

  private mutating func prepend(_ tag: String) {
    if phase == .listening {
      base = base.isEmpty ? "\(tag) " : "\(tag) \(base)"
      text = Self.compose(base: base, transcript: transcript)
    } else {
      text = text.isEmpty ? "\(tag) " : "\(tag) \(text)"
    }
  }

  /// Combine the pre-dictation base with the live transcript while preserving
  /// leading, internal, and trailing whitespace in `base` so committed
  /// `CommentDraft.Token` UTF-16 ranges stay intact across updates.
  public static func compose(base: String, transcript: String) -> String {
    let t = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    if base.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return t.isEmpty ? base : t
    }
    if t.isEmpty { return base }
    if base.last?.isWhitespace == true {
      return base + t
    }
    return "\(base) \(t)"
  }

  /// Detect when `SFSpeechRecognizer` resets its hypothesis to a brand-new
  /// clause after a mid-utterance pause, while allowing normal prefix
  /// extensions, contractions, compound merges, capitalization/punctuation
  /// edits, and word-level revisions.
  public static func isSegmentReset(previous: String, incoming: String) -> Bool {
    let prev = normalizedWords(previous)
    let next = normalizedWords(incoming)
    guard prev.count >= 2, !next.isEmpty else { return false }
    if prev[0] == next[0] { return false }
    if prev[0].count >= 3, next[0].count >= 3,
       prev[0].hasPrefix(next[0]) || next[0].hasPrefix(prev[0]) {
      return false
    }
    let prevKey = alphanumericKey(previous)
    let nextKey = alphanumericKey(incoming)
    if !prevKey.isEmpty, !nextKey.isEmpty {
      if prevKey == nextKey || nextKey.hasPrefix(prevKey) || prevKey.hasPrefix(nextKey) {
        return false
      }
      if prevKey.first == nextKey.first, nextKey.count * 2 >= prevKey.count,
         isSubsequence(nextKey, of: prevKey) {
        return false
      }
    }
    if isContractionMerge(previous: prev, incoming: next) {
      return false
    }
    if prev.count <= 3, next.count == 1, next[0].contains(where: \.isNumber) {
      return false
    }
    let prevSet = Set(prev)
    let overlap = prevSet.intersection(next).count
    if overlap * 2 >= prevSet.count { return false }
    return true
  }

  private static func isContractionMerge(previous: [String], incoming: [String]) -> Bool {
    guard previous.count >= 2, let first = incoming.first,
          first.contains("'") || first.contains("\u{2019}") else { return false }
    let pairKey = alphanumericKey(previous[0] + previous[1])
    let firstKey = alphanumericKey(first)
    guard !pairKey.isEmpty, !firstKey.isEmpty, pairKey.first == firstKey.first else { return false }
    if isSubsequence(firstKey, of: pairKey) { return true }
    if previous[1] == "not", firstKey.hasSuffix("nt") { return true }
    return false
  }

  private static func isSubsequence(_ needle: String, of haystack: String) -> Bool {
    var i = needle.startIndex
    for ch in haystack {
      if i == needle.endIndex { return true }
      if ch == needle[i] { i = needle.index(after: i) }
    }
    return i == needle.endIndex
  }

  private static func alphanumericKey(_ text: String) -> String {
    text.lowercased().filter { $0.isLetter || $0.isNumber }
  }

  private static func normalizedWords(_ text: String) -> [String] {
    text.split(whereSeparator: \.isWhitespace).compactMap { word in
      let cleaned = word.lowercased().trimmingCharacters(in: .punctuationCharacters)
      return cleaned.isEmpty ? nil : cleaned
    }
  }

  /// Map an RMS power in decibels (about -60...0) to 0...1.
  public static func normalizedLevel(decibels: Double) -> Double {
    guard decibels.isFinite else { return 0 }
    let clamped = min(0, max(-60, decibels))
    return (clamped + 60) / 60
  }
}
