import FeatureA

public final class Counter {
    public private(set) var value: Int
    public init(start: Int) { value = start }
    public func increment() {
        value += 1
        _ = Greeter.greet(name: "counter")
    }
}
