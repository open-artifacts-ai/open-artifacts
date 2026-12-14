// swift-tools-version:6.0
import PackageDescription

let package = Package(
  name: "OpenArtifactsCore",
  platforms: [.iOS(.v17), .macOS(.v14)],
  products: [
    .library(name: "OpenArtifactsCore", targets: ["OpenArtifactsCore"]),
  ],
  targets: [
    .target(name: "OpenArtifactsCore"),
    .testTarget(
      name: "OpenArtifactsCoreTests",
      dependencies: ["OpenArtifactsCore"]
    ),
  ]
)
