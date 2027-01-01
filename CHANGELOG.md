### 0.28.12

- Component functions now emit TypeScript declaration files (`typeDeclarations`) during `poly function add --component` / `--type component` and send them to the server. `poly generate` writes them to `components/<contextName>.d.ts` (rewriting `polyapi` module specifiers to `../index`), types component entries with full prop/return types (intersecting matching value exports with the module type so both `<poly.myapp.Button />` and `poly.myapp.useCounter.useCounter()` work), and falls back to `any` when declarations are absent.
- When a component function does not already export `<ComponentName>Props`, `poly function add --component` / `--type component` and `poly generate` automatically append `export type <ComponentName>Props = Parameters<typeof <ComponentName>>[0];` (skipping zero-arg components, non-JSX hooks, and module-only files).
- `poly function add --component` / `--type component` now automatically regenerates the TypeScript SDK after publishing unless `--skip-generate` is passed.
- Component functions now support local source navigation (`F12` / Go to Definition) via `--type component`, `--component`, or `polyConfig: PolyComponentFunction`, linking both context property signatures (`<context>.d.ts.map`) and exported symbols (`components/<contextName>.d.ts.map`).
- Exported `type`, `interface`, `enum`, and `export type { ... }` declarations from component modules (including generic type parameters) are now re-exported under `namespace <context>` so callers can use `import type { myapp } from 'polyapi'` with zero runtime imports.

### 0.28.11

- Canopy v2 applications can now use npm packages from components. `poly application add` walks the components reachable from the application's `--root` routes, builds a code-split ESM bundle for the third-party packages their compiled `code` imports, uploads each file under `/thirdPartyBundles/{app}-{env}/{fileName}` via presigned S3 URLs, and saves the specifier-to-filename map in `config.thirdPartyImports`.
- Third-party packages keep their standard bare ESM specifiers in compiled components (mapped at runtime via the import map in `canopy-spa`). The old "Only poly vendor libraries can be imported" error is removed.
- React imports in components and third-party packages stay standard bare imports (`react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`, `react-dom/server`, `react-dom/server.browser`) instead of being rewritten to `poly:vendor`. Other `react` or `react-dom` subpaths, such as `react/jsx-dev-runtime` or `react-dom/server.node`, fail compilation and name the supported specifiers.
- Side-effect-only imports of third-party packages are preserved as bare imports.
- CommonJS named exports are extracted statically from the module source (without executing third-party package code via `require()` during bundling).
- `poly application add` validates and builds the third-party bundle before creating a new application, and fails instead of silently dropping the bundle when the server cannot accept it. On update, the application is not changed. On create, if S3 is unconfigured/unsupported after creation, the error asks you to re-run the publish. Applications whose components need no third-party packages publish as before.
- Bundling errors from Node-only modules now include a hint to use a browser-compatible package or a Poly server function.

### 0.28.10

- Just testing new deploy pipeline.

### 0.28.9

- Adding a component function type. Publish one with `poly function add <name> <file> --component` or `--type component`.
- Compiling each component as a single file. Imports of other components through `poly` become `poly:` modules, and server or API calls become a browser execute call. Publish sends `internalDependencies`.
- Adding `poly application add` for canopy-v2 applications. Pass each route as `--root <path>:<context.name>`. `--public-access` serves those routes without a session.
- Rejecting component names and contexts the API would reject, including names taken from filenames such as `nav-bar.ts`.
- Keeping a component's existing visibility when republishing without `--visibility`.
- Removing the application refresh after component publish, so a key without application permission can still publish components.
- Removing the unused `ts-node` dependency.

### 0.28.8

- Fixing bug with acquiring locks.
- Improved queue publish and retry commands to route via gateway to trigger downstream server functions.

### 0.28.7

- Updating base queue library to pull in fix for delay when getting lock status
- Fixing shutdown errors in workers that have loaded the SDK without using queues or locks.
- Adding `executionMode` and `continuousInvocation` to `PolyServerFunction` configuration for `poly sync` and `--execution-mode` and `--continuous-invocation` flags for `poly function add --server`.
- Disabling automatic retries and redirects for generated SDK calls to continuous server functions with invocation enabled to avoid replaying requests.

### 0.28.5

- Fixing bug with queue next() method

### 0.28.4

- Updating base queue library

### 0.28.3

- Adding drain() method to queues
- Adding next() method to queues
- Adding ability to block() on a queue subscription

### 0.28.2

- Fixing bug preventing use of queues and locks

### 0.28.1

- Fixing bug generating SDK for functions with arguments

### 0.28.0

- Adding support for queues and locks
- Fixing internal dependency tracking to capture dynamic paths using a wildcard
- Picking up any schema reference used as a function argument or return type
- Moving function transpilation to be client-side

### 0.27.8

- Fix for bug preventing axios use

### 0.27.7

- Updating brace-expansion to 5.0.12 to fix denial-of-service vulnerabilities.
- Removing the unused tsc-alias build step and its vulnerable braces dependency; the project does not configure TypeScript path aliases.

### 0.27.6

- Misc fixes

### 0.27.5

- Bumping some transitive dependencies to close open CVEs.
- Adding code to generate method to create local references when possible to enable "Go to Definition" command in VS Code to actually go to the function code instead of the SDK typedefs.

### 0.27.4

- Replacing axios with an undici `request` HTTP client. Thrown errors still use the `AxiosError` name and `isAxiosError` flag. `instanceof` against axios's own class is not preserved.
- Fixing bug where vari inject() was failing to be serialized as an argument to an api or server function.

### 0.27.3

- Adding support for 429 throttle handling under the hood

### 0.27.2

- Removing some extraneous dependencies and fixing additional vulnerabilities

### 0.27.1

- Bumping several dependencies
