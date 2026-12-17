import OpenArtifactsCore
import PDFKit
import SwiftUI

struct ReaderPDF: View {
  let actions: ReaderActions
  let version: Int
  let title: String
  let close: () -> Void
  @State private var document: ExportedDocument?
  @State private var failure: String?
  @State private var sharing = false
  @State private var attempt = 0

  private var filename: String {
    let safe = title.components(separatedBy: CharacterSet(charactersIn: "/\\:").union(.controlCharacters))
      .joined(separator: "-").trimmingCharacters(in: .whitespacesAndNewlines)
    let name = String((safe.isEmpty ? "Document" : safe).prefix(60))
    return name.lowercased().hasSuffix(".pdf") ? name : name + ".pdf"
  }

  var body: some View {
    TriageSheetTitle(title: "Export PDF", close: close)
    VStack(alignment: .leading, spacing: 10) {
      ActionIcon("FileText", 30)
      Text(filename).triageText(17, 700, tracking: -0.3)
      if let document {
        ActionNote("v\(version) · \(document.pages) \(document.pages == 1 ? "page" : "pages") · \(document.size)")
      } else if failure == nil { ActionNote("Preparing PDF…") }
    }.foregroundStyle(OA.text).actionCard()
    if let failure {
      ActionNotice(text: failure, error: true)
      Button("Retry") { attempt += 1 }.buttonStyle(ActionButton())
    }
    Button("Share PDF") { sharing = true }
      .buttonStyle(ActionButton(primary: true))
      .disabled(document == nil)
      .task(id: attempt) {
        failure = nil
        do {
          let bytes = try await actions.export(version: version)
          try Task.checkCancellation()
          document = try ExportedDocument(bytes, name: filename)
        } catch {
          if !Task.isCancelled { failure = "Couldn’t prepare PDF. Try again." }
        }
      }
      .sheet(isPresented: $sharing, onDismiss: close) {
        if let document { ShareDocument(document: document).ignoresSafeArea() }
      }
  }
}

/// Keep the protected file alive until iOS finishes consuming it. Neither
/// the signed export capability nor an authenticated URL enters the share sheet.
final class ExportedDocument: Identifiable {
  let pages: Int
  let size: String
  let url: URL

  init(_ data: Data, name: String) throws {
    guard let pdf = PDFDocument(data: data), pdf.pageCount > 0 else { throw APIError.decodingError("Invalid PDF") }
    pages = pdf.pageCount
    size = ShareComposer.byteLabel(data.count)
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    url = directory.appending(path: name)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    do { try data.write(to: url, options: [.atomic, .completeFileProtection]) }
    catch {
      try? FileManager.default.removeItem(at: directory)
      throw error
    }
  }

  #if DEBUG
  /// A local document for the optional Studio simulator gallery. The full
  /// activity service runs out of process and needs an XCUIScreen capture.
  @MainActor static func studioExample() throws -> ExportedDocument {
    let title = "Q4 Board Memo"
    let pdf = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792))
    let data = pdf.pdfData { context in
      for line in ["$4.2M ending ARR", "124% net dollar retention", "Expansion revenue grew 38% QoQ"] {
        context.beginPage()
        (title as NSString).draw(at: CGPoint(x: 48, y: 52), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 28)])
        (line as NSString).draw(at: CGPoint(x: 48, y: 104), withAttributes: [.font: UIFont.systemFont(ofSize: 18)])
      }
    }
    return try ExportedDocument(data, name: title + ".pdf")
  }
  #endif

  deinit { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
}

struct ShareDocument: UIViewControllerRepresentable {
  let document: ExportedDocument

  func makeUIViewController(context: Context) -> UIActivityViewController {
    UIActivityViewController(activityItems: [document.url], applicationActivities: nil)
  }

  func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
