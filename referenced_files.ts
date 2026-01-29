#!/usr/bin/env -S deno run --allow-read

import { Command } from "jsr:@cliffy/command@1.0.0-rc.8"
import { walk } from "jsr:@std/fs@^1.0.22"
import { dirname, isAbsolute, join, resolve } from "jsr:@std/path@^1.1.4"
import { gray } from "jsr:@std/fmt@^1.0.9/colors"
import { $ } from "jsr:@david/dax@^0.44.2"
import { parse as parseJsonc } from "jsr:@std/jsonc@^1.0.2"

function shouldDisableColors(): boolean {
  if (!Deno.stdout.isTerminal()) {
    return true
  }

  const aiEnvVars = [
    "CI",
    "DENO_DEPLOYMENT_ID",
    "CLAUDE_ENV",
    "OPENAI_ENV",
    "LLM_AGENT",
    "AI_AGENT",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "CIRCLECI",
    "TRAVIS",
    "BUILDKITE",
  ]

  for (const envVar of aiEnvVars) {
    if (Deno.env.has(envVar)) {
      return true
    }
  }

  return false
}

// Comprehensive regex patterns for detecting imports
const IMPORT_PATTERNS = [
  // Static ESM imports (including type imports, multi-line)
  /import\s+(?:type\s+)?(?:[\w\s,{}\*]+\s+from\s+)?["']([^"']+)["']/g,

  // Dynamic import() calls
  /import\s*\(\s*["']([^"']+)["']/g,

  // CommonJS require()
  /require\s*\(\s*["']([^"']+)["']/g,

  // Re-exports: export ... from '...'
  /export\s+(?:type\s+)?(?:\*|[\w\s,{}]+)\s+from\s+["']([^"']+)["']/g,

  // export * from '...'
  /export\s+\*\s+from\s+["']([^"']+)["']/g,
]

interface FileNode {
  path: string
  children: Map<string, FileNode>
  depth: number
}

interface ScanResult {
  rootFiles: string[]
  dependencyTree: Map<string, Set<string>>
}

interface TsConfig {
  compilerOptions?: {
    baseUrl?: string
    paths?: Record<string, string[]>
  }
  extends?: string
}

interface PackageJson {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

interface ResolutionContext {
  tsConfig: TsConfig | null
  packageJson: PackageJson | null
  projectRoot: string
  tsconfigPath: string | null
  packageJsonPath: string | null
}

/**
 * Searches up the directory tree for a specific file (tsconfig.json or package.json)
 */
function findConfigFile(startPath: string, fileName: string): string | null {
  let currentDir = dirname(startPath)
  const root = resolve("/")

  while (currentDir !== root) {
    const candidate = join(currentDir, fileName)
    try {
      const stat = Deno.statSync(candidate)
      if (stat.isFile) {
        return candidate
      }
    } catch {
      // File doesn't exist, continue up
    }

    const parentDir = dirname(currentDir)
    if (parentDir === currentDir) break // Reached root
    currentDir = parentDir
  }

  return null
}

/**
 * Parses tsconfig.json, handling JSONC (JSON with Comments) and extends
 */
function parseTsConfig(configPath: string): TsConfig | null {
  try {
    const content = Deno.readTextFileSync(configPath)
    const config: TsConfig = parseJsonc(content) as TsConfig

    if (config.extends) {
      const baseConfigPath = resolve(dirname(configPath), config.extends)
      const baseConfig = parseTsConfig(baseConfigPath)
      if (baseConfig) {
        return {
          compilerOptions: {
            ...baseConfig.compilerOptions,
            ...config.compilerOptions,
            paths: {
              ...baseConfig.compilerOptions?.paths,
              ...config.compilerOptions?.paths,
            },
          },
        }
      }
    }

    return config
  } catch (error) {
    console.warn(
      `Failed to parse tsconfig.json at ${configPath}:`,
      error instanceof Error ? error.message : String(error),
    )
    return null
  }
}

/**
 * Parses package.json to get all dependencies
 */
function parsePackageJson(packagePath: string): PackageJson | null {
  try {
    const content = Deno.readTextFileSync(packagePath)
    return JSON.parse(content)
  } catch (error) {
    console.warn(
      `Failed to parse package.json at ${packagePath}:`,
      error instanceof Error ? error.message : String(error),
    )
    return null
  }
}

/**
 * Gets all dependency names from package.json
 */
function getAllDependencies(pkg: PackageJson): Set<string> {
  const deps = new Set<string>()

  const sections = [
    pkg.dependencies,
    pkg.devDependencies,
    pkg.peerDependencies,
    pkg.optionalDependencies,
  ]

  for (const section of sections) {
    if (section) {
      for (const depName of Object.keys(section)) {
        deps.add(depName)
      }
    }
  }

  return deps
}

/**
 * Extracts the base package name from an import specifier
 * Examples:
 *   @scope/package/subpath -> @scope/package
 *   lodash/get -> lodash
 *   react -> react
 */
function getPackageName(importPath: string): string {
  if (importPath.startsWith("@")) {
    // Scoped package: @scope/name/subpath -> @scope/name
    const parts = importPath.split("/")
    return parts.slice(0, 2).join("/")
  }

  // Standard package: name/subpath -> name
  const parts = importPath.split("/")
  return parts[0]
}

/**
 * Checks if an import is an external package listed in package.json
 */
function isExternalPackage(
  importPath: string,
  packageJson: PackageJson | null,
): boolean {
  if (!packageJson) return false

  // Skip relative and absolute paths
  if (importPath.startsWith(".") || importPath.startsWith("/")) {
    return false
  }

  const dependencies = getAllDependencies(packageJson)
  const pkgName = getPackageName(importPath)

  return dependencies.has(pkgName)
}

/**
 * Resolves a path alias from tsconfig.json paths
 * Returns the resolved absolute path or null if not an alias
 */
function resolvePathAlias(
  importPath: string,
  tsConfig: TsConfig | null,
  tsconfigPath: string | null,
): string | null {
  if (!tsConfig?.compilerOptions?.paths || !tsconfigPath) {
    return null
  }

  const { paths, baseUrl = "." } = tsConfig.compilerOptions
  const configDir = dirname(tsconfigPath)
  const base = resolve(configDir, baseUrl)

  // Try to match import path against each pattern
  for (const [pattern, mappings] of Object.entries(paths)) {
    if (pattern.includes("*")) {
      // Wildcard pattern: "shared/*" matches "shared/utils/foo"
      const [prefix, suffix] = pattern.split("*")

      if (
        importPath.startsWith(prefix) &&
        (suffix === "" || importPath.endsWith(suffix))
      ) {
        // Extract the matched part
        const matchedPart = importPath.slice(
          prefix.length,
          suffix ? -suffix.length : undefined,
        )

        // Try each mapping
        for (const mapping of mappings) {
          const resolvedPath = mapping.replace("*", matchedPart)
          const fullPath = resolve(base, resolvedPath)
          return fullPath
        }
      }
    } else {
      // Exact match: "config" matches only "config"
      if (importPath === pattern) {
        for (const mapping of mappings) {
          const fullPath = resolve(base, mapping)
          return fullPath
        }
      }
    }
  }

  return null
}

/**
 * Strips comments from source code to avoid false positives
 */
function stripComments(content: string): string {
  // Remove single-line comments
  let stripped = content.replace(/\/\/.*$/gm, "")
  // Remove multi-line comments
  stripped = stripped.replace(/\/\*[\s\S]*?\*\//g, "")
  return stripped
}

/**
 * Extracts all import paths from a file's content
 * Now captures ALL imports (not just relative paths)
 */
function extractImports(content: string): string[] {
  const strippedContent = stripComments(content)
  const imports = new Set<string>()

  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0
    let match
    while ((match = pattern.exec(strippedContent)) !== null) {
      const importPath = match[1]
      imports.add(importPath)
    }
  }

  return Array.from(imports)
}

/**
 * Resolves an import path to an absolute file path
 * Handles: relative paths, absolute paths, tsconfig aliases, and filters external packages
 */
async function resolveImportPath(
  importPath: string,
  fromFile: string,
  context: ResolutionContext,
): Promise<string | null> {
  if (isExternalPackage(importPath, context.packageJson)) {
    return null
  }

  let resolved: string

  if (importPath.startsWith(".")) {
    const fromDir = dirname(fromFile)
    resolved = resolve(fromDir, importPath)
  } else if (isAbsolute(importPath)) {
    resolved = importPath
  } else {
    const aliasResolved = resolvePathAlias(
      importPath,
      context.tsConfig,
      context.tsconfigPath,
    )
    if (aliasResolved) {
      resolved = aliasResolved
    } else {
      return null
    }
  }

  const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"]

  for (const ext of extensions) {
    const candidate = resolved + ext
    try {
      const stat = await Deno.stat(candidate)
      if (stat.isFile) {
        return candidate
      }
    } catch {
      // File doesn't exist with this extension
    }
  }

  for (const ext of [".ts", ".tsx", ".js", ".jsx"]) {
    const candidate = join(resolved, `index${ext}`)
    try {
      const stat = await Deno.stat(candidate)
      if (stat.isFile) {
        return candidate
      }
    } catch {
      // Index file doesn't exist
    }
  }

  return null
}

/**
 * Recursively scans a file and its dependencies
 */
async function scanFile(
  filePath: string,
  depth: number,
  maxDepth: number,
  visited: Set<string>,
  dependencyTree: Map<string, Set<string>>,
  context: ResolutionContext,
  progress?: any,
): Promise<void> {
  const normalizedPath = resolve(filePath)

  if (visited.has(normalizedPath) || depth > maxDepth) {
    return
  }

  visited.add(normalizedPath)

  if (progress) {
    progress.increment()
  }

  try {
    const content = await Deno.readTextFile(normalizedPath)
    const imports = extractImports(content)
    const dependencies = new Set<string>()

    if (depth < maxDepth) {
      for (const importPath of imports) {
        const resolvedPath = await resolveImportPath(
          importPath,
          normalizedPath,
          context,
        )

        if (resolvedPath) {
          dependencies.add(resolvedPath)
          await scanFile(
            resolvedPath,
            depth + 1,
            maxDepth,
            visited,
            dependencyTree,
            context,
            progress,
          )
        }
      }
    }

    dependencyTree.set(normalizedPath, dependencies)
  } catch (error) {
    console.error(
      `Error reading ${normalizedPath}:`,
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * Scans all input paths and builds the dependency tree
 */
async function scanPaths(
  paths: string[],
  maxDepth: number,
): Promise<ScanResult> {
  const rootFiles: string[] = []
  const visited = new Set<string>()
  const dependencyTree = new Map<string, Set<string>>()
  const projectRoot = Deno.cwd()

  const filesToScan: string[] = []

  for (const inputPath of paths) {
    const resolvedPath = resolve(inputPath)

    try {
      const stat = await Deno.stat(resolvedPath)

      if (stat.isFile) {
        filesToScan.push(resolvedPath)
        rootFiles.push(resolvedPath)
      } else if (stat.isDirectory) {
        for await (
          const entry of walk(resolvedPath, {
            exts: [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"],
            skip: [/node_modules/, /\.git/, /dist/, /build/],
          })
        ) {
          if (entry.isFile) {
            filesToScan.push(entry.path)
            rootFiles.push(entry.path)
          }
        }
      }
    } catch (error) {
      console.error(
        `Error accessing ${inputPath}:`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  const uniqueFiles = Array.from(new Set(filesToScan))

  const firstFile = uniqueFiles[0]
  if (!firstFile) {
    return { rootFiles: [], dependencyTree }
  }

  const tsconfigPath = findConfigFile(firstFile, "tsconfig.json")
  const packageJsonPath = findConfigFile(firstFile, "package.json")

  const tsConfig = tsconfigPath ? parseTsConfig(tsconfigPath) : null
  const packageJson = packageJsonPath ? parsePackageJson(packageJsonPath) : null

  const context: ResolutionContext = {
    tsConfig,
    packageJson,
    projectRoot,
    tsconfigPath,
    packageJsonPath,
  }

  const progress = $.progress(`Scanning ${uniqueFiles.length} files`)
  progress.length(uniqueFiles.length)

  for (const file of uniqueFiles) {
    await scanFile(
      file,
      0,
      maxDepth,
      visited,
      dependencyTree,
      context,
      progress,
    )
  }

  progress.finish()

  return { rootFiles: Array.from(new Set(rootFiles)), dependencyTree }
}

/**
 * Finds the common path prefix among all files
 */
function findCommonPrefix(paths: string[]): string {
  if (paths.length === 0) return ""
  if (paths.length === 1) return dirname(paths[0]) + "/"

  const sortedPaths = paths.slice().sort()
  const first = sortedPaths[0]
  const last = sortedPaths[sortedPaths.length - 1]

  let i = 0
  while (i < first.length && first[i] === last[i]) {
    i++
  }

  const commonPrefix = first.substring(0, i)
  const lastSlash = commonPrefix.lastIndexOf("/")

  return lastSlash >= 0 ? commonPrefix.substring(0, lastSlash + 1) : ""
}

/**
 * Builds a tree structure from the dependency graph
 */
function buildTree(
  file: string,
  dependencyTree: Map<string, Set<string>>,
  depth: number,
  visited: Set<string>,
): FileNode {
  const node: FileNode = {
    path: file,
    children: new Map(),
    depth,
  }

  // Prevent infinite loops
  if (visited.has(file)) {
    return node
  }

  visited.add(file)

  const dependencies = dependencyTree.get(file)
  if (dependencies) {
    for (const dep of dependencies) {
      const childNode = buildTree(
        dep,
        dependencyTree,
        depth + 1,
        new Set(visited),
      )
      node.children.set(dep, childNode)
    }
  }

  return node
}

/**
 * Prints the tree structure with indentation
 */
function printTree(
  node: FileNode,
  commonPrefix: string,
  noColors: boolean = false,
  indent: string = "",
  isLast: boolean = true,
): void {
  const displayPath = node.path.startsWith(commonPrefix)
    ? (noColors
      ? commonPrefix
      : gray(commonPrefix)) + node.path.slice(commonPrefix.length)
    : node.path

  console.log(indent + displayPath)

  const children = Array.from(node.children.values())
  children.forEach((child, index) => {
    const isLastChild = index === children.length - 1
    const prefix = isLast ? "    " : "│   "
    const connector = isLastChild ? "└── " : "├── "

    const childDisplayPath = child.path.startsWith(commonPrefix)
      ? (noColors
        ? commonPrefix
        : gray(commonPrefix)) + child.path.slice(commonPrefix.length)
      : child.path

    console.log(indent + prefix + connector + childDisplayPath)

    if (child.children.size > 0) {
      const childIndent = indent + prefix + (isLastChild ? "    " : "│   ")
      for (const [_, grandchild] of child.children) {
        printTree(grandchild, commonPrefix, noColors, childIndent, false)
      }
    }
  })
}

/**
 * Main CLI command
 */
async function main() {
  await new Command()
    .name("referenced_files")
    .version("1.0.0")
    .description(
      "Recursively list referenced files including dynamic imports. Shows tree structure of file dependencies.",
    )
    .arguments("<paths...:string>")
    .option(
      "--max-depth <depth:number>",
      "Maximum recursion depth (default: infinity)",
      { default: Infinity },
    )
    .option(
      "--no-colors",
      "Disable colored output (auto-disabled when piped or run by AI/LLM agents)",
    )
    .action(
      async (
        options: { maxDepth: number; colors: boolean },
        ...paths: string[]
      ) => {
        if (paths.length === 0) {
          console.error(
            "Error: Please provide at least one file or directory path",
          )
          Deno.exit(1)
        }

        const disableColors = !options.colors || shouldDisableColors()

        const { rootFiles, dependencyTree } = await scanPaths(
          paths,
          options.maxDepth,
        )

        const allFiles = Array.from(dependencyTree.keys())
        const commonPrefix = findCommonPrefix(allFiles)

        for (const rootFile of rootFiles) {
          const tree = buildTree(rootFile, dependencyTree, 0, new Set())
          printTree(tree, commonPrefix, disableColors)
        }
      },
    )
    .parse(Deno.args)
}

if (import.meta.main) {
  main()
}
