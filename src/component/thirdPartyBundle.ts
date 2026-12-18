import crypto from 'crypto';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { getComponentFunctionById, getSpecs } from '../api';
import {
  CanopyV2RootConfig,
  ComponentFunctionDetailsDto,
  ComponentFunctionSpecification,
  Specification,
} from '../types';
import {
  collectNpmSpecifiersFromSource,
  vendorExportName,
} from './compile';
import {
  isPolyApiSpecifier,
  isReactFamilySpecifier,
  isSupportedReactSpecifier,
  POLY_THIRD_PARTY,
  unsupportedReactSpecifierError,
} from './types';

export const THIRD_PARTY_BUNDLE_BROWSER_HINT =
  'Third-party packages are bundled for the browser. If a package depends on Node.js built-ins (such as fs or path), use a browser-compatible alternative or move that logic to a Poly server function.';

export type ThirdPartyBundleResult = {
  packages: string[];
  code: string;
  bytes: Buffer;
  hash: string;
};

export const collectThirdPartyExportNamesFromCode = (
  code: string,
): Set<string> => {
  const names = new Set<string>();
  const sourceFile = ts.createSourceFile(
    'component.js',
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === POLY_THIRD_PARTY &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const el of stmt.importClause.namedBindings.elements) {
        names.add(el.propertyName?.text ?? el.name.text);
      }
    }
    if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === POLY_THIRD_PARTY &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        names.add(el.propertyName?.text ?? el.name.text);
      }
    }
  }
  const dynamicPattern =
    /import\s*\(\s*['"]poly:third-party['"]\s*\)\.then\(\s*m\s*=>\s*m\.([a-zA-Z0-9_$]+)\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = dynamicPattern.exec(code)) !== null) {
    names.add(match[1]);
  }
  return names;
};

export const extractThirdPartySpecifiersFromComponent = (
  component: Pick<ComponentFunctionDetailsDto, 'sourceCode' | 'code'>,
): string[] => {
  if (!component.sourceCode) return [];
  const candidates = collectNpmSpecifiersFromSource(
    component.sourceCode,
    'component.tsx',
  ).filter(
    (spec) => !isReactFamilySpecifier(spec) && !isPolyApiSpecifier(spec),
  );
  if (!candidates.length) return [];

  if (component.code) {
    const usedExports = collectThirdPartyExportNamesFromCode(component.code);
    return candidates.filter((spec) =>
      usedExports.has(vendorExportName(spec)),
    );
  }
  return candidates;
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
  const specifiers = new Set<string>();

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);

    const component = await getComponentFunctionById(id);
    for (const spec of extractThirdPartySpecifiersFromComponent(component)) {
      specifiers.add(spec);
    }

    const spec = byId.get(id);
    const deps = [
      ...(component.internalDependencies?.componentFunction || []),
      ...(spec?.internalDependencies?.componentFunction || []),
    ];
    for (const dep of deps) {
      const depId = dep.id || byPath.get(dep.path.toLowerCase())?.id;
      if (depId && !visited.has(depId)) {
        queue.push(depId);
      }
    }
  }

  return [...specifiers].sort();
};

export const buildThirdPartyEntry = (specifiers: string[]): string => {
  const sorted = [...new Set(specifiers)].sort();
  const lines: string[] = [];
  const exports: string[] = [];
  const usedNames = new Map<string, string>();
  for (const spec of sorted) {
    const exportName = vendorExportName(spec);
    const prev = usedNames.get(exportName);
    if (prev && prev !== spec) {
      throw new Error(
        `Third-party package export name collision between "${prev}" and "${spec}" (${exportName}).`,
      );
    }
    usedNames.set(exportName, spec);
    lines.push(`import * as ${exportName} from ${JSON.stringify(spec)};`);
    exports.push(exportName);
  }
  if (exports.length) {
    lines.push(`export { ${exports.join(', ')} };`);
  }
  return `${lines.join('\n')}\n`;
};

export const sha256Hex = (bytes: Buffer): string =>
  crypto.createHash('sha256').update(new Uint8Array(bytes)).digest('hex');

export const buildThirdPartyBundle = async (
  specifiers: string[],
  projectRoot: string,
): Promise<ThirdPartyBundleResult | null> => {
  const sorted = [...new Set(specifiers)].sort();
  if (!sorted.length) return null;

  const entry = buildThirdPartyEntry(sorted);
  let result: esbuild.BuildResult<{ write: false }>;
  try {
    result = await esbuild.build({
      absWorkingDir: projectRoot,
      stdin: {
        contents: entry,
        sourcefile: '__poly_third_party_entry.js',
        loader: 'js',
        resolveDir: projectRoot,
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      mainFields: ['browser', 'module', 'main'],
      conditions: ['browser', 'import', 'module', 'default'],
      define: {
        'process.env.NODE_ENV': '"production"',
      },
      write: false,
      sourcemap: false,
      minify: true,
      logLevel: 'silent',
      outfile: 'third-party.js',
      plugins: [
        {
          name: 'poly-third-party-externals',
          setup(build) {
            build.onResolve({ filter: /.*/ }, (args) => {
              if (args.kind === 'entry-point') return undefined;
              if (isReactFamilySpecifier(args.path)) {
                if (!isSupportedReactSpecifier(args.path)) {
                  return {
                    errors: [
                      { text: unsupportedReactSpecifierError(args.path) },
                    ],
                  };
                }
                if (args.kind === 'require-call') {
                  return {
                    path: args.path,
                    namespace: 'poly-vendor-cjs',
                  };
                }
                return { path: args.path, external: true };
              }
              if (isPolyApiSpecifier(args.path)) {
                return { path: args.path, external: true };
              }
              return undefined;
            });
            build.onLoad(
              { filter: /.*/, namespace: 'poly-vendor-cjs' },
              (args) => {
                return {
                  contents: `import * as __poly_mod from ${JSON.stringify(
                    args.path,
                  )};\nmodule.exports = __poly_mod.default ?? __poly_mod;\n`,
                  loader: 'js',
                };
              },
            );
          },
        },
      ],
    });
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to build third-party bundle (${sorted.join(
        ', ',
      )}): ${details}\n${THIRD_PARTY_BUNDLE_BROWSER_HINT}`,
    );
  }

  if (result.errors.length) {
    const details = result.errors.map((err) => err.text).join('\n');
    throw new Error(
      `Failed to build third-party bundle (${sorted.join(
        ', ',
      )}): ${details}\n${THIRD_PARTY_BUNDLE_BROWSER_HINT}`,
    );
  }

  const code = result.outputFiles?.[0]?.text;
  if (!code) {
    throw new Error('esbuild produced no output for third-party bundle.');
  }

  const bytes = Buffer.from(code, 'utf8');
  const hash = sha256Hex(bytes);

  return { packages: sorted, code, bytes, hash };
};
