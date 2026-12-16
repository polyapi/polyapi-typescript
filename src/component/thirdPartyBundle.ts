import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as esbuild from 'esbuild';
import { rewriteNpmImportsToVendor, vendorExportName } from './compile';
import { isPolyApiSpecifier, isReactFamilySpecifier } from './types';

export type ThirdPartyBundleResult = {
  packages: string[];
  code: string;
  bytes: Buffer;
  hash: string;
};

export const readThirdPartyDependencies = (projectRoot: string): string[] => {
  const pkgPath = path.join(projectRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return [];
  const raw = fs.readFileSync(pkgPath, 'utf8');
  const json = JSON.parse(raw) as {
    dependencies?: Record<string, string>;
  };
  if (!json.dependencies || typeof json.dependencies !== 'object') {
    return [];
  }
  return Object.keys(json.dependencies)
    .filter(
      (pkg) => !isReactFamilySpecifier(pkg) && !isPolyApiSpecifier(pkg),
    )
    .sort();
};

export const buildThirdPartyEntry = (packages: string[]): string => {
  const sorted = [...new Set(packages)].sort();
  const lines: string[] = [];
  const exports: string[] = [];
  const usedNames = new Map<string, string>();
  for (const pkg of sorted) {
    const exportName = vendorExportName(pkg);
    const prev = usedNames.get(exportName);
    if (prev && prev !== pkg) {
      throw new Error(
        `Third-party package export name collision between "${prev}" and "${pkg}" (${exportName}).`,
      );
    }
    usedNames.set(exportName, pkg);
    lines.push(`import * as ${exportName} from ${JSON.stringify(pkg)};`);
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
  projectRoot: string,
): Promise<ThirdPartyBundleResult | null> => {
  const packages = readThirdPartyDependencies(projectRoot);
  if (!packages.length) return null;

  const entry = buildThirdPartyEntry(packages);
  const result = await esbuild.build({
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
            if (
              isReactFamilySpecifier(args.path) ||
              isPolyApiSpecifier(args.path)
            ) {
              return { path: args.path, external: true };
            }
            return undefined;
          });
        },
      },
    ],
  });

  if (result.errors.length) {
    throw new Error(result.errors.map((err) => err.text).join('\n'));
  }

  const output = result.outputFiles?.[0]?.text;
  if (!output) {
    throw new Error('esbuild produced no output for third-party bundle.');
  }

  const code = rewriteNpmImportsToVendor(output, { includeThirdParty: false });
  const bytes = Buffer.from(code, 'utf8');
  const hash = sha256Hex(bytes);

  return { packages, code, bytes, hash };
};
