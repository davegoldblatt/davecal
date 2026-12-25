import ExpoModulesCore
import UIKit

private let onKeyCommandEventName = "onKeyCommand"
private let onKeyCommandNotification = Notification.Name("DavecalOnKeyCommandNotification")

@MainActor
final class DavecalKeyCommandState {
  static let shared = DavecalKeyCommandState()
  var listNavigationActive: Bool = false
  var quickCreateActive: Bool = false
  private init() {}
}

private struct KeyCommandSpec {
  let input: String
  let modifiers: UIKeyModifierFlags
  let jsKey: String
  let jsCode: String
  let allowInTextInput: Bool
  let allowOnlyWhenQuickCreateInTextInput: Bool
  let allowOnlyWhenListNavigationInTextField: Bool
  let wantsSystemPriority: Bool
}

private let ALL_KEY_COMMAND_SPECS: [KeyCommandSpec] = {
  var specs: [KeyCommandSpec] = []

  // Escape & Command Center (allowed inside non-composing text inputs)
  specs.append(KeyCommandSpec(
    input: UIKeyCommand.inputEscape,
    modifiers: [],
    jsKey: "Escape",
    jsCode: "Escape",
    allowInTextInput: true,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: true
  ))
  specs.append(KeyCommandSpec(
    input: "k",
    modifiers: [.command],
    jsKey: "k",
    jsCode: "KeyK",
    allowInTextInput: true,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: true
  ))

  // Quick Create video toggle with Command+Shift+M (safe inside text inputs, unlike Option+M)
  specs.append(KeyCommandSpec(
    input: "m",
    modifiers: [.command, .shift],
    jsKey: "M",
    jsCode: "KeyM",
    allowInTextInput: true,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: true
  ))

  // Sync (Cmd+R) and Show All Accounts (Cmd+0)
  specs.append(KeyCommandSpec(
    input: "r",
    modifiers: [.command],
    jsKey: "r",
    jsCode: "KeyR",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: true
  ))
  specs.append(KeyCommandSpec(
    input: "0",
    modifiers: [.command],
    jsKey: "0",
    jsCode: "Digit0",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: true
  ))

  // Cmd+1..9 (toggle account, or select target account while Quick Create input is focused) & Opt+1..9 (solo account)
  for digit in 1...9 {
    let digitStr = String(digit)
    specs.append(KeyCommandSpec(
      input: digitStr,
      modifiers: [.command],
      jsKey: digitStr,
      jsCode: "Digit\(digitStr)",
      allowInTextInput: false,
      allowOnlyWhenQuickCreateInTextInput: true,
      allowOnlyWhenListNavigationInTextField: false,
      wantsSystemPriority: true
    ))
    specs.append(KeyCommandSpec(
      input: digitStr,
      modifiers: [.alternate],
      jsKey: digitStr,
      jsCode: "Digit\(digitStr)",
      allowInTextInput: false,
      allowOnlyWhenQuickCreateInTextInput: false,
      allowOnlyWhenListNavigationInTextField: false,
      wantsSystemPriority: true
    ))
  }

  // N-Day horizons 2..7
  for nDay in 2...7 {
    let nStr = String(nDay)
    specs.append(KeyCommandSpec(
      input: nStr,
      modifiers: [],
      jsKey: nStr,
      jsCode: "Digit\(nStr)",
      allowInTextInput: false,
      allowOnlyWhenQuickCreateInTextInput: false,
      allowOnlyWhenListNavigationInTextField: false,
      wantsSystemPriority: false
    ))
  }

  // Arrow keys (Up/Down also allowed when Search or Command Center single-line UITextField is focused)
  specs.append(KeyCommandSpec(
    input: UIKeyCommand.inputLeftArrow,
    modifiers: [],
    jsKey: "ArrowLeft",
    jsCode: "ArrowLeft",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: true
  ))
  specs.append(KeyCommandSpec(
    input: UIKeyCommand.inputRightArrow,
    modifiers: [],
    jsKey: "ArrowRight",
    jsCode: "ArrowRight",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: true
  ))
  specs.append(KeyCommandSpec(
    input: UIKeyCommand.inputDownArrow,
    modifiers: [],
    jsKey: "ArrowDown",
    jsCode: "ArrowDown",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: true,
    wantsSystemPriority: true
  ))
  specs.append(KeyCommandSpec(
    input: UIKeyCommand.inputUpArrow,
    modifiers: [],
    jsKey: "ArrowUp",
    jsCode: "ArrowUp",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: true,
    wantsSystemPriority: true
  ))

  // Single-letter unmodified shortcuts
  let letters: [(String, String)] = [
    ("h", "KeyH"),
    ("l", "KeyL"),
    ("j", "KeyJ"),
    ("k", "KeyK"),
    ("t", "KeyT"),
    ("d", "KeyD"),
    ("w", "KeyW"),
    ("m", "KeyM"),
    ("c", "KeyC"),
    ("e", "KeyE"),
    ("y", "KeyY"),
    ("n", "KeyN"),
    ("v", "KeyV"),
    ("s", "KeyS"),
    ("a", "KeyA"),
    ("z", "KeyZ"),
    ("f", "KeyF"),
  ]
  for (letter, code) in letters {
    specs.append(KeyCommandSpec(
      input: letter,
      modifiers: [],
      jsKey: letter,
      jsCode: code,
      allowInTextInput: false,
      allowOnlyWhenQuickCreateInTextInput: false,
      allowOnlyWhenListNavigationInTextField: false,
      wantsSystemPriority: false
    ))
  }

  // Slash search trigger + ? (Shift+/) shortcut guide trigger
  specs.append(KeyCommandSpec(
    input: "/",
    modifiers: [],
    jsKey: "/",
    jsCode: "Slash",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: false
  ))
  specs.append(KeyCommandSpec(
    input: "/",
    modifiers: [.shift],
    jsKey: "?",
    jsCode: "Slash",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: false
  ))
  specs.append(KeyCommandSpec(
    input: "?",
    modifiers: [],
    jsKey: "?",
    jsCode: "Slash",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: false
  ))

  // Shifted single-key shortcuts: Shift+M (Month), Shift+T (Theme Gallery), Shift+F (Shortcut HUD)
  let shiftedLetters: [(String, String, String)] = [
    ("m", "M", "KeyM"),
    ("t", "T", "KeyT"),
    ("f", "F", "KeyF"),
  ]
  for (input, jsKey, code) in shiftedLetters {
    specs.append(KeyCommandSpec(
      input: input,
      modifiers: [.shift],
      jsKey: jsKey,
      jsCode: code,
      allowInTextInput: false,
      allowOnlyWhenQuickCreateInTextInput: false,
      allowOnlyWhenListNavigationInTextField: false,
      wantsSystemPriority: false
    ))
  }

  // Option+M and Option+T (only when no UITextInput is first responder so international Option-key entry stays clean)
  specs.append(KeyCommandSpec(
    input: "m",
    modifiers: [.alternate],
    jsKey: "m",
    jsCode: "KeyM",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: false
  ))
  specs.append(KeyCommandSpec(
    input: "t",
    modifiers: [.alternate],
    jsKey: "t",
    jsCode: "KeyT",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: false
  ))

  // Return, Backspace, and Forward Delete (only when no UITextInput is first responder)
  specs.append(KeyCommandSpec(
    input: "\r",
    modifiers: [],
    jsKey: "Enter",
    jsCode: "Enter",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: false
  ))
  specs.append(KeyCommandSpec(
    input: "\u{8}",
    modifiers: [],
    jsKey: "Backspace",
    jsCode: "Backspace",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: false
  ))
  specs.append(KeyCommandSpec(
    input: UIKeyCommand.inputDelete,
    modifiers: [],
    jsKey: "Delete",
    jsCode: "Delete",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: false
  ))

  // Cmd+C for copying availability slots when no text input owns focus
  specs.append(KeyCommandSpec(
    input: "c",
    modifiers: [.command],
    jsKey: "c",
    jsCode: "KeyC",
    allowInTextInput: false,
    allowOnlyWhenQuickCreateInTextInput: false,
    allowOnlyWhenListNavigationInTextField: false,
    wantsSystemPriority: false
  ))

  return specs
}()

@MainActor
private func findFirstResponder(in view: UIView) -> UIResponder? {
  if view.isFirstResponder {
    return view
  }
  for subview in view.subviews {
    if let found = findFirstResponder(in: subview) {
      return found
    }
  }
  return nil
}

@MainActor
private func resolveActiveFirstResponder(fallbackWindow: UIWindow?) -> UIResponder? {
  let scenes = UIApplication.shared.connectedScenes
    .compactMap { $0 as? UIWindowScene }
    .sorted { lhs, rhs in
      let lActive = lhs.activationState == .foregroundActive ? 0 : 1
      let rActive = rhs.activationState == .foregroundActive ? 0 : 1
      return lActive < rActive
    }

  for scene in scenes {
    if let keyWin = scene.windows.first(where: { $0.isKeyWindow }),
       let found = findFirstResponder(in: keyWin) {
      return found
    }
    for win in scene.windows where !win.isHidden {
      if let found = findFirstResponder(in: win) {
        return found
      }
    }
  }

  if let fallbackWindow, let found = findFirstResponder(in: fallbackWindow) {
    return found
  }
  return nil
}

@MainActor
private func inspectCurrentTextInputState(fallbackWindow: UIWindow?) -> (
  isTextInput: Bool,
  isMultilineTextView: Bool,
  hasMarkedText: Bool
) {
  guard let responder = resolveActiveFirstResponder(fallbackWindow: fallbackWindow) else {
    return (false, false, false)
  }
  if let textInput = responder as? UITextInput {
    let marked = textInput.markedTextRange != nil
    let isTextView = responder is UITextView
    return (true, isTextView, marked)
  }
  if responder is UITextField || responder is UITextView {
    return (true, responder is UITextView, false)
  }
  return (false, false, false)
}

@MainActor
private func isSpecPermitted(
  _ spec: KeyCommandSpec,
  isTextInput: Bool,
  isMultilineTextView: Bool,
  hasMarkedText: Bool
) -> Bool {
  if hasMarkedText {
    return false
  }
  if !isTextInput {
    return true
  }
  if spec.allowInTextInput {
    return true
  }
  if spec.allowOnlyWhenQuickCreateInTextInput && DavecalKeyCommandState.shared.quickCreateActive {
    return true
  }
  if spec.allowOnlyWhenListNavigationInTextField &&
     DavecalKeyCommandState.shared.listNavigationActive &&
     !isMultilineTextView {
    return true
  }
  return false
}

public final class DavecalKeyCommandRootViewController: ExpoRootViewController {
  public override var keyCommands: [UIKeyCommand]? {
    let textState = inspectCurrentTextInputState(fallbackWindow: self.viewIfLoaded?.window)
    if textState.hasMarkedText {
      return []
    }

    var commands: [UIKeyCommand] = []
    commands.reserveCapacity(ALL_KEY_COMMAND_SPECS.count)

    for (idx, spec) in ALL_KEY_COMMAND_SPECS.enumerated() {
      if !isSpecPermitted(
        spec,
        isTextInput: textState.isTextInput,
        isMultilineTextView: textState.isMultilineTextView,
        hasMarkedText: textState.hasMarkedText
      ) {
        continue
      }
      let cmd = UIKeyCommand(
        title: "",
        image: nil,
        action: #selector(handleDavecalKeyCommand(_:)),
        input: spec.input,
        modifierFlags: spec.modifiers,
        propertyList: idx
      )
      if spec.wantsSystemPriority {
        cmd.wantsPriorityOverSystemBehavior = true
      }
      commands.append(cmd)
    }

    return commands
  }

  @objc
  private func handleDavecalKeyCommand(_ sender: UIKeyCommand) {
    guard let idx = sender.propertyList as? Int,
          idx >= 0,
          idx < ALL_KEY_COMMAND_SPECS.count else {
      return
    }
    let spec = ALL_KEY_COMMAND_SPECS[idx]
    let textState = inspectCurrentTextInputState(fallbackWindow: self.viewIfLoaded?.window)
    guard isSpecPermitted(
      spec,
      isTextInput: textState.isTextInput,
      isMultilineTextView: textState.isMultilineTextView,
      hasMarkedText: textState.hasMarkedText
    ) else {
      return
    }

    let payload: [String: Any] = [
      "key": spec.jsKey,
      "code": spec.jsCode,
      "metaKey": spec.modifiers.contains(.command),
      "ctrlKey": spec.modifiers.contains(.control),
      "altKey": spec.modifiers.contains(.alternate),
      "shiftKey": spec.modifiers.contains(.shift),
      "isTextInputFocused": textState.isTextInput,
      "hasMarkedText": textState.hasMarkedText
    ]

    NotificationCenter.default.post(
      name: onKeyCommandNotification,
      object: nil,
      userInfo: payload
    )
  }
}

public final class DavecalKeyCommandsReactDelegateHandler: ExpoReactDelegateHandler {
  public override func createRootViewController() -> UIViewController? {
    return DavecalKeyCommandRootViewController()
  }
}

public final class DavecalKeyCommandsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("DavecalKeyCommands")

    Constants([
      "isBootProbeRequested": ProcessInfo.processInfo.environment["DAVECAL_IOS_BOOT_PROBE"] == "1",
      "bundleIdentifier": Bundle.main.bundleIdentifier ?? ""
    ])

    Events(onKeyCommandEventName)

    OnStartObserving(onKeyCommandEventName) {
      NotificationCenter.default.addObserver(
        self,
        selector: #selector(self.forwardKeyCommandNotification(_:)),
        name: onKeyCommandNotification,
        object: nil
      )
    }

    OnStopObserving(onKeyCommandEventName) {
      NotificationCenter.default.removeObserver(
        self,
        name: onKeyCommandNotification,
        object: nil
      )
    }

    Function("setKeyboardOverlayContext") { (listNavigationActive: Bool, quickCreateActive: Bool) in
      DispatchQueue.main.async {
        DavecalKeyCommandState.shared.listNavigationActive = listNavigationActive
        DavecalKeyCommandState.shared.quickCreateActive = quickCreateActive
      }
    }
  }

  @objc
  private func forwardKeyCommandNotification(_ notification: Notification) {
    guard let info = notification.userInfo as? [String: Any] else {
      return
    }
    self.sendEvent(onKeyCommandEventName, info)
  }
}
