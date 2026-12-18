import { PolyInternalDependencies } from '../types/functions';

export type CompileResult = {
  sourceCode: string;
  code: string;
  imports: string[];
  internalDependencies: PolyInternalDependencies | null;
  npmSpecifiers: string[];
};

export const toPolyPath = (context: string, name: string) =>
  context ? `${context}.${name}` : name;

export const packageRoot = (specifier: string): string => {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/');
    if (!name) return specifier;
    return `${scope}/${name}`;
  }
  return specifier.split('/')[0];
};

export const SUPPORTED_REACT_SPECIFIERS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  'react-dom/server',
  'react-dom/server.browser',
] as const;

const SUPPORTED_REACT_SPECIFIER_SET = new Set<string>(
  SUPPORTED_REACT_SPECIFIERS,
);

export const isReactFamilyPackage = (pkg: string) =>
  pkg === 'react' || pkg === 'react-dom';

export const isReactFamilySpecifier = (specifier: string) =>
  isReactFamilyPackage(packageRoot(specifier));

export const isSupportedReactSpecifier = (specifier: string) =>
  SUPPORTED_REACT_SPECIFIER_SET.has(specifier);

export const unsupportedReactSpecifierError = (specifier: string) =>
  `Unsupported React specifier "${specifier}". Supported React specifiers are: ${SUPPORTED_REACT_SPECIFIERS.join(
    ', ',
  )}.`;

export const POLY_THIRD_PARTY = 'poly:third-party';

export const isRelativeSpecifier = (specifier: string) =>
  specifier.startsWith('./') || specifier.startsWith('../');

export const isPolySpecifier = (specifier: string) =>
  specifier.startsWith('poly:');

export const isPolyApiSpecifier = (specifier: string) =>
  packageRoot(specifier) === 'polyapi';

export const isBareNpmSpecifier = (specifier: string) => {
  if (!specifier) return false;
  if (isPolySpecifier(specifier)) return false;
  if (isRelativeSpecifier(specifier)) return false;
  if (specifier.startsWith('/')) return false;
  if (/^[a-zA-Z]:[\\/]/.test(specifier)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier)) return false;
  return true;
};
