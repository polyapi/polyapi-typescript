import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import ts from 'typescript';
import * as esbuild from 'esbuild';
import { resolveExistingPath } from './manifest';
import { resolvePolyComponentImports } from './polyImports';
import {
  CompileResult,
  isBareNpmSpecifier,
  isPolyApiSpecifier,
  isReactFamilySpecifier,
  isSupportedReactSpecifier,
  unsupportedReactSpecifierError,
} from './types';

const nodeRequire = createRequire(__filename);

const JS_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs'];

export const resolveLocalModule = (
  fromDir: string,
  specifier: string,
): string | undefined => {
  const base = path.resolve(fromDir, specifier);
  const candidates = [base];
  const ext = path.extname(base);
  if (!ext || !JS_EXTENSIONS.includes(ext)) {
    for (const jsExt of JS_EXTENSIONS) {
      candidates.push(`${base}${jsExt}`);
    }
    for (const jsExt of JS_EXTENSIONS) {
      candidates.push(path.join(base, `index${jsExt}`));
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return resolveExistingPath(candidate);
    }
  }
  return undefined;
};

const isJsModuleFile = (filePath: string) =>
  JS_EXTENSIONS.includes(path.extname(filePath).toLowerCase());

export const uniquePreserve = <T>(items: T[]): T[] => {
  const seen = new Set<T>();
  const result: T[] = [];
  for (const item of items) {
    if (seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
};

const scriptKindForFile = (filePath: string) => {
  switch (path.extname(filePath).toLowerCase()) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.jsx':
      return ts.ScriptKind.JSX;
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
};

export const collectNpmSpecifiersFromSource = (
  sourceCode: string,
  filePath: string,
): string[] => {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceCode,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(filePath),
  );
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (!node.importClause?.isTypeOnly) {
        const spec = node.moduleSpecifier.text;
        if (isBareNpmSpecifier(spec) && !isPolyApiSpecifier(spec))
          found.push(spec);
      }
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const spec = node.moduleSpecifier.text;
      if (isBareNpmSpecifier(spec) && !isPolyApiSpecifier(spec))
        found.push(spec);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const arg = node.arguments[0];
      if (
        arg &&
        ts.isStringLiteral(arg) &&
        isBareNpmSpecifier(arg.text) &&
        !isPolyApiSpecifier(arg.text)
      ) {
        found.push(arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return uniquePreserve(found);
};

const isThirdPartyNpmSpecifier = (specifier: string) =>
  isBareNpmSpecifier(specifier) &&
  !isReactFamilySpecifier(specifier) &&
  !isPolyApiSpecifier(specifier);

const assertSupportedReactSpecifier = (specifier: string) => {
  if (isReactFamilySpecifier(specifier) && !isSupportedReactSpecifier(specifier)) {
    throw new Error(unsupportedReactSpecifierError(specifier));
  }
};

export const findBareNpmSpecifiersInCode = (code: string): string[] => {
  const sourceFile = ts.createSourceFile(
    'component.js',
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isThirdPartyNpmSpecifier(node.moduleSpecifier.text)
    ) {
      found.push(node.moduleSpecifier.text);
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isThirdPartyNpmSpecifier(node.moduleSpecifier.text)
    ) {
      found.push(node.moduleSpecifier.text);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const arg = node.arguments[0];
      if (
        arg &&
        ts.isStringLiteral(arg) &&
        isThirdPartyNpmSpecifier(arg.text)
      ) {
        found.push(arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return uniquePreserve(found);
};

export type CompileComponentOptions = {
  projectRoot: string;
  npmResolveDir?: string;
  componentName?: string;
};

const toLibFileName = (lib: string) => {
  const trimmed = lib.trim();
  if (/\.d\.ts$/i.test(trimmed)) return trimmed;
  return `lib.${trimmed.toLowerCase()}.d.ts`;
};

const BROWSER_COMPONENT_LIBS = ['es2020', 'dom', 'dom.iterable'].map(
  toLibFileName,
);

const mergeComponentLibs = (userLib: unknown): string[] => {
  const libs = new Set<string>(BROWSER_COMPONENT_LIBS);
  if (Array.isArray(userLib)) {
    for (const item of userLib) {
      if (typeof item === 'string') libs.add(toLibFileName(item));
    }
  }
  return [...libs];
};

const getComponentCompilerOptions = (
  projectRoot: string,
): ts.CompilerOptions => {
  const forced: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    jsxImportSource: 'react',
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    skipLibCheck: true,
    noEmit: true,
    strict: false,
    noImplicitAny: false,
    noUnusedLocals: false,
    noUnusedParameters: false,
    incremental: false,
    composite: false,
    declaration: false,
    declarationMap: false,
    sourceMap: false,
    isolatedModules: false,
    lib: BROWSER_COMPONENT_LIBS,
  };

  const configPath = ts.findConfigFile(
    projectRoot,
    ts.sys.fileExists,
    'tsconfig.json',
  );
  if (!configPath) return forced;

  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error || !read.config) return forced;

  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    path.dirname(configPath),
  );
  return {
    ...parsed.options,
    ...forced,
    lib: mergeComponentLibs(read.config?.compilerOptions?.lib),
    jsxImportSource: parsed.options.jsxImportSource || 'react',
    rootDir: undefined,
    rootDirs: undefined,
    outDir: undefined,
    outFile: undefined,
    tsBuildInfoFile: undefined,
  };
};

const isNodeModulesFile = (fileName: string) =>
  fileName.includes(`${path.sep}node_modules${path.sep}`);

const createComponentProgram = (
  filePath: string,
  options: { projectRoot: string; npmResolveDir?: string },
  extraCompilerOptions?: ts.CompilerOptions,
) => {
  const npmResolveDir = options.npmResolveDir || options.projectRoot;
  const compilerOptions: ts.CompilerOptions = {
    ...getComponentCompilerOptions(options.projectRoot),
    ...extraCompilerOptions,
  };
  const host = ts.createCompilerHost(compilerOptions, true);
  const fallbackContaining = path.join(npmResolveDir, '__poly_resolve.ts');

  const resolveOne = (
    spec: string,
    containingFile: string,
    redirectedReference?: ts.ResolvedProjectReference,
  ) => {
    const first = ts.resolveModuleName(
      spec,
      containingFile,
      compilerOptions,
      host,
      undefined,
      redirectedReference,
    );
    if (first.resolvedModule) return first;
    return ts.resolveModuleName(
      spec,
      fallbackContaining,
      compilerOptions,
      host,
      undefined,
      redirectedReference,
    );
  };

  host.resolveModuleNameLiterals = (
    moduleLiterals,
    containingFile,
    redirectedReference,
  ) =>
    moduleLiterals.map((literal) =>
      resolveOne(literal.text, containingFile, redirectedReference),
    );

  const program = ts.createProgram({
    rootNames: [filePath],
    options: compilerOptions,
    host,
  });

  return program;
};

export const typecheckComponentFile = (
  filePath: string,
  options: { projectRoot: string; npmResolveDir?: string },
) => {
  const program = createComponentProgram(filePath, options);

  const diagnostics = ts.getPreEmitDiagnostics(program).filter((diagnostic) => {
    if (diagnostic.category !== ts.DiagnosticCategory.Error) return false;
    if (diagnostic.file && isNodeModulesFile(diagnostic.file.fileName)) {
      return false;
    }
    return true;
  });

  if (!diagnostics.length) return;

  const formatted = ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: (name) => name,
    getCurrentDirectory: () => options.projectRoot,
    getNewLine: () => ts.sys.newLine,
  });
  throw new Error(`TypeScript compile failed:\n${formatted.trim()}`);
};

const REACT_COMPONENT_TYPE_REFS = new Set([
  'FC',
  'FunctionComponent',
  'VFC',
  'VoidFunctionComponent',
  'ComponentType',
  'NamedExoticComponent',
]);

const hasExportKeyword = (node: ts.Node) =>
  ts.canHaveModifiers(node) &&
  !!ts
    .getModifiers(node)
    ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

const hasExportedTypeNamed = (
  sourceFile: ts.SourceFile,
  typeName: string,
): boolean => {
  for (const stmt of sourceFile.statements) {
    if (
      (ts.isTypeAliasDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      hasExportKeyword(stmt) &&
      stmt.name?.text === typeName
    ) {
      return true;
    }
    if (
      ts.isExportDeclaration(stmt) &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause) &&
      stmt.exportClause.elements.some(
        (element) =>
          (stmt.isTypeOnly || element.isTypeOnly) &&
          element.name.text === typeName,
      )
    ) {
      return true;
    }
  }
  return false;
};

const rightMostTypeName = (name: ts.EntityName): string =>
  ts.isIdentifier(name) ? name.text : name.right.text;

const isJsxReturnType = (typeNode: ts.TypeNode | undefined): boolean => {
  if (!typeNode) return false;
  const text = typeNode.getText();
  return /\b(?:JSX\.Element|ReactElement|ReactNode)\b/.test(text);
};

const isPropsLikeTypeNode = (typeNode: ts.TypeNode | undefined): boolean => {
  if (!typeNode) return false;
  let current = typeNode;
  while (ts.isParenthesizedTypeNode(current)) {
    current = current.type;
  }
  if (
    ts.isTypeLiteralNode(current) ||
    ts.isTypeReferenceNode(current) ||
    ts.isIntersectionTypeNode(current) ||
    ts.isMappedTypeNode(current)
  ) {
    return true;
  }
  if (ts.isUnionTypeNode(current)) {
    return current.types.some((member) => isPropsLikeTypeNode(member));
  }
  return false;
};

const shouldInferPropsType = (
  sourceFile: ts.SourceFile,
  componentName: string,
): boolean => {
  const isHookName = /^use[A-Z]/.test(componentName);
  for (const stmt of sourceFile.statements) {
    if (!hasExportKeyword(stmt)) continue;

    if (
      ts.isFunctionDeclaration(stmt) &&
      stmt.name?.text === componentName &&
      stmt.parameters.length >= 1
    ) {
      if (isHookName && !isJsxReturnType(stmt.type)) return false;
      return (
        isPropsLikeTypeNode(stmt.parameters[0].type) ||
        isJsxReturnType(stmt.type)
      );
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          !ts.isIdentifier(decl.name) ||
          decl.name.text !== componentName ||
          !decl.type
        ) {
          continue;
        }
        if (ts.isFunctionTypeNode(decl.type)) {
          if (decl.type.parameters.length < 1) return false;
          if (isHookName && !isJsxReturnType(decl.type.type)) return false;
          return (
            isPropsLikeTypeNode(decl.type.parameters[0].type) ||
            isJsxReturnType(decl.type.type)
          );
        }
        if (
          !isHookName &&
          ts.isTypeReferenceNode(decl.type) &&
          REACT_COMPONENT_TYPE_REFS.has(rightMostTypeName(decl.type.typeName))
        ) {
          return true;
        }
      }
    }
  }
  return false;
};

export const appendInferredPropsType = (
  dts: string,
  componentName?: string,
): string => {
  const name = componentName?.trim();
  if (!name) return dts;
  const propsName = `${name}Props`;
  const sourceFile = ts.createSourceFile(
    'component.d.ts',
    dts,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  if (hasExportedTypeNamed(sourceFile, propsName)) return dts;
  if (!shouldInferPropsType(sourceFile, name)) return dts;

  const base = dts.endsWith('\n') ? dts : `${dts}\n`;
  return `${base}export type ${propsName} = Parameters<typeof ${name}>[0];\n`;
};

export const emitComponentDeclaration = (
  filePath: string,
  options: CompileComponentOptions,
): string | null => {
  const program = createComponentProgram(filePath, options, {
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    declarationDir: undefined,
    outDir: undefined,
  });
  const sourceFile =
    program.getSourceFile(filePath) ||
    program.getSourceFile(path.resolve(filePath));
  if (!sourceFile) return null;

  let emitted: string | null = null;
  const emitResult = program.emit(
    sourceFile,
    (outFileName, data) => {
      if (outFileName.endsWith('.d.ts')) {
        emitted = data;
      }
    },
    undefined,
    true,
  );

  if (emitResult.emitSkipped || !emitted) {
    return null;
  }
  const trimmed = emitted.trimEnd();
  if (!trimmed) return null;
  return appendInferredPropsType(`${trimmed}\n`, options.componentName);
};

export const compileComponentFile = async (
  filePath: string,
  options: CompileComponentOptions,
): Promise<CompileResult> => {
  const absFile = resolveExistingPath(filePath);
  const sourceCode = fs.readFileSync(absFile, 'utf8');
  const sourceNpmSpecifiers = collectNpmSpecifiersFromSource(
    sourceCode,
    absFile,
  );
  for (const spec of sourceNpmSpecifiers) {
    assertSupportedReactSpecifier(spec);
  }
  typecheckComponentFile(absFile, {
    projectRoot: options.projectRoot,
    npmResolveDir: options.npmResolveDir,
  });
  const typeDeclarations = emitComponentDeclaration(absFile, {
    projectRoot: options.projectRoot,
    npmResolveDir: options.npmResolveDir,
    componentName: options.componentName,
  });
  const resolvedPoly = await resolvePolyComponentImports(sourceCode, absFile);
  const npmSpecifiers = new Set<string>(sourceNpmSpecifiers);

  const result = await esbuild.build({
    absWorkingDir: options.projectRoot,
    stdin: {
      contents: resolvedPoly.source,
      sourcefile: absFile,
      loader: esbuildLoaderForFile(absFile),
      resolveDir: path.dirname(absFile),
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    write: false,
    sourcemap: false,
    logLevel: 'silent',
    outfile: 'component.js',
    plugins: [
      {
        name: 'poly-component-externals',
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === 'entry-point') return undefined;
            if (args.path.startsWith('poly:')) {
              return { path: args.path, external: true };
            }
            if (isPolyApiSpecifier(args.path)) {
              return { path: args.path, external: true };
            }

            const isRelative =
              args.path.startsWith('./') ||
              args.path.startsWith('../') ||
              path.isAbsolute(args.path);

            if (isRelative) {
              const resolved = resolveLocalModule(args.resolveDir, args.path);
              if (!resolved) {
                return {
                  errors: [
                    {
                      text: `Cannot resolve local import '${args.path}' from ${args.importer}`,
                    },
                  ],
                };
              }
              if (
                isJsModuleFile(resolved) &&
                path.normalize(resolved) !== path.normalize(absFile)
              ) {
                return {
                  errors: [
                    {
                      text: `Import '${args.path}' via polyapi, not from another file.`,
                    },
                  ],
                };
              }
              return { path: args.path, external: true };
            }

            if (
              isReactFamilySpecifier(args.path) &&
              !isSupportedReactSpecifier(args.path)
            ) {
              return {
                errors: [
                  { text: unsupportedReactSpecifierError(args.path) },
                ],
              };
            }

            npmSpecifiers.add(args.path);
            return { path: args.path, external: true };
          });
        },
      },
    ],
  });

  if (result.errors.length) {
    throw new Error(result.errors.map((err) => err.text).join('\n'));
  }

  const code = result.outputFiles?.[0]?.text;
  if (!code) {
    throw new Error(`esbuild produced no output for ${absFile}`);
  }

  for (const spec of collectNpmSpecifiersFromSource(code, 'component.js')) {
    assertSupportedReactSpecifier(spec);
  }

  return {
    sourceCode,
    code,
    typeDeclarations,
    imports: uniquePreserve(resolvedPoly.imports),
    internalDependencies: resolvedPoly.internalDependencies,
    npmSpecifiers: uniquePreserve([...npmSpecifiers]),
  };
};

const esbuildLoaderForFile = (filePath: string): esbuild.Loader => {
  switch (path.extname(filePath).toLowerCase()) {
    case '.tsx':
      return 'tsx';
    case '.jsx':
      return 'jsx';
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'js';
    default:
      return 'ts';
  }
};

const readVersionFromPackageJson = (
  pkgJsonPath: string,
): string | undefined => {
  try {
    const json = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
      version?: string;
    };
    return json.version;
  } catch {
    return undefined;
  }
};

const findInstalledPackageJson = (
  pkg: string,
  resolveDir: string,
): string | undefined => {
  let dir = path.resolve(resolveDir);
  while (true) {
    const candidate = path.join(
      dir,
      'node_modules',
      ...pkg.split('/'),
      'package.json',
    );
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  try {
    return nodeRequire.resolve(`${pkg}/package.json`, { paths: [resolveDir] });
  } catch {
    // Many packages omit "./package.json" from "exports".
  }

  try {
    const entry = nodeRequire.resolve(pkg, { paths: [resolveDir] });
    let current = path.dirname(entry);
    while (true) {
      const candidate = path.join(current, 'package.json');
      if (fs.existsSync(candidate)) {
        try {
          const json = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
            name?: string;
          };
          if (!json.name || json.name === pkg) return candidate;
        } catch {
          // keep walking
        }
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    // ignore
  }

  return undefined;
};

export const readPackageVersion = (pkg: string, resolveDir: string): string => {
  const pkgJsonPath = findInstalledPackageJson(pkg, resolveDir);
  const version = pkgJsonPath
    ? readVersionFromPackageJson(pkgJsonPath)
    : undefined;
  if (version) return version;
  throw new Error(
    `Unable to resolve version for npm package '${pkg}' from ${resolveDir}`,
  );
};
