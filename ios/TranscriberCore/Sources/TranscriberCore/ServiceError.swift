import Foundation

public struct ServiceError: Error, Equatable, LocalizedError, Sendable {
    public let message: String
    /// A rate limit, overload or network blip: worth backing off and trying again.
    public let retryable: Bool

    public init(_ message: String, retryable: Bool = false) {
        self.message = message
        self.retryable = retryable
    }

    public var errorDescription: String? { message }

    public func replacingPrefix(_ prefix: String, with replacement: String) -> ServiceError {
        message.hasPrefix(prefix)
            ? ServiceError(replacement + message.dropFirst(prefix.count), retryable: retryable)
            : self
    }

    static let retryableStatuses: Set<Int> = [429, 500, 502, 503, 504, 529]

    /// OpenAI (and OpenRouter) use 429 both for "slow down" and for an empty balance;
    /// the second is a billing problem no amount of waiting fixes.
    static func isRetryable(status: Int, body: [String: Any]?) -> Bool {
        let code = (body?["error"] as? [String: Any])?["code"] as? String
        if status == 429 && code == "insufficient_quota" { return false }
        return retryableStatuses.contains(status)
    }

    static func isRetryable(_ error: any Error) -> Bool {
        guard let error = error as? URLError else { return false }
        switch error.code {
        case .timedOut, .networkConnectionLost, .notConnectedToInternet,
             .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed:
            return true
        default:
            return false
        }
    }

    static func network(_ error: any Error) -> ServiceError {
        ServiceError("Network error: \(error.localizedDescription)", retryable: isRetryable(error))
    }
}
