"""Checks for the shared release scripts: python3 -m unittest discover -s .github/scripts"""
import contextlib, hashlib, io, json, os, subprocess, sys, tempfile, unittest, urllib.error
from unittest import mock

os.environ.setdefault("APP_STORE_APP_ID", "1")
os.environ.setdefault("ASC_KEY_ID", "KEY")
os.environ.setdefault("ASC_ISSUER_ID", "issuer")
sys.path.insert(0, os.path.dirname(__file__))
import appstore, fdroid, listings, notes
IPHONE, IPAD = listings.DISPLAYS["IOS"][""][0], listings.DISPLAYS["IOS"]["ipad-13"][0]


class FakeStore:
    """App Store Connect for listings.appstore: versions, one app info, localizations and screenshots, recording writes"""
    def __init__(self, versions, localizations=None, shots=None, build="VALID", pages=()):
        self.build = build
        # how many times a cancelled submission still reads CANCELING, holding on to its version, and how many more
        # times adding the version to a submission is refused (409) after that
        self.canceling, self.held = 0, 0
        self.versions = [{"id": i, "attributes": {"versionString": s, "appStoreState": state}} for i, s, state in versions]
        self.localizations = {locale: {"id": "loc-" + locale, "attributes": dict(a, locale=locale)} for locale, a in (localizations or {}).items()}
        self.writes, self.uploaded, self.count = [], [], 0
        # screenshot sets by display type, the set's id too: the 6.9" one already on the store, as (checksum, processing
        # state); new uploads join their set, processed
        self.sets = {IPHONE: [{"id": f"old-{n}", "attributes": {"sourceFileChecksum": c, "assetDeliveryState": {"state": s}}}
                              for n, (c, s) in enumerate(shots)]} if shots else {}
        # the version's open submission ("sub"), and pages: open ones holding only a custom product page, as
        # (id, state, submitted date)
        self.submissions = [{"id": "sub", "attributes": {"state": v["attributes"]["appStoreState"]}}
                            for v in self.versions if v["attributes"]["appStoreState"] in appstore.OPEN]
        self.items = {"sub": [{"relationships": {"appStoreVersion": {"data": {"type": "appStoreVersions", "id": v}}}} for v, s, state in versions]}
        for page, state, date in pages:
            self.submissions.append({"id": page, "attributes": {"state": state, "submittedDate": date}})
            self.items[page] = [{"relationships": {"appStoreVersion": {"data": None},
                                                   "appCustomProductPageVersion": {"data": {"type": "appCustomProductPageVersions", "id": "cpp-" + page}}}}]

    def data(self, method, path, query=None, body=None, ok=()):
        # as appstore.api: an error the call expects comes back as nothing, any other ends the run
        if method == "DELETE" and path.startswith("/v1/appScreenshots/") and not any(s["id"] == path.split("/")[-1] for shots in self.sets.values() for s in shots):
            if 404 not in ok: raise SystemExit(f"DELETE {path}: 404")
            return None
        if method == "POST" and path == "/v1/appScreenshots" and len(self.sets[body["data"]["relationships"]["appScreenshotSet"]["data"]["id"]]) >= 10:
            if 409 not in ok: raise SystemExit(f"POST {path}: 409 STATE_ERROR.SCREENSHOT_TOO_MANY")
            return None
        if method == "PATCH" and path.startswith("/v1/reviewSubmissions/") and body["data"]["attributes"].get("canceled"):
            self.submissions = [s for s in self.submissions if s["id"] != path.split("/")[-1]]
        if method != "GET":
            self.writes.append((method, path, body))
            self.count += 1
            new = {"id": f"new-{self.count}", "attributes": dict(body["data"].get("attributes", {})) if body else {}}
            if path == "/v1/appStoreVersions":
                new["attributes"]["appStoreState"] = "PREPARE_FOR_SUBMISSION"
            if path == "/v1/appScreenshotSets":
                new["id"] = new["attributes"]["screenshotDisplayType"]
                self.sets[new["id"]] = []
            if path == "/v1/appScreenshots":
                new["attributes"]["uploadOperations"] = [{"method": "PUT", "url": f"https://upload/{self.count}", "offset": 0,
                                                          "length": new["attributes"]["fileSize"], "requestHeaders": []}]
                self.sets[body["data"]["relationships"]["appScreenshotSet"]["data"]["id"]].append(new)
            if method == "DELETE" and path.startswith("/v1/appScreenshots/"):
                self.sets = {d: [s for s in shots if s["id"] != path.split("/")[-1]] for d, shots in self.sets.items()}
            if method == "PATCH" and path.startswith("/v1/appScreenshots/"):
                shot = next(s for shots in self.sets.values() for s in shots if s["id"] == path.split("/")[-1])
                shot["attributes"].update(body["data"]["attributes"], assetDeliveryState={"state": "COMPLETE"})
            if path == "/v1/reviewSubmissions/sub" and body["data"]["attributes"].get("canceled"):  # cancelling hands the version back
                for v in self.versions:
                    if v["attributes"]["appStoreState"] in appstore.OPEN: v["attributes"]["appStoreState"] = "DEVELOPER_REJECTED"
            if path == "/v1/reviewSubmissionItems":
                items = self.items.setdefault(body["data"]["relationships"]["reviewSubmission"]["data"]["id"], [])
                if self.canceling or self.held or body["data"] in items:  # the 409s appstore.py carries on from
                    if self.canceling: self.canceling -= 1  # meanwhile the cancelling goes on
                    elif self.held: self.held -= 1
                    return {}
                items.append(body["data"])
            return new
        if path == "/v1/reviewSubmissions":
            return [s for s in self.submissions if s["attributes"]["state"] in query["filter[state]"].split(",")]
        if path.startswith("/v1/reviewSubmissions/") and path.endswith("/items"):
            return self.items.get(path.split("/")[-2], [])
        if path.startswith("/v1/reviewSubmissions/") and self.canceling:
            self.canceling -= 1
            return {"attributes": {"state": "CANCELING"}}
        if path.startswith("/v1/reviewSubmissions/"):  # a cancelled one is done
            return next((s for s in self.submissions if s["id"] == path.split("/")[-1]), {"attributes": {"state": "COMPLETE"}})
        if path == "/v1/builds":
            return [{"id": "b", "attributes": {"processingState": self.build}}]
        if path.endswith("/appScreenshotSets"):
            return [{"id": d, "attributes": {"screenshotDisplayType": d}} for d in self.sets]
        if path.endswith("/appScreenshots"):
            return self.sets[path.split("/")[-2]]
        if path.endswith("/appStoreVersions"):
            return self.versions
        if path.endswith("/appAvailabilityV2"):
            return {"id": "avail"}
        if path.endswith("/territoryAvailabilities"):
            return [{"attributes": {"available": t != "CHN"}, "relationships": {"territory": {"data": {"id": t}}}} for t in ("USA", "CHN")]
        if path.endswith("/appInfos"):
            return [{"id": "info", "attributes": {"state": "PREPARE_FOR_SUBMISSION"}}]
        if path.endswith("/ageRatingDeclaration"):
            return {"attributes": {"socialMedia": False}}
        if path.endswith("/appStoreVersionLocalizations"):
            return list(self.localizations.values())
        return []  # no app info localizations, screenshot sets or screenshots yet

    def api(self, method, path, query=None, body=None, ok=()):
        return {"data": self.data(method, path, query, body=body, ok=ok)}

    def urlopen(self, request, timeout=None):
        self.uploaded.append(request.data)
        return mock.MagicMock()

    def __enter__(self):
        self.patches = [mock.patch.object(appstore, "data", self.data), mock.patch.object(appstore, "api", self.api),
                        mock.patch.object(appstore, "versions", lambda: self.versions),
                        mock.patch.object(listings.urllib.request, "urlopen", self.urlopen)]
        for p in self.patches: p.start()
        return self

    def __exit__(self, *exc):
        for p in self.patches: p.stop()


class FakePlay:
    """The Play edits API for listings.play, one language; the first image upload lands but answers 503, as Play now
    and then does, so a naive retry would leave it in twice"""
    def __init__(self, listings=()):
        self.images, self.calls, self.urls, self.flaky, self.listings, self.bodies = {}, [], [], True, list(listings), []
        self.manual = False  # Play's answer while a policy rejection is open: commits can't be sent for review

    def urlopen(self, request, timeout=None):
        method, url = request.get_method(), request.full_url.split("?")[0]
        self.calls.append((method, url.split("/edits")[-1]))
        self.urls.append(request.full_url)
        answer = {}
        if method == "POST" and url.endswith("/edits"):
            answer = {"id": "e"}
        elif url.endswith(":commit") and self.manual and "changesNotSentForReview=true" not in request.full_url:
            body = b'{"error": {"code": 400, "message": "Changes cannot be sent for review automatically. Please set the query parameter changesNotSentForReview to true."}}'
            raise listings.urllib.error.HTTPError(url, 400, "Bad Request", {}, io.BytesIO(body))
        elif method == "GET" and url.endswith("/listings"):
            answer = {"listings": self.listings}
        elif method == "PUT" and "/listings/" in url:
            self.bodies.append(json.loads(request.data))
        elif "/listings/" in url and url.rsplit("/", 1)[-1] in listings.PLAY_IMAGES:
            kind = url.rsplit("/", 1)[-1]
            if method == "GET":
                answer = {"images": [{"sha256": s} for s in self.images.get(kind, [])]}
            elif method == "DELETE":
                self.images[kind] = []
            elif method == "POST":
                self.images.setdefault(kind, []).append(hashlib.sha256(request.data).hexdigest())
                if self.flaky:
                    self.flaky = False
                    raise listings.urllib.error.HTTPError(url, 503, "Service Unavailable", {}, None)
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(answer).encode()
        return response

METADATA = """AutoName: Mesh+

RepoType: git
Repo: https://github.com/backmeupplz/meshtastic-plus.git
Binaries:
  https://github.com/backmeupplz/meshtastic-plus/releases/download/v%v/meshplus.apk

Builds:
  - versionName: 0.4.3
    versionCode: 7
    commit: 793ee7cd8fe0103fb4857c13a73bc0c4af1a8926
    subdir: app
    gradle:
      - fdroid

AllowedAPKSigningKeys: 9216a9c3839474e6d9702f93baa0f4b7c26be5f606606c32d806f23ce91977a8

AutoUpdateMode: Version
UpdateCheckMode: Tags
CurrentVersion: 0.4.3
CurrentVersionCode: 7
""".replace("Binaries:\n", "Binaries: \n")  # rewritemeta leaves a space after Binaries:

# metadata/com.todorant.yml on the fork's com.todorant branch, 2026-10-16
TODORANT = """Categories:
  - Task
License: MPL-2.0
AuthorName: borodutch
WebSite: https://todorant.com
SourceCode: https://github.com/backmeupplz/todorant
IssueTracker: https://github.com/backmeupplz/todorant/issues

AutoName: Todorant

RepoType: git
Repo: https://github.com/backmeupplz/todorant.git
Binaries:
  https://github.com/backmeupplz/todorant/releases/download/android-v%v/todorant-fdroid-%v.apk

Builds:
  - versionName: 2.2.4
    versionCode: 5000006
    commit: b3ae215ce4916d7a669ed3350a4b622964b1d153
    subdir: android/app
    gradle:
      - fdroid

AllowedAPKSigningKeys: c9c7aa8d153d7e7d16b5848b320448e82a565ff9cd761e8ecf1734558ee90731

AutoUpdateMode: Version
UpdateCheckMode: Tags ^android-v
CurrentVersion: 2.2.4
CurrentVersionCode: 5000006
""".replace("Binaries:\n", "Binaries: \n")


FAKE_CURL = """import os, sys
if sys.argv[-1].endswith("/assets"):
    print("[]")
elif "/tags/" in sys.argv[-1]:
    print('{"id": 7, "prerelease": %s}' % os.environ["PRERELEASE"])
"""

# Like GitHub, makes a new release latest unless told not to, and refuses a prerelease as latest
FAKE_GH = """import json, os, sys
state = json.load(open(os.environ["STATE"]))
args = sys.argv[1:]
command, tag = args[1], args[2]
if args[0] == "api":
    sys.exit()
if command == "view":
    if tag not in state:
        sys.exit("release not found")
    assets = [{"name": name, "state": "uploaded"} for name in state[tag]["assets"]] + [{"name": "b.dmg", "state": "starter"}]
    print(json.dumps({"isPrerelease": state[tag]["isPrerelease"], "assets": assets}))
elif command == "create":
    state[tag] = {"assets": [], "isPrerelease": "--prerelease" in args}
    if "--latest=false" not in args and "--prerelease" not in args:
        state["latest"] = tag
    if os.environ.get("CREATE_FAILS"):
        json.dump(state, open(os.environ["STATE"], "w"))
        sys.exit("already_exists")
elif command == "upload":
    names = [os.path.basename(file) for file in args[3:args.index("--repo")]]
    state[tag]["assets"] = [name for name in state[tag]["assets"] if name not in names] + names
elif command == "list":
    print(state["latest"] or "")
elif command == "edit":
    assert "--latest" in args and not state[tag]["isPrerelease"]
    state["latest"] = tag
json.dump(state, open(os.environ["STATE"], "w"))
"""


class Scripts(unittest.TestCase):
    def test_fdroid_rewrite_touches_only_the_version_lines(self):
        new = fdroid.rewrite(METADATA, "0.4.4", "8", "662f13bb36d7ccd19f5813a06b0f89729ceb4ad2")
        changed = [(a, b) for a, b in zip(METADATA.splitlines(), new.splitlines()) if a != b]
        self.assertEqual([b for a, b in changed], [
            "  - versionName: 0.4.4", "    versionCode: 8", "    commit: 662f13bb36d7ccd19f5813a06b0f89729ceb4ad2",
            "CurrentVersion: 0.4.4", "CurrentVersionCode: 8"])
        self.assertIn("Binaries: \n  https://", new)  # rewritemeta's wrapping survives

    def test_fdroid_quotes_versions_yaml_would_read_as_numbers(self):
        self.assertIn("  - versionName: '1.3'\n", fdroid.rewrite(METADATA, "1.3", "9", "a" * 40))

    def test_fdroid_refuses_more_than_one_build(self):
        with self.assertRaises(SystemExit):
            fdroid.rewrite(METADATA.replace("Builds:\n", "Builds:\n  - versionName: 0.4.2\n    versionCode: 6\n"), "0.4.4", "8", "a" * 40)

    def test_fdroid_moves_todorant_to_v_tags(self):
        new = fdroid.rewrite(TODORANT, "2.2.5", "5000007", "b" * 40, "Tags ^v",
                             "https://github.com/backmeupplz/todorant/releases/download/v%v/todorant-fdroid-%v.apk")
        self.assertIn("\nBinaries: \n  https://github.com/backmeupplz/todorant/releases/download/v%v/todorant-fdroid-%v.apk\n\nBuilds:", new)
        self.assertIn("\nUpdateCheckMode: Tags ^v\nCurrentVersion: 2.2.5\nCurrentVersionCode: 5000007\n", new)
        self.assertEqual(len(new.splitlines()), len(TODORANT.splitlines()))

    def test_fdroid_binaries_wrap_like_rewritemeta(self):
        # rewritemeta (fdroidserver 2.4.2, ruamel.yaml 0.18.10) wraps values over 80 characters: Mesh+'s 81, not ABS+'s 75
        for url, wrapped in (("https://github.com/backmeupplz/meshtastic-plus/releases/download/v%v/meshplus.apk", True),
                             ("https://github.com/backmeupplz/absplus/releases/download/v%v/absplus-%v.apk", False),
                             ("x" * 80, False), ("x" * 81, True)):
            new = fdroid.rewrite(METADATA, "0.4.3", "7", "793ee7cd8fe0103fb4857c13a73bc0c4af1a8926", binaries=url)
            self.assertIn(("Binaries: \n  " if wrapped else "Binaries: ") + url + "\n\nBuilds:", new)

    def test_fdroid_same_values_change_nothing(self):
        self.assertEqual(fdroid.rewrite(METADATA, "0.4.3", "7", "793ee7cd8fe0103fb4857c13a73bc0c4af1a8926", "Tags",
                                        "https://github.com/backmeupplz/meshtastic-plus/releases/download/v%v/meshplus.apk"), METADATA)

    def test_notes_per_language_fall_back_to_english(self):
        with tempfile.TemporaryDirectory() as root:
            def write(folder, text):
                os.makedirs(os.path.join(root, folder, "changelogs"), exist_ok=True)
                with open(os.path.join(root, folder, "changelogs", "7.txt"), "w") as f: f.write(text)
            write("en-US", "Faster sync.\n")
            write("de-DE", "Schnellere Synchronisierung.\n")
            write("zh-CN", "同步更快。")
            write("es-419", "Sincronización más rápida.")
            write("fr-FR", "  \n")  # empty: the English
            english = os.path.join(root, "en-US", "changelogs", "7.txt")
            self.assertEqual(notes.read(english, "de-DE", 500), "Schnellere Synchronisierung.")
            self.assertEqual(notes.read(english, "zh-Hans", 4000), "同步更快。")  # App Store locale -> Play folder
            self.assertEqual(notes.read(english, "es-MX", 4000), "Sincronización más rápida.")
            self.assertEqual(notes.read(english, "fr-FR", 500), "Faster sync.")
            self.assertEqual(notes.read(english, "ja", 4000), "Faster sync.")  # no folder
            self.assertEqual(notes.read(english, "de-DE", 10), "Schnellere")
            self.assertEqual(notes.path(english, "en-US"), english)

    def test_listing_sections_and_versions(self):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, "de-DE"))
            os.makedirs(os.path.join(root, "screenshots"))  # no listing.md: not a locale
            with open(os.path.join(root, "listing.md"), "w") as f:
                f.write("# App Store listing (en-US)\n\n## Name (max 30)\nQuilcast\n\n## Description (max 4000)\nOne.\n\nTwo.\n\n## URLs\n- x\n")
            with open(os.path.join(root, "de-DE", "listing.md"), "w") as f:
                f.write("## Name\nQuilcast DE\n")
            self.assertEqual(listings.appstore_locales(root), {"en-US": os.path.join(root, "listing.md"), "de-DE": os.path.join(root, "de-DE", "listing.md")})
            self.assertEqual(listings.sections(os.path.join(root, "listing.md")), {"Name": "Quilcast", "Description": "One.\n\nTwo.", "URLs": "- x"})
        self.assertEqual(listings.next_version(["1.0.0", "0.9.12", "1.0"]), "1.0.1")
        self.assertEqual(listings.next_version([]), "1.0.0")

    def test_listings_wait_for_a_version_in_review(self):
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")])
        with store:
            listings.appstore("1.0.1", False)
        self.assertEqual(store.writes, [])

    def test_listings_start_the_next_version_and_fill_every_locale(self):
        store = FakeStore([("v1", "1.0.0", "READY_FOR_SALE")], {"en-US": {"supportUrl": "https://s", "description": "Old"}})
        with tempfile.TemporaryDirectory() as root, store:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("appstore/de-DE")
                os.makedirs("appstore/screenshots/de-DE")
                with open("appstore/listing.md", "w") as f: f.write("## Name\nQuilcast\n## Description\nOld\n")
                with open("appstore/de-DE/listing.md", "w") as f: f.write("## Name\nQuilcast\n## Subtitle\nFarcaster-Client\n## Description\nNeu\n")
                for n in (1, 2):
                    with open(f"appstore/screenshots/de-DE/{n}.jpg", "wb") as f: f.write(b"jpeg %d" % n)
                listings.appstore(None, True)
                self.assertEqual(store.writes, [])  # a dry run sends nothing
                listings.appstore("1.0.1", False)
            finally:
                os.chdir(cwd)
        kinds = [(method, path.split("/")[2]) for method, path, _ in store.writes]
        self.assertEqual(kinds[0], ("POST", "appStoreVersions"))
        self.assertEqual(store.writes[0][2]["data"]["attributes"]["versionString"], "1.0.1")
        added = [body["data"]["attributes"] for method, path, body in store.writes if path == "/v1/appStoreVersionLocalizations"]
        self.assertEqual(added, [{"description": "Neu", "locale": "de-DE", "supportUrl": "https://s"}])  # en-US was already right
        self.assertEqual([body["data"]["attributes"]["fileName"] for method, path, body in store.writes if path == "/v1/appScreenshots"], ["1.jpg", "2.jpg"])
        self.assertEqual(store.uploaded, [b"jpeg 1", b"jpeg 2"])
        done = [body["data"]["attributes"] for method, path, body in store.writes if method == "PATCH" and "appScreenshots/" in path]
        self.assertEqual([d["sourceFileChecksum"] for d in done], [hashlib.md5(b"jpeg 1").hexdigest(), hashlib.md5(b"jpeg 2").hexdigest()])

    def test_a_release_cancels_the_review_and_puts_the_listing_on_that_version(self):
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")], {"en-US": {"description": "Old"}})
        with tempfile.TemporaryDirectory() as root, store:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("appstore")
                with open("appstore/listing.md", "w") as f: f.write("## Name\nQuilcast\n## Description\nNew\n")
                listings.appstore("1.0.1", True, release="2")
                self.assertEqual(store.writes, [])  # a dry run sends nothing
                listings.appstore("1.0.1", False, release="2")
            finally:
                os.chdir(cwd)
        self.assertEqual(store.writes[0][1], "/v1/reviewSubmissions/sub")
        self.assertEqual(store.writes[0][2]["data"]["attributes"], {"canceled": True})
        self.assertIn(("PATCH", "/v1/appStoreVersionLocalizations/loc-en-US", {"description": "New"}),
                      [(m, p, b["data"]["attributes"]) for m, p, b in store.writes])
        self.assertNotIn("/v1/appStoreVersions", [p for m, p, b in store.writes])  # the cancelled version, not a new one

    def test_a_release_leaves_a_custom_product_page_review_alone(self):
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")], {"en-US": {"description": "Old"}},
                          pages=[("page", "WAITING_FOR_REVIEW", "2026-10-28T06:41:00Z")])
        with tempfile.TemporaryDirectory() as root, store, contextlib.redirect_stdout(io.StringIO()) as out:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("appstore")
                with open("appstore/listing.md", "w") as f: f.write("## Name\nQuilcast\n## Description\nNew\n")
                listings.appstore("1.0.1", False, release="2")  # release.yml: the listing, then App Review
                with mock.patch.object(sys, "argv", ["appstore.py", "1.0.1", "2", "notes.txt"]):
                    appstore.main()
            finally:
                os.chdir(cwd)
        cancelled = [p for m, p, b in store.writes if m == "PATCH" and b["data"]["attributes"].get("canceled")]
        self.assertEqual(cancelled, ["/v1/reviewSubmissions/sub"])  # the version's, not the page's
        self.assertEqual([s["id"] for s in store.submissions], ["page"])
        self.assertIn("Leave the WAITING_FOR_REVIEW submission page alone: it holds no app version", out.getvalue())
        self.assertIn("1.0.1 (2) is waiting for review", out.getvalue())

    def test_pages_in_every_review_slot_make_room_for_a_release(self):
        # rejected first, then the last one waiting, never one in review while another can go
        for pages, cancelled in [
                ([("a", "WAITING_FOR_REVIEW", "2026-10-27T06:41:00Z"), ("b", "WAITING_FOR_REVIEW", "2026-10-28T06:41:00Z")], "b"),
                ([("a", "WAITING_FOR_REVIEW", "2026-10-27T06:41:00Z"), ("b", "IN_REVIEW", "2026-10-28T06:41:00Z")], "a"),
                ([("a", "UNRESOLVED_ISSUES", "2026-10-26T06:41:00Z"), ("b", "WAITING_FOR_REVIEW", "2026-10-28T06:41:00Z")], "a")]:
            with self.subTest(pages=pages):
                store = FakeStore([("v1", "1.0.0", "READY_FOR_SALE")], pages=pages)
                with store, contextlib.redirect_stdout(io.StringIO()):
                    appstore.cancel_for_release(print, True)
                    self.assertEqual(store.writes, [])  # a dry run sends nothing
                    appstore.cancel_for_release(print, False)
                self.assertEqual([p for m, p, b in store.writes], ["/v1/reviewSubmissions/" + cancelled])
                self.assertEqual(len(store.submissions), 1)
        # one page leaves the other slot free
        store = FakeStore([("v1", "1.0.0", "READY_FOR_SALE")], pages=[("a", "WAITING_FOR_REVIEW", "2026-10-27T06:41:00Z")])
        with store, contextlib.redirect_stdout(io.StringIO()):
            appstore.cancel_for_release(print, False)
        self.assertEqual(store.writes, [])
        # a cancelling that doesn't finish fails the release rather than its submission later
        store = FakeStore([("v1", "1.0.0", "READY_FOR_SALE")], pages=[("a", "WAITING_FOR_REVIEW", "2026-10-27T06:41:00Z"),
                                                                       ("b", "WAITING_FOR_REVIEW", "2026-10-28T06:41:00Z")])
        stuck = lambda method, path, query=None, **kw: {"attributes": {"state": "CANCELING"}} if path == "/v1/reviewSubmissions/b" else store.data(method, path, query, **kw)
        with store, mock.patch.object(appstore, "data", stuck), mock.patch.object(appstore.time, "sleep"), \
                contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
            appstore.cancel_for_release(print, False)

    def test_a_release_waits_for_a_review_an_earlier_step_left_cancelling(self):
        # the listing step cancelled it and stopped: App Review waits for it to let go of the version too
        reads = []
        def fake(method, path, query=None, **kw):
            if path == "/v1/reviewSubmissions":
                return [{"id": "old", "attributes": {"state": "CANCELING"}}] if query["filter[state]"] == "CANCELING" else []
            reads.append(path)
            return {"attributes": {"state": "CANCELING" if len(reads) < 3 else "COMPLETE"}}
        with mock.patch.object(appstore, "data", fake), mock.patch.object(appstore.time, "sleep"), contextlib.redirect_stdout(io.StringIO()):
            appstore.cancel_for_release(print, False)
        self.assertEqual(reads, ["/v1/reviewSubmissions/old"] * 3)

    def test_app_review_waits_for_the_cancelled_review_to_let_go_of_the_version(self):
        def submit(store):
            with store, mock.patch.object(appstore.time, "sleep"), contextlib.redirect_stdout(io.StringIO()), \
                    mock.patch.object(sys, "argv", ["appstore.py", "1.0.1", "2", "notes.txt"]):
                appstore.main()
            return [(m, p) for m, p, b in store.writes if "reviewSubmission" in p]
        # the cancelling takes a while: the version goes into the new submission once it's done
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")])
        store.canceling = 3
        self.assertEqual(submit(store), [("PATCH", "/v1/reviewSubmissions/sub"), ("POST", "/v1/reviewSubmissions"),
                                         ("POST", "/v1/reviewSubmissionItems"), ("PATCH", "/v1/reviewSubmissions/new-3")])
        self.assertEqual(store.canceling, 0)
        # Apple still refuses the version for a moment after that: it's added again rather than an empty submission sent
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")])
        store.held = 2
        self.assertEqual([p for m, p in submit(store)].count("/v1/reviewSubmissionItems"), 3)
        self.assertEqual(store.writes[-1][2]["data"]["attributes"], {"submitted": True})
        # and if it never lets go, the empty submission isn't sent
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")])
        store.held = 100
        with self.assertRaises(SystemExit):
            submit(store)
        self.assertNotIn({"submitted": True}, [b["data"].get("attributes") for m, p, b in store.writes])
        # a draft holding another version (409: already in it) doesn't count as holding this one
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")])
        store.submissions.append({"id": "draft", "attributes": {"state": "READY_FOR_REVIEW"}})
        store.items["draft"] = [{"relationships": {"appStoreVersion": {"data": {"type": "appStoreVersions", "id": "v0"}}}}]
        store.held = 100
        with self.assertRaises(SystemExit):
            submit(store)
        # a draft an earlier run filled but couldn't send already holds the version (409): it's sent as it is
        store = FakeStore([("v1", "1.0.1", "PREPARE_FOR_SUBMISSION")])
        store.submissions.append({"id": "draft", "attributes": {"state": "READY_FOR_REVIEW"}})
        store.items["draft"] = [{"type": "reviewSubmissionItems", "relationships": {
            "reviewSubmission": {"data": {"type": "reviewSubmissions", "id": "draft"}}, "appStoreVersion": {"data": {"type": "appStoreVersions", "id": "v1"}}}}]
        self.assertEqual(submit(store), [("POST", "/v1/reviewSubmissionItems"), ("PATCH", "/v1/reviewSubmissions/draft")])
        self.assertEqual(len(store.items["draft"]), 1)
        # as release.yml runs it: the listing step cancels, then App Review submits while the cancelling still goes on
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")], {"en-US": {"description": "Old"}})
        with tempfile.TemporaryDirectory() as root, store, mock.patch.object(appstore.time, "sleep"), \
                mock.patch.object(listings.time, "sleep"), contextlib.redirect_stdout(io.StringIO()):
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("appstore")
                with open("appstore/listing.md", "w") as f: f.write("## Name\nQuilcast\n## Description\nNew\n")
                with open("notes.txt", "w") as f: f.write("Fixes")
                store.canceling = 3
                listings.appstore("1.0.1", False, release="2")
                store.canceling = 2  # what the listing didn't wait out
                with mock.patch.object(sys, "argv", ["appstore.py", "1.0.1", "2", "notes.txt"]):
                    appstore.main()
            finally:
                os.chdir(cwd)
        items = [b for m, p, b in store.writes if p == "/v1/reviewSubmissionItems"]
        self.assertEqual(store.items[items[-1]["data"]["relationships"]["reviewSubmission"]["data"]["id"]][-1]["relationships"]["appStoreVersion"]["data"]["id"], "v1")
        self.assertEqual(store.writes[-1][2]["data"]["attributes"], {"submitted": True})

    def test_app_store_connect_calls_try_again_on_401_and_a_get_on_5xx(self):
        def error(code):
            return urllib.error.HTTPError("https://api", code, "error", {}, io.BytesIO(b'{"errors": []}'))
        ok = mock.MagicMock()
        ok.__enter__.return_value.read.return_value = b'{"data": {"id": "x"}}'
        tokens = iter(range(100))
        with mock.patch.object(appstore, "token", lambda: str(next(tokens))), mock.patch.object(appstore.time, "sleep"), \
                contextlib.redirect_stdout(io.StringIO()):
            with mock.patch.object(appstore.urllib.request, "urlopen", side_effect=[error(401), error(503), ok]) as urlopen:
                self.assertEqual(appstore.data("GET", "/v1/apps/1"), {"id": "x"})
            # each try signs a fresh token
            self.assertEqual(len({c.args[0].get_header("Authorization") for c in urlopen.call_args_list}), 3)
            # a code the caller expects comes back at once, 5xx too
            with mock.patch.object(appstore.urllib.request, "urlopen", side_effect=[error(500), ok]):
                self.assertEqual(appstore.api("GET", "/v1/apps/1", ok=(500,)), {})
            with mock.patch.object(appstore.urllib.request, "urlopen", side_effect=[error(401), ok]):
                self.assertEqual(appstore.data("POST", "/v1/reviewSubmissions", body={}), {"id": "x"})
            # a write that answered 5xx may have gone through, so it isn't sent twice
            with mock.patch.object(appstore.urllib.request, "urlopen", side_effect=[error(503), ok]) as urlopen, \
                    self.assertRaises(SystemExit):
                appstore.data("POST", "/v1/reviewSubmissions", body={})
            self.assertEqual(urlopen.call_count, 1)
            with mock.patch.object(appstore.urllib.request, "urlopen", side_effect=[error(401)] * 5), self.assertRaises(SystemExit):
                appstore.data("GET", "/v1/apps/1")
            with mock.patch.object(appstore.urllib.request, "urlopen", side_effect=[error(409)]):
                self.assertEqual(appstore.api("POST", "/v1/reviewSubmissionItems", body={}, ok=(409,)), {})

    def test_a_release_with_a_broken_build_cancels_nothing(self):
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")], build="INVALID")
        with store, self.assertRaises(SystemExit):
            listings.appstore("1.0.1", False, release="2")
        self.assertEqual(store.writes, [])

    def test_a_release_out_of_time_waiting_for_the_build_cancels_nothing(self):
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")], build="PROCESSING")
        with store, mock.patch.object(listings, "UNTIL", 0), mock.patch.object(listings.time, "sleep"), self.assertRaises(SystemExit):
            listings.appstore("1.0.1", False, release="2")
        self.assertEqual(store.writes, [])

    def test_app_review_out_of_time_waiting_for_the_build_cancels_nothing(self):
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")], build="PROCESSING")
        with store, mock.patch.dict(os.environ, {"SUBMIT_UNTIL": "1"}), mock.patch.object(appstore.time, "sleep"), \
                mock.patch.object(sys, "argv", ["appstore.py", "1.0.1", "2", "notes.txt"]), self.assertRaises(SystemExit):
            appstore.main()
        self.assertEqual(store.writes, [])

    def test_a_release_out_of_time_sends_the_texts_and_leaves_the_screenshots(self):
        store = FakeStore([("v1", "1.0.0", "WAITING_FOR_REVIEW")], {"en-US": {"description": "Old"}})
        with tempfile.TemporaryDirectory() as root, store:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("appstore/screenshots/en-US")
                with open("appstore/listing.md", "w") as f: f.write("## Name\nQuilcast\n## Description\nNew\n")
                with open("appstore/screenshots/en-US/1.jpg", "wb") as f: f.write(b"jpeg 1")
                # 10 minutes left: enough to cancel and send the texts, not a locale's screenshots
                with mock.patch.object(listings, "UNTIL", listings.time.time() + 600), self.assertRaises(SystemExit):
                    listings.appstore("1.0.1", False, release="2")
            finally:
                os.chdir(cwd)
        paths = [p for m, p, b in store.writes]
        self.assertEqual(paths[0], "/v1/reviewSubmissions/sub")
        self.assertIn("/v1/appStoreVersionLocalizations/loc-en-US", paths)
        self.assertIn("/v1/appInfoLocalizations", paths)  # the name went too, before the screenshots
        self.assertFalse([p for p in paths if "Screenshot" in p])
        self.assertEqual(store.uploaded, [])

    def test_a_screenshot_apple_failed_to_process_is_uploaded_again(self):
        with tempfile.TemporaryDirectory() as root:
            shot = os.path.join(root, "1.jpg")
            with open(shot, "wb") as f: f.write(b"jpeg 1")
            md5 = hashlib.md5(b"jpeg 1").hexdigest()
            say = lambda text: None
            with FakeStore([], shots=[(md5, "COMPLETE")]) as store, contextlib.redirect_stdout(io.StringIO()):
                processing = []
                listings.upload_screenshots(appstore, "loc", IPHONE, [shot], say, False, processing)
                self.assertEqual((store.uploaded, processing), ([], []))
            with FakeStore([], shots=[(md5, "FAILED")]) as store:
                processing = []
                listings.upload_screenshots(appstore, "loc", IPHONE, [shot], say, False, processing)
                self.assertEqual([s["attributes"]["assetDeliveryState"]["state"] for s in store.sets[IPHONE]], ["COMPLETE"])
                self.assertEqual(store.uploaded, [b"jpeg 1"])
                self.assertEqual(processing, [IPHONE])

    def listed_twice(self, count, times):
        """upload_screenshots of count files, with Apple listing 1.jpg twice on the first `times` sends (seen 2026-12-20);
        returns the store, what it printed, the sets to wait for, the mocked sleep and the SystemExit, if any"""
        with tempfile.TemporaryDirectory() as root:
            files = []
            for n in range(1, count + 1):
                files.append(os.path.join(root, f"{n}.jpg"))
                with open(files[-1], "wb") as f: f.write(b"jpeg %d" % n)
            with FakeStore([]) as store, contextlib.redirect_stdout(io.StringIO()) as out:
                data, sends, processing, stop = store.data, [], [], None
                self.processing = processing
                def twice(method, path, query=None, **kw):
                    new = data(method, path, query, **kw)
                    if method == "POST" and path == "/v1/appScreenshots" and new and new["attributes"]["fileName"] == "1.jpg":
                        sends.append(new)
                        if len(sends) <= times:
                            store.sets[IPHONE].append(new)
                    return new
                with mock.patch.object(appstore, "data", twice), mock.patch.object(listings.time, "sleep") as sleep:
                    try:
                        listings.upload_screenshots(appstore, "loc", IPHONE, files, lambda text: None, False, processing)
                    except SystemExit as e:
                        stop = e
            return store, out.getvalue(), processing, sleep, stop

    def test_a_screenshot_apple_listed_twice_gets_the_set_sent_again(self):
        store, out, processing, sleep, stop = self.listed_twice(2, 1)
        self.assertIsNone(stop)
        self.assertEqual([s["attributes"]["sourceFileChecksum"] for s in store.sets[IPHONE]],
                         [hashlib.md5(b"jpeg 1").hexdigest(), hashlib.md5(b"jpeg 2").hexdigest()])
        self.assertEqual(store.uploaded, [b"jpeg 1", b"jpeg 2"] * 2)
        self.assertEqual(sleep.call_count, listings.CHECKS - 1)  # the list is looked at again for a while before sending again
        self.assertIn("Apple's set lists 3 screenshots (1.jpg, 1.jpg, 2.jpg) after 120 seconds, sending the files again", out)
        self.assertEqual(processing, [IPHONE])

    def test_a_set_apple_filled_up_is_sent_again(self):
        # 1.jpg listed twice fills the set before 10.jpg (a 409), so the files stop there and the set goes again
        store, out, processing, sleep, stop = self.listed_twice(10, 1)
        self.assertIsNone(stop)
        self.assertEqual([s["attributes"]["sourceFileChecksum"] for s in store.sets[IPHONE]],
                         [hashlib.md5(b"jpeg %d" % n).hexdigest() for n in range(1, 11)])
        self.assertEqual(len(store.uploaded), 9 + 10)
        self.assertEqual(processing, [IPHONE])

    def test_a_set_still_wrong_after_sending_it_twice_stops_the_run(self):
        store, out, processing, sleep, stop = self.listed_twice(2, 2)
        self.assertEqual(str(stop), f"Apple's set {IPHONE} still lists 3 screenshots (1.jpg, 1.jpg, 2.jpg) after sending the files twice")
        self.assertEqual(processing, [])
        # a 409 on both sends (here a full set; any other reason looks the same) stops it too, rather than going on to
        # the next locale's set
        store, out, processing, sleep, stop = self.listed_twice(10, 2)
        self.assertIn("after sending the files twice", str(stop))

    def test_a_set_whose_list_catches_up_is_sent_once(self):
        with tempfile.TemporaryDirectory() as root:
            shot = os.path.join(root, "1.jpg")
            with open(shot, "wb") as f: f.write(b"jpeg 1")
            with FakeStore([]) as store, contextlib.redirect_stdout(io.StringIO()):
                data, reads = store.data, []
                def behind(method, path, query=None, **kw):  # Apple lists the set as empty for the first 3 reads after the upload
                    if method == "GET" and path == f"/v1/appScreenshotSets/{IPHONE}/appScreenshots" and store.uploaded:
                        reads.append(path)
                        if len(reads) <= 3:
                            return []
                    return data(method, path, query, **kw)
                processing = []
                with mock.patch.object(appstore, "data", behind), mock.patch.object(listings.time, "sleep") as sleep:
                    listings.upload_screenshots(appstore, "loc", IPHONE, [shot], lambda text: None, False, processing)
        self.assertEqual((store.uploaded, len(reads), sleep.call_count, processing), ([b"jpeg 1"], 4, 3, [IPHONE]))

    def test_no_time_to_send_a_set_again_waits_for_it_as_it_is(self):
        with mock.patch.object(listings, "time_for", side_effect=[True, False]), self.assertRaises(listings.OutOfTime):
            self.listed_twice(2, 1)
        self.assertEqual(self.processing, [IPHONE])

    def test_a_set_apple_is_still_processing_is_waited_for_not_sent_again(self):
        with tempfile.TemporaryDirectory() as root:
            shot = os.path.join(root, "1.jpg")
            with open(shot, "wb") as f: f.write(b"jpeg 1")
            with FakeStore([], shots=[(hashlib.md5(b"jpeg 1").hexdigest(), "UPLOAD_COMPLETE")]) as store, \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                processing = []
                listings.upload_screenshots(appstore, "loc", IPHONE, [shot], lambda text: None, False, processing)
                self.assertEqual((store.uploaded, processing), ([], [IPHONE]))
                self.assertIn("up to date, Apple is still processing it", out.getvalue())
                # 20 minutes of processing, longer than the old 10-minute limit
                clock = [0]
                def sleep(seconds):
                    clock[0] += seconds
                    if clock[0] >= 20 * 60:
                        store.sets[IPHONE][0]["attributes"]["assetDeliveryState"]["state"] = "COMPLETE"
                with mock.patch.object(listings.time, "sleep", sleep), mock.patch.object(listings.time, "time", lambda: clock[0]):
                    listings.wait_for_processing(appstore, processing)
                self.assertEqual(processing, [])
                self.assertEqual(clock[0], 20 * 60)

    def test_waiting_asks_one_set_at_a_time_and_again_after_a_rate_limit(self):
        done = [{"attributes": {"assetDeliveryState": {"state": "COMPLETE"}}}]
        # None: a 429 carried on past; then a dropped connection
        answers = {"a": [None, ConnectionResetError("reset"), done], "b": [done]}
        asked = []
        def data(method, path, query=None, ok=()):
            self.assertIn(429, ok)
            asked.append(path.split("/")[-2])
            answer = answers[asked[-1]].pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer
        with mock.patch.object(appstore, "data", data), mock.patch.object(listings.time, "sleep") as sleep, \
                contextlib.redirect_stdout(io.StringIO()):
            processing = ["a", "b"]
            listings.wait_for_processing(appstore, processing)
        self.assertEqual((asked, processing, sleep.call_count), (["a", "a", "a", "b"], [], 2))

    def test_waiting_stops_at_the_deadline_and_on_a_failed_screenshot(self):
        for state, message in (("UPLOAD_COMPLETE", "weren't processed in time"), ("FAILED", "couldn't process")):
            with FakeStore([], shots=[("md5", state)]), contextlib.redirect_stdout(io.StringIO()):
                clock = [0]
                def sleep(seconds): clock[0] += seconds
                with mock.patch.object(listings.time, "sleep", sleep), mock.patch.object(listings.time, "time", lambda: clock[0]), \
                        self.assertRaises(SystemExit) as stop:
                    listings.wait_for_processing(appstore, [IPHONE])
                self.assertIn(message, str(stop.exception))
                self.assertLessEqual(clock[0], listings.PROCESS_MINUTES * 60)

    def test_every_set_is_sent_before_any_is_waited_for(self):
        store = FakeStore([("v1", "1.0.1", "PREPARE_FOR_SUBMISSION")], {"en-US": {"description": "Old"}, "de-DE": {"description": "Alt"}})
        waits = []
        with tempfile.TemporaryDirectory() as root, store:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                for locale in ("en-US", "de-DE"):
                    os.makedirs(f"appstore/screenshots/{locale}")
                    with open(f"appstore/screenshots/{locale}/1.jpg", "wb") as f: f.write(locale.encode())
                os.makedirs("appstore/de-DE")
                with open("appstore/listing.md", "w") as f: f.write("## Name\nTodorant\n## Description\nOld\n")
                with open("appstore/de-DE/listing.md", "w") as f: f.write("## Name\nTodorant\n## Description\nAlt\n")
                real_wait = listings.wait_for_processing
                def wait(a, processing):
                    waits.append(list(store.uploaded))
                    real_wait(a, processing)
                with mock.patch.object(listings, "wait_for_processing", wait), contextlib.redirect_stdout(io.StringIO()):
                    listings.appstore(None, False)
            finally:
                os.chdir(cwd)
        self.assertEqual([sorted(uploaded) for uploaded in waits], [[b"de-DE", b"en-US"]])  # one wait, after both uploads

    def test_listings_sync_the_ipad_set_from_its_folder(self):
        store = FakeStore([("v1", "1.0.1", "PREPARE_FOR_SUBMISSION")], {"en-US": {"description": "Old"}},
                          shots=[(hashlib.md5(b"iphone 1").hexdigest(), "COMPLETE")])
        def shot_writes():
            return [(m, p) for m, p, b in store.writes if "Screenshot" in p]
        with tempfile.TemporaryDirectory() as root, store:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("appstore/screenshots/en-US/ipad-13")
                with open("appstore/listing.md", "w") as f: f.write("## Name\nTodorant\n## Description\nOld\n")
                with open("appstore/screenshots/en-US/1.jpg", "wb") as f: f.write(b"iphone 1")
                for n in (1, 2):
                    with open(f"appstore/screenshots/en-US/ipad-13/{n}.jpg", "wb") as f: f.write(b"ipad %d" % n)
                with contextlib.redirect_stdout(io.StringIO()) as out:
                    listings.appstore(None, True)
                self.assertEqual(shot_writes(), [])  # a dry run sends nothing, and shows the iPad set
                self.assertIn('en-US 6.9" iPhone screenshots:\n  up to date\nen-US 13" iPad screenshots:\nWould   2 screenshots replace 0',
                              out.getvalue())
                with contextlib.redirect_stdout(io.StringIO()):
                    listings.appstore(None, False)
                self.assertEqual(shot_writes()[0], ("POST", "/v1/appScreenshotSets"))
                self.assertEqual(store.writes[[p for m, p, b in store.writes].index("/v1/appScreenshotSets")][2]["data"]["attributes"],
                                 {"screenshotDisplayType": IPAD})
                self.assertEqual(store.uploaded, [b"ipad 1", b"ipad 2"])  # the iPhone set was already right
                self.assertEqual([s["attributes"]["sourceFileChecksum"] for s in store.sets[IPAD]],
                                 [hashlib.md5(b"ipad 1").hexdigest(), hashlib.md5(b"ipad 2").hexdigest()])
                sent = len(store.writes)
                with contextlib.redirect_stdout(io.StringIO()):
                    listings.appstore(None, False)
                self.assertFalse([p for m, p, b in store.writes[sent:] if "Screenshot" in p])  # both sets match now
            finally:
                os.chdir(cwd)

    def test_listings_send_every_iphone_set_before_the_ipad_ones(self):
        store = FakeStore([("v1", "1.0.1", "PREPARE_FOR_SUBMISSION")], {"en-US": {"description": "Old"}})
        with tempfile.TemporaryDirectory() as root, store:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("appstore/screenshots/en-US/ipad-13")
                with open("appstore/listing.md", "w") as f: f.write("## Name\nTodorant\n## Description\nOld\n")
                with open("appstore/screenshots/en-US/1.jpg", "wb") as f: f.write(b"iphone 1")
                with open("appstore/screenshots/en-US/ipad-13/1.jpg", "wb") as f: f.write(b"ipad 1")
                # time for one set: the iPhone one goes, the iPad one waits for the next run
                with mock.patch.object(listings, "time_for", side_effect=[True, False]), contextlib.redirect_stdout(io.StringIO()) as out, \
                        self.assertRaises(SystemExit) as stop:
                    listings.appstore(None, False)
            finally:
                os.chdir(cwd)
        self.assertEqual(stop.exception.code, 1)
        self.assertIn("Out of time", out.getvalue())
        self.assertIn("Waiting for Apple to process 1 screenshot set", out.getvalue())  # the set sent is still waited for
        self.assertEqual(list(store.sets), [IPHONE])
        self.assertEqual(store.uploaded, [b"iphone 1"])

    def test_listings_send_both_duo_folders_as_one_set_after_the_ipad_one(self):
        store = FakeStore([("v1", "1.0.1", "PREPARE_FOR_SUBMISSION")], {"en-US": {"description": "Old"}})
        with tempfile.TemporaryDirectory() as root, store:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                for d in ("ipad-13", "duo-outer", "duo-inner"):
                    os.makedirs("appstore/screenshots/en-US/" + d)
                with open("appstore/listing.md", "w") as f: f.write("## Name\nTodorant\n## Description\nOld\n")
                with open("appstore/screenshots/en-US/ipad-13/1.jpg", "wb") as f: f.write(b"ipad 1")
                for d, count in (("duo-outer", 6), ("duo-inner", 6)):
                    for n in range(1, count + 1):
                        with open(f"appstore/screenshots/en-US/{d}/{n}.jpg", "wb") as f: f.write(b"%s %d" % (d.encode(), n))
                with contextlib.redirect_stdout(io.StringIO()) as out:
                    listings.appstore(None, False)
                sent = len(store.writes)
                with contextlib.redirect_stdout(io.StringIO()):
                    listings.appstore(None, False)
            finally:
                os.chdir(cwd)
        self.assertEqual(list(store.sets), [IPAD, "APP_IPHONE_DUO"])
        # cover display first, then the inner one, cut to Apple's 10
        self.assertEqual(store.uploaded[1:], [b"duo-outer %d" % n for n in range(1, 7)] + [b"duo-inner %d" % n for n in range(1, 5)])
        self.assertIn("Apple takes 10 iPhone Duo screenshots, so the last ones stay out: en-US (2)", out.getvalue())
        self.assertFalse([p for m, p, b in store.writes[sent:] if "Screenshot" in p])  # the cut set counts as up to date

    def test_listings_send_a_duo_set_with_only_the_cover_display(self):
        store = FakeStore([("v1", "1.0.1", "PREPARE_FOR_SUBMISSION")], {"en-US": {"description": "Old"}})
        with tempfile.TemporaryDirectory() as root, store:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("appstore/screenshots/en-US/duo-outer")
                with open("appstore/listing.md", "w") as f: f.write("## Name\nTodorant\n## Description\nOld\n")
                with open("appstore/screenshots/en-US/duo-outer/1.jpg", "wb") as f: f.write(b"outer 1")
                with contextlib.redirect_stdout(io.StringIO()):
                    listings.appstore(None, False)
            finally:
                os.chdir(cwd)
        self.assertEqual(list(store.sets), ["APP_IPHONE_DUO"])
        self.assertEqual(store.uploaded, [b"outer 1"])

    def test_running_out_of_time_says_so_before_a_wait_that_runs_out_too(self):
        store = FakeStore([("v1", "1.0.1", "PREPARE_FOR_SUBMISSION")], {"en-US": {"description": "Old"}, "de-DE": {"description": "Alt"}})
        with tempfile.TemporaryDirectory() as root, store:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                for locale in ("en-US", "de-DE"):
                    os.makedirs(f"appstore/screenshots/{locale}")
                    with open(f"appstore/screenshots/{locale}/1.jpg", "wb") as f: f.write(locale.encode())
                os.makedirs("appstore/de-DE")
                with open("appstore/listing.md", "w") as f: f.write("## Name\nTodorant\n## Description\nOld\n")
                with open("appstore/de-DE/listing.md", "w") as f: f.write("## Name\nTodorant\n## Description\nAlt\n")
                real_wait = listings.wait_for_processing
                def wait(a, processing):
                    for s in store.sets[IPHONE]:  # Apple is still processing the set sent
                        s["attributes"]["assetDeliveryState"]["state"] = "UPLOAD_COMPLETE"
                    real_wait(a, processing)
                clock = [0]
                def sleep(seconds): clock[0] += seconds
                # time for the first locale's set only, then the wait for it runs out of time too
                with mock.patch.object(listings, "time_for", side_effect=[True, False]), mock.patch.object(listings, "wait_for_processing", wait), \
                        mock.patch.object(listings.time, "time", lambda: clock[0]), mock.patch.object(listings.time, "sleep", sleep), \
                        contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit) as stop:
                    listings.appstore(None, False)
            finally:
                os.chdir(cwd)
        self.assertEqual(len(store.uploaded), 1)  # one locale's set went, the other's was left out
        self.assertIn("weren't processed in time", str(stop.exception))
        log = out.getvalue()
        self.assertIn("Out of time: this set and the ones after it", log)
        self.assertLess(log.index("Out of time"), log.index("Waiting for Apple to process 1 screenshot set"))

    def test_play_images_retried_after_a_5xx_are_not_left_in_twice(self):
        fake = FakePlay()
        with tempfile.TemporaryDirectory() as root:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("fastlane/metadata/android/de-DE/images/phoneScreenshots")
                with open("fastlane/metadata/android/de-DE/title.txt", "w") as f: f.write("Quilcast")
                for n in (1, 2):
                    with open(f"fastlane/metadata/android/de-DE/images/phoneScreenshots/{n}.jpg", "wb") as f: f.write(b"jpeg %d" % n)
                with mock.patch.dict(os.environ, {"PLAY_PACKAGE": "com.example"}), \
                        mock.patch.object(listings.urllib.request, "urlopen", fake.urlopen), mock.patch.object(listings.time, "sleep"), \
                        mock.patch("play.access_token", return_value="t"):
                    listings.play(False)
            finally:
                os.chdir(cwd)
        self.assertEqual(fake.images["phoneScreenshots"], [hashlib.sha256(b"jpeg %d" % n).hexdigest() for n in (1, 2)])
        self.assertIn(("POST", "/e:commit"), fake.calls)
        # Play's default would withdraw a release in review and resubmit it
        self.assertTrue(any(u.endswith(":commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW") for u in fake.urls))

    def test_play_changes_play_wont_send_for_review_are_saved_for_the_console(self):
        fake = FakePlay()
        fake.manual, fake.flaky = True, False
        with tempfile.TemporaryDirectory() as root:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("fastlane/metadata/android/de-DE")
                with open("fastlane/metadata/android/de-DE/title.txt", "w") as f: f.write("Quilcast")
                with mock.patch.dict(os.environ, {"PLAY_PACKAGE": "com.example"}), \
                        mock.patch.object(listings.urllib.request, "urlopen", fake.urlopen), mock.patch.object(listings.time, "sleep"), \
                        mock.patch("play.access_token", return_value="t"), contextlib.redirect_stdout(io.StringIO()) as out:
                    listings.play(False)
            finally:
                os.chdir(cwd)
        self.assertTrue(fake.urls[-1].endswith(":commit?changesNotSentForReview=true"))
        self.assertIn("NOT in review", out.getvalue())

    def test_play_listing_update_keeps_the_promo_video(self):
        fake = FakePlay([{"language": "de-DE", "title": "Alt", "video": "https://youtu.be/x"}])
        with tempfile.TemporaryDirectory() as root:
            cwd = os.getcwd()
            try:
                os.chdir(root)
                os.makedirs("fastlane/metadata/android/de-DE")
                with open("fastlane/metadata/android/de-DE/title.txt", "w") as f: f.write("Quilcast")
                with mock.patch.dict(os.environ, {"PLAY_PACKAGE": "com.example"}), \
                        mock.patch.object(listings.urllib.request, "urlopen", fake.urlopen), mock.patch("play.access_token", return_value="t"):
                    listings.play(False)
            finally:
                os.chdir(cwd)
        self.assertEqual(fake.bodies, [{"language": "de-DE", "title": "Quilcast", "video": "https://youtu.be/x"}])

    def test_fdroid_rewrite_sets_the_gradle_flavor(self):
        # A flavored app's entry needs its flavor: with gradle: [yes] Gradle builds every flavor and fdroidserver finds no APK
        old = METADATA.replace("      - fdroid\n", "      - yes\n")
        new = fdroid.rewrite(old, "0.4.4", "8", "a" * 40, gradle="fdroid")
        self.assertEqual(new, fdroid.rewrite(METADATA, "0.4.4", "8", "a" * 40))
        self.assertIn("    subdir: app\n    gradle:\n      - fdroid\n\nAllowedAPKSigningKeys", new)
        # The same value changes nothing, and without FDROID_GRADLE the entry keeps the flavor it has
        self.assertEqual(fdroid.rewrite(new, "0.4.4", "8", "a" * 40, gradle="fdroid"), new)
        self.assertIn("    gradle:\n      - fdroid\n", fdroid.rewrite(new, "0.4.5", "9", "b" * 40))
        with self.assertRaises(SystemExit):
            fdroid.rewrite(METADATA.replace("    gradle:\n      - fdroid\n", ""), "0.4.4", "8", "a" * 40, gradle="fdroid")

    def test_fdroid_main_takes_the_gradle_flavor_from_the_env(self):
        old = METADATA.replace("      - fdroid\n", "      - yes\n")
        def urlopen(url):
            body = json.dumps({"state": "opened", "iid": 123, "web_url": "https://gitlab.com/mr"}) if "merge_requests" in url else old
            return io.BytesIO(body.encode())
        env = {"FDROID_MR": "123", "FDROID_APP_ID": "com.example", "FDROID_FORK": "backmeupplz/fdroiddata", "FDROID_BRANCH": "com.example",
               "FDROID_GRADLE": "fdroid"}
        with mock.patch.dict(os.environ, env), mock.patch("sys.argv", ["fdroid.py", "0.4.4", "8", "a" * 40, "--dry-run"]), \
                mock.patch.object(fdroid.urllib.request, "urlopen", urlopen), contextlib.redirect_stdout(io.StringIO()) as out:
            fdroid.main()
        self.assertIn("\n-      - yes\n+      - fdroid\n", out.getvalue())
        self.assertIn("Dry run: nothing pushed", out.getvalue())

    def test_fdroid_closed_merge_request_updates_the_fork_then_fails(self):
        for state in ("closed", "merged"):
            def urlopen(url):
                if "merge_requests" not in url:
                    self.assertEqual(state, "closed", "a merged merge request needs nothing from the fork")
                body = json.dumps({"state": state, "iid": 123, "web_url": "https://gitlab.com/mr"}) if "merge_requests" in url else METADATA
                return io.BytesIO(body.encode())
            env = {"FDROID_MR": "123", "FDROID_APP_ID": "com.example", "FDROID_FORK": "backmeupplz/fdroiddata", "FDROID_BRANCH": "com.example"}
            with mock.patch.dict(os.environ, env), mock.patch("sys.argv", ["fdroid.py", "0.4.4", "8", "a" * 40, "--dry-run"]), \
                    mock.patch.object(fdroid.urllib.request, "urlopen", urlopen), contextlib.redirect_stdout(io.StringIO()) as out:
                if state == "merged":
                    fdroid.main()
                    self.assertIn("is merged", out.getvalue())
                else:
                    with self.assertRaises(SystemExit) as exit:
                        fdroid.main()
                    self.assertIn("+  - versionName: 0.4.4\n", out.getvalue())
                    self.assertIn("is closed, not merged", exit.exception.code)

    def test_fdroid_push_failure_reports_git_output_without_the_token(self):
        def urlopen(url):
            body = json.dumps({"state": "opened", "iid": 123, "web_url": "https://gitlab.com/mr"}) if "merge_requests" in url else METADATA
            return io.BytesIO(body.encode())
        def run(argv, cwd, **kw):
            self.assertTrue(kw["capture_output"])
            if "push" not in argv:
                if "sparse-checkout" in argv:
                    os.makedirs(os.path.join(cwd, "metadata"))
                return subprocess.CompletedProcess(argv, 0, "", "")
            return subprocess.CompletedProcess(argv, 1, "", "remote: HTTP Basic: Access denied for s3cret-token\nfatal: Authentication failed for 'https://gitlab.com/backmeupplz/fdroiddata.git/'\n")
        env = {"GITLAB_TOKEN": "s3cret-token", "FDROID_MR": "123", "FDROID_APP_ID": "com.example", "FDROID_FORK": "backmeupplz/fdroiddata", "FDROID_BRANCH": "com.example"}
        with mock.patch.dict(os.environ, env), mock.patch("sys.argv", ["fdroid.py", "0.4.4", "8", "a" * 40]), \
                mock.patch.object(fdroid.urllib.request, "urlopen", urlopen), mock.patch.object(fdroid.subprocess, "run", run), \
                contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as exit:
            fdroid.main()
        self.assertEqual(exit.exception.code, "git push failed with status 1: remote: HTTP Basic: Access denied for *** | fatal: Authentication failed for 'https://gitlab.com/backmeupplz/fdroiddata.git/'")


    def attach(self, github, tag, *files, prerelease=False, **env):
        """Runs attach.sh against a pretend Forgejo and GitHub; github is {tag: {"assets": [names], "isPrerelease": bool}, "latest": tag}."""
        with tempfile.TemporaryDirectory() as tmp:
            state = os.path.join(tmp, "github.json")
            with open(state, "w") as f:
                json.dump(github, f)
            for name, body in (("curl", FAKE_CURL), ("gh", FAKE_GH)):
                with open(os.path.join(tmp, name), "w") as f:
                    f.write(f"#!{sys.executable}\n{body}")
                os.chmod(f.name, 0o755)
            env = {"PATH": f"{tmp}:{os.environ['PATH']}", "STATE": state, "PRERELEASE": json.dumps(prerelease), "GITHUB_SERVER_URL": "https://forge",
                   "GITHUB_REPOSITORY": "o/r", "FORGEJO_TOKEN": "t", "GH_TOKEN": "t", **env}
            run = subprocess.run(["bash", os.path.join(os.path.dirname(os.path.abspath(__file__)), "attach.sh"), tag, *files], env=env, capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            with open(state) as f:
                return json.load(f), run.stdout

    def test_a_github_release_is_latest_only_with_every_file(self):
        old = {"v0.9.9": {"assets": ["a.apk", "b.dmg", "c.exe"], "isPrerelease": False}, "latest": "v0.9.9"}
        files = {"RELEASE_FILES": "a.apk b.dmg\n c.exe"}
        github, out = self.attach(old, "v0.9.10", "build/a.apk", **files)
        self.assertEqual((github["latest"], github["v0.9.10"]["assets"]), ("v0.9.9", ["a.apk"]))
        self.assertIn("still needs: b.dmg c.exe", out)
        github, out = self.attach(github, "v0.9.10", "c.exe", **files)
        self.assertEqual(github["latest"], "v0.9.9")
        github, out = self.attach(github, "v0.9.10", "b.dmg", **files)
        self.assertEqual(github["latest"], "v0.9.10")
        # attaching to an older release again leaves the newer one latest
        github, out = self.attach(github, "v0.9.9", "c.exe", **files)
        self.assertEqual(github["latest"], "v0.9.10")

    def test_a_github_release_from_one_job_is_latest_with_its_files(self):
        self.assertEqual(self.attach({"latest": None}, "v1.0.0", "app-1.0.0.apk", "app.apk")[0]["latest"], "v1.0.0")

    def test_a_github_release_another_job_just_created_gets_the_files(self):
        self.assertEqual(self.attach({"latest": None}, "v1.0.0", "app.apk", CREATE_FAILS="1")[0]["v1.0.0"]["assets"], ["app.apk"])

    def test_a_prerelease_never_becomes_latest_on_github(self):
        old = {"v1.0.0": {"assets": ["app.apk"], "isPrerelease": False}, "latest": "v1.0.0"}
        github, _ = self.attach(old, "v1.1.0", "app.apk", prerelease=True)
        self.assertEqual((github["latest"], github["v1.1.0"]), ("v1.0.0", {"assets": ["app.apk"], "isPrerelease": True}))
        # made a prerelease on GitHub only
        self.assertEqual(self.attach(github, "v1.1.0", "app.apk")[0]["latest"], "v1.0.0")

    def test_es256_signature_from_der(self):
        r, s = b"\x00" + b"\x80" * 32, b"\x01" * 31  # a padded r and a short s
        der = b"\x30" + bytes([4 + len(r) + len(s)]) + b"\x02" + bytes([len(r)]) + r + b"\x02" + bytes([len(s)]) + s
        self.assertEqual(appstore.raw_signature(der), b"\x80" * 32 + b"\x00" + b"\x01" * 31)


if __name__ == "__main__":
    unittest.main()
