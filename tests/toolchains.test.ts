// The language images (sandbox/toolchains/), each compiling or running a hello world as the session user. Skipped
// unless TOOLCHAIN_IMAGES names the image repository they were built into (sandbox/build.sh with TOOLCHAIN set, tagged
// <repository>:<language>), and needs Docker, so run it on the host rather than in the dev container:
//   TOOLCHAIN_IMAGES=teapartty-session node --test toolchains.test.ts
// TOOLCHAINS limits it to some of them (e.g. TOOLCHAINS="python node").

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const repository = process.env.TOOLCHAIN_IMAGES;

// For each language: a script that writes a hello world in /tmp and builds and runs it, printing "hello from <name>".
const HELLO: Record<string, string> = {
    python: `python3 -c 'print("hello from python")'`,
    node: `cat > /tmp/hello.ts <<'EOF'
const runtime: string = "node";
console.log(\`hello from \${runtime}\`);
EOF
cd /tmp && tsc --noEmit --strict hello.ts && node hello.ts`,
    bun: `cat > /tmp/hello.ts <<'EOF'
const runtime: string = "bun";
console.log(\`hello from \${runtime}\`);
EOF
cd /tmp && tsc --noEmit --strict hello.ts && bun hello.ts`,
    go: `mkdir -p /tmp/hello && cd /tmp/hello && cat > main.go <<'EOF'
package main

import "fmt"

func main() { fmt.Println("hello from go") }
EOF
go mod init hello > /dev/null 2>&1 && go run .`,
    rust: `cd /tmp && printf 'fn main() { println!("hello from rust"); }\\n' > hello.rs && rustc hello.rs -o hello && ./hello`,
    java: `cd /tmp && printf 'class Hello { public static void main(String[] a) { System.out.println("hello from java"); } }\\n' > Hello.java && javac Hello.java && java Hello`,
    cpp: `cd /tmp && printf '#include <iostream>\\nint main() { std::cout << "hello from cpp" << std::endl; }\\n' > hello.cpp && g++ hello.cpp -o hello && ./hello`,
    c: `cd /tmp && printf '#include <stdio.h>\\nint main(void) { puts("hello from c"); }\\n' > hello.c && gcc hello.c -o hello && ./hello`,
    odin: `mkdir -p /tmp/hello && cd /tmp/hello && printf 'package hello\\nimport "core:fmt"\\nmain :: proc() { fmt.println("hello from odin") }\\n' > hello.odin && odin run .`,
    zig: `cd /tmp && printf 'const std = @import("std");\\npub fn main() void { std.debug.print("hello from zig\\\\n", .{}); }\\n' > hello.zig && zig run hello.zig 2>&1`,
    swift: `cd /tmp && printf 'print("hello from swift")\\n' > hello.swift && swiftc hello.swift -o hello && ./hello`,
    ocaml: `cd /tmp && printf 'let () = print_endline "hello from ocaml"\\n' > hello.ml && ocamlopt hello.ml -o hello && ./hello`,
};

const only = process.env.TOOLCHAINS?.split(/\s+/).filter(Boolean);
for (const [language, script] of Object.entries(HELLO)) {
    if (only && !only.includes(language)) continue;
    test(`the ${language} image builds and runs a hello world`, { skip: !repository && "set TOOLCHAIN_IMAGES" }, () => {
        const output = execFileSync("docker", ["run", "--rm", "--user", "1000:1000", "--entrypoint", "bash",
            `${repository}:${language}`, "-c", script], { encoding: "utf8", timeout: 300_000 });
        assert.match(output, new RegExp(`hello from ${language}`), output);
    });
}
