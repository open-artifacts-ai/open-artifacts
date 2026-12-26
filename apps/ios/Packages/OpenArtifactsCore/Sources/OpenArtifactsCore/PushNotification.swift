import Foundation

/// A notification can name a stored workspace and a page. It can never
/// supply a request origin, a request path or an implicit answer.
public struct PushNotification: Sendable {
  public static let category = "OA_ASK_APPROVAL"
  public let origin: String
  public let deviceId: String
  public let artifactId: String
  public let threadId: String?
  public let commentId: String?
  let approval: Approval?

  public init?(userInfo: [AnyHashable: Any], approve: Bool) {
    guard let origin = userInfo["workspace"] as? String, origin.hasPrefix("https://"),
          let device = userInfo["deviceId"] as? String, !device.isEmpty,
          let path = userInfo["url"] as? String,
          let match = path.wholeMatch(of: #/\/a\/([a-zA-Z0-9_-]{1,128})(?:\?thread=([a-zA-Z0-9_-]{1,128}))?/#)
    else { return nil }
    self.origin = origin
    deviceId = device
    artifactId = String(match.1)
    let parsedThread = match.2.map(String.init)
    threadId = parsedThread
    let fields = userInfo["approval"] as? [String: String]
    let validComment = parsedThread != nil
      ? fields?["commentId"].flatMap { $0.wholeMatch(of: /[a-zA-Z0-9_-]{1,128}/) != nil ? $0 : nil }
      : nil
    commentId = validComment
    guard approve else { approval = nil; return }
    guard parsedThread != nil, let aps = userInfo["aps"] as? [String: Any],
          aps["category"] as? String == Self.category,
          let alert = aps["alert"] as? [String: String],
          let fields,
          let comment = validComment,
          let option = fields["optionId"], !option.isEmpty,
          let question = fields["question"], !question.isEmpty,
          alert["body"]?.hasSuffix(" asks: " + question) == true else { return nil }
    approval = Approval(comment: comment, option: option, question: question)
  }

  struct Approval: Sendable {
    let comment: String
    let option: String
    let question: String

    // The display model deliberately drops some fields. Check the original
    // response so an unfamiliar action, replacement or sign-off fails closed.
    func matches(_ data: Data, threadId: String) throws -> Bool {
      typealias Object = [String: Any]
      guard let response = try JSONSerialization.jsonObject(with: data) as? Object,
            let threads = response["threads"] as? [Object],
            let thread = threads.first(where: { $0["id"] as? String == threadId }),
            thread["status"] as? String == "open",
            let comments = thread["comments"] as? [Object],
            let row = comments.first(where: { $0["id"] as? String == comment }),
            row["editedAt"] == nil || row["editedAt"] is NSNull,
            let ask = row["ask"] as? Object, ask["role"] as? String == "decide",
            ask["question"] as? String == question, ask["closed"] as? Bool == false,
            ["answer", "withdrawn", "replacedBy", "shape", "confirm", "memoryProposal"].allSatisfy({ ask[$0] == nil }),
            let choices = ask["options"] as? [Object], choices.count == 2,
            choices.allSatisfy({ $0["action"] == nil && $0["detail"] == nil && $0["picture"] == nil }),
            Set(choices.compactMap { $0["id"] as? String }).count == 2 else { return false }
      let approvals = choices.filter { ($0["label"] as? String)?.lowercased() == "approve" }
      return approvals.count == 1 && approvals.first?["id"] as? String == option
    }
  }
}
