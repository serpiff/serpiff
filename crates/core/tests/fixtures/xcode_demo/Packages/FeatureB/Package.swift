// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "FeatureB",
    platforms: [.iOS(.v17)],
    products: [.library(name: "FeatureB", targets: ["FeatureB"])],
    dependencies: [.package(path: "../FeatureA")],
    targets: [.target(name: "FeatureB", dependencies: ["FeatureA"])]
)
