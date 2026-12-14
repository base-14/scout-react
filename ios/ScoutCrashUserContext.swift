import Foundation

/// The user a crash happened under. KSCrash sends a report on the next
/// launch, when someone else may be logged in, so the SDK keeps the current
/// `user.*` attributes (JSON from the JS side) in KSCrash's in-memory user
/// info, which the crashing process writes into the report's `user` section.
/// The reader then credits the crash to that user, not to whoever is logged in
/// when it is sent; a report without one is sent under the current user, as
/// before. The report key is the one the Android writers use. Free of KSCrash
/// and UIKit so it can be unit-tested with plain swiftc (`make test-ios`).
enum ScoutCrashUserContext {
  static let key = "scout.user_context"
  static let reportKey = "crash.user_context"
  static let internalKeys: Set<String> = [key]

  /// User info holding the user context; empty for an empty one.
  static func userInfo(json: String) -> [String: Any] {
    json.isEmpty ? [:] : [key: json]
  }

  /// Copies the saved user context from the report's user info, if any.
  static func apply(user: [String: Any], to out: inout [String: Any]) {
    guard let json = user[key] as? String, !json.isEmpty else { return }
    out[reportKey] = json
  }
}
