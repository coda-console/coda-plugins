// Safari 27+ 的无障碍树观测与受限按钮点击。只在 macOS 运行；由 scripts/npm-browser.mjs 按源码哈希编译缓存。
//   snapshot                         只读，输出 JSON
//   press-web-button <按钮名> <id>   仅 "Sign In" / "Use security key"
//   press-passkey-continue <id>      仅 npmjs.com 的 Passkey 确认弹窗里的「继续 / Continue」
//   press-passkey-choice <id>        仅 npmjs.com 的多凭据弹窗：用 AXPress 或 AXSelected 选第一条通行密钥；第二次扫描完整且「继续」仍在同一张 Sheet 上才再点
//   press-human-checkbox <id>        仅恰好一个已启用、文案匹配的人机验证复选框
// <id> 是本次 CLI 授权的标识：点击时焦点窗口活动网页的 AXURL 必须属于它（路径 /auth/cli/<id>、/login/cli/<id> 或 next=/login/cli/<id>）。
// 只用 AXPress 和 AXSelected，不合成鼠标事件；绝不读取任何输入框的值（密码框只报告存在与归属）。
import AppKit
import ApplicationServices
import Foundation

enum K {
    static let safari = "com.apple.Safari"
    static let helper = "com.apple.AuthenticationServices.Helper"
    static let webButtons = ["Sign In", "Use security key"]
    static let continueTitles = ["继续", "Continue"]
    static let choiceRoles: Set<String> = ["AXRadioButton", "AXRow", "AXCell", "AXPopUpButton", "AXMenuButton", "AXComboBox"]
    // 与 npm-browser.mjs 的 HUMAN_CHECKBOX 一致。
    static let humanCheckbox = try! NSRegularExpression(pattern: #"请验证您是真人|Verify you are human"#, options: [.caseInsensitive])
    static let maxNodes = 20000
    static let maxDepth = 60
}

func attr(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}

func text(_ e: AXUIElement, _ name: String) -> String? {
    guard let s = attr(e, name) as? String else { return nil }
    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty ? nil : t
}

func textNoted(_ e: AXUIElement, _ name: String, _ gaps: Gaps) -> String? {
    guard let s = read(e, name, gaps) as? String else { return nil }
    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty ? nil : t
}

// 扫描没读全的原因；只记第一条。
final class Gaps {
    var reason: String?
    func note(_ r: String) { if reason == nil { reason = r } }
}

// 没有该属性（noValue / attributeUnsupported）是正常的；其他读取错误或超时算扫描不完整。
func read(_ e: AXUIElement, _ name: String, _ gaps: Gaps) -> CFTypeRef? {
    var v: CFTypeRef?
    let r = AXUIElementCopyAttributeValue(e, name as CFString, &v)
    if r == .success { return v }
    if r != .noValue && r != .attributeUnsupported { gaps.note("读取 \(name) 出错（\(r.rawValue)）") }
    return nil
}

func children(_ e: AXUIElement, _ gaps: Gaps) -> [AXUIElement] { read(e, "AXChildren", gaps) as? [AXUIElement] ?? [] }

func role(_ e: AXUIElement, _ gaps: Gaps) -> String { read(e, "AXRole", gaps) as? String ?? "" }

func withinLimits(_ depth: Int, _ nodes: Int, _ gaps: Gaps) -> Bool {
    if depth >= K.maxDepth { gaps.note("达到深度上限"); return false }
    if nodes >= K.maxNodes { gaps.note("达到节点数上限"); return false }
    return true
}

func urlString(_ e: AXUIElement) -> String? {
    guard let v = attr(e, "AXURL") else { return nil }
    if CFGetTypeID(v) == CFURLGetTypeID() { return CFURLGetString((v as! CFURL)) as String }
    return v as? String
}

func rect(_ e: AXUIElement) -> Any {
    guard let p = attr(e, "AXPosition"), let s = attr(e, "AXSize") else { return NSNull() }
    var pt = CGPoint.zero, sz = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &pt), AXValueGetValue(s as! AXValue, .cgSize, &sz) else { return NSNull() }
    return ["x": pt.x, "y": pt.y, "width": sz.width, "height": sz.height]
}

func json(_ s: String?) -> Any { s.map { $0 as Any } ?? NSNull() }

func emit(_ value: Any) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print(String(data: data, encoding: .utf8)!)
}

func isSecure(_ role: String, _ subrole: String?) -> Bool { role == "AXSecureTextField" || subrole == "AXSecureTextField" }

func bundleId(of e: AXUIElement) -> String? {
    var pid: pid_t = 0
    guard AXUIElementGetPid(e, &pid) == .success else { return nil }
    return NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
}

// 窗口与 Sheet 的结构判断只依赖这五个操作：真机用 AXUIElement，逻辑验证用模拟节点。
struct Tree<E> {
    let role: (E) -> String?
    let parent: (E) -> E?
    let children: (E) -> [E]
    let sheets: (E) -> [E]
    let same: (E, E) -> Bool
}

let ax = Tree<AXUIElement>(role: { text($0, "AXRole") }, parent: { attr($0, "AXParent").map { $0 as! AXUIElement } },
                           children: { attr($0, "AXChildren") as? [AXUIElement] ?? [] },
                           sheets: { attr($0, "AXSheets") as? [AXUIElement] ?? [] }, same: { CFEqual($0, $1) })

// 沿 AXParent 向上的祖先链（由近及远），带步数上限并在成环时停止。
func ancestors<E>(_ e: E, _ t: Tree<E>) -> [E] {
    var chain: [E] = [], cur = e
    while chain.count < K.maxDepth, let p = t.parent(cur), !t.same(p, e), !chain.contains(where: { t.same($0, p) }) {
        chain.append(p)
        cur = p
    }
    return chain
}

// 页面与 Sheet 扫描读的属性：真机读 AXUIElement（AXRole / AXChildren / AXSheets 读取出错记进 gaps），逻辑验证读模拟节点。
struct Reader<E> {
    let tree: Tree<E>
    let role: (E, Gaps) -> String
    let children: (E, Gaps) -> [E]
    let sheets: (E, Gaps) -> [E]
    let text: (E, String, Gaps) -> String?
    let url: (E) -> String?
    let rect: (E) -> Any
    let enabled: (E) -> Bool
    let owner: (E) -> String?
    let canPress: (E, Gaps) -> Bool
}

func elementCanPress(_ e: AXUIElement, _ gaps: Gaps) -> Bool {
    var names: CFArray?
    let result = AXUIElementCopyActionNames(e, &names)
    if result != .success {
        gaps.note("读取 AXActionNames 出错（\(result.rawValue)）")
        return false
    }
    return (names as? [String])?.contains(kAXPressAction as String) ?? false
}

let axReader = Reader<AXUIElement>(tree: ax, role: role, children: children,
                                   sheets: { read($0, "AXSheets", $1) as? [AXUIElement] ?? [] }, text: textNoted, url: urlString, rect: rect,
                                   enabled: { (attr($0, "AXEnabled") as? Bool) ?? false }, owner: { bundleId(of: $0) }, canPress: elementCanPress)

func hasParentChain<E>(_ e: E, to target: E, _ t: Tree<E>) -> Bool { ancestors(e, t).contains { t.same($0, target) } }

// target 是否就是 root 或在它的子树里：按 AXChildren 向下，限深度与节点数。
func subtree<E>(_ root: E, contains target: E, _ t: Tree<E>) -> Bool {
    var level = [root], nodes = 0
    for _ in 0..<K.maxDepth where !level.isEmpty {
        if level.contains(where: { t.same($0, target) }) { return true }
        nodes += level.count
        if nodes >= 2000 { return false }
        level = level.flatMap(t.children)
    }
    return false
}

// 焦点可能是附属 Sheet（如通行密钥弹窗）而不是窗口：沿父链找最近的 AXWindow；父链连不到时，
// 只认 AXSheets 里的某个 Sheet 就是它或子树含它的窗口，不拿无关窗口顶替。没有焦点窗口时用主窗口。
func hostWindow<E>(focused: E?, main: E?, windows: [E], _ t: Tree<E>) -> E? {
    guard let focused else { return main }
    if t.role(focused) == "AXWindow" { return focused }
    if let w = ancestors(focused, t).first(where: { t.role($0) == "AXWindow" }) { return w }
    return ([main].compactMap { $0 } + windows).first { w in t.role(w) == "AXWindow" && t.sheets(w).contains { subtree($0, contains: focused, t) } }
}

// 焦点本身是 Sheet 且还没收录时补进顶层 Sheet；它若是已收录 Sheet 里嵌套的子 Sheet，不另算一个。
func withFocusedSheet<E>(_ sheets: [E], focused: E?, _ t: Tree<E>) -> [E] {
    guard let focused, t.role(focused) == "AXSheet" else { return sheets }
    let up = ancestors(focused, t)
    return sheets.contains { s in up.contains { t.same($0, s) } || subtree(s, contains: focused, t) } ? sheets : sheets + [focused]
}

// Sheet 挂在该窗口上：父链连回窗口，或窗口的 AXSheets 列出了它。
func attached<E>(_ sheet: E, to window: E, _ t: Tree<E>) -> Bool {
    ancestors(sheet, t).contains { t.same($0, window) } || t.sheets(window).contains { t.same($0, sheet) }
}

final class Page<E> {
    let r: Reader<E>
    var url: String?
    var title: String?
    var found = false
    var areas: [[String: Any]] = []
    var checkboxes: [(title: String?, description: String?, enabled: Bool, element: E)] = []
    var fields: [[String: Any]] = []
    var buttons: [(title: String?, description: String?, element: E)] = []
    var sheets: [E] = []
    var nodes = 0
    let gaps = Gaps()

    init(_ r: Reader<E>) { self.r = r }

    func walk(_ e: E, _ depth: Int, _ web: Int) {
        guard withinLimits(depth, nodes, gaps) else { return }
        nodes += 1
        let role = r.role(e, gaps)
        var inner = web
        switch role {
        case "AXSheet" where web == 0:
            if !sheets.contains(where: { r.tree.same($0, e) }) { sheets.append(e) }
            return
        case "AXWebArea":
            if web == 0 {
                if found { return }
                found = true
                url = r.url(e)
                title = r.text(e, "AXTitle", gaps)
            } else {
                areas.append(["description": json(r.text(e, "AXDescription", gaps)), "title": json(r.text(e, "AXTitle", gaps)), "rect": r.rect(e)])
            }
            inner += 1
        case "AXCheckBox" where web > 0:
            checkboxes.append((r.text(e, "AXTitle", gaps), r.text(e, "AXDescription", gaps), r.enabled(e), e))
        case "AXTextField" where web > 0, "AXSecureTextField" where web > 0:
            let subrole = r.text(e, "AXSubrole", gaps)
            fields.append(["role": role, "subrole": json(subrole), "id": json(r.text(e, "AXDOMIdentifier", gaps)),
                           "placeholder": json(r.text(e, "AXPlaceholderValue", gaps)),
                           "label": json(r.text(e, "AXTitle", gaps) ?? r.text(e, "AXDescription", gaps)),
                           "enabled": r.enabled(e)])
        case "AXButton" where web > 0:
            buttons.append((r.text(e, "AXTitle", gaps), r.text(e, "AXDescription", gaps), e))
        default: break
        }
        for c in r.children(e, gaps) { walk(c, depth + 1, inner) }
    }
}

struct Choice<E> {
    let role: String
    let enabled: Bool
    let trusted: Bool
    let canPress: Bool
    let element: E
    let sheet: E
}

struct SheetScan<E> {
    var count = 0
    var texts: [String] = []
    var buttons: [String] = []
    var buttonElements: [(name: String, element: E)] = []
    var secure: [[String: Any]] = []
    var choiceControls = 0
    var trustedChoiceControls = 0
    var choices: [Choice<E>] = []
    var attachedToWindow = false
}

let clickRoles = ["AXRadioButton", "AXRow", "AXCell"]

// 先按树序定下第一条（有单选就用第一条单选，否则第一条行，再否则第一条单元格），再看这一条能不能点。后面的凭据不能顶上。
func firstCredential<E>(_ choices: [Choice<E>]) -> Choice<E>? {
    let ready = choices.filter { $0.trusted && $0.enabled && clickRoles.contains($0.role) }
    for role in clickRoles {
        if let hit = ready.first(where: { $0.role == role }) { return hit }
    }
    return nil
}

func firstClickable<E>(_ choices: [Choice<E>]) -> Choice<E>? {
    guard let first = firstCredential(choices), first.canPress else { return nil }
    return first
}

// AXRow 可能没有 AXEnabled，按树序锁定首行，用其 AXCell 判断是否可选。
// 多行表也可由同一 AuthorizationView 的凭据继续按钮识别，不能只凭行数猜测。
func credentialRow<E>(_ scan: SheetScan<E>, _ r: Reader<E>, _ gaps: Gaps) -> Choice<E>? {
    let rows = scan.choices.filter { $0.role == "AXRow" }
    guard let row = rows.first, row.trusted,
          let cell = scan.choices.first(where: { $0.role == "AXCell" }), cell.trusted, cell.enabled,
          let parent = r.tree.parent(cell.element), r.tree.same(parent, row.element),
          let table = r.tree.parent(row.element), r.tree.role(table) == "AXTable", r.enabled(table),
          r.text(row.sheet, "AXIdentifier", gaps) == "AuthorizationView" else { return nil }
    if r.text(table, "AXIdentifier", gaps) == "SingleCredentialProviderTable" { return row }
    let buttons = scan.buttonElements.filter { K.continueTitles.contains($0.name) }
    guard rows.count > 1, rows.dropFirst().allSatisfy({ other in
              guard let parent = r.tree.parent(other.element) else { return false }
              return r.tree.same(parent, table)
          }),
          buttons.count == 1, r.text(buttons[0].element, "AXIdentifier", gaps) == "CredentialPickerContinueButton",
          let owner = nearestSheet(buttons[0].element, r.tree), r.tree.same(owner, row.sheet) else { return nil }
    return row
}

func unclickableChoiceReason<E>(_ choices: [Choice<E>]) -> String {
    if let first = firstCredential(choices), !first.canPress { return "第一条通行密钥（\(first.role)）不支持 AXPress" }
    let roles = Array(Set(choices.map(\.role))).sorted().joined(separator: "、")
    let supported = choices.filter { clickRoles.contains($0.role) }
    if supported.isEmpty { return "凭据选择控件是 \(roles)，不能自动点第一条" }
    return "没有已启用且归属可信的通行密钥（\(roles)）"
}

// sheets 是顶层 Sheet，只有它们计数并核对挂在窗口上；nested 是另外要扫的起点（顶层 Sheet 的 AXSheets、焦点 Sheet 本身）。
// 起点按元素身份去重，遍历中遇到别的起点就留给它自己扫，同一个 Sheet 只扫一次。
func scanSheets<E>(_ sheets: [E], nested: [E], window: E, _ r: Reader<E>, gaps: Gaps) -> SheetScan<E> {
    var scan = SheetScan<E>(count: sheets.count)
    scan.attachedToWindow = sheets.allSatisfy { attached($0, to: window, r.tree) }
    var roots: [E] = []
    for s in sheets + nested where !roots.contains(where: { r.tree.same($0, s) }) { roots.append(s) }
    var nodes = 0
    func walk(_ e: E, _ depth: Int, _ root: E) {
        guard withinLimits(depth, nodes, gaps) else { return }
        nodes += 1
        let role = r.role(e, gaps)
        if role == "AXWebArea" { return }
        if role == "AXSheet" && roots.contains(where: { r.tree.same($0, e) }) { return }
        if role == "AXStaticText" { if let t = r.text(e, "AXValue", gaps) { scan.texts.append(t) } }
        else if role == "AXButton" {
            let name = r.text(e, "AXTitle", gaps) ?? r.text(e, "AXDescription", gaps) ?? ""
            scan.buttons.append(name)
            scan.buttonElements.append((name, e))
        } else if isSecure(role, r.text(e, "AXSubrole", gaps)) {
            let owner = r.owner(e)
            scan.secure.append(["bundleId": json(owner), "helperOwned": owner == K.helper,
                                "linkedToSafariWindow": hasParentChain(e, to: window, r.tree),
                                "enabled": r.enabled(e)])
        } else if K.choiceRoles.contains(role) {
            scan.choiceControls += 1
            let owner = r.owner(e)
            let trusted = (owner == K.safari || owner == K.helper) && hasParentChain(e, to: window, r.tree)
            if trusted { scan.trustedChoiceControls += 1 }
            scan.choices.append(Choice(role: role, enabled: r.enabled(e), trusted: trusted, canPress: r.canPress(e, gaps), element: e, sheet: root))
        }
        for c in r.children(e, gaps) { walk(c, depth + 1, root) }
    }
    for s in roots {
        for name in ["AXTitle", "AXDescription"] { if let t = r.text(s, name, gaps) { scan.texts.append(t) } }
        for c in r.children(s, gaps) { walk(c, 0, s) }
    }
    return scan
}

struct Observation<E> {
    var trusted = false
    var front: String?
    var safariRunning = false
    var windowTitle: String?
    var page: Page<E>
    var sheet: SheetScan<E>?
    var helperPids: [Int] = []

    init(_ r: Reader<E>) { page = Page(r) }

    func report() -> [String: Any] {
        let web: [String: Any] = ["embeddedAreas": page.areas,
                                  "checkboxes": page.checkboxes.map { ["title": json($0.title), "description": json($0.description), "enabled": $0.enabled] },
                                  "textFields": page.fields,
                                  "buttons": page.buttons.map { ["title": json($0.title), "description": json($0.description)] }]
        var sheetValue: Any = NSNull()
        if let s = sheet {
            let clickable = firstClickable(s.choices) != nil
            let selectableRow = credentialRow(s, page.r, page.gaps) != nil
            sheetValue = ["sheets": s.count, "texts": s.texts, "buttons": s.buttons,
                          "secureFields": s.secure, "choiceControls": s.choiceControls, "trustedChoiceControls": s.trustedChoiceControls,
                          "clickableChoice": clickable, "selectableRow": selectableRow,
                          "choiceReason": json(s.choiceControls > 0 && !clickable && !selectableRow ? unclickableChoiceReason(s.choices) : nil),
                          "attachedToWindow": s.attachedToWindow]
        }
        return ["axTrusted": trusted, "frontBundle": json(front), "safariRunning": safariRunning,
                "windowTitle": json(windowTitle), "url": json(page.url), "webTitle": json(page.title),
                "web": web, "sheet": sheetValue, "helperPids": helperPids,
                "incomplete": page.gaps.reason != nil, "incompleteReason": json(page.gaps.reason)]
    }
}

// 宿主窗口的网页与附属 Sheet：真机与逻辑验证共用。嵌套的焦点 Sheet 不另算一个，但一定会被扫描。
func inspect<E>(_ o: inout Observation<E>, focused: E?, main: E?, windows: [E]) {
    let r = o.page.r
    guard let window = hostWindow(focused: focused, main: main, windows: windows, r.tree) else {
        if focused != nil { o.page.gaps.note("焦点元素找不到宿主 AXWindow") }
        return
    }
    o.windowTitle = r.text(window, "AXTitle", o.page.gaps)
    o.page.walk(window, 0, 0)
    for s in r.sheets(window, o.page.gaps) where !o.page.sheets.contains(where: { r.tree.same($0, s) }) {
        o.page.sheets.append(s)
    }
    let top = withFocusedSheet(o.page.sheets, focused: focused, r.tree)
    if top.isEmpty { return }
    let focusedSheet = focused.flatMap { r.tree.role($0) == "AXSheet" ? $0 : nil }
    let nested = top.flatMap { r.sheets($0, o.page.gaps) } + [focusedSheet].compactMap { $0 }
    o.sheet = scanSheets(top, nested: nested, window: window, r, gaps: o.page.gaps)
}

func observe() -> Observation<AXUIElement> {
    var o = Observation(axReader)
    o.trusted = AXIsProcessTrusted()
    o.front = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
    o.helperPids = NSRunningApplication.runningApplications(withBundleIdentifier: K.helper).map { Int($0.processIdentifier) }
    guard let safari = NSRunningApplication.runningApplications(withBundleIdentifier: K.safari).first else { return o }
    o.safariRunning = true
    guard o.trusted else { return o }
    let app = AXUIElementCreateApplication(safari.processIdentifier)
    AXUIElementSetMessagingTimeout(app, 3)
    let focused = attr(app, "AXFocusedWindow").map { $0 as! AXUIElement }
    let main = attr(app, "AXMainWindow").map { $0 as! AXUIElement }
    inspect(&o, focused: focused, main: main, windows: attr(app, "AXWindows") as? [AXUIElement] ?? [])
    return o
}

func isNpmURL(_ raw: String?) -> Bool {
    guard let raw, let c = URLComponents(string: raw) else { return false }
    return c.scheme == "https" && c.host == "www.npmjs.com" && c.user == nil && c.password == nil && c.port == nil
}

let cliPath = try! NSRegularExpression(pattern: #"^/(?:login|auth)/cli/([A-Za-z0-9-]+)/?$"#)

func cliPathId(_ path: String) -> String? {
    let ns = path as NSString
    guard let m = cliPath.firstMatch(in: path, range: NSRange(location: 0, length: ns.length)) else { return nil }
    return ns.substring(with: m.range(at: 1))
}

// 与 npm-browser.mjs 的 cliAuthId 一致：路径优先，其次是 next 参数解码后的路径。
func cliAuthId(_ raw: String?) -> String? {
    guard isNpmURL(raw), let c = URLComponents(string: raw!) else { return nil }
    if let id = cliPathId(c.percentEncodedPath) { return id }
    return c.queryItems?.first(where: { $0.name == "next" })?.value.flatMap(cliPathId)
}

// 去掉双向隔离/嵌入符后：登录目标站点必须恰好是 npmjs.com，且去掉邮箱凭据（如 user@example.com）后文本里不能出现其他带点的域名。
// 邮箱只认前后以起止、空白或引号（后边界另含常见标点）隔开的严格形式，scheme://user@host/path 里的主机照旧参与冲突检查。
// 与 npm-browser.mjs 的同名函数一致。
func mentionsOnlyNpmjs(_ texts: [String]) -> Bool {
    var s = texts.joined(separator: " ")
    for u in ["\u{2066}", "\u{2067}", "\u{2068}", "\u{2069}", "\u{202A}", "\u{202B}", "\u{202C}", "\u{202D}", "\u{202E}", "\u{200E}", "\u{200F}", "\u{061C}"] {
        s = s.replacingOccurrences(of: u, with: "")
    }
    let ns = s as NSString
    let email = try! NSRegularExpression(pattern: #"(?<![^\s“”"'])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?![^\s“”"'?？!！,，。])"#)
    let rest = email.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: ns.length), withTemplate: " ") as NSString
    let re = try! NSRegularExpression(pattern: #"[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*"#)
    let dotted = re.matches(in: rest as String, range: NSRange(location: 0, length: rest.length))
        .map { rest.substring(with: $0.range).lowercased() }.filter { $0.contains(".") }
    // 有引号取引号内全文；无引号取完整的非空白词，只去末尾的 ? . !，不在 @ 或 / 处截断。
    let targets = [#"登录[“"']([^”"']*)[”"']"#, #"(?i)Sign in to (?:[“"']([^”"']*)[”"']|([^\s“”"']+))"#].flatMap { pattern in
        try! NSRegularExpression(pattern: pattern).matches(in: s, range: NSRange(location: 0, length: ns.length)).compactMap { m -> String? in
            guard let i = (1..<m.numberOfRanges).first(where: { m.range(at: $0).location != NSNotFound }) else { return nil }
            var t = ns.substring(with: m.range(at: i)).trimmingCharacters(in: .whitespaces)
            if i == 2 { while let last = t.last, "?.!".contains(last) { t.removeLast() } }
            return t.lowercased()
        }
    }
    return !targets.isEmpty && targets.allSatisfy { $0 == "npmjs.com" } && dotted.allSatisfy { $0 == "npmjs.com" }
}

func fail(_ reason: String) -> Never {
    emit(["ok": false, "reason": reason])
    exit(1)
}

func press(_ element: AXUIElement, _ label: String) -> Never {
    let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
    guard result == .success else { fail("AXPress 失败（\(result.rawValue)）") }
    emit(["ok": true, "pressed": label])
    exit(0)
}

func requireSafariFront(_ o: Observation<AXUIElement>, _ expected: String) {
    if !o.trusted { fail("没有辅助功能权限") }
    if let reason = o.page.gaps.reason { fail("无障碍树扫描不完整：\(reason)") }
    if o.front != K.safari { fail("前台应用不是 Safari") }
    if !isNpmURL(o.page.url) { fail("活动网页不是 https://www.npmjs.com") }
    if cliAuthId(o.page.url) != expected { fail("活动网页不属于本次 CLI 授权") }
}

func isHumanCheckbox(_ title: String?, _ description: String?) -> Bool {
    let text = [title, description].compactMap { $0 }.joined(separator: " ")
    let ns = text as NSString
    return K.humanCheckbox.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) != nil
}

func skip(_ reason: String) -> Never {
    emit(["ok": true, "skipped": true, "reason": reason])
    exit(0)
}

func pressHumanCheckbox(_ expected: String) -> Never {
    let o = observe()
    requireSafariFront(o, expected)
    let matches = o.page.checkboxes.filter { isHumanCheckbox($0.title, $0.description) }
    guard matches.count == 1 else { skip("人机验证复选框有 \(matches.count) 个，需要恰好 1 个") }
    guard matches[0].enabled else { skip("人机验证复选框未启用") }
    press(matches[0].element, "human-checkbox")
}

func pressWebButton(_ name: String, _ expected: String) -> Never {
    let o = observe()
    requireSafariFront(o, expected)
    let matches = o.page.buttons.filter { $0.title == name || $0.description == name }
    guard matches.count == 1 else { fail("网页内匹配的 \(name) 按钮有 \(matches.count) 个，需要恰好 1 个") }
    press(matches[0].element, name)
}

func nearestSheet<E>(_ e: E, _ t: Tree<E>) -> E? {
    if t.role(e) == "AXSheet" { return e }
    return ancestors(e, t).first { t.role($0) == "AXSheet" }
}

// 第二次观测必须完整，且「继续」的最近 Sheet 仍是被点控件所属的那一张。换了弹窗、扫描不完整或其他条件不符时返回 nil，交给下一轮重新分类。
func continueOnSameSheet<E>(_ o: Observation<E>, _ expected: String, _ sheet: E) -> (element: E, name: String)? {
    if !o.trusted || o.page.gaps.reason != nil || o.front != K.safari || cliAuthId(o.page.url) != expected || o.helperPids.isEmpty { return nil }
    guard let scan = o.sheet, scan.count == 1, scan.attachedToWindow, scan.secure.isEmpty, mentionsOnlyNpmjs(scan.texts) else { return nil }
    let matches = scan.buttonElements.filter { K.continueTitles.contains($0.name) }
    guard matches.count == 1, let owner = nearestSheet(matches[0].element, o.page.r.tree), o.page.r.tree.same(owner, sheet) else { return nil }
    return (matches[0].element, matches[0].name)
}

// 凭据表先选中首行，其他可按的选择控件走 AXPress。
// 点完只有仍在同一张 Sheet、扫描完整（含按钮文案与密码框子角色）、且有唯一的「继续 / Continue」才再点。密码框留给系统密码卡片。
func pressPasskeyChoice(_ expected: String) -> Never {
    let o = observe()
    requireSafariFront(o, expected)
    if o.helperPids.isEmpty { fail("AuthenticationServices.Helper 没有运行") }
    guard let sheet = o.sheet, sheet.count == 1 else { fail("焦点窗口没有唯一的附属 Sheet") }
    if !sheet.attachedToWindow { fail("Sheet 的父链没有连回已核实的 Safari 窗口") }
    if !sheet.secure.isEmpty { fail("Sheet 已出现密码框") }
    if sheet.choiceControls == 0 || sheet.trustedChoiceControls != sheet.choiceControls {
        fail("无法确认凭据选择控件属于 npmjs.com 的 Safari 通行密钥弹窗")
    }
    if !mentionsOnlyNpmjs(sheet.texts) { fail("Sheet 文本没有精确指向 npmjs.com") }
    let row = credentialRow(sheet, axReader, o.page.gaps)
    if let reason = o.page.gaps.reason { fail(reason) }
    if let row {
        guard AXUIElementSetAttributeValue(row.element, "AXSelected" as CFString, kCFBooleanTrue) == .success else {
            fail("无法设置通行密钥行的 AXSelected")
        }
        let current = observe()
        guard let scan = current.sheet, scan.trustedChoiceControls == scan.choiceControls,
              let first = credentialRow(scan, axReader, current.page.gaps),
              let next = continueOnSameSheet(current, expected, row.sheet),
              CFEqual(first.element, row.element), attr(row.element, "AXSelected") as? Bool == true,
              text(next.element, "AXIdentifier") == "CredentialPickerContinueButton" else {
            fail("无法确认第一行已选中且原弹窗仍有继续按钮")
        }
        press(next.element, next.name)
    } else if let target = firstClickable(sheet.choices) {
        let selected = AXUIElementPerformAction(target.element, kAXPressAction as CFString)
        guard selected == .success else { fail("AXPress 失败（\(selected.rawValue)）") }
        if let next = continueOnSameSheet(observe(), expected, target.sheet) { press(next.element, next.name) }
    } else { fail(unclickableChoiceReason(sheet.choices)) }
    emit(["ok": true, "pressed": "passkey-choice"])
    exit(0)
}

func pressPasskeyContinue(_ expected: String) -> Never {
    let o = observe()
    requireSafariFront(o, expected)
    if o.helperPids.isEmpty { fail("AuthenticationServices.Helper 没有运行") }
    guard let sheet = o.sheet, sheet.count == 1 else { fail("焦点窗口没有唯一的附属 Sheet") }
    if !sheet.attachedToWindow { fail("Sheet 的父链没有连回已核实的 Safari 窗口") }
    if !sheet.secure.isEmpty { fail("Sheet 已出现密码框") }
    if sheet.choiceControls > 0 { fail("Sheet 含多凭据选择控件") }
    if !mentionsOnlyNpmjs(sheet.texts) { fail("Sheet 文本没有精确指向 npmjs.com") }
    let matches = sheet.buttonElements.filter { K.continueTitles.contains($0.name) }
    guard matches.count == 1 else { fail("Sheet 内「继续/Continue」按钮有 \(matches.count) 个，需要恰好 1 个") }
    press(matches[0].element, matches[0].name)
}

// —— 命令行入口（逻辑验证编译时从这里截断，换成测试入口）——
let args = Array(CommandLine.arguments.dropFirst())
func isId(_ s: String) -> Bool { cliPathId("/auth/cli/\(s)") == s }
switch (args.first, args.count) {
case ("snapshot", 1):
    emit(observe().report())
case ("press-web-button", 3) where K.webButtons.contains(args[1]) && isId(args[2]):
    pressWebButton(args[1], args[2])
case ("press-passkey-continue", 2) where isId(args[1]):
    pressPasskeyContinue(args[1])
case ("press-passkey-choice", 2) where isId(args[1]):
    pressPasskeyChoice(args[1])
case ("press-human-checkbox", 2) where isId(args[1]):
    pressHumanCheckbox(args[1])
default:
    FileHandle.standardError.write(Data("用法：snapshot | press-web-button <Sign In|Use security key> <id> | press-passkey-continue <id> | press-passkey-choice <id> | press-human-checkbox <id>\n".utf8))
    exit(2)
}
