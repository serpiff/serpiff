// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "FeatureA",
    platforms: [.iOS(.v17)],
    products: [.library(name: "FeatureA", targets: ["FeatureA"])],
    targets: [.target(name: "FeatureA")]
)
