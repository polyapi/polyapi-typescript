/// <reference types="jest" />
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as api from '../src/api';
import { generateFunctionsTSDeclarationFile } from '../src/commands/generate/types';
import {
  appendInferredPropsType,
  compileComponentFile,
  findBareNpmSpecifiersInCode,
  readPackageVersion,
  uniquePreserve,
} from '../src/component/compile';
import { Specification } from '../src/types';
import * as utils from '../src/utils';
import {
  assertComponentIdentifiers,
  componentContextError,
  componentNameError,
} from '../src/component/identifiers';
import {
  extraVendorSpecifiers,
  reactFamilyMismatchWarnings,
} from '../src/component/instanceVendor';
import {
  componentIdFromSpecs,
  publishComponents,
} from '../src/component/publish';

const writePackage = (
  root: string,
  name: string,
  version: string,
  files: Record<string, string>,
) => {
  const pkgDir = path.join(root, 'node_modules', ...name.split('/'));
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name,
      version,
      types: 'index.d.ts',
      exports: {
        '.': { types: './index.d.ts', default: './index.js' },
        './jsx-runtime': {
          types: './jsx-runtime.d.ts',
          default: './jsx-runtime.js',
        },
      },
    }),
  );
  for (const [file, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(pkgDir, file), contents);
  }
};

const installResolveFixtures = (root: string) => {
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      devDependencies: {
        react: '18.3.1',
        'react-dom': '18.3.1',
      },
    }),
  );
  writePackage(root, 'react', '18.3.1', {
    'index.d.ts': `export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T;
declare const React: { useMemo: typeof useMemo };
export default React;
`,
    'jsx-runtime.d.ts': `export namespace JSX {
  interface Element {}
  interface IntrinsicElements {
    [elemName: string]: any;
  }
}
export function jsx(type: any, props: any, key?: string): JSX.Element;
export function jsxs(type: any, props: any, key?: string): JSX.Element;
`,
    'index.js': 'export {};\n',
    'jsx-runtime.js': 'export {};\n',
  });
  writePackage(root, 'react-dom', '18.3.1', {
    'index.d.ts': 'export {};\n',
    'index.js': 'export {};\n',
  });
  writePackage(root, 'lodash', '4.18.1', {
    'index.d.ts': `export function toUpper(value: string): string;
declare const _: { toUpper: typeof toUpper };
export default _;
`,
    'index.js': 'export {};\n',
  });
  writePackage(root, 'chalk', '4.1.2', {
    'index.d.ts': 'export {};\n',
    'index.js': 'export {};\n',
  });
  writePackage(root, 'polyapi', '0.0.0', {
    'index.d.ts': 'declare const poly: any;\nexport default poly;\n',
    'index.js': 'export default {};\n',
  });
};

const ORDERS_CREATE_ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const LIST_FUNCTIONS_ID = '5ab5cbad-a3fc-4530-997d-ddea0597ae10';

const polySpec = (
  type: Specification['type'],
  contextName: string,
  id = `fn-${contextName.replace(/\./g, '-')}`,
): Specification =>
  ({
    id,
    type,
    name: contextName.split('.').pop() || contextName,
    context: contextName.split('.').slice(0, -1).join('.'),
    contextName,
    visibilityMetadata: { visibility: 'ENVIRONMENT' },
  }) as Specification;

const POLY_SPECS = [
  polySpec('componentFunction', 'myapp.Button'),
  polySpec('componentFunction', 'myapp.polySession'),
  polySpec('serverFunction', 'orders.create', ORDERS_CREATE_ID),
  polySpec('apiFunction', 'OOB.polyapi.serverFunctions.list', LIST_FUNCTIONS_ID),
];

const npmImportPattern = (pkg: string) =>
  new RegExp(
    String.raw`(?:from|import)\s*(?:\(\s*)?['"]${pkg.replace(
      /[.*+?^${}()|[\]\\]/g,
      '\\$&',
    )}['"]`,
  );

const extraPackages = (specifiers: string[]) =>
  uniquePreserve(extraVendorSpecifiers(uniquePreserve(specifiers)));

describe('component compile', () => {
  let tmp: string;
  let npmResolveDir: string;

  const writeComponents = (files: Record<string, string>) => {
    for (const [rel, contents] of Object.entries(files)) {
      const abs = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, contents);
    }
  };

  const compileFile = (file: string) =>
    compileComponentFile(path.join(tmp, file), {
      projectRoot: tmp,
      npmResolveDir,
    });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-components-'));
    npmResolveDir = tmp;
    installResolveFixtures(tmp);
    jest.spyOn(utils, 'getCachedSpecs').mockReturnValue(POLY_SPECS);
    jest.spyOn(utils, 'writeCachedSpecs').mockImplementation(() => undefined);
    jest.spyOn(api, 'getSpecs').mockResolvedValue(POLY_SPECS);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('a relative component import is rejected', async () => {
    writeComponents({
      'src/App.tsx': `import React from 'react';
import { Button } from './Button';

export const App = () => <Button label="hello" />;
`,
      'src/Button.tsx': `import React from 'react';
export const Button = ({ label }: { label: string }) => <button>{label}</button>;
`,
    });

    await expect(
      compileFile('src/App.tsx'),
    ).rejects.toThrow(
      /Import '\.\/Button' via polyapi, not from another file/,
    );
  });

  test('poly.myapp.Button becomes a poly import and does not publish the other file', async () => {
    const appSource = `import React from 'react';
import poly from 'polyapi';

export const App = () => {
  const label = React.useMemo(() => 'hello', []);
  return <poly.myapp.Button label={label} />;
};
`;
    writeComponents({
      'src/App.tsx': appSource,
    });

    const root = await compileFile('src/App.tsx');

    expect(root).toMatchObject({
      sourceCode: appSource,
      imports: ['myapp.Button'],
      internalDependencies: {
        componentFunction: [{ path: 'myapp.Button', id: 'fn-myapp-Button' }],
      },
    });
    expect(root.sourceCode).toContain("from 'polyapi'");
    expect(extraPackages(root.npmSpecifiers)).toEqual([]);
    expect(root.code).not.toContain('poly:vendor');
    expect(root.code).toContain('poly:myapp.Button');
    expect(root.code).not.toContain('poly:app-vendor');
    expect(root.code).toMatch(npmImportPattern('react'));
    expect(root.code).not.toMatch(npmImportPattern('polyapi'));
    expect(findBareNpmSpecifiersInCode(root.code)).toEqual([]);
  });

  test('a component module member is imported as that module', async () => {
    writeComponents({
      'src/App.tsx': `import React from 'react';
import poly from 'polyapi';

export const App = () => {
  const signIn = () => poly.myapp.polySession.createPolySession('key');
  return <button onClick={signIn}>Sign in</button>;
};
`,
    });

    const root = await compileFile('src/App.tsx');

    expect(root.imports).toEqual(['myapp.polySession']);
    expect(root.internalDependencies).toEqual({
      componentFunction: [{ path: 'myapp.polySession', id: 'fn-myapp-polySession' }],
    });
    expect(root.code).toContain('poly:myapp.polySession');
    expect(root.code).toContain('createPolySession');
  });

  test('a server function is resolved and is not a downloaded import', async () => {
    writeComponents({
      'src/App.tsx': `import React from 'react';
import poly from 'polyapi';

export const App = () => {
  const run = () => poly.orders.create();
  return <poly.myapp.Button label="go" onClick={run} />;
};
`,
    });

    const root = await compileFile('src/App.tsx');

    expect(root.imports).toEqual(['myapp.Button']);
    expect(root.internalDependencies).toEqual({
      componentFunction: [{ path: 'myapp.Button', id: 'fn-myapp-Button' }],
      serverFunction: [{ path: 'orders.create', id: ORDERS_CREATE_ID }],
    });
    expect(root.code).toContain('poly:myapp.Button');
    expect(root.code).toContain('orders.create');
    expect(root.code).toContain(
      `/api/functions/server/${ORDERS_CREATE_ID}/execute`,
    );
    expect(root.code).not.toContain('/api/functions/server/orders.create/');
    expect(root.code).not.toMatch(npmImportPattern('polyapi'));
    expect(root.internalDependencies?.componentFunction?.map((dep) => dep.path)).not.toContain(
      'orders.create',
    );
    expect(extraPackages(root.npmSpecifiers)).toEqual([]);
  });

  test('a public server function is stored as publicServerFunction', async () => {
    const specs = [
      polySpec('componentFunction', 'myapp.Button'),
      {
        ...polySpec('serverFunction', 'orders.create', ORDERS_CREATE_ID),
        visibilityMetadata: {
          visibility: 'PUBLIC',
          foreignTenantName: 'acme',
          foreignEnvironmentName: 'prod',
        },
      },
    ] as Specification[];
    jest.spyOn(utils, 'getCachedSpecs').mockReturnValue(specs);
    jest.spyOn(api, 'getSpecs').mockResolvedValue(specs);
    writeComponents({
      'src/App.tsx': `import React from 'react';
import poly from 'polyapi';

export const App = () => {
  const run = () => poly.orders.create();
  return <poly.myapp.Button label="go" onClick={run} />;
};
`,
    });

    const root = await compileFile('src/App.tsx');

    expect(root.internalDependencies).toEqual({
      componentFunction: [{ path: 'myapp.Button', id: 'fn-myapp-Button' }],
      publicServerFunction: [
        {
          path: 'orders.create',
          id: ORDERS_CREATE_ID,
          tenantName: 'acme',
          environmentName: 'prod',
        },
      ],
    });
  });

  test('an api function executes on the current origin', async () => {
    writeComponents({
      'src/App.tsx': `import React from 'react';
import poly from 'polyapi';

export const App = () => {
  const run = () => poly.OOB.polyapi.serverFunctions.list('http://localhost:8000', 'key');
  return <button onClick={run}>List</button>;
};
`,
    });

    const root = await compileFile('src/App.tsx');

    expect(root.imports).toEqual([]);
    expect(root.internalDependencies).toEqual({
      apiFunction: [
        { path: 'OOB.polyapi.serverFunctions.list', id: LIST_FUNCTIONS_ID },
      ],
    });
    expect(root.internalDependencies).not.toHaveProperty('componentFunction');
    expect(root.code).toContain(
      `/api/functions/api/${LIST_FUNCTIONS_ID}/execute`,
    );
    expect(root.code).not.toContain(
      '/api/functions/api/OOB.polyapi.serverFunctions.list/',
    );
    expect(root.code).not.toMatch(npmImportPattern('polyapi'));
    expect(extraPackages(root.npmSpecifiers)).toEqual([]);
  });

  test('an unknown poly path fails compilation', async () => {
    writeComponents({
      'src/App.tsx': `import React from 'react';
import poly from 'polyapi';

export const App = () => <poly.missing.Thing />;
`,
    });

    await expect(compileFile('src/App.tsx')).rejects.toThrow(
      /Cannot resolve poly imports:[\s\S]*'missing\.Thing'[\s\S]*Publish each missing function or component so it is listed in \/specs, then upload this component again\./,
    );
  });

  test('a react-only file keeps standard bare react imports without poly:vendor', async () => {
    writeComponents({
      'src/App.tsx': `import React from 'react';
export const App = () => <div>hello</div>;
`,
    });

    const root = await compileFile('src/App.tsx');

    expect(root.code).not.toContain('poly:vendor');
    expect(root.code).not.toContain('poly:app-vendor');
    expect(root.code).toMatch(npmImportPattern('react/jsx-runtime'));
    expect(root.internalDependencies).toBeNull();
    expect(extraPackages(root.npmSpecifiers)).toEqual([]);
    expect(findBareNpmSpecifiersInCode(root.code)).toEqual([]);
  });

  test('keeps third-party package imports and react imports as bare ESM specifiers', async () => {
    writeComponents({
      'src/App.tsx': `import React from 'react';
import _ from 'lodash';
export const App = () => <div>{_.toUpper('hello')}</div>;
`,
    });

    const compiled = await compileFile('src/App.tsx');
    const extra = extraPackages(compiled.npmSpecifiers);

    expect(extra).toEqual(['lodash']);
    expect(compiled.code).not.toContain('poly:vendor');
    expect(compiled.code).not.toContain('poly:third-party');
    expect(compiled.code).not.toContain('poly:app-vendor');
    expect(compiled.code).toMatch(npmImportPattern('lodash'));
    expect(compiled.code).toMatch(npmImportPattern('react/jsx-runtime'));
    expect(findBareNpmSpecifiersInCode(compiled.code)).toEqual(['lodash']);
  });

  test('publishes a component with bare third-party imports without failing on extraVendorSpecifiers', async () => {
    writeComponents({
      'src/App.tsx': `import React from 'react';
import _ from 'lodash';
export const App = () => <div>{_.toUpper('hello')}</div>;
`,
    });
    jest.spyOn(api, 'getPolyVendor').mockResolvedValue({
      hash: 'vendor-hash',
      url: '/functions/vendor',
      packages: {
        react: '18.3.1',
        'react-dom': '18.3.1',
        'react/jsx-runtime': '18.3.1',
      },
    });
    const save = jest
      .spyOn(api, 'createOrUpdateComponentFunction')
      .mockResolvedValue({
        id: 'comp-1',
        name: 'App',
        context: 'myapp',
      } as any);

    const published = await publishComponents({
      context: 'myapp',
      name: 'App',
      file: 'src/App.tsx',
      projectRoot: tmp,
      npmResolveDir,
    });

    expect(published.components).toHaveLength(1);
    expect(save).toHaveBeenCalledTimes(1);
    const body = save.mock.calls[0][0];
    expect(body.code).not.toContain('poly:vendor');
    expect(body.code).not.toContain('poly:third-party');
    expect(body.code).toMatch(npmImportPattern('lodash'));
    expect(body.typeDeclarations).toContain('export declare const App:');
  });

  test('tracks unused npm imports that esbuild tree-shakes without leaving bare imports', async () => {
    writeComponents({
      'src/Button.tsx': `import React from 'react';
import _ from 'lodash';
import * as chalk from 'chalk';

export const Button = ({ label }: { label: string }) => {
  return <button className="updated">{label}</button>;
};
`,
    });

    const compiled = await compileFile('src/Button.tsx');
    const extra = extraPackages(compiled.npmSpecifiers);

    expect(extra).toEqual(['lodash', 'chalk']);
    expect(compiled.code).not.toContain('poly:vendor');
    expect(compiled.code).not.toContain('poly:third-party');
    expect(findBareNpmSpecifiersInCode(compiled.code)).toEqual([]);
  });

  test('rejects unsupported react and react-dom subpaths in static, export-from, and dynamic imports', async () => {
    for (const [label, source, badSpec] of [
      [
        'static import',
        `import { renderToString } from 'react-dom/server.node';\nexport const App = () => renderToString(null);\n`,
        'react-dom/server.node',
      ],
      [
        'export-from',
        `export { act } from 'react-dom/test-utils';\n`,
        'react-dom/test-utils',
      ],
      [
        'dynamic import',
        `export const load = () => import('react-dom/profiling');\n`,
        'react-dom/profiling',
      ],
      [
        'react/package.json',
        `import pkg from 'react/package.json';\nexport const App = () => pkg;\n`,
        'react/package.json',
      ],
      [
        'react/jsx-dev-runtime',
        `import { jsxDEV } from 'react/jsx-dev-runtime';\nexport const App = () => jsxDEV;\n`,
        'react/jsx-dev-runtime',
      ],
    ] as const) {
      writeComponents({ 'src/BadReact.tsx': source });
      await expect(compileFile('src/BadReact.tsx')).rejects.toThrow(
        new RegExp(
          `${badSpec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*react-dom/server\\.browser`,
        ),
      );
      expect(label).toBeTruthy();
    }
  });

  test('keeps all supported react and react-dom subpaths as bare imports', async () => {
    writeComponents({
      'src/react-dom-subpaths.d.ts': [
        'declare module "react-dom/client" { export const createRoot: unknown; }',
        'declare module "react-dom/server" { export const renderToString: unknown; }',
        'declare module "react-dom/server.browser" { export const renderToReadableStream: unknown; }',
      ].join('\n'),
      'src/AllReact.tsx': [
        '/// <reference path="./react-dom-subpaths.d.ts" />',
        'import React from "react";',
        'import { jsx } from "react/jsx-runtime";',
        'import ReactDOM from "react-dom";',
        'import { createRoot } from "react-dom/client";',
        'import { renderToString } from "react-dom/server";',
        'import { renderToReadableStream } from "react-dom/server.browser";',
        'export const all = [React, jsx, ReactDOM, createRoot, renderToString, renderToReadableStream];',
      ].join('\n'),
    });

    const compiled = await compileFile('src/AllReact.tsx');
    expect(compiled.code).not.toContain('poly:vendor');
    expect(compiled.code).not.toContain('poly:third-party');
    expect(compiled.code).toMatch(npmImportPattern('react'));
    expect(compiled.code).toMatch(npmImportPattern('react/jsx-runtime'));
    expect(compiled.code).toMatch(npmImportPattern('react-dom'));
    expect(compiled.code).toMatch(npmImportPattern('react-dom/client'));
    expect(compiled.code).toMatch(npmImportPattern('react-dom/server'));
    expect(compiled.code).toMatch(npmImportPattern('react-dom/server.browser'));
    expect(findBareNpmSpecifiersInCode(compiled.code)).toEqual([]);
  });

  test('allows side-effect-only third-party imports as bare imports', async () => {
    writeComponents({
      'src/SideEffect.tsx': `import React from 'react';
import 'lodash';
export const App = () => <div>hello</div>;
`,
    });

    const compiled = await compileFile('src/SideEffect.tsx');
    expect(compiled.code).not.toContain('poly:third-party');
    expect(compiled.code).toMatch(/import\s+["']lodash["']/);
    expect(findBareNpmSpecifiersInCode(compiled.code)).toEqual(['lodash']);
  });

  test('undeclared identifier fails typecheck', async () => {
    writeComponents({
      'src/App.tsx': `import React from 'react';

export const App = () => {
  const label = _.toUpper('hello');
  return <div>{label}</div>;
};
`,
    });

    await expect(
      compileFile('src/App.tsx'),
    ).rejects.toThrow(/Cannot find name '_'/);
  });

  test('window typechecks even when project tsconfig omits DOM', async () => {
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'es2021',
          lib: ['es2021'],
          jsx: 'react-jsx',
        },
      }),
    );
    const source = `import React from 'react';

export const App = () => {
  const width = window.innerWidth;
  return <div>{width}</div>;
};
`;
    writeComponents({ 'src/App.tsx': source });

    const compiled = await compileFile('src/App.tsx');

    expect(compiled.sourceCode).toContain('window.innerWidth');
  });
});

describe('readPackageVersion', () => {
  test('reads version when exports omit package.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-pkg-version-'));
    try {
      const pkgDir = path.join(dir, 'node_modules', 'blocked-pkg');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({
          name: 'blocked-pkg',
          version: '9.9.9',
          exports: { '.': './index.js' },
        }),
      );
      fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export default {};\n');

      expect(readPackageVersion('blocked-pkg', dir)).toBe('9.9.9');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('component identifiers', () => {
  test('rejects a hyphenated filename the API would reject', () => {
    expect(componentNameError('nav-bar')).toMatch(/nav-bar/);
    expect(componentNameError('navBar')).toBeUndefined();
    expect(componentNameError('nav_bar')).toBeUndefined();
    expect(componentNameError('_nav')).toBeUndefined();
    expect(componentNameError('123nav')).toMatch(/123nav/);
    expect(() =>
      assertComponentIdentifiers([
        { name: 'nav-bar', context: 'myapp', file: 'src/nav-bar.tsx' },
      ]),
    ).toThrow(/src\/nav-bar\.tsx/);
  });

  test('rejects a context the API would reject', () => {
    expect(componentContextError('')).toBeUndefined();
    expect(componentContextError('myapp.nav')).toBeUndefined();
    expect(componentContextError('my-app')).toMatch(/my-app/);
    expect(() =>
      assertComponentIdentifiers([
        { name: 'App', context: 'my-app', file: 'src/App.tsx' },
      ]),
    ).toThrow(/my-app/);
  });
});

describe('component visibility', () => {
  test('reads a component id from specs and ignores other types', () => {
    const specs = [
      polySpec('serverFunction', 'myapp.Button', 'server-id'),
      polySpec('componentFunction', 'myapp.Button', 'component-id'),
    ];
    expect(componentIdFromSpecs(specs, 'myapp.Button')).toBe('component-id');
    expect(componentIdFromSpecs(specs, 'myapp.Missing')).toBeNull();
  });
});

describe('reactFamilyMismatchWarnings', () => {
  let npmResolveDir: string;

  beforeEach(() => {
    npmResolveDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'poly-react-versions-'),
    );
    installResolveFixtures(npmResolveDir);
  });

  afterEach(() => {
    fs.rmSync(npmResolveDir, { recursive: true, force: true });
  });

  test('is silent when resolved versions match the instance', () => {
    expect(
      reactFamilyMismatchWarnings(
        {
          react: '18.3.1',
          'react-dom': '18.3.1',
          'react/jsx-runtime': '18.3.1',
        },
        npmResolveDir,
      ),
    ).toEqual([]);
  });

  test('warns when instance react does not match the project', () => {
    const warnings = reactFamilyMismatchWarnings(
      {
        react: '16.14.0',
        'react-dom': '16.14.0',
        'react/jsx-runtime': '16.14.0',
      },
      npmResolveDir,
    ).join('\n');

    expect(warnings).toMatch(/16\.14\.0/);
    expect(warnings).toMatch(/18\.3\.1/);
  });
});

describe('component sdk types', () => {
  test('emits a component function as a value on its context', async () => {
    const libPath = fs.mkdtempSync(
      path.join(os.tmpdir(), 'poly-component-types-'),
    );
    jest
      .spyOn(utils, 'loadTemplate')
      .mockImplementation((fileName: string) =>
        fs.readFileSync(
          path.join(process.cwd(), 'templates', fileName),
          'utf8',
        ),
      );
    try {
      await generateFunctionsTSDeclarationFile(libPath, [
        polySpec('componentFunction', 'myapp.Button'),
      ]);
      const context = fs.readFileSync(path.join(libPath, 'myapp.d.ts'), 'utf8');
      const root = fs.readFileSync(path.join(libPath, 'default.d.ts'), 'utf8');

      expect(context).toContain('Button: any');
      expect(root).toContain('myapp: Myapp');
      expect(context).not.toContain('Button(');
    } finally {
      jest.restoreAllMocks();
      fs.rmSync(libPath, { recursive: true, force: true });
    }
  });

  test('writes component .d.ts files, intersects matching value exports, and handles module-only exports', async () => {
    const libPath = fs.mkdtempSync(
      path.join(os.tmpdir(), 'poly-component-types-'),
    );
    jest
      .spyOn(utils, 'loadTemplate')
      .mockImplementation((fileName: string) =>
        fs.readFileSync(
          path.join(process.cwd(), 'templates', fileName),
          'utf8',
        ),
      );
    try {
      const buttonDts = [
        "import React from 'react';",
        'export declare const Button: ({ label }: { label: string }) => React.JSX.Element;',
      ].join('\n');
      const themeDts = [
        "import React from 'react';",
        "export type ThemeMode = 'mint' | 'amber';",
        'export declare const DemoThemeProvider: ({ children }: { children: React.ReactNode }) => React.JSX.Element;',
        'export declare const useDemoTheme: () => { theme: ThemeMode; toggleTheme: () => void };',
      ].join('\n');
      const sessionDts = [
        "import type { schemas } from 'polyapi';",
        'export declare const getUser: () => Promise<schemas.User | null>;',
      ].join('\n');
      const typeOnlyNameDts = [
        'export type Card = { title: string };',
        'export declare const renderCard: (card: Card) => string;',
      ].join('\n');
      const genericDts = [
        'export type SelectProps<T extends string = string> = { value: T; options: T[] };',
        'export declare const Select: <T extends string>(props: SelectProps<T>) => null;',
      ].join('\n');

      const componentSpec = (polyPath: string, typeDeclarations: string) =>
        ({
          ...polySpec('componentFunction', polyPath),
          typeDeclarations,
        }) as any;

      await generateFunctionsTSDeclarationFile(libPath, [
        componentSpec('myapp.Button', buttonDts),
        componentSpec('myapp.DemoThemeContext', themeDts),
        componentSpec('myapp.polySession', sessionDts),
        componentSpec('myapp.Card', typeOnlyNameDts),
        componentSpec('myapp.Select', genericDts),
      ]);

      const context = fs.readFileSync(path.join(libPath, 'myapp.d.ts'), 'utf8');
      expect(context).toContain(
        "Button: typeof import('./components/myapp.Button').Button & typeof import('./components/myapp.Button');",
      );
      expect(context).toContain(
        "DemoThemeContext: typeof import('./components/myapp.DemoThemeContext');",
      );
      expect(context).not.toContain('DemoThemeContext).DemoThemeContext');
      expect(context).toContain(
        "Card: typeof import('./components/myapp.Card');",
      );
      expect(context).not.toContain('Card).Card');
      expect(context).toContain('namespace myapp {');
      expect(context).toContain(
        "export type ThemeMode = import('./components/myapp.DemoThemeContext').ThemeMode;",
      );
      expect(context).toContain(
        "export type SelectProps<T extends string = string> = import('./components/myapp.Select').SelectProps<T>;",
      );

      const writtenSession = fs.readFileSync(
        path.join(libPath, 'components', 'myapp.polySession.d.ts'),
        'utf8',
      );
      expect(writtenSession).toContain("from '../index'");
      expect(writtenSession).not.toContain("from 'polyapi'");
      expect(context).toContain(
        "export type ButtonProps = import('./components/myapp.Button').ButtonProps;",
      );
      const writtenButton = fs.readFileSync(
        path.join(libPath, 'components', 'myapp.Button.d.ts'),
        'utf8',
      );
      expect(writtenButton).toContain(
        'export type ButtonProps = Parameters<typeof Button>[0];',
      );
    } finally {
      jest.restoreAllMocks();
      fs.rmSync(libPath, { recursive: true, force: true });
    }
  });

  test('appendInferredPropsType covers inline props, explicit props, FC, zero-arg, hooks, and module-only files', () => {
    const inlineButton = [
      "import React from 'react';",
      'export declare const Button: ({ label }: { label: string }) => React.JSX.Element;',
    ].join('\n');
    expect(appendInferredPropsType(inlineButton, 'Button')).toContain(
      'export type ButtonProps = Parameters<typeof Button>[0];',
    );

    const explicitProps = [
      "import React from 'react';",
      'export type ButtonProps = { label: string };',
      'export declare const Button: (props: ButtonProps) => React.JSX.Element;',
    ].join('\n');
    const explicitOut = appendInferredPropsType(explicitProps, 'Button');
    expect(explicitOut).toBe(explicitProps);

    const fcComponent = [
      "import React from 'react';",
      'export declare const Badge: React.FC<{ count: number }>;',
    ].join('\n');
    expect(appendInferredPropsType(fcComponent, 'Badge')).toContain(
      'export type BadgeProps = Parameters<typeof Badge>[0];',
    );

    const zeroArg = [
      "import React from 'react';",
      'export declare const ContextHooksDemo: () => React.JSX.Element;',
    ].join('\n');
    expect(appendInferredPropsType(zeroArg, 'ContextHooksDemo')).toBe(zeroArg);

    const primitiveHook =
      'export declare const useCounter: (initialValue?: number) => { count: number };';
    expect(appendInferredPropsType(primitiveHook, 'useCounter')).toBe(
      primitiveHook,
    );

    const optionsHook =
      'export declare const useFilter: (opts: { query: string }) => string[];';
    expect(appendInferredPropsType(optionsHook, 'useFilter')).toBe(optionsHook);

    const moduleOnly = [
      "import React from 'react';",
      "export type ThemeMode = 'mint' | 'amber';",
      'export declare const DemoThemeProvider: ({ children }: { children: React.ReactNode }) => React.JSX.Element;',
    ].join('\n');
    expect(appendInferredPropsType(moduleOnly, 'DemoThemeContext')).toBe(
      moduleOnly,
    );

    const fnDecl = [
      "import React from 'react';",
      'export declare function Card(props: { title: string }): React.JSX.Element;',
    ].join('\n');
    expect(appendInferredPropsType(fnDecl, 'Card')).toContain(
      'export type CardProps = Parameters<typeof Card>[0];',
    );
  });
});
