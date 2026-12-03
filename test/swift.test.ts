import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { ProjectMapAnalyzer } from "../src/project-map-analyzer";
import type { MapChangesData } from "../src/project-map-changes";
import { SwiftMapAnalyzer } from "../src/project-map-language-swift";
import {
  discoverSwiftToolchain,
  installedSwiftMapResources,
  type SwiftToolchain,
} from "../src/project-map-process";
import { mapRunnableTest } from "../src/project-map-types";
import { openMap, project, sandbox, signal } from "./support";

const run = promisify(execFile);
// Swift maps use this machine's toolchain (Swift 6.1 or later), as LayerMap does.
const noSwift = !(await discoverSwiftToolchain());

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

    // References as the compiler resolved them, read on demand.
    const { references } = await map.references(
      { path: "Sources/Core/Orders.swift", name: "Orders.place", maxResults: 20 },
      signal(),
    );
    const calls = references.filter(({ kind }) => kind === "CALL").map(({ anchor }) => anchor.path);
    assert.deepEqual(calls.sort(), [
      "Sources/App/OrderController.swift",
      "Tests/AppTests/OrdersTests.swift",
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
  // One found, none found and another version each make a map of their own.
  const digests = new Set([
    await installed(found, swift),
    await installed(undefined, swift),
    await installed({ ...found, version: "6.2.0" }, swift),
  ]);
  assert.equal(digests.size, 3);
  // A project without Swift files does not look for one.
  looked = 0;
  assert.equal(await installed(found, ["src/a.ts"]), await installed(undefined, ["src/a.ts"]));
  assert.equal(looked, 0);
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
