import AVFoundation
import ImageIO
import OpenArtifactsCore
import SwiftUI
import UniformTypeIdentifiers
import VisionKit

enum CaptureMedia {
  /// Copy the security-scoped bytes while access is held. A retry never
  /// depends on a provider URL that may already have expired.
  static func read(_ url: URL) async throws -> CaptureFile {
    try await Task.detached(priority: .userInitiated) {
      let scoped = url.startAccessingSecurityScopedResource()
      defer { if scoped { url.stopAccessingSecurityScopedResource() } }
      let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .contentTypeKey])
      guard values.isRegularFile == true else { throw ShareError.unsupported("folder") }
      try ShareComposer.checkSize(values.fileSize)
      let handle = try FileHandle(forReadingFrom: url)
      defer { try? handle.close() }
      var data = Data()
      while let chunk = try handle.read(upToCount: 256 * 1024), !chunk.isEmpty {
        try ShareComposer.checkSize(data.count + chunk.count)
        data.append(chunk)
      }
      if values.contentType?.conforms(to: .heic) == true || values.contentType?.conforms(to: .heif) == true {
        let name = ShareComposer.filename(suggested: url.lastPathComponent, ext: "jpg", fallback: "Photo.jpg")
        return try photo(data, name: name)
      }
      return try CaptureFile(kind: .file, data: data, name: url.lastPathComponent)
    }.value
  }

  /// Decode orientation-aware pixels and write a fresh JPEG without carrying
  /// location metadata from the Photos library into the artifact.
  static func photo(_ data: Data, name: String = "Photo.jpg") throws -> CaptureFile {
    try ShareComposer.checkSize(data.count)
    let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                   kCGImageSourceCreateThumbnailWithTransform: true,
                   kCGImageSourceThumbnailMaxPixelSize: 4096] as CFDictionary
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options),
          let jpeg = UIImage(cgImage: image).jpegData(compressionQuality: 0.9) else {
      throw ShareError.unsupported("image")
    }
    return try CaptureFile(kind: .photo, data: jpeg, name: name)
  }

  @MainActor static func scan(pages: Int, image: (Int) -> UIImage) throws -> CaptureFile {
    guard pages > 0 else { throw ShareError.empty }
    let renderer = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792))
    let bytes = renderer.pdfData { context in
      for index in 0..<pages {
        autoreleasepool {
          let page = image(index)
          let ratio = 792 / max(1, max(page.size.width, page.size.height))
          let bounds = CGRect(x: 0, y: 0, width: page.size.width * ratio, height: page.size.height * ratio)
          context.beginPage(withBounds: bounds, pageInfo: [:])
          page.draw(in: bounds)
        }
      }
    }
    return try CaptureFile(kind: .scan, data: bytes, name: "Scan.pdf", pages: pages)
  }
}

struct CapturePicker: UIViewControllerRepresentable {
  enum Source: String, Identifiable {
    case camera, scanner
    var id: String { rawValue }

    @MainActor var available: Bool {
      UIImagePickerController.isSourceTypeAvailable(.camera) && (self == .camera || VNDocumentCameraViewController.isSupported)
    }
  }

  let source: Source
  let finish: (Result<CaptureFile, Error>?) -> Void

  func makeCoordinator() -> Coordinator { Coordinator(finish: finish) }

  func makeUIViewController(context: Context) -> UIViewController {
    if source == .scanner {
      let scanner = VNDocumentCameraViewController()
      scanner.delegate = context.coordinator
      return scanner
    }
    let picker = UIImagePickerController()
    picker.delegate = context.coordinator
    picker.sourceType = .camera
    picker.mediaTypes = [UTType.image.identifier]
    picker.cameraCaptureMode = .photo
    return picker
  }

  func updateUIViewController(_ controller: UIViewController, context: Context) {}

  @MainActor final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate,
                                      @preconcurrency VNDocumentCameraViewControllerDelegate {
    let finish: (Result<CaptureFile, Error>?) -> Void
    init(finish: @escaping (Result<CaptureFile, Error>?) -> Void) { self.finish = finish }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { finish(nil) }

    func imagePickerController(_ picker: UIImagePickerController,
                               didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
      finish(Result {
        guard let image = info[.originalImage] as? UIImage,
              let data = image.jpegData(compressionQuality: 0.9) else { throw ShareError.empty }
        return try CaptureFile(kind: .photo, data: data, name: "Photo.jpg")
      })
    }

    func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) { finish(nil) }

    func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFailWithError error: Error) {
      finish(.failure(error))
    }

    func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFinishWith scan: VNDocumentCameraScan) {
      finish(Result { try CaptureMedia.scan(pages: scan.pageCount, image: scan.imageOfPage(at:)) })
    }
  }
}
