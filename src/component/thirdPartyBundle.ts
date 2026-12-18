import crypto from 'crypto';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { getComponentFunctionById, getSpecs } from '../api';
import {
  CanopyV2RootConfig,
  ComponentFunctionDetailsDto,
  ComponentFunctionSpecification,
  Specification,
} from '../types';
import { collectNpmSpecifiersFromSource } from './compile';
import {
  isPolyApiSpecifier,
  isReactFamilySpecifier,
  isSupportedReactSpecifier,
  unsupportedReactSpecifierError,
} from './types';

export const THIRD_PARTY_BUNDLE_BROWSER_HINT =
  'Third-party packages are bundled for the browser. If a package depends on Node.js built-ins (such as fs or path), use a browser-compatible alternative or move that logic to a Poly server function.';

export const VALID_BUNDLE_FILE_NAME = /^[a-zA-Z0-9._-]+\.js$/;

const VALID_JS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const JS_RESERVED_WORDS = new Set([
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'null',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  '__esModule',
]);

export type ThirdPartyBundleFile = {
  name: string;
  code: string;
  bytes: Buffer;
  sha256: string;
};

export type ThirdPartyBundleResult = {
  packages: string[];
  imports: Record<string, string>;
  files: ThirdPartyBundleFile[];
};

export const sha256Hex = (data: Buffer | string): string => {
  const hash = crypto.createHash('sha256');
  if (typeof data === 'string') {
    hash.update(data, 'utf8');
  } else {
    hash.update(new Uint8Array(data));
  }
  return hash.digest('hex');
};

export const entryFileNameForSpecifier = (specifier: string): string => {
  const base = specifier
    .replace(/^@/, 'at_')
    .replace(/\//g, '__')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  const fileName = `${base || 'pkg'}.js`;
  if (!VALID_BUNDLE_FILE_NAME.test(fileName)) {
    throw new Error(
      `Could not derive a valid bundle entry filename for specifier "${specifier}".`,
    );
  }
  return fileName;
};

export const extractThirdPartySpecifiersFromComponent = (
  component: Pick<ComponentFunctionDetailsDto, 'sourceCode' | 'code'>,
): string[] => {
  const source = component.code || component.sourceCode;
  if (!source) return [];
  const fileName = component.code ? 'component.js' : 'component.tsx';
  return collectNpmSpecifiersFromSource(source, fileName).filter(
    (spec) => !isReactFamilySpecifier(spec) && !isPolyApiSpecifier(spec),
  );
};

const isComponentSpec = (
  spec: Specification,
): spec is ComponentFunctionSpecification => spec.type === 'componentFunction';

export const collectThirdPartySpecifiersForRoots = async (
  roots: Record<string, CanopyV2RootConfig>,
): Promise<string[]> => {
  const specs = await getSpecs();
  const byPath = new Map<string, ComponentFunctionSpecification>();
  const byId = new Map<string, ComponentFunctionSpecification>();
  for (const spec of specs) {
    if (!isComponentSpec(spec) || !spec.id) continue;
    byPath.set(spec.contextName.toLowerCase(), spec);
    byId.set(spec.id, spec);
  }

  const queue: string[] = [];
  for (const root of Object.values(roots)) {
    const spec = byPath.get(root.component.toLowerCase());
    if (spec?.id) {
      queue.push(spec.id);
    }
  }

  const visited = new Set<string>();
  const found = new Set<string>();

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);

    const details = await getComponentFunctionById(id);
    for (const specifier of extractThirdPartySpecifiersFromComponent(details)) {
      found.add(specifier);
    }

    const deps =
      details.internalDependencies?.componentFunction ??
      byId.get(id)?.internalDependencies?.componentFunction ??
      [];
    for (const dep of deps) {
      if (dep?.id && !visited.has(dep.id)) {
        queue.push(dep.id);
      }
    }
  }

  return [...found].sort();
};

const hasModifier = (
  node: ts.Node,
  kind: ts.SyntaxKind,
): boolean => {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  return Boolean(modifiers?.some((mod) => mod.kind === kind));
};

const inspectResolvedModule = (
  filePath: string,
): { isEsm: boolean; hasDefaultExport: boolean; staticCjsExports: string[] } => {
  const text = fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );

  let isEsm = false;
  let hasDefaultExport = false;
  const staticCjsExports = new Set<string>();

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt)) {
      isEsm = true;
      continue;
    }
    if (ts.isExportAssignment(stmt)) {
      isEsm = true;
      if (!stmt.isExportEquals) {
        hasDefaultExport = true;
      }
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      isEsm = true;
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.name.text === 'default') {
            hasDefaultExport = true;
          }
        }
      }
      continue;
    }
    if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      isEsm = true;
      if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)) {
        hasDefaultExport = true;
      }
      continue;
    }
  }

  if (!isEsm) {
    const visit = (node: ts.Node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        const left = node.left;
        // exports.foo = ...
        if (
          ts.isPropertyAccessExpression(left) &&
          ts.isIdentifier(left.expression) &&
          left.expression.text === 'exports'
        ) {
          staticCjsExports.add(left.name.text);
        }
        // module.exports.foo = ...
        if (
          ts.isPropertyAccessExpression(left) &&
          ts.isPropertyAccessExpression(left.expression) &&
          ts.isIdentifier(left.expression.expression) &&
          left.expression.expression.text === 'module' &&
          left.expression.name.text === 'exports'
        ) {
          staticCjsExports.add(left.name.text);
        }
        // module.exports = { foo, bar: ... }
        if (
          ts.isPropertyAccessExpression(left) &&
          ts.isIdentifier(left.expression) &&
          left.expression.text === 'module' &&
          left.name.text === 'exports' &&
          ts.isObjectLiteralExpression(node.right)
        ) {
          for (const prop of node.right.properties) {
            if (
              (ts.isPropertyAssignment(prop) ||
                ts.isShorthandPropertyAssignment(prop) ||
                ts.isMethodDeclaration(prop)) &&
              ts.isIdentifier(prop.name)
            ) {
              staticCjsExports.add(prop.name.text);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  return {
    isEsm,
    hasDefaultExport,
    staticCjsExports: [...staticCjsExports],
  };
};

const isExportableIdentifier = (name: string): boolean =>
  VALID_JS_IDENTIFIER.test(name) && !JS_RESERVED_WORDS.has(name);

const extractCjsNamedExports = (
  resolvedPath: string,
  staticFallback: string[],
): string[] => {
  const staticNames = staticFallback.filter(isExportableIdentifier);
  if (staticNames.length > 0) {
    return [...new Set(staticNames)].sort();
  }
  const names = new Set<string>();
  try {
    const req = createRequire(resolvedPath);
    const loaded = req(resolvedPath);
    if (
      loaded &&
      (typeof loaded === 'object' || typeof loaded === 'function')
    ) {
      for (const key of Object.keys(loaded)) {
        if (isExportableIdentifier(key)) {
          names.add(key);
        }
      }
    }
  } catch {
    // Browser-only CJS modules or modules requiring externalized React may fail
    // to execute in Node; default export still works.
  }
  return [...names].sort();
};

const generateEntrySource = (
  specifier: string,
  resolvedPath: string,
): string => {
  const lit = JSON.stringify(specifier);
  const info = inspectResolvedModule(resolvedPath);

  if (info.isEsm) {
    const lines = [`export * from ${lit};`];
    if (info.hasDefaultExport) {
      lines.push(`export { default } from ${lit};`);
    }
    return `${lines.join('\n')}\n`;
  }

  const namedExports = extractCjsNamedExports(
    resolvedPath,
    info.staticCjsExports,
  );
  const lines = [
    `import * as __ns from ${lit};`,
    `const __def = __ns.default !== undefined ? __ns.default : __ns;`,
    `export default __def;`,
    ...namedExports.map(
      (name) =>
        `export const ${name} = __ns.${name} !== undefined ? __ns.${name} : __def?.${name};`,
    ),
  ];
  return `${lines.join('\n')}\n`;
};

const formatBundleFailure = (
  specifiers: string[],
  reason: string,
): string => {
  const list = specifiers.join(', ');
  return `Failed to bundle third-party packages (${list}):\n${reason}\n\n${THIRD_PARTY_BUNDLE_BROWSER_HINT}`;
};

export const buildThirdPartyBundle = async (
  specifiers: string[],
  projectRoot: string,
): Promise<ThirdPartyBundleResult | null> => {
  const sorted = [...new Set(specifiers)].sort();
  if (!sorted.length) {
    return null;
  }

  const entryPoints: Record<string, string> = {};
  const baseNameToSpecifier = new Map<string, string>();

  for (const spec of sorted) {
    const fileName = entryFileNameForSpecifier(spec);
    const baseName = fileName.slice(0, -3);
    const existing = baseNameToSpecifier.get(baseName);
    if (existing) {
      throw new Error(
        `Third-party bundle entry filename collision: "${existing}" and "${spec}" both map to "${fileName}".`,
      );
    }
    baseNameToSpecifier.set(baseName, spec);
    entryPoints[baseName] = spec;
  }

  let result: esbuild.BuildResult<{ metafile: true }>;
  try {
    result = await esbuild.build({
      absWorkingDir: projectRoot,
      entryPoints,
      entryNames: '[name]-[hash]',
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'browser',
      minify: true,
      write: false,
      metafile: true,
      sourcemap: false,
      logLevel: 'silent',
      outdir: 'third-party',
      plugins: [
        {
          name: 'poly-third-party-entries-and-externals',
          setup(build) {
            build.onResolve({ filter: /.*/ }, (args) => {
              if (args.kind === 'entry-point') {
                return { path: args.path, namespace: 'poly-third-party-entry' };
              }
              if (isReactFamilySpecifier(args.path)) {
                if (!isSupportedReactSpecifier(args.path)) {
                  return {
                    errors: [
                      { text: unsupportedReactSpecifierError(args.path) },
                    ],
                  };
                }
                if (args.kind === 'require-call') {
                  return { path: args.path, namespace: 'poly-vendor-cjs' };
                }
                return { path: args.path, external: true };
              }
              if (isPolyApiSpecifier(args.path)) {
                return { path: args.path, external: true };
              }
              return undefined;
            });

            build.onLoad(
              { filter: /.*/, namespace: 'poly-third-party-entry' },
              async (args) => {
                const resolved = await build.resolve(args.path, {
                  resolveDir: projectRoot,
                  kind: 'import-statement',
                });
                if (resolved.errors.length > 0) {
                  return { errors: resolved.errors };
                }
                if (!resolved.path || !fs.existsSync(resolved.path)) {
                  return {
                    errors: [
                      {
                        text: `Could not resolve third-party package "${args.path}" from ${projectRoot}`,
                      },
                    ],
                  };
                }
                return {
                  contents: generateEntrySource(args.path, resolved.path),
                  resolveDir: projectRoot,
                  loader: 'js',
                };
              },
            );

            build.onLoad(
              { filter: /.*/, namespace: 'poly-vendor-cjs' },
              (args) => ({
                contents: [
                  `import * as __poly_mod from ${JSON.stringify(args.path)};`,
                  `module.exports = __poly_mod.default ?? __poly_mod;`,
                ].join('\n'),
                loader: 'js',
              }),
            );
          },
        },
      ],
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error ?? 'Unknown error');
    throw new Error(formatBundleFailure(sorted, message));
  }

  if (result.errors.length) {
    throw new Error(
      formatBundleFailure(
        sorted,
        result.errors.map((err) => err.text).join('\n'),
      ),
    );
  }

  const emittedFiles: ThirdPartyBundleFile[] = [];
  const seenNames = new Set<string>();
  for (const outputFile of result.outputFiles ?? []) {
    if (path.extname(outputFile.path) !== '.js') continue;
    const name = path.basename(outputFile.path);
    if (!VALID_BUNDLE_FILE_NAME.test(name)) {
      throw new Error(
        `Emitted third-party bundle file "${name}" has an invalid filename.`,
      );
    }
    if (seenNames.has(name)) {
      throw new Error(
        `Duplicate emitted third-party bundle file "${name}".`,
      );
    }
    seenNames.add(name);
    const bytes = Buffer.from(outputFile.contents);
    emittedFiles.push({
      name,
      code: outputFile.text,
      bytes,
      sha256: sha256Hex(bytes),
    });
  }

  if (!emittedFiles.length) {
    throw new Error(
      formatBundleFailure(sorted, 'esbuild produced no JavaScript output.'),
    );
  }

  emittedFiles.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  const imports: Record<string, string> = {};
  const metaOutputs = result.metafile?.outputs ?? {};
  for (const [outputKey, outputMeta] of Object.entries(metaOutputs)) {
    if (!outputMeta.entryPoint || path.extname(outputKey) !== '.js') continue;
    const prefix = 'poly-third-party-entry:';
    const spec = outputMeta.entryPoint.startsWith(prefix)
      ? outputMeta.entryPoint.slice(prefix.length)
      : outputMeta.entryPoint;
    if (sorted.includes(spec)) {
      imports[spec] = path.basename(outputKey);
    }
  }

  for (const spec of sorted) {
    if (!imports[spec]) {
      throw new Error(
        formatBundleFailure(
          sorted,
          `Could not locate emitted entry filename for "${spec}" in esbuild metafile.`,
        ),
      );
    }
  }

  return {
    packages: sorted,
    imports,
    files: emittedFiles,
  };
};
