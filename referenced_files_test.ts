import { assertEquals, assertExists } from "@std/assert"
import { join, resolve } from "@std/path"

const IMPORT_PATTERNS = [
  /import\s+(?:type\s+)?(?:[\w\s,{}\*]+\s+from\s+)?["']([^"']+)["']/g,
  /import\s*\(\s*["']([^"']+)["']/g,
  /require\s*\(\s*["']([^"']+)["']/g,
  /export\s+(?:type\s+)?(?:\*|[\w\s,{}]+)\s+from\s+["']([^"']+)["']/g,
  /export\s+\*\s+from\s+["']([^"']+)["']/g,
]

function stripComments(content: string): string {
  let stripped = content.replace(/\/\/.*$/gm, "")
  stripped = stripped.replace(/\/\*[\s\S]*?\*\//g, "")
  return stripped
}

function extractImports(content: string): string[] {
  const strippedContent = stripComments(content)
  const imports = new Set<string>()

  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0
    let match
    while ((match = pattern.exec(strippedContent)) !== null) {
      const importPath = match[1]
      if (importPath.startsWith(".") || importPath.startsWith("/")) {
        imports.add(importPath)
      }
    }
  }

  return Array.from(imports)
}

Deno.test("extractImports - static ESM imports", () => {
  const code = `
    import { foo } from './module.ts';
    import type { Bar } from './types.ts';
    import * as utils from './utils.ts';
  `
  const imports = extractImports(code)
  assertEquals(imports.sort(), ["./module.ts", "./types.ts", "./utils.ts"])
})

Deno.test("extractImports - dynamic imports", () => {
  const code = `
    const mod = await import('./dynamic.ts');
    import('./another.ts').then(m => m.default);
  `
  const imports = extractImports(code)
  assertEquals(imports.sort(), ["./another.ts", "./dynamic.ts"])
})

Deno.test("extractImports - require statements", () => {
  const code = `
    const fs = require('./filesystem.ts');
    const { helper } = require('./helper.ts');
  `
  const imports = extractImports(code)
  assertEquals(imports.sort(), ["./filesystem.ts", "./helper.ts"])
})

Deno.test("extractImports - re-exports", () => {
  const code = `
    export { foo } from './foo.ts';
    export * from './bar.ts';
    export type { Baz } from './baz.ts';
  `
  const imports = extractImports(code)
  assertEquals(imports.sort(), ["./bar.ts", "./baz.ts", "./foo.ts"])
})

Deno.test("extractImports - filters out external packages", () => {
  const code = `
    import { assertEquals } from "@std/assert";
    import React from 'react';
    import { local } from './local.ts';
  `
  const imports = extractImports(code)
  assertEquals(imports, ["./local.ts"])
})

Deno.test("extractImports - ignores commented imports", () => {
  const code = `
    // import { foo } from './commented.ts';
    /* import { bar } from './blocked.ts'; */
    import { baz } from './valid.ts';
  `
  const imports = extractImports(code)
  assertEquals(imports, ["./valid.ts"])
})

Deno.test("extractImports - multi-line imports", () => {
  const code = `
    import {
      foo,
      bar,
      baz
    } from './multiline.ts';
  `
  const imports = extractImports(code)
  assertEquals(imports, ["./multiline.ts"])
})

Deno.test("extractImports - mixed import types", () => {
  const code = `
    import { a } from './a.ts';
    const b = await import('./b.ts');
    export * from './c.ts';
    const d = require('./d.ts');
  `
  const imports = extractImports(code)
  assertEquals(imports.sort(), ["./a.ts", "./b.ts", "./c.ts", "./d.ts"])
})

Deno.test("extractImports - imports with single and double quotes", () => {
  const code = `
    import { a } from "./double.ts";
    import { b } from './single.ts';
  `
  const imports = extractImports(code)
  assertEquals(imports.sort(), ["./double.ts", "./single.ts"])
})

Deno.test("extractImports - absolute paths", () => {
  const code = `
    import { a } from '/absolute/path/file.ts';
    import { b } from './relative.ts';
  `
  const imports = extractImports(code)
  assertEquals(imports.includes("/absolute/path/file.ts"), true)
  assertEquals(imports.includes("./relative.ts"), true)
  assertEquals(imports.length, 2)
})

Deno.test("extractImports - empty file", () => {
  const imports = extractImports("")
  assertEquals(imports, [])
})

Deno.test("extractImports - no imports", () => {
  const code = `
    const x = 5;
    function foo() {
      return x * 2;
    }
  `
  const imports = extractImports(code)
  assertEquals(imports, [])
})

Deno.test("stripComments - single-line comments", () => {
  const code = `
    import { a } from './a.ts'; // This is valid
    // import { b } from './b.ts'; // This should be removed
  `
  const stripped = stripComments(code)
  assertEquals(stripped.includes("'./a.ts'"), true)
  assertEquals(stripped.includes("'./b.ts'"), false)
})

Deno.test("stripComments - multi-line comments", () => {
  const code = `
    import { a } from './a.ts';
    /* 
     * import { b } from './b.ts';
     * This should all be removed
     */
    import { c } from './c.ts';
  `
  const stripped = stripComments(code)
  assertEquals(stripped.includes("'./a.ts'"), true)
  assertEquals(stripped.includes("'./b.ts'"), false)
  assertEquals(stripped.includes("'./c.ts'"), true)
})

Deno.test("integration - test CLI exists and is executable", async () => {
  const scriptPath = resolve("referenced_files.ts")
  const fileInfo = await Deno.stat(scriptPath)
  assertExists(fileInfo)
  assertEquals(fileInfo.isFile, true)
})

Deno.test("integration - CLI shows help", async () => {
  const command = new Deno.Command("deno", {
    args: ["run", "--allow-read", "referenced_files.ts", "--help"],
    stdout: "piped",
    stderr: "piped",
  })

  const { code, stdout } = await command.output()
  const output = new TextDecoder().decode(stdout)

  assertEquals(code, 0)
  assertEquals(output.includes("referenced_files"), true)
  assertEquals(output.includes("Recursively list referenced files"), true)
})

Deno.test("integration - test with test fixtures", async () => {
  const testDir = await Deno.makeTempDir()

  try {
    await Deno.writeTextFile(
      join(testDir, "main.ts"),
      `
import { helper } from './helper.ts';
import { util } from './util.ts';

export function main() {
  return helper() + util();
}
`,
    )

    await Deno.writeTextFile(
      join(testDir, "helper.ts"),
      `
import { util } from './util.ts';

export function helper() {
  return util() * 2;
}
`,
    )

    await Deno.writeTextFile(
      join(testDir, "util.ts"),
      `
export function util() {
  return 42;
}
`,
    )

    const command = new Deno.Command("deno", {
      args: [
        "run",
        "--allow-read",
        "referenced_files.ts",
        join(testDir, "main.ts"),
      ],
      stdout: "piped",
      stderr: "piped",
    })

    const { code, stdout } = await command.output()
    const output = new TextDecoder().decode(stdout)

    assertEquals(code, 0)
    assertEquals(output.includes("main.ts"), true)
    assertEquals(output.includes("helper.ts"), true)
    assertEquals(output.includes("util.ts"), true)
  } finally {
    await Deno.remove(testDir, { recursive: true })
  }
})

Deno.test("integration - CLI handles non-existent path", async () => {
  const command = new Deno.Command("deno", {
    args: [
      "run",
      "--allow-read",
      "referenced_files.ts",
      "/non/existent/path.ts",
    ],
    stdout: "piped",
    stderr: "piped",
  })

  const { stderr } = await command.output()
  const errorOutput = new TextDecoder().decode(stderr)

  assertEquals(errorOutput.includes("Error"), true)
})

Deno.test("integration - CLI handles directory input", async () => {
  const testDir = await Deno.makeTempDir()

  try {
    await Deno.writeTextFile(
      join(testDir, "file1.ts"),
      `import { foo } from './file2.ts';`,
    )

    await Deno.writeTextFile(
      join(testDir, "file2.ts"),
      `export const foo = 42;`,
    )

    const command = new Deno.Command("deno", {
      args: ["run", "--allow-read", "referenced_files.ts", testDir],
      stdout: "piped",
      stderr: "piped",
    })

    const { code, stdout } = await command.output()
    const output = new TextDecoder().decode(stdout)

    assertEquals(code, 0)
    assertEquals(output.includes("file1.ts"), true)
    assertEquals(output.includes("file2.ts"), true)
  } finally {
    await Deno.remove(testDir, { recursive: true })
  }
})

Deno.test("integration - deduplicates same file paths", async () => {
  const testDir = await Deno.makeTempDir()

  try {
    await Deno.writeTextFile(
      join(testDir, "duplicate.ts"),
      `export const x = 1;`,
    )

    const filePath = join(testDir, "duplicate.ts")
    const command = new Deno.Command("deno", {
      args: [
        "run",
        "--allow-read",
        "referenced_files.ts",
        filePath,
        filePath,
        filePath,
      ],
      stdout: "piped",
      stderr: "piped",
    })

    const { code, stdout } = await command.output()
    const output = new TextDecoder().decode(stdout)

    assertEquals(code, 0)
    const matches = output.match(/duplicate\.ts/g)
    assertEquals(matches?.length, 1)
  } finally {
    await Deno.remove(testDir, { recursive: true })
  }
})

Deno.test("regression - handles circular dependencies", async () => {
  const testDir = await Deno.makeTempDir()

  try {
    await Deno.writeTextFile(
      join(testDir, "a.ts"),
      `import { b } from './b.ts'; export const a = 1;`,
    )

    await Deno.writeTextFile(
      join(testDir, "b.ts"),
      `import { a } from './a.ts'; export const b = 2;`,
    )

    const command = new Deno.Command("deno", {
      args: [
        "run",
        "--allow-read",
        "referenced_files.ts",
        join(testDir, "a.ts"),
      ],
      stdout: "piped",
      stderr: "piped",
    })

    const { code } = await command.output()
    assertEquals(code, 0)
  } finally {
    await Deno.remove(testDir, { recursive: true })
  }
})

Deno.test("new - tsconfig path alias resolution with wildcards", async () => {
  const testDir = await Deno.makeTempDir()

  try {
    await Deno.mkdir(join(testDir, "src/shared/components"), {
      recursive: true,
    })

    await Deno.writeTextFile(
      join(testDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "shared/*": ["./src/shared/*"],
            "utils/*": ["./src/utils/*"],
          },
        },
      }),
    )

    await Deno.writeTextFile(
      join(testDir, "main.ts"),
      `import { Button } from 'shared/components/Button';`,
    )

    await Deno.writeTextFile(
      join(testDir, "src/shared/components/Button.ts"),
      `export const Button = () => 'button';`,
    )

    const command = new Deno.Command("deno", {
      args: [
        "run",
        "--allow-read",
        "referenced_files.ts",
        join(testDir, "main.ts"),
      ],
      stdout: "piped",
      stderr: "piped",
    })

    const { code, stdout } = await command.output()
    const output = new TextDecoder().decode(stdout)

    assertEquals(code, 0)
    assertEquals(output.includes("Button.ts"), true)
  } finally {
    await Deno.remove(testDir, { recursive: true })
  }
})

Deno.test("new - filters out external npm packages from package.json", async () => {
  const testDir = await Deno.makeTempDir()

  try {
    await Deno.writeTextFile(
      join(testDir, "package.json"),
      JSON.stringify({
        dependencies: {
          react: "^18.0.0",
          "@testing-library/react": "^14.0.0",
        },
      }),
    )

    await Deno.writeTextFile(
      join(testDir, "main.ts"),
      `
import React from 'react';
import { render } from '@testing-library/react';
import { local } from './local.ts';
      `,
    )

    await Deno.writeTextFile(
      join(testDir, "local.ts"),
      `export const local = 42;`,
    )

    const command = new Deno.Command("deno", {
      args: [
        "run",
        "--allow-read",
        "referenced_files.ts",
        join(testDir, "main.ts"),
      ],
      stdout: "piped",
      stderr: "piped",
    })

    const { code, stdout } = await command.output()
    const output = new TextDecoder().decode(stdout)

    assertEquals(code, 0)
    assertEquals(output.includes("local.ts"), true)
    assertEquals(output.includes("react"), false)
    assertEquals(output.includes("@testing-library"), false)
  } finally {
    await Deno.remove(testDir, { recursive: true })
  }
})

Deno.test("new - max-depth option limits recursion", async () => {
  const testDir = await Deno.makeTempDir()

  try {
    await Deno.writeTextFile(
      join(testDir, "a.ts"),
      `import { b } from './b.ts'; export const a = 1;`,
    )

    await Deno.writeTextFile(
      join(testDir, "b.ts"),
      `import { c } from './c.ts'; export const b = 2;`,
    )

    await Deno.writeTextFile(
      join(testDir, "c.ts"),
      `export const c = 3;`,
    )

    const command = new Deno.Command("deno", {
      args: [
        "run",
        "--allow-read",
        "referenced_files.ts",
        "--max-depth",
        "1",
        join(testDir, "a.ts"),
      ],
      stdout: "piped",
      stderr: "piped",
    })

    const { code, stdout } = await command.output()
    const output = new TextDecoder().decode(stdout)

    assertEquals(code, 0)
    assertEquals(output.includes("a.ts"), true)
    assertEquals(output.includes("b.ts"), true)
    assertEquals(output.includes("c.ts"), false)
  } finally {
    await Deno.remove(testDir, { recursive: true })
  }
})

Deno.test("new - tsconfig extends support", async () => {
  const testDir = await Deno.makeTempDir()

  try {
    await Deno.mkdir(join(testDir, "src/shared"), { recursive: true })
    await Deno.mkdir(join(testDir, "src/utils"), { recursive: true })

    await Deno.writeTextFile(
      join(testDir, "tsconfig.base.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "shared/*": ["./src/shared/*"],
          },
        },
      }),
    )

    await Deno.writeTextFile(
      join(testDir, "tsconfig.json"),
      JSON.stringify({
        extends: "./tsconfig.base.json",
        compilerOptions: {
          paths: {
            "utils/*": ["./src/utils/*"],
          },
        },
      }),
    )

    await Deno.writeTextFile(
      join(testDir, "main.ts"),
      `
import { Button } from 'shared/Button';
import { helper } from 'utils/helper';
      `,
    )

    await Deno.writeTextFile(
      join(testDir, "src/shared/Button.ts"),
      `export const Button = 'button';`,
    )

    await Deno.writeTextFile(
      join(testDir, "src/utils/helper.ts"),
      `export const helper = 'help';`,
    )

    const command = new Deno.Command("deno", {
      args: [
        "run",
        "--allow-read",
        "referenced_files.ts",
        join(testDir, "main.ts"),
      ],
      stdout: "piped",
      stderr: "piped",
    })

    const { code, stdout } = await command.output()
    const output = new TextDecoder().decode(stdout)

    assertEquals(code, 0)
    assertEquals(output.includes("Button.ts"), true)
    assertEquals(output.includes("helper.ts"), true)
  } finally {
    await Deno.remove(testDir, { recursive: true })
  }
})
