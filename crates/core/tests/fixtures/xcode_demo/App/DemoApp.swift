import SwiftUI
import FeatureA
import FeatureB

@main
struct DemoApp: App {
    var body: some Scene {
        WindowGroup { Text(makeTitle()) }
    }
}

func makeTitle() -> String {
    let counter = Counter(start: 1)
    counter.increment()
    return Greeter.greet(name: "app") + helperSuffix(counter.value)
}
