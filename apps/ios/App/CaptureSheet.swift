import AVFoundation
import OpenArtifactsCore
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

@Observable @MainActor
final class CaptureSession {
  enum Step { case menu, camera, denied, unavailable, folder, review, upload, paused }
  enum Source { case photos, files, camera, scan }
  let capture: LibraryCapture
  var step: Step = .menu
  var picking: Source?
  var pickerError: String?
  var showPhotos = false
  var showFiles = false
  var camera: CapturePicker.Source?
  var reading = false

  init(_ capture: LibraryCapture) { self.capture = capture }

  func choose(_ source: Source) {
    pickerError = nil
    picking = source
    switch source {
    case .photos: showPhotos = true
    case .files: showFiles = true
    case .camera, .scan:
      let picker: CapturePicker.Source = source == .camera ? .camera : .scanner
      guard picker.available else { step = .unavailable; return }
      Task {
        let authorized = switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: true
        case .notDetermined: await AVCaptureDevice.requestAccess(for: .video)
        default: false
        }
        guard self.step == .camera else { return }
        if authorized { camera = picker } else { step = .denied }
      }
    }
  }

  func accept(_ result: Result<CaptureFile, Error>?) {
    reading = false
    camera = nil
    guard let result else { return }
    switch result {
    case .success(let file):
      capture.choose(file)
      pickerError = nil
      step = .review
    case .failure(let error):
      guard (error as? CocoaError)?.code != .userCancelled, !(error is CancellationError) else { return }
      pickerError = (error as? ShareError)?.errorDescription ?? "Couldn’t open this file. Choose again."
      step = picking == .camera || picking == .scan ? .camera : .menu
    }
  }
}

struct CaptureSheet: View {
  @Bindable var flow: CaptureSession
  let close: () -> Void
  let created: (Folder) -> Void
  let uploaded: (ArtifactSummary) -> Void
  @State private var photo: PhotosPickerItem?
  private var model: LibraryCapture { flow.capture }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      switch flow.step {
      case .menu: menu
      case .camera: camera
      case .denied, .unavailable: denied
      case .folder: folder
      case .review: review
      case .upload, .paused: progress
      }
      if flow.reading { ProgressView().frame(maxWidth: .infinity).accessibilityLabel("Opening file") }
      if let message = flow.pickerError, let source = flow.picking {
        ActionNotice(text: message, error: true)
        Button("Choose again") { flow.choose(source) }.buttonStyle(ActionButton())
      }
    }
    .foregroundStyle(OA.text)
    .photosPicker(isPresented: $flow.showPhotos, selection: $photo, matching: .images, photoLibrary: .shared())
    .task(id: photo) {
      guard let photo else { return }
      flow.reading = true
      defer { self.photo = nil }
      do {
        guard let data = try await photo.loadTransferable(type: Data.self) else { throw ShareError.empty }
        let file = try await Task.detached(priority: .userInitiated) { try CaptureMedia.photo(data) }.value
        try Task.checkCancellation()
        flow.accept(.success(file))
      } catch { flow.accept(.failure(error)) }
    }
    .fileImporter(isPresented: $flow.showFiles, allowedContentTypes: [.data]) { result in
      Task { @MainActor in
        flow.reading = true
        do { flow.accept(.success(try await CaptureMedia.read(result.get()))) }
        catch { flow.accept(.failure(error)) }
      }
    }
    .fullScreenCover(item: $flow.camera) { source in
      CapturePicker(source: source, finish: flow.accept).ignoresSafeArea()
    }
  }

  private var destination: some View { ActionNote("Destination · " + model.destination) }

  @ViewBuilder private var menu: some View {
    TriageSheetTitle(title: "Add to " + (model.parent?.name ?? "Library"), close: close)
    destination
    if !model.ready {
      if let error = model.error {
        ActionNotice(text: error, error: true)
        Button("Retry") { Task { await model.prepare() } }.buttonStyle(ActionButton())
      } else {
        ProgressView().frame(maxWidth: .infinity).accessibilityLabel("Loading folder access")
      }
    }
    if model.canUpload {
      ActionPanel {
        ActionLine(icon: "Image", title: "Photos", next: true, divided: false) { flow.choose(.photos) }
        ActionLine(icon: "Files", title: "Files", next: true) { flow.choose(.files) }
        ActionLine(icon: "Camera", title: "Camera", hint: "Photo or scan", next: true) {
          flow.pickerError = nil
          flow.step = .camera
        }
      }.disabled(flow.reading)
    }
    if model.canCreateFolder {
      ActionPanel {
        ActionLine(icon: "FolderPlus", title: "New Folder", next: true, divided: false) {
          flow.pickerError = nil
          flow.step = .folder
        }
      }.disabled(flow.reading)
    }
  }

  @ViewBuilder private var camera: some View {
    TriageSheetTitle(title: "Camera", button: "Back") { flow.pickerError = nil; flow.step = .menu }
    destination
    ActionPanel {
      ActionLine(icon: "Camera", title: "Take a photo", next: true, divided: false) { flow.choose(.camera) }
      ActionLine(icon: "ScanLine", title: "Scan document", next: true) { flow.choose(.scan) }
    }
  }

  @ViewBuilder private var denied: some View {
    let unavailable = flow.step == .unavailable
    TriageSheetTitle(title: unavailable ? "Camera unavailable" : "Camera access is off") { flow.step = .menu }
    Text(unavailable ? "Choose a saved file instead." :
         "Allow camera access for Open Artifacts in iPhone Settings, or choose a saved file.").triageText(15)
    Button("Choose from Files") { flow.choose(.files) }.buttonStyle(ActionButton(primary: true))
  }

  @ViewBuilder private var folder: some View {
    @Bindable var model = model
    TriageSheetTitle(title: "New Folder") { flow.step = .menu }.disabled(model.busy)
    destination
    ActionField(label: "Folder name", text: $model.folderName).disabled(model.busy)
    if let error = model.error { ActionNotice(text: error, error: true) }
    Button("Create folder") {
      Task { if let folder = await model.createFolder() { created(folder) } }
    }.buttonStyle(ActionButton(primary: true)).disabled(!model.validFolderName || !model.canCreateFolder || model.busy)
  }

  @ViewBuilder private var review: some View {
    @Bindable var model = model
    if let file = model.file {
      TriageSheetTitle(title: "Review " + file.kind.rawValue) { model.choose(nil); flow.step = .menu }
      destination
      VStack(alignment: .leading, spacing: 10) {
        if file.kind == .photo, let image = UIImage(data: file.data) {
          Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: 160)
            .accessibilityLabel("Selected photo")
        } else {
          ActionIcon("FileText", 35)
        }
        Text(file.detail).triageText(15, 700)
      }.actionCard()
      ActionField(label: "Name", text: $model.name)
      Button("Upload") { flow.step = .upload }
        .buttonStyle(ActionButton(primary: true)).disabled(model.fileName == nil || !model.canUpload)
    }
  }

  @ViewBuilder private var progress: some View {
    let paused = flow.step == .paused
    TriageSheetTitle(title: paused ? "Upload paused" : "Uploading", close: close)
    destination
    HStack(spacing: 8) {
      ActionIcon("FileUp", 18)
      Text(model.fileName ?? model.name).triageText(15, 700).fixedSize(horizontal: false, vertical: true)
    }
    if paused {
      if let error = model.error { ActionNotice(text: error, error: true) }
      Button("Retry upload") { flow.step = .upload }.buttonStyle(ActionButton(primary: true))
    } else {
      ProgressView(value: model.progress).tint(OA.accentFg).accessibilityLabel("Uploading")
        .task {
          let page = await model.upload()
          guard !Task.isCancelled else { return }
          if let page { uploaded(page) } else { flow.step = .paused }
        }
      ActionNote("\(Int(model.progress * 100))% uploaded")
    }
  }
}
