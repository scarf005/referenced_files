# referenced_files.ts

Recursively lists local file dependencies for TypeScript/JavaScript projects. Resolves `tsconfig.json` path aliases (e.g., `@app/*`), catches dynamic imports/requires, and ignores packages from `node_modules`.

## Usage

```sh


# Scan specific files or directories
referenced_files.ts app/main.ts app/utils/

# Limit recursion depth
referenced_files.ts --max-depth 2 app/
```

### Output

```text
app/pages/investors/index.tsx
├── app/src/shared/guards/withAuthentication.tsx
├── app/src/components/Agenda.tsx
    ├── app/src/components/List.tsx
    └── ...
```

## Requirements

- [deno 2.x](https://deno.com)

## License

AGPL-3.0-only
