import Foundation
@testable import OpenArtifactsCore

final class MockHTTPTransport: HTTPTransport, @unchecked Sendable {
  struct RecordedRequest: Sendable {
    let url: URL
    let method: String
    let headers: [String: String]
    let body: Data?
  }

  struct MockResponse: Sendable {
    let data: Data
    let statusCode: Int
    let headers: [String: String]

    init(json: Any, statusCode: Int = 200, headers: [String: String] = [:]) {
      self.data = try! JSONSerialization.data(withJSONObject: json)
      self.statusCode = statusCode
      self.headers = headers
    }

    init(data: Data, statusCode: Int = 200, headers: [String: String] = [:]) {
      self.data = data
      self.statusCode = statusCode
      self.headers = headers
    }
  }

  private let lock = NSLock()
  private var _responses: [MockResponse] = []
  private var _requests: [RecordedRequest] = []
  private var _responseForPath: [String: MockResponse] = [:]

  var requests: [RecordedRequest] {
    lock.withLock { _requests }
  }

  func enqueue(_ response: MockResponse) {
    lock.withLock { _responses.append(response) }
  }

  func respond(to path: String, with response: MockResponse) {
    lock.withLock { _responseForPath[path] = response }
  }

  func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    let recorded = RecordedRequest(
      url: request.url!,
      method: request.httpMethod ?? "GET",
      headers: request.allHTTPHeaderFields ?? [:],
      body: request.httpBody
    )

    let mock: MockResponse = lock.withLock {
      _requests.append(recorded)
      let path = request.url!.path
      if let pathResponse = _responseForPath[path] {
        return pathResponse
      }
      guard !_responses.isEmpty else {
        fatalError("No mock response for \(request.url!)")
      }
      return _responses.removeFirst()
    }

    let response = HTTPURLResponse(
      url: request.url!,
      statusCode: mock.statusCode,
      httpVersion: "HTTP/1.1",
      headerFields: mock.headers
    )!

    return (mock.data, response)
  }
}
