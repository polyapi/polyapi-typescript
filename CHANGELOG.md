### 0.28.10

- Adding `subprocess` execution mode for server functions through `polyConfig` and `poly function add --server --execution-mode subprocess`.

### 0.28.9

- Adding a component function type. Publish one with `poly function add <name> <file> --component` or `--type component`.
- Compiling each component as a single file. Imports of other components through `poly` become `poly:` modules, and server or API calls become a browser execute call. Publish sends `internalDependencies`.
- Adding `poly application add` for canopy-v2 applications. Pass each route as `--root <path>:<context.name>`. `--public-access` serves those routes without a session.
- Rejecting component names and contexts the API would reject, including names taken from filenames such as `nav-bar.ts`.
- Keeping a component's existing visibility when republishing without `--visibility`.
- Removing the application refresh after component publish, so a key without application permission can still publish components.
- Removing the unused `ts-node` dependency.

### 0.28.7

- Updating base queue library to pull in fix for delay when getting lock status
- Fixing shutdown errors in workers that have loaded the SDK without using queues or locks.
- Adding `executionMode` and `continuousInvocation` to `PolyServerFunction` configuration for `poly sync` and `--execution-mode` and `--continuous-invocation` flags for `poly function add --server`.
- Disabling automatic retries and redirects for generated SDK calls to continuous server functions with invocation enabled to avoid replaying requests.

### 0.28.8

- Fixing bug with acquiring locks.
- Improved queue publish and retry commands to route via gateway to trigger downstream server functions.

### 0.28.7

- Updating base queue library to pull in fix for delay when getting lock status.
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
