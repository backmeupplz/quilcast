import SwiftUI
import UIKit
import WebKit
import XCTest
@testable import Quilcast

/*
 Folding an iPhone Duo (or resizing the app's window) changes its width and size class while it runs. Quilcast's state
 lives in the page (where you've scrolled to, a cast being written, an open sheet, a Space or a song playing), so it only
 survives if the web view is neither replaced nor reloaded; and the page has to use the unfolded width rather than
 stretch a phone's column. These flip one window between a phone's width and an unfolded one's, and check both.

 QUILCAST_SCREENSHOTS (passed as TEST_RUNNER_QUILCAST_SCREENSHOTS to xcodebuild) names a directory for snapshots of each
 state, on whichever simulator runs the tests; QUILCAST_SCREENSHOTS_URL adds snapshots of that page (quilcast.com by
 default) folded and unfolded.
 */
@MainActor
final class FoldTests: XCTestCase {
    static let phone = CGSize(width: 390, height: 844), unfolded = CGSize(width: 669, height: 951) // a Duo's inner display
    static let site = URL(string: "https://quilcast.com/")!

    var window: UIWindow!, page: Web!

    override func setUp() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        window = try XCTUnwrap(scene.windows.first { $0.rootViewController is Web })
        page = window.rootViewController as? Web
        // the app's first page, and the community rules sliding up over it on a first launch
        try await until("the first page has shown") { self.page.viewIfLoaded?.window != nil && self.page.transitionCoordinator == nil }
        _ = try await wait { !self.page.web.isLoading }
        try await Task.sleep(for: .seconds(1))
    }

    override func tearDown() async throws {
        page?.additionalSafeAreaInsets = .zero
        window?.traitOverrides.remove(UITraitHorizontalSizeClass.self)
        window?.frame = window.windowScene!.coordinateSpace.bounds
    }

    func testFoldingKeepsThePageAsItWas() async throws {
        let web = page.web!
        try await load("""
            <dialog id="sheet" style="position: fixed; top: 60px"><textarea id="draft" style="font-size: 18px"></textarea></dialog>
            \(String(repeating: "<div style='height: 400px; border-bottom: 1px solid'></div>", count: 12))
            <script>let ticks = 0; setInterval(() => ticks++, 20)</script>
            """)
        try await fold(.compact)
        // a cast half written in the composer (its text is 18px, so iOS doesn't zoom in on it), a sheet open over the
        // feed, the feed scrolled down and something running
        try await js("""
            window.folded = 'still here'
            scrollTo(0, 1600); document.getElementById('sheet').show()
            const draft = document.getElementById('draft'); draft.value = 'gm from the cover display'; draft.focus()
            """)
        if page.presentedViewController == nil { present(rules()) }
        let sheet = page.presentedViewController
        snapshot("state-compact")
        // where the feed is once the keyboard is up: on a simulator without a hardware keyboard, WebKit scrolls the
        // focused draft into view as the software one slides in
        try await Task.sleep(for: .seconds(1))
        let place = try await js("return scrollY")
        XCTAssertNotEqual(place, "0", "the feed is scrolled down")

        for size in [UIUserInterfaceSizeClass.regular, .compact, .regular] {
            let ticks = Int(try await js("return ticks")) ?? 0
            try await fold(size)
            XCTAssert(page.web === web, "the web view was replaced")
            XCTAssert(page.presentedViewController === sheet, "the community rules closed")
            let folded = try await js("return folded"), draft = try await js("return document.getElementById('draft').value")
            let focused = try await js("return document.activeElement.id"), open = try await js("return String(document.getElementById('sheet').open)")
            let scrolled = try await js("return scrollY"), scale = try await js("return visualViewport.scale")
            XCTAssertEqual(folded, "still here", "the page reloaded")
            XCTAssertEqual(draft, "gm from the cover display", "the cast being written was lost")
            XCTAssertEqual(focused, "draft", "the cast being written lost its cursor")
            XCTAssertEqual(open, "true", "the sheet closed")
            XCTAssertEqual(scrolled, place, "the page lost its place")
            XCTAssertEqual(scale, "1", "the page is zoomed")
            try await until("the page keeps running") { (Int((try? await self.js("return ticks")) ?? "") ?? 0) > ticks }
        }
        snapshot("state-regular")
        page.dismiss(animated: false)
    }

    func testThePageUsesAnUnfoldedWidthAndMirrorsRightToLeft() async throws {
        // The app's frame (app.tsx) with this checkout's styles, as the site will serve them
        let styles = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../src/style.css")
        guard let css = try? String(contentsOf: styles, encoding: .utf8) else { throw XCTSkip("Needs the repository's src/style.css") }
        try await load("""
            <style>\(css)</style>
            <div class="app">
              <nav class="side"><a class="brand"><span>Quilcast</span></a></nav>
              <main class="col"><div style="height: 2000px"></div><div class="dm-compose"><button class="btn" id="send">Send</button></div></main>
              <aside class="extra"></aside>
              <nav class="tabbar"><a>1</a><a>2</a><a>3</a></nav>
              <div class="dock"><button>1</button></div>
            </div>
            """)
        let place = "return JSON.stringify(['.side', '.col', '.extra', '.tabbar'].map((s) => document.querySelector(s).getBoundingClientRect()).map((r) => [r.left, r.right, r.width]))"
        func boxes() async throws -> [[Double]] { try JSONDecoder().decode([[Double]].self, from: Data(try await js(place).utf8)) }
        // the message box's button and the mini app dock stay above the home indicator, in either layout
        func clearOfTheHomeIndicator(_ what: String) async throws {
            let edge = Double(page.web.bounds.height - page.web.safeAreaInsets.bottom)
            for s in ["#send", ".dock"] {
                let bottom = Double(try await js("return document.querySelector('\(s)').getBoundingClientRect().bottom")) ?? .infinity
                XCTAssertLessThanOrEqual(bottom, edge, "\(what): \(s) is clear of the home indicator")
            }
        }

        try await fold(.compact)
        snapshot("layout-compact")
        var r = try await boxes(), width = page.web.bounds.width
        XCTAssertEqual(r[0][2], 0, "a phone has no sidebar")
        XCTAssertEqual(r[3][2], width, "a phone has the tab bar")
        XCTAssertEqual(r[1][0], 0); XCTAssertEqual(r[1][2], width, "a phone's column is the screen's width")
        try await clearOfTheHomeIndicator("a phone")
        let padding = try await js("return getComputedStyle(document.querySelector('.dm-compose')).paddingBottom")
        XCTAssertEqual(padding, "10px", "on a phone the message box sits on the tab bar, which already clears the home indicator")

        try await fold(.regular)
        snapshot("layout-regular")
        r = try await boxes(); width = page.web.bounds.width
        XCTAssertEqual(r[3][2], 0, "unfolded, the tab bar gives way to the sidebar")
        XCTAssertEqual(r[0][0], 0); XCTAssertEqual(r[0][2], 76, "unfolded, the sidebar's rail is at the left")
        XCTAssertEqual(r[1][0], 76, "the column is beside the rail")
        XCTAssertEqual(r[1][1], width)
        XCTAssertLessThanOrEqual(r[1][2], 600, "the column keeps a readable width")
        XCTAssertEqual(r[2][2], 0, "no room for the right column")
        let brand = Double(try await js("return document.querySelector('.side .brand').getBoundingClientRect().top")) ?? -1
        XCTAssertGreaterThanOrEqual(brand, page.web.safeAreaInsets.top, "the sidebar starts below the status bar")
        try await clearOfTheHomeIndicator("unfolded")

        try await js("document.documentElement.dir = 'rtl'")
        snapshot("layout-regular-rtl")
        r = try await boxes()
        XCTAssertEqual(r[0][1], width, "right to left, the rail is at the right")
        XCTAssertEqual(r[1][1], width - 76)
        try await js("document.documentElement.dir = ''")
    }

    func testAnIPadWindowOfAnySizeGetsAPageThatWide() async throws {
        // An iPad window in Split View, Slide Over or Stage Manager can be any of these: the page is as wide as the window,
        // at 1:1, and lays itself out by that width (style.css).
        let styles = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../src/style.css")
        guard let css = try? String(contentsOf: styles, encoding: .utf8) else { throw XCTSkip("Needs the repository's src/style.css") }
        try await load("<style>\(css)</style><div class='app'><nav class='side'></nav><main class='col'></main><nav class='tabbar'><a>1</a></nav></div>")
        let sizes: [(CGSize, UIUserInterfaceSizeClass, Bool)] = [
            (CGSize(width: 320, height: 1032), .compact, false), (CGSize(width: 375, height: 1366), .compact, false),
            (CGSize(width: 507, height: 1032), .compact, false), (CGSize(width: 678, height: 1032), .regular, true),
            (CGSize(width: 1032, height: 1376), .regular, true), (CGSize(width: 1376, height: 1032), .regular, true),
        ]
        for (frame, size, sidebar) in sizes {
            try await resize(to: frame, size)
            let scale = try await js("return visualViewport.scale"), width = try await js("return innerWidth")
            XCTAssertEqual(width, String(Int(page.web.bounds.width)), "\(frame): the page is the window's width")
            XCTAssertEqual(scale, "1", "\(frame): the page isn't shrunk to fit")
            let side = try await js("return String(getComputedStyle(document.querySelector('.side')).display !== 'none' && getComputedStyle(document.querySelector('.tabbar')).display === 'none')")
            XCTAssertEqual(side, String(sidebar), "\(frame): \(sidebar ? "the sidebar" : "the tab bar")")
            snapshot("ipad-\(Int(frame.width))x\(Int(frame.height))")
        }
        // the same user agent at every size (WebKit would otherwise pick a Mac's for a wide window): an iPad's, with the app's name
        let agent = try await js("return navigator.userAgent")
        XCTAssert(agent.contains("QuilcastApp/"), "the page knows it's in the app")
        if UIDevice.current.userInterfaceIdiom == .pad { XCTAssert(agent.contains("iPad"), agent) }
    }

    func testTheMenuBarsCommandsReachThePage() async throws {
        try await load("<script>window.quilcastCommand = (to) => { window.got = to }</script>")
        // from whatever has the focus, as the menu bar sends them: the page's controller, before anything in the page has it
        for to in ["compose", "search", "profile"] {
            let command = UIKeyCommand(title: to, action: #selector(Web.command(_:)), input: "n", modifierFlags: .command, propertyList: to)
            XCTAssert(UIApplication.shared.sendAction(command.action!, to: nil, from: command, for: nil), "nothing took \(to)")
            try await until("the page was asked for \(to)") { (try? await self.js("return window.got")) == to }
        }
        XCTAssert(page.canPerformAction(#selector(Web.command(_:)), withSender: nil))
        XCTAssertFalse(page.canPerformAction(#selector(Web.back(_:)), withSender: nil), "nothing to go back to")
        present(rules())
        XCTAssertFalse(page.canPerformAction(#selector(Web.command(_:)), withSender: nil), "not while the community rules are up")
        page.dismiss(animated: false)
    }

    func testThePagesDialogsAskAndAnswer() async throws {
        try await load("<p>Dialogs</p><iframe srcdoc='<p>A frame</p>'></iframe>")
        // runs `script` in the page (which stands still until it's answered), taps `button` and returns what the page got
        func ask(_ script: String, _ message: String, type: String? = nil, tap button: String) async throws -> String {
            let got = Task { try await js("return JSON.stringify(\(script)) ?? 'undefined'") }
            func dialog() -> UIAlertController? { page.presentedViewController as? UIAlertController }
            try await until("\(script) shows a dialog") { dialog().map { !$0.isBeingPresented && !$0.isBeingDismissed } ?? false }
            let alert = try XCTUnwrap(dialog())
            XCTAssertEqual(alert.message, message)
            if let type { alert.textFields?.first?.text = type }
            snapshot("dialog-\(script.prefix { $0 != "(" })")
            let action = try XCTUnwrap(alert.actions.first { $0.title == button }, "\(script) has \(button)")
            alert.perform(Selector(("_dismissWithAction:")), with: action) // what a tap on the button calls
            return try await got.value
        }
        if page.presentedViewController != nil {
            page.dismiss(animated: false)
            try await until("the rules closed") { self.page.presentedViewController == nil }
        }
        var got = try await ask("confirm('End it?')", "End it?", tap: "OK")
        XCTAssertEqual(got, "true")
        got = try await ask("confirm('End it?')", "End it?", tap: "Cancel")
        XCTAssertEqual(got, "false")
        got = try await ask("prompt('Wallet name', 'Main')", "Wallet name", tap: "OK")
        XCTAssertEqual(got, "\"Main\"", "the field starts with the name it has")
        got = try await ask("prompt('Wallet name', 'Main')", "Wallet name", type: "Savings", tap: "OK")
        XCTAssertEqual(got, "\"Savings\"")
        got = try await ask("prompt('Wallet name')", "Wallet name", tap: "OK")
        XCTAssertEqual(got, "\"\"", "an empty field isn't Cancel")
        got = try await ask("prompt('Wallet name', 'Main')", "Wallet name", tap: "Cancel")
        XCTAssertEqual(got, "null")
        // one right after another
        let both = Task { try await js("return String(confirm('One?') && confirm('Two?'))") }
        for message in ["One?", "Two?"] {
            func dialog() -> UIAlertController? { page.presentedViewController as? UIAlertController }
            try await until("\(message) is asked") { dialog()?.message == message && dialog()?.isBeingPresented == false }
            dialog()?.perform(Selector(("_dismissWithAction:")), with: dialog()?.preferredAction)
        }
        got = try await both.value
        XCTAssertEqual(got, "true")
        got = try await ask("alert('Done')", "Done", tap: "OK")
        XCTAssertEqual(got, "undefined")
        XCTAssertNil(page.answer)
        // under the community rules nothing can be asked, and the page isn't left waiting
        present(rules())
        got = try await js("return String(confirm('End it?'))")
        XCTAssertEqual(got, "false")
        page.dismiss(animated: false)
        try await until("the rules closed") { self.page.presentedViewController == nil }
        // a frame's (a mini app's) dialogs aren't shown as ours
        let framed = try await js("return String(document.querySelector('iframe').contentWindow.confirm('Sign?'))")
        XCTAssertEqual(framed, "false")
        // answered without a button, as a closing window does (SceneDelegate.sceneDidDisconnect), the page goes on
        let asked = Task { try await js("return String(confirm('Still there?'))") }
        try await until("the dialog is up") { self.page.answer != nil }
        page.answer?(nil)
        page.dismiss(animated: false)
        let left = try await asked.value
        XCTAssertEqual(left, "false")
    }

    func testComingBackLeavesThePageWhereItWasWithItsBarsAtTheBottom() async throws {
        // the app's bars that stay put on the screen, with this checkout's styles (as above), over a long feed
        let styles = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../src/style.css")
        guard let css = try? String(contentsOf: styles, encoding: .utf8) else { throw XCTSkip("Needs the repository's src/style.css") }
        try await load("""
            <style>\(css)</style>
            <div class="app">
              <main class="col">\(String(repeating: "<div style='height: 400px; border-bottom: 1px solid'></div>", count: 12))</main>
              <nav class="tabbar"><a>1</a><a>2</a><a>3</a></nav>
              <button class="fab">+</button>
              <div class="dock"><button>1</button></div>
            </div>
            <script>window.kept = 'still here'</script>
            """)
        try await fold(.compact)
        let web = page.web!, frame = web.frame
        let bars = "return JSON.stringify([innerHeight, scrollY, ...['.tabbar', '.fab', '.dock'].map((s) => document.querySelector(s).getBoundingClientRect().bottom)])"
        // partway down the feed, and at its very end (where a taller view would have less to scroll)
        for place in ["1600", "document.documentElement.scrollHeight"] {
            try await js("scrollTo(0, \(place))")
            try await Task.sleep(for: .milliseconds(300))
            let before = try await js(bars)
            page.settle()
            XCTAssertEqual(web.frame, frame, "the web view has its size back")
            try await Task.sleep(for: .milliseconds(500))
            let after = try await js(bars), b = try JSONDecoder().decode([Double].self, from: Data(after.utf8))
            XCTAssertEqual(after, before, "the page kept its place and its bars")
            XCTAssertEqual(b[2], b[0], "the tab bar is at the bottom of the screen")
            XCTAssertLessThan(b[3], b[2], "the compose button is above the tab bar")
            let kept = try await js("return kept")
            XCTAssertEqual(kept, "still here", "the page reloaded")
        }
    }

    func testThePageKeepsClearOfTheSidesAndFillsUnderTheBars() async throws {
        try await load("<style>body { background: #123456 } .phead { background: #fedcba } #top { padding-top: env(safe-area-inset-top) }</style><div class='phead' id='top'></div>")
        try await fold(.compact)
        // what an iPhone Duo's cover display reports: a strip down its right edge with the camera and the status pill
        page.additionalSafeAreaInsets = UIEdgeInsets(top: 0, left: 0, bottom: 0, right: 84)
        page.view.layoutIfNeeded()
        let view = page.view!, frame = page.web.frame
        XCTAssertEqual(frame.minX, view.safeAreaInsets.left)
        XCTAssertEqual(frame.maxX, view.bounds.width - view.safeAreaInsets.right, "the page is clear of the strip")
        XCTAssertEqual(frame.minY, 0, "the page draws under the status bar")
        XCTAssertEqual(frame.maxY, view.bounds.height, "the page draws under the home indicator")
        let top = Double(try await js("return document.getElementById('top').getBoundingClientRect().height")) ?? -1
        XCTAssertEqual(top, page.web.safeAreaInsets.top, accuracy: 1, "the page knows how much the status bar takes")
        try await until("the strip has the page's color") { self.page.view.backgroundColor == UIColor(red: 0x12 / 255, green: 0x34 / 255, blue: 0x56 / 255, alpha: 1) }
        XCTAssertEqual(page.preferredStatusBarStyle, .lightContent, "the status pill is in the strip, which is dark here")
        snapshot("strip")
        page.additionalSafeAreaInsets = .zero
        page.view.layoutIfNeeded()
        // (an iPhone Duo's cover display has a strip of its own)
        if view.safeAreaInsets.left + view.safeAreaInsets.right == 0 {
            XCTAssertEqual(page.preferredStatusBarStyle, .darkContent, "without a strip the status bar is on the header, which is light here")
        }
    }

    func testTheComposersTopRowStaysOnScreenWithTheKeyboardUp() async throws {
        // the phone composer (compose.tsx) over a feed, with this checkout's styles and its src/viewport.ts (plain JS)
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("A phone's full-screen composer") }
        let src = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../src")
        guard let css = try? String(contentsOf: src.appendingPathComponent("style.css"), encoding: .utf8),
              let fit = try? String(contentsOf: src.appendingPathComponent("viewport.ts"), encoding: .utf8) else { throw XCTSkip("Needs the repository's src/") }
        try await load("""
            <style>\(css)</style>
            <main><div class="searchbox"><input class="search"></div>\(String(repeating: "<div style='height: 400px; border-bottom: 1px solid'></div>", count: 6))</main>
            <div class="modal"><div class="sheet">
              <div class="sheet-top"><button class="link-btn">Cancel</button><button class="btn">Cast</button></div>
              <div class="parts"><div class="part"><textarea id="draft"></textarea></div></div>
              <div class="toolbar"><button class="icon-btn">+</button><input class="channel-search" placeholder="Search channels"></div>
            </div></div>
            <script>\(fit)</script>
            """)
        let safe = Double(page.web.safeAreaInsets.top)
        XCTAssertGreaterThan(safe, 0, "an iPhone with a status bar over the page")
        // Cast's top and the toolbar's bottom on the screen (WebKit's client coordinates start at the screen's top while
        // the keyboard is up), whether Cast is what a tap on it reaches, and where the keyboard starts
        struct Seen: Decodable { let cast: Double, tappable: Bool, toolbar: Double, keyboard: Double, under: Double }
        func seen() async throws -> Seen {
            let json = try await js("""
                const cast = document.querySelector('.sheet-top .btn'), r = cast.getBoundingClientRect()
                return JSON.stringify({ cast: r.top, tappable: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === cast,
                  toolbar: document.querySelector('.toolbar').getBoundingClientRect().bottom, keyboard: visualViewport.height,
                  under: parseFloat(getComputedStyle(document.querySelector('.sheet')).borderBottomWidth) })
                """)
            return try JSONDecoder().decode(Seen.self, from: Data(json.utf8))
        }
        let open = try await seen(), screen = Double(page.web.bounds.height)
        XCTAssertGreaterThanOrEqual(open.cast, safe, "without the keyboard, Cast is below the status bar: \(open)")
        XCTAssertLessThanOrEqual(open.toolbar, screen - Double(page.web.safeAreaInsets.bottom), "and the toolbar above the home indicator: \(open)")
        // the keyboard comes up for a focus() once the web view has the focus and nothing is over it (the community
        // rules, on a first launch)
        if page.presentedViewController != nil {
            page.dismiss(animated: false)
            try await until("the rules closed") { self.page.presentedViewController == nil }
        }
        page.web.becomeFirstResponder()
        // a long cast, the cursor at its end: as the composer's text grows to its tallest (50vh), WebKit scrolls the
        // part the keyboard leaves down to the cursor
        try await js("""
            const d = document.getElementById('draft')
            d.value = Array.from({ length: 40 }, (_, i) => 'line ' + i).join('\\n'); d.style.height = '50vh'
            d.focus(); d.setSelectionRange(d.value.length, d.value.length)
            """)
        guard try await wait(seconds: 5, { ((try? await seen())?.keyboard ?? .infinity) < screen - 100 }) else {
            throw XCTSkip("No software keyboard came up (a hardware keyboard is connected)")
        }
        try await Task.sleep(for: .seconds(1))
        let typing = try await seen()
        print("composer with the keyboard up: \(typing)")
        snapshot("composer-keyboard")
        XCTAssertGreaterThanOrEqual(typing.cast, safe, "with the keyboard up, Cast is on the screen, below the status bar: \(typing)")
        XCTAssert(typing.tappable, "and a tap on it reaches it: \(typing)")
        XCTAssertLessThanOrEqual(typing.toolbar, typing.keyboard + 1, "the toolbar is above the keyboard: \(typing)")
        XCTAssertEqual(typing.under, 0, "with no room left for the home indicator under it: \(typing)")
        // the page under it dragged to its end, the visible part panned to the bottom of the layout's
        try await js("scrollTo(0, document.body.scrollHeight)")
        try await Task.sleep(for: .seconds(1))
        let panned = try await seen()
        print("panned to the bottom: \(panned)")
        XCTAssertGreaterThanOrEqual(panned.cast, safe, "panned to the bottom, Cast stays on the screen: \(panned)")
        XCTAssert(panned.tappable, "and a tap on it reaches it: \(panned)")
        XCTAssertLessThanOrEqual(panned.toolbar, panned.keyboard + 1, "and the toolbar above the keyboard: \(panned)")
        // no field (the Channel picker's search, the page's search; 15px on a wider screen) zooms the page in as it takes
        // the focus: the fit stays off while zoomed
        for field in [".channel-search", ".search"] {
            try await js("document.querySelector('\(field)').focus()")
            try await Task.sleep(for: .seconds(1))
            let scale = try await js("return String(visualViewport.scale)")
            XCTAssertEqual(scale, "1", "\(field) doesn't zoom the page")
        }
        // a dialog in a column a theme's size zooms (Spaces') fits the same
        try await js("""
            document.documentElement.dataset.thZoom = ''; document.documentElement.style.setProperty('--zoom', '1.2')
            const col = document.createElement('div'); col.className = 'col'; document.body.append(col); col.append(document.querySelector('.modal'))
            const d = document.getElementById('draft'); d.focus(); d.setSelectionRange(d.value.length, d.value.length)
            """)
        try await Task.sleep(for: .seconds(1))
        let zoomed = try await seen()
        print("in a zoomed column: \(zoomed)")
        XCTAssertGreaterThanOrEqual(zoomed.cast, safe, "in a zoomed column, Cast is on the screen: \(zoomed)")
        XCTAssert(zoomed.tappable, "and a tap on it reaches it: \(zoomed)")
        XCTAssertLessThanOrEqual(zoomed.toolbar, zoomed.keyboard + 1, "the toolbar is above the keyboard: \(zoomed)")
        // nor does the page's search in a column a smaller theme zooms out
        try await js("""
            document.documentElement.style.setProperty('--zoom', '0.8'); const col = document.querySelector('.col')
            col.prepend(document.querySelector('.searchbox')); col.querySelector('.search').focus()
            """)
        try await Task.sleep(for: .seconds(1))
        let small = try await js("return String(visualViewport.scale)")
        XCTAssertEqual(small, "1", "the search in a column zoomed 0.8x doesn't zoom the page")
        // Quorum mode's wallet (a full-screen layer a theme's size zooms too) and its dialogs (Send, Add wallet) fit the
        // same, in a theme zoomed both ways
        try await js("""
            const w = document.createElement('div'); w.className = 'q-wallet'; document.body.append(w); w.append(document.querySelector('.modal'))
            """)
        for zoom in ["1.4", "0.8"] {
            try await js("""
                document.documentElement.style.setProperty('--zoom', '\(zoom)')
                const d = document.getElementById('draft'); d.focus(); d.setSelectionRange(d.value.length, d.value.length)
                """)
            try await Task.sleep(for: .seconds(1))
            let wallet = try await seen()
            print("in Quorum's wallet zoomed \(zoom)x: \(wallet)")
            XCTAssertGreaterThanOrEqual(wallet.cast, safe, "in Quorum's wallet zoomed \(zoom)x, Cast is on the screen: \(wallet)")
            XCTAssert(wallet.tappable, "and a tap on it reaches it: \(wallet)")
            XCTAssertLessThanOrEqual(wallet.toolbar, wallet.keyboard + 1, "the toolbar is above the keyboard: \(wallet)")
            try await js("document.querySelector('.channel-search').focus()")
            try await Task.sleep(for: .seconds(1))
            let scale = try await js("return String(visualViewport.scale)")
            XCTAssertEqual(scale, "1", "a field in Quorum's wallet zoomed \(zoom)x doesn't zoom the page")
        }
        // nor do the wallet's own fields (Activity's search) in Quorum mode, whose field rules set their own size
        try await js("document.documentElement.dataset.quorum = ''")
        for field in ["input", "textarea"] {
            try await js("""
                const f = document.createElement('\(field)'); document.querySelector('.q-wallet').prepend(f); f.focus()
                """)
            try await Task.sleep(for: .seconds(1))
            let scale = try await js("return String(visualViewport.scale)")
            XCTAssertEqual(scale, "1", "a Quorum mode \(field) in the wallet zoomed 0.8x doesn't zoom the page")
        }
        page.web.endEditing(true)
        try await until("the composer fills the screen again once the keyboard is down") {
            (try? await self.js("return getComputedStyle(document.documentElement).getPropertyValue('--vv-height')")) == ""
        }
    }

    func testWhatCoversTheScreenLeavesThePageAlone() async throws {
        // on a simulator whose screen something covers (an iPhone Duo's cover display, from iOS 27.1), as the app runs
        guard #available(iOS 27.1, *) else { throw XCTSkip("Reserved regions are iOS 27.1's") }
        page.view.layoutIfNeeded()
        let reserved = page.view.reservedRegions(kind: .occlusion).map(\.frame)
        guard !reserved.isEmpty else { throw XCTSkip("Nothing covers this simulator's screen") }
        let web = page.web.convert(page.web.bounds, to: page.view)
        XCTAssertGreaterThan(web.width, 0)
        for r in reserved { XCTAssertFalse(Self.covers(r, web, in: page.view.bounds), "\(r) covers the page at \(web)") }
        snapshot("covered")
    }

    func testOnlyWhatIsntABarCoversThePage() {
        let screen = CGRect(x: 0, y: 0, width: 402, height: 874), web = CGRect(x: 0, y: 0, width: 318, height: 874)
        XCTAssertFalse(Self.covers(CGRect(x: 0, y: 0, width: 402, height: 54), web, in: screen), "the status bar")
        XCTAssertFalse(Self.covers(CGRect(x: 0, y: 840, width: 402, height: 34), web, in: screen), "the home indicator")
        XCTAssertFalse(Self.covers(CGRect(x: 318, y: 0, width: 84, height: 874), web, in: screen), "a strip beside the page")
        XCTAssertTrue(Self.covers(CGRect(x: 300, y: 0, width: 102, height: 874), web, in: screen), "a strip over the page's edge")
        XCTAssertTrue(Self.covers(CGRect(x: 0, y: 0, width: 200, height: 54), web, in: screen), "something in the status bar's place, but not across it")
        XCTAssertTrue(Self.covers(CGRect(x: 0, y: 300, width: 402, height: 100), web, in: screen), "a band across the middle")
        XCTAssertTrue(Self.covers(screen, web, in: screen), "the whole screen")
    }

    func testTheRulesFitEveryScreenAndTextSize() async throws {
        let sizes: [(CGSize, UIUserInterfaceSizeClass)] = [(Self.phone, .compact), (Self.unfolded, .regular)]
        for (size, width) in sizes {
            for text in [UIContentSizeCategory.large, .accessibilityExtraExtraExtraLarge] {
                let rules = UIHostingController(rootView: Rules {}), sheet = UIWindow(windowScene: window.windowScene!)
                sheet.frame = CGRect(origin: .zero, size: size)
                sheet.traitOverrides.horizontalSizeClass = width
                sheet.traitOverrides.preferredContentSizeCategory = text
                sheet.rootViewController = rules
                sheet.isHidden = false
                defer { sheet.isHidden = true }
                try await Task.sleep(for: .milliseconds(500))
                sheet.layoutIfNeeded()
                let scroll = try XCTUnwrap(first(UIScrollView.self, in: rules.view), "the text is in a scroll view")
                let frame = scroll.convert(scroll.bounds, to: rules.view), bottom = rules.view.bounds.height - rules.view.safeAreaInsets.bottom
                let what = "\(width == .regular ? "unfolded" : "a phone"), \(text.rawValue)"
                XCTAssertGreaterThan(frame.height, bottom / 2, "\(what): the text has the screen, but for the button")
                XCTAssertLessThan(bottom - frame.maxY, 120, "\(what): the button is at the bottom")
                // (from iOS 27.1 the scroll view itself reaches the window's edges, so this measures what's in it)
                let column = CGRect(x: frame.minX + scroll.adjustedContentInset.left, y: frame.minY, width: scroll.contentSize.width, height: frame.height)
                XCTAssertLessThanOrEqual(column.width, 600, "\(what): a readable column")
                XCTAssertEqual(column.midX, rules.view.bounds.inset(by: rules.view.safeAreaInsets).midX, accuracy: 1, "\(what): in the middle")
                if text.isAccessibilityCategory { XCTAssertGreaterThan(scroll.contentSize.height, frame.height, "\(what): the text scrolls") }
                snapshot("rules-\(width == .regular ? "regular" : "compact")", of: sheet)
            }
        }
    }

    // (last of all: the system lays the windows out again as one opens and closes, under the other tests' own sizes)
    func testWindowsOpenOnTheirPageAndComeBackToIt() async throws {
        guard UIApplication.shared.supportsMultipleScenes else { throw XCTSkip("An iPhone has one window") }
        let url = URL(string: "https://quilcast.com/settings")!
        page.openWindow(url)
        func other() -> UIWindowScene? {
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0 !== self.window.windowScene }
        }
        try await until("a second window opened") { other() != nil }
        let scene = try XCTUnwrap(other()), web = try XCTUnwrap(scene.windows.first?.rootViewController as? Web)
        XCTAssert(web !== page, "a page of its own")
        try await until("it shows the page") { web.web.url?.path == url.path }
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let saved = try XCTUnwrap(delegate.stateRestorationActivity(for: scene))
        XCTAssertEqual(Quilcast.url(saved)?.path, url.path, "it comes back on that page")
        XCTAssertEqual(saved.userInfo?["url"] as? String, url.absoluteString, "after a relaunch too, which drops webpageURL")
        UIApplication.shared.requestSceneSessionDestruction(scene.session, options: nil)
        try await until("the window closed") { other() == nil }
        let size = "\(Int(page.web.bounds.width))x\(Int(page.web.bounds.height))"
        try await until("the first window's page fills it again") { (try? await self.js("return innerWidth + 'x' + innerHeight")) == size }
    }

    /** Snapshots of the site itself, folded and unfolded, when asked for (see the top). */
    func testScreenshotsOfTheSite() async throws {
        let env = ProcessInfo.processInfo.environment
        guard env["QUILCAST_SCREENSHOTS"] != nil else { throw XCTSkip("QUILCAST_SCREENSHOTS is not set") }
        page.open(env["QUILCAST_SCREENSHOTS_URL"].flatMap(URL.init(string:)) ?? Self.site)
        for size in [UIUserInterfaceSizeClass.compact, .regular] {
            try await fold(size)
            try await Task.sleep(for: .seconds(5)) // its feed and images
            snapshot("site-\(size == .regular ? "regular" : "compact")")
        }
    }

    /**
     Whether a reserved region covers the page. Any iPhone reports its status bar and home indicator as bars across the
     whole width at the top and the bottom, which the page draws under on purpose (it pads itself with
     env(safe-area-inset-*)); anything else, like an iPhone Duo cover display's strip, has to be beside the page.
     */
    static func covers(_ region: CGRect, _ page: CGRect, in screen: CGRect) -> Bool {
        let bar = region.minX <= screen.minX && region.maxX >= screen.maxX && region.height < screen.height / 2
            && (region.minY <= screen.minY || region.maxY >= screen.maxY)
        return !bar && region.intersects(page)
    }

    /** Resizes the window to a phone's, or an unfolded Duo's, with that size class; and waits until the page has the new width. */
    func fold(_ size: UIUserInterfaceSizeClass) async throws {
        try await resize(to: size == .regular ? Self.unfolded : Self.phone, size)
    }

    /** Resizes the window to `frame` with that size class, and waits until the page has the new width. */
    func resize(to frame: CGSize, _ size: UIUserInterfaceSizeClass) async throws {
        window.traitOverrides.horizontalSizeClass = size
        window.frame = CGRect(origin: .zero, size: frame)
        window.layoutIfNeeded()
        XCTAssertEqual(page.traitCollection.horizontalSizeClass, size)
        // the system can move the safe area (an iPhone Duo's strip) a moment after the window changes, so the web view's
        // width is only settled once it and the page have agreed for a few checks in a row
        var width = "", seen = "", agreed = 0
        try await until("the page is \(width) wide, not \(seen)") {
            let now = String(Int(self.page.web.bounds.width))
            let inPage = (try? await self.js("return [innerWidth, document.documentElement.clientWidth, visualViewport.width, visualViewport.scale].join(' ')")) ?? "?"
            agreed = inPage.hasPrefix(now + " ") && (now, inPage) == (width, seen) ? agreed + 1 : 0
            (width, seen) = (now, inPage)
            return agreed >= 3
        }
    }

    /** Shows `body` as a quilcast.com page, so the app treats it as its own. */
    func load(_ body: String) async throws {
        let id = UUID().uuidString
        let html = "<!doctype html><meta name='viewport' content='width=device-width, initial-scale=1, viewport-fit=cover'><body data-test='\(id)'>\(body)</body>"
        // quilcast.com, which the app opened as it started, may still navigate on its own: ask again
        for _ in 0..<3 {
            page.web.loadHTMLString(html, baseURL: Self.site)
            if try await wait(seconds: 5, { (try? await self.js("return document.body?.dataset.test")) == id }) { return }
        }
        XCTFail("the page didn't load")
        throw CancellationError()
    }

    /** Runs `body` as a function's in the page; what it returns, as text. */
    @discardableResult
    func js(_ body: String) async throws -> String {
        let result = try await page.web.callAsyncJavaScript(body, contentWorld: .page)
        return result.map { "\($0)" } ?? ""
    }

    func until(_ what: @autoclosure () -> String, _ check: () async -> Bool) async throws {
        if try await wait(check) { return }
        XCTFail("timed out waiting until \(what())")
        throw CancellationError()
    }

    /** Whether `check` came true within `seconds`. */
    func wait(seconds: Double = 15, _ check: () async -> Bool) async throws -> Bool {
        for _ in 0..<Int(seconds * 10) {
            if await check() { return true }
            try await Task.sleep(for: .milliseconds(100))
        }
        return false
    }

    func first<View: UIView>(_ type: View.Type, in view: UIView) -> View? {
        view as? View ?? view.subviews.lazy.compactMap { self.first(type, in: $0) }.first
    }

    func rules() -> UIViewController { let v = UIHostingController(rootView: Rules {}); v.isModalInPresentation = true; return v }

    func present(_ controller: UIViewController) { page.present(controller, animated: false) }

    func snapshot(_ name: String, of window: UIWindow? = nil) {
        guard let dir = ProcessInfo.processInfo.environment["QUILCAST_SCREENSHOTS"], let window = window ?? self.window else { return }
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
        let traits = window.traitCollection
        let variant = [traits.userInterfaceStyle == .dark ? "dark" : "light", traits.preferredContentSizeCategory.isAccessibilityCategory ? "ax" : nil,
                       traits.layoutDirection == .rightToLeft ? "rtl" : nil].compactMap { $0 }.joined(separator: "-")
        try? image.pngData()?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name)-\(variant).png"))
    }
}
