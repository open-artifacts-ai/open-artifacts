import Dispatch
import Network

/// Path availability is a retry signal, never proof that a write succeeded.
/// The scene task cancels this monitor when the workspace changes.
enum ConnectionUpdates {
  static func available() -> AsyncStream<Void> {
    AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
      let monitor = NWPathMonitor()
      monitor.pathUpdateHandler = { path in
        if path.status == .satisfied { continuation.yield(()) }
      }
      continuation.onTermination = { _ in monitor.cancel() }
      monitor.start(queue: DispatchQueue(label: "app.openartifacts.reader.network"))
    }
  }
}
