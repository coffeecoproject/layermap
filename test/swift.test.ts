import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { ProjectMapAnalyzer } from "../src/project-map-analyzer";
import type { MapChangesData } from "../src/project-map-changes";
import { SwiftMapAnalyzer } from "../src/project-map-language-swift";
import {
  discoverSwiftToolchain,
  installedSwiftMapResources,
  type SwiftToolchain,
  swiftSdkAt,
} from "../src/project-map-process";
import { xcodeCompilation, xcodeOwners, xcodeProject } from "../src/project-map-swift-xcode";
import { mapRunnableTest } from "../src/project-map-types";
import { openMap, project, sandbox, signal } from "./support";

const run = promisify(execFile);
// Swift maps use this machine's toolchain (Swift 6.1 or later), as LayerMap does.
const toolchain = await discoverSwiftToolchain();
const noSwift = !toolchain;
// Xcode's iOS targets compile with the iOS simulator's SDK, which only Xcode on a Mac has.
const noIosSdk = !toolchain?.sdks?.iphonesimulator;
const noAppleSdks = noIosSdk || !toolchain?.sdks?.macosx;

// A package with a library, a server on Vapor (a dependency that is not fetched) and its tests.
const ORDERS = `public struct Orders {
  let store: Store
  public init(store: Store) { self.store = store }
  public func place(_ id: Int) throws {
    try store.save(id)
    audit(id)
  }
}

func audit(_ id: Int) {}

extension Orders {
  public func count() -> Int { 0 }
}
`;
const PACKAGE = {
  "Package.swift": `// swift-tools-version:5.9
import PackageDescription

let core = "Core"

let package = Package(
  name: "Shop",
  dependencies: [.package(url: "https://github.com/vapor/vapor.git", from: "4.0.0")],
  targets: [
    .target(name: core),
    .executableTarget(
      name: "App",
      dependencies: [.target(name: core), .product(name: "Vapor", package: "vapor")]
    ),
    .testTarget(name: "AppTests", dependencies: ["App", "Core"]),
  ]
)
`,
  "Sources/Core/Store.swift": `/// Keeps orders.
public protocol Store {
  func save(_ id: Int) throws
}

public final class MemoryStore: Store {
  public private(set) var saved: [Int] = []
  public init() {}
  public func save(_ id: Int) throws { saved.append(id) }
}

open class Base {
  public init() {}
  open func describe() -> String { "base" }
}
`,
  "Sources/Core/Orders.swift": ORDERS,
  "Sources/App/OrderController.swift": `import Vapor
import Core

struct OrderController: RouteCollection {
  let orders: Orders

  func boot(routes: RoutesBuilder) throws {
    let api = routes.grouped("api", "orders")
    api.get(use: index)
    api.post(":id", use: create)
    routes.group("admin") { admin in
      admin.delete("orders", ":id") { req in
        try self.orders.place(0)
        return "ok"
      }
    }
  }

  func index(req: Request) async throws -> String {
    "\\(orders.count())"
  }

  func create(req: Request) async throws -> String {
    try orders.place(1)
    return "created"
  }
}

final class Special: Base {
  override func describe() -> String { "special" }
}
`,
  "Sources/App/main.swift": `import Vapor
import Core

let app = try Application(.detect())
let controller = OrderController(orders: Orders(store: MemoryStore()))
try app.register(collection: controller)
try app.run()
`,
  "Tests/AppTests/OrdersTests.swift": `import XCTest
@testable import Core

final class OrdersTests: XCTestCase {
  func testPlace() throws {
    let store = MemoryStore()
    try Orders(store: store).place(3)
    XCTAssertEqual(store.saved, [3])
  }
}
`,
  "Tests/AppTests/StoreTests.swift": `import Testing
@testable import Core

@Suite struct StoreTests {
  @Test("saves ids") func saves() throws {
    let store = MemoryStore()
    try store.save(2)
    #expect(store.saved == [2])
  }
}
`,
};

test("a Swift package maps calls across its targets as the compiler resolves them", {
  skip: noSwift,
}, async () => {
  const { root } = await project(PACKAGE);
  const map = await openMap(root);
  try {
    const view = async (path: string, name: string, direction: "INCOMING" | "OUTGOING") =>
      (await map.explore({ path, name, direction, depth: 1, includeTests: true }, signal())).text;
    const placed = await view("Sources/Core/Orders.swift", "Orders.place", "INCOMING");
    // A call in another target, through the module it imports, and one from the tests.
    assert.match(placed, /OrderController\.create/u);
    assert.match(placed, /OrdersTests\.testPlace/u);
    // A route handler's call, though Vapor's types are not loaded.
    assert.match(placed, /"DELETE \/admin\/orders\/:id"/u);
    assert.match(
      await view("Sources/App/OrderController.swift", "OrderController.index", "INCOMING"),
      /used as value by .*"GET \/api\/orders"/u,
    );
    assert.match(
      await view("Sources/App/OrderController.swift", "OrderController.create", "INCOMING"),
      /used as value by .*"POST \/api\/orders\/:id"/u,
    );
    // A call through a protocol, and a protocol's and a superclass's implementations.
    assert.match(
      await view("Sources/Core/Orders.swift", "Orders.place", "OUTGOING"),
      /Store\.save/u,
    );
    assert.match(
      await view("Sources/Core/Store.swift", "Store.save", "OUTGOING"),
      /dispatches to .*MemoryStore\.save/u,
    );
    assert.match(
      await view("Sources/Core/Store.swift", "MemoryStore.save", "INCOMING"),
      /dispatched from .*Store\.save/u,
    );
    assert.match(
      await view("Sources/Core/Store.swift", "Base.describe", "OUTGOING"),
      /dispatches to .*Special\.describe/u,
    );
    // Swift Testing's macros expand, and what they declare is not the file's own.
    assert.match(
      await view("Sources/Core/Store.swift", "MemoryStore.save", "INCOMING"),
      /StoreTests\.saves/u,
    );
    const testing = (await map.explore({ path: "Tests/AppTests/StoreTests.swift" }, signal())).text;
    assert.match(testing, /saves/u);
    assert.doesNotMatch(testing, /\$s/u);
    // A member an extension declares belongs to the type it extends.
    assert.match(
      await view("Sources/Core/Orders.swift", "Orders.count", "INCOMING"),
      /OrderController\.index/u,
    );

    // References as the compiler resolved them, read on demand, and in the route's closure, which
    // the compiler gave up on as it uses Vapor's types, as the map links it.
    const { references } = await map.references(
      { path: "Sources/Core/Orders.swift", name: "Orders.place", maxResults: 20 },
      signal(),
    );
    const calls = references
      .filter(({ kind }) => kind === "CALL")
      .map(({ anchor }) => `${anchor.path}:${anchor.startLine}`);
    assert.deepEqual(calls.sort(), [
      "Sources/App/OrderController.swift:13",
      "Sources/App/OrderController.swift:24",
      "Tests/AppTests/OrdersTests.swift:7",
    ]);
  } finally {
    await map.close();
  }
});

test("a change to a Swift function names the XCTest cases that reach it", {
  skip: noSwift,
}, async () => {
  const { root, write } = await project(PACKAGE);
  await run("git", ["add", "-A"], { cwd: root });
  await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"], {
    cwd: root,
  });
  await write("Sources/Core/Orders.swift", ORDERS.replace("audit(id)", "audit(id + 1)"));
  const map = await openMap(root);
  try {
    const data = JSON.parse(
      (await map.checkChanges({ format: "json" }, signal())).text,
    ) as MapChangesData;
    const tests = data.tests.find((item) => item.path === "Tests/AppTests/OrdersTests.swift");
    assert.ok(tests, JSON.stringify(data.tests));
    assert.ok(
      tests.names.some((name) => name.includes("testPlace")),
      JSON.stringify(tests),
    );
  } finally {
    await map.close();
  }
});

// Code as real packages write it: a defer block, methods called on an implicit self, a local
// function beside a parameter of its name, a Codable enum with associated values (whose
// synthesized code fails a compiler assertion), a script's closure, and overloads whose parameter
// types come from a dependency that is not loaded, so that the compiler gives them one USR.
const FORMS = {
  "Package.swift": `// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "Jobs",
  dependencies: [.package(url: "https://github.com/vapor/vapor.git", from: "4.0.0")],
  targets: [
    .target(name: "Core", dependencies: [.product(name: "Vapor", package: "vapor")]),
    .executableTarget(name: "App", dependencies: ["Core", .product(name: "Vapor", package: "vapor")]),
  ]
)
`,
  "Sources/Core/Jobs.swift": `public enum Hold: Equatable, Codable {
  case question(String)
  case stuck(String)
}

public final class Jobs {
  public init() {}

  public func run(_ id: Int) {
    defer { finish(id) }
    start(id)
  }

  func start(_ id: Int) {}
  func finish(_ id: Int) {}

  public func plan() -> Int {
    func overlay(_ value: Int) -> Int { value }
    func value(of id: Int) -> Int { id }
    return overlay(value(of: 1))
  }
}
`,
  "Sources/Core/Services.swift": `import Vapor

public final class Services {
  public static func start(_ names: [String], req: Request) -> Services { Services() }
  public func stop() {}
}
`,
  "Sources/App/Serve.swift": `import Foundation
import UIKit
import Vapor
import Core

func serve(_ req: Request) {
  Services.start([], req: req).stop()
}
`,
  "Sources/App/Handlers.swift": `import Vapor

struct Handlers {
  func send(_ req: Request, id: Int, retry: Bool = false) { notify(id) }
  func send(_ req: Request, name: String) { log(name) }
  func notify(_ id: Int) {}
  func log(_ name: String) {}
  func reply(_ req: Request) { send(req, id: 1) }
}
`,
  "Sources/App/main.swift": `import Core

let log: (String) -> Void = { message in
  print(message)
  Jobs().run(1)
}, plan = { Jobs().plan() }
log("start")
_ = plan()
`,
};

test("a Swift package is mapped in the forms real code takes", { skip: noSwift }, async () => {
  const { root } = await project(FORMS);
  const map = await openMap(root);
  try {
    const view = async (
      path: string,
      name: string,
      direction: "INCOMING" | "OUTGOING" | "BOTH",
      line?: number,
    ) =>
      (await map.explore({ path, name, direction, depth: 1, ...(line ? { line } : {}) }, signal()))
        .text;
    // A defer block runs as part of its function, and a method on an implicit self is called.
    assert.match(
      await view("Sources/Core/Jobs.swift", "Jobs.finish", "INCOMING"),
      /called by .*Jobs\.run/u,
    );
    assert.match(
      await view("Sources/Core/Jobs.swift", "Jobs.start", "INCOMING"),
      /called by .*Jobs\.run/u,
    );
    // The parameter named value is not the local function of that name.
    const local = await view("Sources/Core/Jobs.swift", "Jobs.plan.value", "INCOMING");
    assert.match(local, /called by .*Jobs\.plan /u);
    assert.doesNotMatch(local, /used as value/u);
    // The enum the compiler asserted on is mapped.
    assert.match(
      (await map.explore({ path: "Sources/Core/Jobs.swift", name: "Hold" }, signal())).text,
      /question p2, stuck p3/u,
    );
    // A script's closures, two in one binding, are called by their names and call on.
    assert.match(
      await view("Sources/Core/Jobs.swift", "Jobs.run", "INCOMING"),
      /called by Sources\/App\/main\.swift: log /u,
    );
    assert.match(
      await view("Sources/Core/Jobs.swift", "Jobs.plan", "INCOMING"),
      /called by Sources\/App\/main\.swift: plan /u,
    );
    // Overloads alike to the compiler: each keeps its own calls, and a call binds to the one its
    // labels fit, a parameter with a default left out.
    const byId = await view("Sources/App/Handlers.swift", "Handlers.send", "BOTH", 4);
    assert.match(byId, /calls .*Handlers\.notify/u);
    assert.match(byId, /called by .*Handlers\.reply/u);
    const byName = await view("Sources/App/Handlers.swift", "Handlers.send", "BOTH", 5);
    assert.match(byName, /calls .*Handlers\.log/u);
    assert.doesNotMatch(byName, /reply/u);
    // A call into a module of the package that was built with errors, as one whose parameter is
    // of a type from a dependency not loaded is.
    assert.match(
      await view("Sources/Core/Services.swift", "Services.stop", "INCOMING"),
      /called by Sources\/App\/Serve\.swift: serve/u,
    );
    // Imports are listed by whether the compiler loaded them, not by their names: UIKit, which no
    // Mac or Linux toolchain has, is not taken for the SDK.
    assert.match(
      (await map.explore({ path: "Sources" }, signal())).text,
      /EXTERNAL PACKAGES \(import statements\): Vapor 3, Swift toolchain and SDK 1, UIKit 1\n/u,
    );
    // The dependency stood in for is named where the map is entered.
    assert.match(
      (await map.explore({ path: "." }, signal())).text,
      /Vapor are dependencies whose code the map does not load/u,
    );
  } finally {
    await map.close();
  }
});

// A module whose code uses types of a dependency that is not loaded: the compiler gives up on each
// expression using one, and leaves the names in it unresolved.
const STANDIN = {
  "Package.swift": `// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "Huts",
  dependencies: [.package(url: "https://github.com/vapor/vapor.git", from: "4.0.0")],
  targets: [.target(name: "Huts", dependencies: [.product(name: "Vapor", package: "vapor")])]
)
`,
  "Sources/Huts/Hut.swift": `import Vapor

struct Hut {
  static let owner = "kodops"
  private let socket: String
  var label = ""

  init(socket: String) { self.socket = socket }

  func target() -> Request { Request(owner: Self.owner, socket: socket) }
  func size() -> Int { socket.count }
  mutating func take(_ request: Request) { label = request.label }
}
`,
};

test("names in Swift code the compiler gave up on are linked as the code declares them, or said to be unresolved", {
  skip: noSwift,
}, async () => {
  const { root } = await project(STANDIN);
  const map = await openMap(root);
  try {
    const uses = async (name: string) =>
      (
        await map.references({ path: "Sources/Huts/Hut.swift", name, maxResults: 20 }, signal())
      ).references
        .map(({ kind, anchor }) => `${kind} ${anchor.startLine}`)
        .sort();
    // Self.owner and the implicit self's socket, in an expression using Vapor's Request.
    assert.deepEqual(await uses("Hut.owner"), ["DECLARATION 4", "READ 10"]);
    assert.deepEqual(await uses("Hut.socket"), ["DECLARATION 5", "READ 10", "READ 11", "WRITE 8"]);
    // A member named on a receiver of unknown type may be the property of its name.
    assert.deepEqual(await uses("Hut.label"), ["DECLARATION 6", "UNRESOLVED 12", "WRITE 12"]);
  } finally {
    await map.close();
  }
});

test("the toolchain Swift files are mapped with is part of what a map stands for", async () => {
  const root = await sandbox();
  let looked = 0;
  const installed = (toolchain: SwiftToolchain | undefined, paths: readonly string[]) =>
    new ProjectMapAnalyzer([
      new SwiftMapAnalyzer(installedSwiftMapResources(), async () => {
        looked++;
        return toolchain;
      }),
    ]).installed(root, paths);
  const found = {
    compilerPath: "/swift/bin/swiftc",
    version: "6.1.0",
    triple: "arm64-apple-macosx15.0",
  };
  const swift = ["Package.swift", "Sources/Core/Jobs.swift"];
  const simulator = { path: "/Xcode/iPhoneSimulator18.0.sdk", version: "18.0" };
  // One found, none found, another version, and the platforms' SDKs each make a map of their own.
  const digests = new Set([
    await installed(found, swift),
    await installed(undefined, swift),
    await installed({ ...found, version: "6.2.0" }, swift),
    await installed({ ...found, sdks: { iphonesimulator: simulator } }, swift),
    await installed(
      { ...found, sdks: { iphonesimulator: { ...simulator, version: "18.2" } } },
      swift,
    ),
  ]);
  assert.equal(digests.size, 5);
  // A project without Swift files does not look for one.
  looked = 0;
  assert.equal(await installed(found, ["src/a.ts"]), await installed(undefined, ["src/a.ts"]));
  assert.equal(looked, 0);
});

test("an SDK is kept when its settings state no OS version", async () => {
  const sdk = await sandbox();
  // Without SDKSettings.json the SDK still compiles: a package keeps its system modules.
  assert.deepEqual(swiftSdkAt(sdk), { path: sdk });
  await writeFile(path.join(sdk, "SDKSettings.json"), "{}");
  assert.deepEqual(swiftSdkAt(sdk), { path: sdk });
  await writeFile(
    path.join(sdk, "SDKSettings.json"),
    JSON.stringify({ DefaultDeploymentTarget: "15.2", Version: "15.4" }),
  );
  assert.deepEqual(swiftSdkAt(sdk), { path: sdk, version: "15.2" });
});

test("SwiftPM's test targets are runnable tests", () => {
  for (const file of [
    "Tests/AppTests/OrdersTests.swift",
    "Tests/AppTests/Support/Fixtures.swift",
    "Packages/Kit/Tests/KitTests/KitTests.swift",
    "AppTests/LoginTests.swift",
  ])
    assert.ok(mapRunnableTest(file), file);
  for (const file of ["Sources/App/Tests.swift", "Sources/Testing/Helper.swift"])
    assert.ok(!mapRunnableTest(file), file);
});

// An Xcode project as Xcode 16 writes it: an iOS app and its tests in synchronized folders, and a
// macOS tool listing its file in its Sources phase that compiles the app's shared folder too,
// and a file of the app's own folder through an exception for it. The app and its tests are run
// in Debug, which sets DEBUG; the tool has no Debug configuration.
const XCODE_PROJECT_FILE = `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 77;
	objects = {
		E1 /* Exceptions for "App" folder in "ShopTool" target */ = {
			isa = PBXFileSystemSynchronizedBuildFileExceptionSet;
			membershipExceptions = (
				Format.swift,
			);
			target = T3 /* ShopTool */;
		};
		E2 = {isa = PBXFileSystemSynchronizedBuildFileExceptionSet; membershipExceptions = ( Fixtures, ); target = T2; };
		G1 /* App */ = {isa = PBXFileSystemSynchronizedRootGroup; exceptions = ( E1, ); path = App; sourceTree = "<group>"; };
		G2 = {isa = PBXFileSystemSynchronizedRootGroup; path = Shared; sourceTree = "<group>"; };
		G3 = {isa = PBXFileSystemSynchronizedRootGroup; exceptions = ( E2, ); path = AppTests; sourceTree = "<group>"; };
		G4 /* Mac */ = {isa = PBXGroup; children = ( F1, ); path = Mac; sourceTree = "<group>"; };
		G0 = {isa = PBXGroup; children = ( G1, G2, G3, G4, ); sourceTree = "<group>"; };
		F1 /* main.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = main.swift; sourceTree = "<group>"; };
		B1 /* main.swift in Sources */ = {isa = PBXBuildFile; fileRef = F1 /* main.swift */; };
		S1 = {isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = ( B1, ); runOnlyForDeploymentPostprocessing = 0; };
		T1 /* Shop */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = L1;
			buildPhases = ( );
			fileSystemSynchronizedGroups = ( G1, G2, );
			name = Shop;
			productType = "com.apple.product-type.application";
		};
		T2 /* ShopTests */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = L2;
			buildPhases = ( );
			fileSystemSynchronizedGroups = ( G3, );
			name = ShopTests;
			productType = "com.apple.product-type.bundle.unit-test";
		};
		T3 /* ShopTool */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = L3;
			buildPhases = ( S1, );
			fileSystemSynchronizedGroups = ( G2, );
			name = ShopTool;
			productType = "com.apple.product-type.tool";
		};
		P0 /* Project object */ = {
			isa = PBXProject;
			attributes = {
				TargetAttributes = {
					T2 = {
						TestTargetID = T1;
					};
				};
			};
			buildConfigurationList = L0;
			mainGroup = G0;
			projectDirPath = "";
			projectRoot = "";
			targets = ( T1, T2, T3, );
		};
		C0 /* Release */ = {isa = XCBuildConfiguration; buildSettings = { IPHONEOS_DEPLOYMENT_TARGET = 17.0; SDKROOT = iphoneos; }; name = Release; };
		C5 /* Debug */ = {isa = XCBuildConfiguration; buildSettings = { IPHONEOS_DEPLOYMENT_TARGET = 17.0; SDKROOT = iphoneos; SWIFT_ACTIVE_COMPILATION_CONDITIONS = "DEBUG $(inherited)"; }; name = Debug; };
		C1 /* Debug */ = {isa = XCBuildConfiguration; buildSettings = { PRODUCT_NAME = "$(TARGET_NAME)"; SWIFT_ACTIVE_COMPILATION_CONDITIONS = "$(inherited) SHOP"; }; name = Debug; };
		C6 /* Release */ = {isa = XCBuildConfiguration; buildSettings = { IPHONEOS_DEPLOYMENT_TARGET = 16.0; PRODUCT_NAME = "$(TARGET_NAME)"; }; name = Release; };
		C2 /* Debug */ = {isa = XCBuildConfiguration; buildSettings = { IPHONEOS_DEPLOYMENT_TARGET = 17.4; PRODUCT_NAME = "$(TARGET_NAME)"; SDKROOT = auto; SUPPORTED_PLATFORMS = "macosx iphoneos iphonesimulator"; }; name = Debug; };
		C3 /* Beta */ = {isa = XCBuildConfiguration; buildSettings = { PRODUCT_NAME = "beta-tool"; SDKROOT = iphoneos; }; name = Beta; };
		C4 /* Release */ = {isa = XCBuildConfiguration; buildSettings = { MACOSX_DEPLOYMENT_TARGET = 14.0; PRODUCT_NAME = "shop-tool"; SDKROOT = macosx; }; name = Release; };
		L0 = {isa = XCConfigurationList; buildConfigurations = ( C5, C0, ); defaultConfigurationName = Release; };
		L1 = {isa = XCConfigurationList; buildConfigurations = ( C1, C6, ); defaultConfigurationName = Release; };
		L2 = {isa = XCConfigurationList; buildConfigurations = ( C2, ); defaultConfigurationName = Release; };
		L3 = {isa = XCConfigurationList; buildConfigurations = ( C3, C4, ); defaultConfigurationName = Release; };
	};
	rootObject = P0 /* Project object */;
}
`;
const XCODE = {
  "Shop.xcodeproj/project.pbxproj": XCODE_PROJECT_FILE,
  "App/ShopApp.swift": `import SwiftUI

@main
struct ShopApp: App {
  var body: some Scene {
    WindowGroup { Text("Shop") }
  }
}
`,
  "App/CartController.swift": `import UIKit

final class CartController: UIViewController {
  let cart = Cart()

  override func viewDidLoad() {
    super.viewDidLoad()
    cart.add(1)
  }
}

#if DEBUG
extension Cart {
  static func preview() -> Cart { Cart() }
}
#endif
`,
  "App/Format.swift": `func format(_ value: Int) -> String { "\\(value) items" }
`,
  "Shared/Cart.swift": `final class Cart {
  private(set) var items: [Int] = []
  func add(_ id: Int) { items.append(id) }
  func total() -> Int { items.count }
}
`,
  "Mac/main.swift": `let cart = Cart()
cart.add(2)
print(format(cart.total()))
`,
  "AppTests/CartTests.swift": `import XCTest
@testable import Shop

final class CartTests: XCTestCase {
  func testAdd() {
    let cart = Cart()
    cart.add(3)
    XCTAssertEqual(cart.total(), 1)
  }

  func testPreview() {
    XCTAssertEqual(Cart.preview().total(), 0)
  }
}
`,
  "AppTests/Fixtures/Draft.swift": `import UIKit

func draft() {}
`,
};

test("an Xcode project's targets, their files, modules and platforms", () => {
  const paths = Object.keys(XCODE)
    .filter((path) => path.endsWith(".swift"))
    .sort();
  const read = xcodeProject(XCODE_PROJECT_FILE, "Shop.xcodeproj/project.pbxproj", paths);
  assert.ok(read);
  assert.deepEqual(read.targets, [
    {
      name: "Shop",
      module: "Shop",
      test: false,
      sdk: "iphonesimulator",
      deployments: { iphonesimulator: "17.0" },
      conditions: ["DEBUG", "SHOP"],
      files: [
        "App/CartController.swift",
        "App/Format.swift",
        "App/ShopApp.swift",
        "Shared/Cart.swift",
      ],
    },
    // SDKROOT auto: the platform of the app it tests, deploying to a later version of it.
    {
      name: "ShopTests",
      module: "ShopTests",
      test: true,
      sdk: "iphonesimulator",
      deployments: { iphonesimulator: "17.4" },
      conditions: ["DEBUG"],
      files: ["AppTests/CartTests.swift"],
    },
    // Without a Debug configuration, the one built by default; its product's name as the module's.
    {
      name: "ShopTool",
      module: "shop_tool",
      test: false,
      sdk: "macosx",
      // Its own platform's, and iOS's, which it inherits from the project.
      deployments: { macosx: "14.0", iphonesimulator: "17.0" },
      conditions: [],
      files: ["App/Format.swift", "Mac/main.swift", "Shared/Cart.swift"],
    },
  ]);
  assert.deepEqual(read.excluded, ["AppTests/Fixtures/Draft.swift"]);
  // A file compiled in two targets is mapped in the first.
  const owners = xcodeOwners(read.targets);
  assert.equal(owners.get("Shared/Cart.swift")?.name, "Shop");
  assert.equal(owners.get("Mac/main.swift")?.name, "ShopTool");
  const [app, , tool] = read.targets;
  assert.ok(app && tool);
  const sdks = { iphonesimulator: { path: "/Xcode/iPhoneSimulator18.0.sdk", version: "18.0" } };
  assert.deepEqual(xcodeCompilation(app, "arm64-apple-macosx15.0", sdks), {
    triple: "arm64-apple-ios17.0-simulator",
    sdkPath: "/Xcode/iPhoneSimulator18.0.sdk",
  });
  assert.equal(xcodeCompilation(tool, "arm64-apple-macosx15.0", sdks), undefined);
  // For code on another platform importing its module: its deployment target there.
  assert.deepEqual(xcodeCompilation(tool, "arm64-apple-macosx15.0", sdks, "iphonesimulator"), {
    triple: "arm64-apple-ios17.0-simulator",
    sdkPath: "/Xcode/iPhoneSimulator18.0.sdk",
  });
  // An SDK that states no OS version: a target's own deployment target, else no OS to build for.
  const unversioned = { iphonesimulator: { path: "/Xcode/iPhoneSimulator.sdk" } };
  assert.deepEqual(xcodeCompilation(app, "arm64-apple-macosx15.0", unversioned), {
    triple: "arm64-apple-ios17.0-simulator",
    sdkPath: "/Xcode/iPhoneSimulator.sdk",
  });
  assert.equal(
    xcodeCompilation({ ...app, deployments: {} }, "arm64-apple-macosx15.0", unversioned),
    undefined,
  );
  // What is not a project file.
  assert.equal(xcodeProject("{ objects = (", "Shop.xcodeproj/project.pbxproj", paths), undefined);
});

test("an Xcode project's targets are compiled for their platforms, as their own modules", {
  skip: noIosSdk,
}, async () => {
  const { root } = await project(XCODE);
  const map = await openMap(root);
  try {
    const view = async (path: string, name: string) =>
      (
        await map.explore(
          { path, name, direction: "INCOMING", depth: 1, includeTests: true },
          signal(),
        )
      ).text;
    // UIKit and XCTest are the iOS SDK's, and the tests' @testable import is of the app's module.
    const tests = (await map.explore({ path: "AppTests" }, signal())).text;
    assert.match(tests, /\nAppTests\/ → App\/ \(outside\) 1\n/u);
    assert.match(tests, /EXTERNAL PACKAGES \(import statements\): Swift toolchain and SDK 1\n/u);
    assert.match(
      (await map.explore({ path: "App" }, signal())).text,
      /EXTERNAL PACKAGES \(import statements\): Swift toolchain and SDK 2\n/u,
    );
    assert.doesNotMatch(
      (await map.explore({ path: "." }, signal())).text,
      /dependencies whose code the map does not load/u,
    );
    // A shared file's method is called by the app, by the tests and by the macOS tool, which
    // compiles the file in a module of its own.
    const added = await view("Shared/Cart.swift", "Cart.add");
    assert.match(added, /CartController\.viewDidLoad/u);
    assert.match(added, /CartTests\.testAdd/u);
    assert.match(added, /Mac\/main\.swift/u);
    assert.match(await view("App/Format.swift", "format"), /Mac\/main\.swift/u);
    // The app is compiled in Debug: what it declares for DEBUG is there, and the tests call it.
    assert.match(await view("App/CartController.swift", "Cart.preview"), /CartTests\.testPreview/u);
    // And so are its references, read on demand.
    const { references } = await map.references(
      { path: "Shared/Cart.swift", name: "Cart.add", maxResults: 20 },
      signal(),
    );
    assert.deepEqual(
      references
        .filter(({ kind }) => kind === "CALL")
        .map(({ anchor }) => anchor.path)
        .sort(),
      ["App/CartController.swift", "AppTests/CartTests.swift", "Mac/main.swift"],
    );
  } finally {
    await map.close();
  }
});

// An Xcode project for two platforms as Xcode's older multiplatform template made it: an app
// target for each, of one module name, sharing a folder, each with a Screen of its own; a
// framework for both, which each imports; and the macOS app's tests.
const MULTIPLATFORM_PROJECT_FILE = `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 77;
	objects = {
		GK = {isa = PBXFileSystemSynchronizedRootGroup; path = Kit; sourceTree = "<group>"; };
		GS = {isa = PBXFileSystemSynchronizedRootGroup; path = Shared; sourceTree = "<group>"; };
		GI = {isa = PBXFileSystemSynchronizedRootGroup; path = iOS; sourceTree = "<group>"; };
		GM = {isa = PBXFileSystemSynchronizedRootGroup; path = macOS; sourceTree = "<group>"; };
		GT = {isa = PBXFileSystemSynchronizedRootGroup; path = MacTests; sourceTree = "<group>"; };
		G0 = {isa = PBXGroup; children = ( GK, GS, GI, GM, GT, ); sourceTree = "<group>"; };
		TK = {isa = PBXNativeTarget; buildConfigurationList = LK; buildPhases = ( ); fileSystemSynchronizedGroups = ( GK, ); name = Kit; productType = "com.apple.product-type.framework"; };
		TI = {isa = PBXNativeTarget; buildConfigurationList = LI; buildPhases = ( ); fileSystemSynchronizedGroups = ( GS, GI, ); name = "Shop (iOS)"; productType = "com.apple.product-type.application"; };
		TM = {isa = PBXNativeTarget; buildConfigurationList = LM; buildPhases = ( ); fileSystemSynchronizedGroups = ( GS, GM, ); name = "Shop (macOS)"; productType = "com.apple.product-type.application"; };
		TT = {isa = PBXNativeTarget; buildConfigurationList = LT; buildPhases = ( ); fileSystemSynchronizedGroups = ( GT, ); name = "Tests (macOS)"; productType = "com.apple.product-type.bundle.unit-test"; };
		P0 = {
			isa = PBXProject;
			attributes = {
				TargetAttributes = {
					TT = {
						TestTargetID = TM;
					};
				};
			};
			buildConfigurationList = L0;
			mainGroup = G0;
			projectDirPath = "";
			projectRoot = "";
			targets = ( TK, TI, TM, TT, );
		};
		C0 = {isa = XCBuildConfiguration; buildSettings = { IPHONEOS_DEPLOYMENT_TARGET = 17.0; MACOSX_DEPLOYMENT_TARGET = 14.0; }; name = Debug; };
		CK = {isa = XCBuildConfiguration; buildSettings = { PRODUCT_NAME = "$(TARGET_NAME)"; SDKROOT = auto; SUPPORTED_PLATFORMS = "iphoneos iphonesimulator macosx"; }; name = Debug; };
		CI = {isa = XCBuildConfiguration; buildSettings = { PRODUCT_NAME = Shop; SDKROOT = iphoneos; }; name = Debug; };
		CM = {isa = XCBuildConfiguration; buildSettings = { PRODUCT_NAME = Shop; SDKROOT = macosx; }; name = Debug; };
		CT = {isa = XCBuildConfiguration; buildSettings = { PRODUCT_NAME = "$(TARGET_NAME)"; SDKROOT = macosx; }; name = Debug; };
		L0 = {isa = XCConfigurationList; buildConfigurations = ( C0, ); defaultConfigurationName = Debug; };
		LK = {isa = XCConfigurationList; buildConfigurations = ( CK, ); defaultConfigurationName = Debug; };
		LI = {isa = XCConfigurationList; buildConfigurations = ( CI, ); defaultConfigurationName = Debug; };
		LM = {isa = XCConfigurationList; buildConfigurations = ( CM, ); defaultConfigurationName = Debug; };
		LT = {isa = XCConfigurationList; buildConfigurations = ( CT, ); defaultConfigurationName = Debug; };
	};
	rootObject = P0;
}
`;
const SCREEN = `struct Screen {
  let greeting: String
  func show() -> String { greeting }
}
`;
const LAUNCH = `import Kit

func launch() -> String { Screen(greeting: Greeter().hello()).show() + Model().run() }
`;
const MULTIPLATFORM = {
  "Shop.xcodeproj/project.pbxproj": MULTIPLATFORM_PROJECT_FILE,
  "Kit/Greeter.swift": `public struct Greeter {
  public init() {}
  public func hello() -> String { "hi" }
}
`,
  "Shared/Model.swift": `import Kit

struct Model {
  func run() -> String { Screen(greeting: Greeter().hello()).show() }
}
`,
  "iOS/Screen.swift": `import UIKit\n\n${SCREEN}`,
  "iOS/Launch.swift": LAUNCH,
  "macOS/Screen.swift": `import AppKit\n\n${SCREEN}`,
  "macOS/Launch.swift": LAUNCH,
  "MacTests/ScreenTests.swift": `import XCTest
@testable import Shop

final class ScreenTests: XCTestCase {
  func testShow() {
    XCTAssertEqual(Screen(greeting: "hi").show(), "hi")
  }
}
`,
};

test("an Xcode project's targets of one module name for two platforms stay apart, and a framework for both is built for each", {
  skip: noAppleSdks,
}, async () => {
  const { root } = await project(MULTIPLATFORM);
  const map = await openMap(root);
  try {
    const view = async (path: string, name: string) =>
      (
        await map.explore(
          { path, name, direction: "INCOMING", depth: 1, includeTests: true },
          signal(),
        )
      ).text;
    // Each app's code calls its own platform's Screen; the shared folder is mapped in the first.
    const ios = await view("iOS/Screen.swift", "Screen.show");
    assert.match(ios, /iOS\/Launch\.swift/u);
    assert.match(ios, /Model\.run/u);
    assert.doesNotMatch(ios, /macOS\/|ScreenTests/u);
    // The macOS app's code, whose calls go through the framework built for macOS too, and its
    // tests, whose @testable import is of the macOS app's module.
    const mac = await view("macOS/Screen.swift", "Screen.show");
    assert.match(mac, /macOS\/Launch\.swift/u);
    assert.match(mac, /ScreenTests\.testShow/u);
    assert.doesNotMatch(mac, /iOS\/|Model\.run/u);
    const greeted = await view("Kit/Greeter.swift", "Greeter.hello");
    for (const caller of [/iOS\/Launch\.swift/u, /macOS\/Launch\.swift/u, /Model\.run/u])
      assert.match(greeted, caller);
    assert.match(
      (await map.explore({ path: "MacTests" }, signal())).text,
      /\nMacTests\/ → macOS\/ \(outside\) 1\n/u,
    );
    // An import names the module as the code wrote it.
    const { imports } = await map.imports(signal());
    assert.deepEqual(
      imports.filter(({ from }) => from.startsWith("MacTests/")),
      [
        {
          from: "MacTests/ScreenTests.swift",
          line: 2,
          to: "macOS/Launch.swift",
          specifier: "Shop",
        },
      ],
    );
  } finally {
    await map.close();
  }
});
