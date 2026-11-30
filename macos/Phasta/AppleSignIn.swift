import AppKit
import AuthenticationServices
import Security

/// Native “Sign in with Apple”: the system sheet instead of the Auth0 web window.
///
/// Works only in builds with the `com.apple.developer.applesignin` entitlement (signed with a
/// Development/App Store profile). Without it the shell does not advertise the capability to the backend, and Apple
/// sign-in goes through the former web flow (ASWebAuthenticationSession).
/// Phasta does not request name or email: Apple returns only an authorization code, which the backend
/// exchanges with Auth0 for tokens (Native Social Login). The code is not written to the log.
final class AppleSignIn: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    enum Outcome { case code(String), canceled, failed }

    static let available: Bool = {
        guard let task = SecTaskCreateFromSelf(nil),
              let value = SecTaskCopyValueForEntitlement(task, "com.apple.developer.applesignin" as CFString, nil) else { return false }
        return (value as? [String])?.isEmpty == false
    }()

    private let anchor: () -> NSWindow
    private var controller: ASAuthorizationController?
    private var attempt: String?
    private var finish: ((String, Outcome) -> Void)?

    init(anchor: @escaping () -> NSWindow) { self.anchor = anchor }

    func start(attempt: String, finish: @escaping (String, Outcome) -> Void) {
        cancel()
        let request = ASAuthorizationAppleIDProvider().createRequest()
        request.requestedScopes = []  // no name, no email; Auth0 does not allow a nonce
        let controller = ASAuthorizationController(authorizationRequests: [request])
        controller.delegate = self
        controller.presentationContextProvider = self
        self.controller = controller
        self.attempt = attempt
        self.finish = finish
        controller.performRequests()
    }

    /// Closes the sheet if the backend cancelled the attempt (sign-out, timeout). No response is sent.
    func cancel(attempt expected: String? = nil) {
        guard controller != nil, expected == nil || expected == attempt else { return }
        finish = nil
        controller?.cancel()
        controller = nil; attempt = nil
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor { anchor() }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
              let data = credential.authorizationCode, let code = String(data: data, encoding: .utf8), !code.isEmpty else {
            ShellDiagnostics.shared.record("sign-in", "Apple returned no authorization code")
            complete(controller, .failed); return
        }
        complete(controller, .code(code))
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        let code = (error as? ASAuthorizationError)?.code
        if code != .canceled {
            ShellDiagnostics.shared.record("sign-in", "Sign in with Apple failed with code \((error as NSError).code)")
        }
        complete(controller, code == .canceled ? .canceled : .failed)
    }

    private func complete(_ finished: ASAuthorizationController, _ outcome: Outcome) {
        guard finished === controller, let attempt = attempt, let finish = finish else { return }
        self.controller = nil; self.attempt = nil; self.finish = nil
        finish(attempt, outcome)
    }
}
