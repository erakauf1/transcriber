import Foundation
import Synchronization
import Testing
@testable import TranscriberCore

extension RetryPolicy {
    static let instant = RetryPolicy(maxAttempts: 4, baseDelay: .milliseconds(500), maxDelay: .seconds(8),
                                     random: { 0.5 }, sleep: { _ in })
}

final class CallCounter: Sendable {
    private let count = Mutex(0)
    func next() -> Int { count.withLock { $0 += 1; return $0 } }
    var value: Int { count.withLock { $0 } }
}

/// Replies with `failures` in order, then `success` for every later call.
func sequencedSession(_ failures: [(status: Int, body: Data)], then success: (status: Int, body: Data),
                      calls: CallCounter) -> URLSession {
    StubURLProtocol.session { _ in
        let n = calls.next()
        return n <= failures.count ? failures[n - 1] : success
    }
}

struct RetryPolicyTests {
    @Test func fullJitterIsCappedBeforeJitter() {
        let p = RetryPolicy(maxAttempts: 4, baseDelay: .milliseconds(500), maxDelay: .seconds(8),
                            random: { 0.999 }, sleep: { _ in })
        #expect(p.delay(beforeRetry: 0) < .milliseconds(500))
        #expect(p.delay(beforeRetry: 2) > .milliseconds(1900))
        #expect(p.delay(beforeRetry: 10) < .seconds(8))
        #expect(p.delay(beforeRetry: 60) < .seconds(8))
    }

    @Test func classifiesHTTPStatuses() {
        for status in [429, 500, 502, 503, 504, 529] {
            #expect(ServiceError.isRetryable(status: status, body: nil))
        }
        for status in [400, 401, 402, 403, 404] {
            #expect(!ServiceError.isRetryable(status: status, body: nil))
        }
        #expect(!ServiceError.isRetryable(status: 429, body: ["error": ["code": "insufficient_quota"]]))
        #expect(ServiceError.isRetryable(status: 429, body: ["error": ["code": "rate_limit_exceeded"]]))
    }

    @Test func classifiesNetworkErrors() {
        #expect(ServiceError.isRetryable(URLError(.timedOut)))
        #expect(ServiceError.isRetryable(URLError(.networkConnectionLost)))
        #expect(!ServiceError.isRetryable(URLError(.cancelled)))
        #expect(!ServiceError.isRetryable(CancellationError()))
    }

    @Test func prefixReplacementKeepsRetryable() {
        let e = ServiceError("Request failed (HTTP 503)", retryable: true).replacingPrefix("Request failed", with: "Cleanup failed")
        #expect(e == ServiceError("Cleanup failed (HTTP 503)", retryable: true))
    }

    @Test func cancellationStopsTheWait() async {
        let p = RetryPolicy(maxAttempts: 4, baseDelay: .seconds(60), maxDelay: .seconds(60),
                            random: { 1 }, sleep: { try await Task.sleep(for: $0) })
        let task = Task { try await p.run { () async throws -> Int in throw ServiceError("x", retryable: true) } }
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
    }
}

struct TranscriberRetryTests {
    func audioFile() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appending(path: "\(UUID()).m4a")
        try Data("AUDIO".utf8).write(to: url)
        return url
    }
    let rateLimited = StubURLProtocol.json(["error": ["message": "slow down", "code": "rate_limit_exceeded"]], status: 429)

    @Test func recoversFromTwoRateLimits() async throws {
        let calls = CallCounter()
        let session = sequencedSession([rateLimited, rateLimited], then: StubURLProtocol.json(["text": "ok"]), calls: calls)
        let text = try await Transcriber(session: session, retry: .instant).transcribe(fileURL: try audioFile(), apiKey: "sk")
        #expect(text == "ok")
        #expect(calls.value == 3)
    }

    @Test func givesUpAfterFourAttempts() async throws {
        let calls = CallCounter()
        let session = sequencedSession([], then: rateLimited, calls: calls)
        await #expect(throws: ServiceError("Transcription failed (HTTP 429)", retryable: true)) {
            try await Transcriber(session: session, retry: .instant).transcribe(fileURL: try audioFile(), apiKey: "sk")
        }
        #expect(calls.value == 4)
    }

    @Test func doesNotRetryOutOfQuota() async throws {
        let calls = CallCounter()
        let session = sequencedSession([], then: StubURLProtocol.json(["error": ["code": "insufficient_quota"]], status: 429), calls: calls)
        await #expect(throws: ServiceError("Transcription failed (HTTP 429)")) {
            try await Transcriber(session: session, retry: .instant).transcribe(fileURL: try audioFile(), apiKey: "sk")
        }
        #expect(calls.value == 1)
    }

    @Test func doesNotRetryEmptyTranscript() async throws {
        let calls = CallCounter()
        let session = sequencedSession([], then: StubURLProtocol.json(["text": " "]), calls: calls)
        await #expect(throws: ServiceError("Transcription returned empty text")) {
            try await Transcriber(session: session, retry: .instant).transcribe(fileURL: try audioFile(), apiKey: "sk")
        }
        #expect(calls.value == 1)
    }
}

struct CleanupRetryTests {
    let step = StepConfig(provider: .anthropic, model: "claude-sonnet-5", apiKey: "k")
    let ok = StubURLProtocol.json(["content": [["type": "text", "text": "clean"]]])

    @Test func recoversFromOverload() async throws {
        let calls = CallCounter()
        let overloaded = StubURLProtocol.json(["type": "error", "error": ["type": "overloaded_error", "message": "overloaded"]], status: 529)
        let session = sequencedSession([overloaded], then: ok, calls: calls)
        let out = try await Cleanup.run(text: "raw", language: .en, step: step, client: LLMClient(session: session), retry: .instant)
        #expect(out == "clean")
        #expect(calls.value == 2)
    }

    @Test func doesNotRetryBadKey() async throws {
        let calls = CallCounter()
        let session = sequencedSession([], then: StubURLProtocol.json(["error": ["message": "invalid x-api-key"]], status: 401), calls: calls)
        await #expect(throws: ServiceError("Cleanup failed: invalid x-api-key")) {
            try await Cleanup.run(text: "raw", language: .en, step: step, client: LLMClient(session: session), retry: .instant)
        }
        #expect(calls.value == 1)
    }

    @Test func doesNotRetryOpenRouterOutOfCredit() async throws {
        let calls = CallCounter()
        let session = sequencedSession([], then: StubURLProtocol.json(["error": ["message": "Insufficient credits"]], status: 402), calls: calls)
        let step = StepConfig(provider: .openrouter, model: "openrouter/auto", apiKey: "k")
        await #expect(throws: ServiceError("Cleanup failed: Insufficient credits")) {
            try await Cleanup.run(text: "raw", language: .en, step: step, client: LLMClient(session: session), retry: .instant)
        }
        #expect(calls.value == 1)
    }
}
