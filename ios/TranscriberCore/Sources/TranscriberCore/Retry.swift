import Foundation

/// Backoff for transient API failures, in parity with the web app's src/retry.js.
public struct RetryPolicy: Sendable {
    public var maxAttempts: Int
    public var baseDelay: Duration
    public var maxDelay: Duration
    var random: @Sendable () -> Double
    var sleep: @Sendable (Duration) async throws -> Void

    public init(maxAttempts: Int = 4, baseDelay: Duration = .milliseconds(500), maxDelay: Duration = .seconds(8)) {
        self.init(maxAttempts: maxAttempts, baseDelay: baseDelay, maxDelay: maxDelay,
                  random: { Double.random(in: 0..<1) }, sleep: { try await Task.sleep(for: $0) })
    }

    init(maxAttempts: Int, baseDelay: Duration, maxDelay: Duration,
         random: @escaping @Sendable () -> Double, sleep: @escaping @Sendable (Duration) async throws -> Void) {
        self.maxAttempts = maxAttempts; self.baseDelay = baseDelay; self.maxDelay = maxDelay
        self.random = random; self.sleep = sleep
    }

    public static let standard = RetryPolicy()
    public static let none = RetryPolicy(maxAttempts: 1)

    /// Full jitter: capped first, so maxDelay is a hard ceiling, then spread so clients
    /// that failed on the same outage don't all come back at once.
    func delay(beforeRetry attempt: Int) -> Duration {
        let capped = min(baseDelay * (1 << min(attempt, 30)), maxDelay)
        return capped * random()
    }

    /// Only a retryable ServiceError is tried again; anything else, or the last
    /// failure, is rethrown unchanged. Cancelling the task cancels the wait.
    func run<T>(_ operation: () async throws -> T) async throws -> T {
        var attempt = 0
        while true {
            do {
                return try await operation()
            } catch let error as ServiceError where error.retryable && attempt < maxAttempts - 1 {
                try await sleep(delay(beforeRetry: attempt))
                attempt += 1
            }
        }
    }
}
