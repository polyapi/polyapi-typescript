/// <reference types="jest" />
import fs from 'fs';
import os from 'os';
import path from 'path';
import shell from 'shelljs';
import * as api from '../src/api';
import * as http from '../src/http';
import {
  addCanopyV2Application,
  assertApplicationSubdomain,
  assertJoinedOriginLabel,
  buildCanopyV2ApplicationBody,
  parseApplicationRoots,
  resolveCanopyV2WriteConfig,
} from '../src/component/applications';
import {
  buildThirdPartyBundle,
  collectThirdPartySpecifiersForRoots,
  sha256Hex,
  THIRD_PARTY_BUNDLE_BROWSER_HINT,
} from '../src/component/thirdPartyBundle';
import { ComponentFunctionDetailsDto, Specification } from '../src/types';

describe('canopy-v2 application body', () => {
  test('sends roots and publicAccess inside config', () => {
    expect(
      buildCanopyV2ApplicationBody({
        name: 'demo',
        subdomain: 'demo',
        environmentSubdomain: 'dev',
        config: {
          roots: {
            '/': { component: 'myapp.App' },
            '/settings': { component: 'myapp.Settings' },
          },
          publicAccess: true,
        },
      }),
    ).toEqual({
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        roots: {
          '/': { component: 'myapp.App' },
          '/settings': { component: 'myapp.Settings' },
        },
        publicAccess: true,
      },
    });
  });

  test('omits config when an update changes neither roots nor publicAccess', () => {
    expect(
      buildCanopyV2ApplicationBody({
        name: 'Welcome App',
        subdomain: 'welcome',
        environmentSubdomain: 'develop',
      }),
    ).toEqual({
      name: 'Welcome App',
      version: 2,
      subdomain: 'welcome',
    });
  });

  test('parses repeatable path:component roots and requires "/"', () => {
    expect(
      parseApplicationRoots(['/:myapp.App', '/settings:myapp.Settings']),
    ).toEqual({
      '/': { component: 'myapp.App' },
      '/settings': { component: 'myapp.Settings' },
    });
    expect(() => parseApplicationRoots(['/settings:myapp.Settings'])).toThrow(
      /\//,
    );
    expect(() => parseApplicationRoots(['myapp.App'])).toThrow(/path/);
    expect(() =>
      parseApplicationRoots(['/:myapp.App', '/:myapp.Other']),
    ).toThrow(/more than once/);
  });

  test('replaces the roots map and keeps the stored publicAccess flag', () => {
    expect(
      resolveCanopyV2WriteConfig({
        creating: false,
        roots: { '/': { component: 'myapp.App' } },
        existingConfig: {
          publicAccess: true,
          roots: {
            '/': { component: 'myapp.Old', id: 'old-id' },
            '/settings': { component: 'myapp.Settings', id: 'settings-id' },
          },
        },
      }),
    ).toEqual({
      roots: { '/': { component: 'myapp.App' } },
      publicAccess: true,
    });
  });

  test('clears publicAccess and resends stored components without ids', () => {
    expect(
      resolveCanopyV2WriteConfig({
        creating: false,
        publicAccess: false,
        existingConfig: {
          publicAccess: true,
          roots: {
            '/': { component: 'myapp.App', id: 'root-id' },
          },
        },
      }),
    ).toEqual({
      roots: { '/': { component: 'myapp.App' } },
      publicAccess: false,
    });
  });

  test('defaults publicAccess to false when creating', () => {
    expect(
      resolveCanopyV2WriteConfig({
        creating: true,
        roots: { '/': { component: 'myapp.App' } },
      }),
    ).toEqual({
      roots: { '/': { component: 'myapp.App' } },
      publicAccess: false,
    });
    expect(() => resolveCanopyV2WriteConfig({ creating: true })).toThrow(
      /root at "\/"/,
    );
  });

  test('rejects a subdomain that does not match the server pattern', () => {
    expect(() => assertApplicationSubdomain('My App')).toThrow(/subdomain/);
    expect(() =>
      buildCanopyV2ApplicationBody({
        name: 'My App',
        subdomain: 'My App',
        environmentSubdomain: 'dev',
      }),
    ).toThrow(/subdomain/);
  });

  test('rejects an origin label that is not a DNS label', () => {
    expect(() =>
      assertJoinedOriginLabel('b'.repeat(30), 'a'.repeat(40)),
    ).toThrow(/DNS label/);
  });
});

const writeFixturePkg = (
  root: string,
  name: string,
  files: Record<string, string>,
) => {
  const pkgDir = path.join(root, 'node_modules', ...name.split('/'));
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', main: 'index.js', module: 'index.js' }),
  );
  for (const [file, contents] of Object.entries(files)) {
    const filePath = path.join(pkgDir, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents);
  }
};

const componentSpec = (
  contextName: string,
  id: string,
  deps: Array<{ path: string; id: string }> = [],
): Specification =>
  ({
    id,
    type: 'componentFunction',
    name: contextName.split('.').pop() || contextName,
    context: contextName.split('.').slice(0, -1).join('.'),
    contextName,
    internalDependencies: deps.length ? { componentFunction: deps } : null,
  }) as unknown as Specification;

const mockComponentGraph = (
  nodes: Record<
    string,
    {
      id: string;
      sourceCode: string;
      code?: string;
      deps?: Array<{ path: string; id: string }>;
    }
  >,
) => {
  const specs = Object.entries(nodes).map(([contextName, node]) =>
    componentSpec(contextName, node.id, node.deps),
  );
  jest.spyOn(api, 'getSpecs').mockResolvedValue(specs);
  const byId = new Map<string, ComponentFunctionDetailsDto>();
  for (const [contextName, node] of Object.entries(nodes)) {
    byId.set(node.id, {
      id: node.id,
      name: contextName.split('.').pop() || contextName,
      context: contextName.split('.').slice(0, -1).join('.'),
      sourceCode: node.sourceCode,
      code: node.code ?? '',
      internalDependencies: node.deps?.length
        ? { componentFunction: node.deps }
        : null,
    } as unknown as ComponentFunctionDetailsDto);
  }
  jest
    .spyOn(api, 'getComponentFunctionById')
    .mockImplementation(async (id: string) => {
      const found = byId.get(id);
      if (!found) throw new Error(`Missing mock component ${id}`);
      return found;
    });
};

describe('addCanopyV2Application', () => {
  const previousEnv = process.env;
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-app-'));
    process.env = {
      ...previousEnv,
      POLY_API_BASE_URL: 'http://localhost:8000',
      POLY_API_KEY: 'test-key',
    };
    jest.spyOn(api, 'getAuthData').mockResolvedValue({
      environment: { subdomain: 'dev' },
    } as Awaited<ReturnType<typeof api.getAuthData>>);
    jest.spyOn(api, 'getSpecs').mockResolvedValue([]);
    jest.spyOn(api, 'getApplication').mockResolvedValue({
      id: 'app-1',
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        publicAccess: false,
        roots: { '/': { component: 'myapp.App' } },
      },
    });
  });

  afterEach(() => {
    process.env = previousEnv;
    jest.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('patches the same subdomain and does not merge roots with the server', async () => {
    jest.spyOn(api, 'listApplications').mockResolvedValue([
      { id: 'app-1', name: 'demo', version: 2, subdomain: 'demo' },
    ]);
    jest.spyOn(api, 'getApplication').mockResolvedValue({
      id: 'app-1',
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        publicAccess: true,
        roots: {
          '/': { component: 'myapp.Old', id: 'old-id' },
          '/settings': { component: 'myapp.Settings', id: 'settings-id' },
        },
      },
    });
    const update = jest.spyOn(api, 'updateApplication').mockResolvedValue({
      id: 'app-1',
      name: 'demo',
    });
    const create = jest.spyOn(api, 'createApplication');

    const saved = await addCanopyV2Application({
      name: 'demo',
      roots: { '/': { component: 'myapp.App' } },
      projectRoot: tmp,
    });

    expect(saved.updating).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('app-1', {
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: true,
      },
    });
  });

  test('leaves roots and publicAccess unchanged when the update omits both', async () => {
    jest.spyOn(api, 'listApplications').mockResolvedValue([
      { id: 'app-1', name: 'demo', version: 2, subdomain: 'demo' },
    ]);
    const get = jest.spyOn(api, 'getApplication');
    const update = jest.spyOn(api, 'updateApplication').mockResolvedValue({
      id: 'app-1',
      name: 'Renamed',
    });

    await addCanopyV2Application({
      name: 'Renamed',
      subdomain: 'demo',
      projectRoot: tmp,
    });

    expect(get).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('app-1', {
      name: 'Renamed',
      version: 2,
      subdomain: 'demo',
    });
  });

  test('only react imports in reachable components => no upload-url and no thirdPartyBundleHash even if package.json has node deps', async () => {
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        dependencies: {
          react: '18.3.1',
          'react-dom': '18.3.1',
          polyapi: '0.28.9',
          'ts-node': '10.9.2',
          typescript: '6.0.3',
        },
      }),
    );
    mockComponentGraph({
      'myapp.App': {
        id: 'comp-app',
        sourceCode: "import React from 'react';\nexport const App = () => <div />;\n",
        code: 'import { react as __poly_react } from "poly:vendor";\nexport const App = () => null;\n',
      },
    });
    jest.spyOn(api, 'listApplications').mockResolvedValue([]);
    const create = jest.spyOn(api, 'createApplication').mockResolvedValue({
      id: 'app-react-only',
      name: 'demo',
    });
    const update = jest.spyOn(api, 'updateApplication');
    const mint = jest.spyOn(api, 'mintThirdPartyBundleUploadUrl');
    const upload = jest.spyOn(api, 'uploadThirdPartyBundle');

    const saved = await addCanopyV2Application({
      name: 'demo',
      roots: { '/': { component: 'myapp.App' } },
      projectRoot: tmp,
    });

    expect(saved.updating).toBe(false);
    expect(saved.thirdPartyBundleHash).toBeUndefined();
    expect(mint).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith({
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: false,
      },
    });
  });

  test('walks connected components, bundles root + subpath + devDependency imports, POSTs hash, PUTs without Authorization, PATCHes thirdPartyBundleHash', async () => {
    writeFixturePkg(tmp, 'lodash', {
      'index.js':
        'export const toUpper = (s) => String(s).toUpperCase();\nexport default { toUpper };\n',
      'debounce.js':
        'export default function debounce(fn) { return fn; }\n',
    });
    writeFixturePkg(tmp, 'clsx', {
      'index.js':
        'export default function clsx(...args) { return args.filter(Boolean).join(" "); }\n',
    });
    mockComponentGraph({
      'myapp.App': {
        id: 'comp-app',
        sourceCode:
          "import React from 'react';\nimport _ from 'lodash';\nimport poly from 'polyapi';\nexport const App = () => <poly.myapp.Child label={_.toUpper('hi')} />;\n",
        code:
          'import { react as __poly_react } from "poly:vendor";\nimport { lodash as __poly_lodash } from "poly:third-party";\nimport { Child } from "poly:myapp.Child";\n',
        deps: [{ path: 'myapp.Child', id: 'comp-child' }],
      },
      'myapp.Child': {
        id: 'comp-child',
        sourceCode:
          "import debounce from 'lodash/debounce';\nimport clsx from 'clsx';\nexport const Child = ({ label }) => debounce(() => clsx('a', label));\n",
        code:
          'import { clsx as __poly_clsx, lodashDebounce as __poly_lodashDebounce } from "poly:third-party";\n',
      },
    });

    jest.spyOn(api, 'listApplications').mockResolvedValue([
      { id: 'app-1', name: 'demo', version: 2, subdomain: 'demo' },
    ]);
    const postSpy = jest.spyOn(http, 'post').mockResolvedValue({
      status: 200,
      statusText: 'OK',
      headers: {},
      data: {
        status: 'upload_required',
        key: 'thirdPartyBundles/demo-dev/hash.js',
        uploadUrl: 'https://s3.example.test/thirdPartyBundles/demo-dev/hash.js?sig=1',
        method: 'PUT',
        headers: {
          'Content-Type': 'application/javascript',
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
        expiresIn: 300,
      },
    });
    const requestSpy = jest.spyOn(http, 'request').mockResolvedValue({
      status: 200,
      statusText: 'OK',
      headers: {},
      data: '',
    });
    const update = jest.spyOn(api, 'updateApplication').mockResolvedValue({
      id: 'app-1',
      name: 'demo',
    });

    const saved = await addCanopyV2Application({
      name: 'demo',
      roots: { '/': { component: 'myapp.App' } },
      publicAccess: false,
      projectRoot: tmp,
    });

    expect(saved.thirdPartyBundleHash).toMatch(/^[a-f0-9]{64}$/);

    // Verify POST upload-url
    expect(postSpy).toHaveBeenCalledTimes(1);
    const [mintUrl, mintBody, mintConfig] = postSpy.mock.calls[0];
    expect(mintUrl).toBe(
      'http://localhost:8000/applications/app-1/third-party-bundle/upload-url',
    );
    expect(mintBody).toEqual({ hash: saved.thirdPartyBundleHash });
    expect(mintConfig?.headers?.Authorization).toBe('Bearer test-key');

    // Verify S3 PUT with exact headers, raw JS bytes, and NO Authorization header
    expect(requestSpy).toHaveBeenCalledTimes(1);
    const putConfig = requestSpy.mock.calls[0][0];
    expect(putConfig.url).toBe(
      'https://s3.example.test/thirdPartyBundles/demo-dev/hash.js?sig=1',
    );
    expect(putConfig.method).toBe('PUT');
    expect(putConfig.skipGeneratedAuth).toBe(true);
    expect(putConfig.headers).toEqual({
      'Content-Type': 'application/javascript',
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
    expect(putConfig.headers).not.toHaveProperty('Authorization');
    expect(Buffer.isBuffer(putConfig.body)).toBe(true);
    const bundleText = (putConfig.body as Buffer).toString('utf8');
    expect(bundleText).toContain('lodash');
    expect(bundleText).toContain('lodashDebounce');
    expect(bundleText).toContain('clsx');
    expect(sha256Hex(putConfig.body as Buffer)).toBe(
      saved.thirdPartyBundleHash,
    );

    // Verify PATCH config sets thirdPartyBundleHash and no forbidden keys
    expect(update).toHaveBeenCalledWith('app-1', {
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: false,
        thirdPartyBundleHash: saved.thirdPartyBundleHash,
      },
    });
    const sentConfig = update.mock.calls[0][1].config as Record<string, unknown>;
    expect(sentConfig).not.toHaveProperty('vendorUrl');
    expect(sentConfig).not.toHaveProperty('vendorHash');
    expect(sentConfig).not.toHaveProperty('thirdPartyBundleUrl');
  });

  test('second publish with the same hash (status === exists) skips PUT', async () => {
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
    });
    mockComponentGraph({
      'myapp.App': {
        id: 'comp-app',
        sourceCode: "import _ from 'lodash';\nexport const App = () => _.toUpper('hi');\n",
        code: 'import { lodash as __poly_lodash } from "poly:third-party";\n',
      },
    });

    jest.spyOn(api, 'listApplications').mockResolvedValue([
      { id: 'app-1', name: 'demo', version: 2, subdomain: 'demo' },
    ]);
    const mint = jest
      .spyOn(api, 'mintThirdPartyBundleUploadUrl')
      .mockResolvedValueOnce({
        status: 'upload_required',
        key: 'thirdPartyBundles/demo-dev/h.js',
        uploadUrl: 'https://s3.example.test/put',
        method: 'PUT',
        headers: { 'Content-Type': 'application/javascript' },
      })
      .mockResolvedValueOnce({
        status: 'exists',
        key: 'thirdPartyBundles/demo-dev/h.js',
      });
    const upload = jest
      .spyOn(api, 'uploadThirdPartyBundle')
      .mockResolvedValue(undefined);
    const update = jest.spyOn(api, 'updateApplication').mockResolvedValue({
      id: 'app-1',
      name: 'demo',
    });

    const first = await addCanopyV2Application({
      name: 'demo',
      roots: { '/': { component: 'myapp.App' } },
      publicAccess: false,
      projectRoot: tmp,
    });
    const second = await addCanopyV2Application({
      name: 'demo',
      roots: { '/': { component: 'myapp.App' } },
      publicAccess: false,
      projectRoot: tmp,
    });

    expect(first.thirdPartyBundleHash).toBe(second.thirdPartyBundleHash);
    expect(mint).toHaveBeenCalledTimes(2);
    expect(mint).toHaveBeenNthCalledWith(1, 'app-1', first.thirdPartyBundleHash);
    expect(mint).toHaveBeenNthCalledWith(2, 'app-1', first.thirdPartyBundleHash);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith('app-1', {
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: false,
        thirdPartyBundleHash: first.thirdPartyBundleHash,
      },
    });
  });

  test('creating a new application with third-party imports creates app first, uploads bundle, then patches thirdPartyBundleHash', async () => {
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
    });
    mockComponentGraph({
      'myapp.App': {
        id: 'comp-app',
        sourceCode: "import _ from 'lodash';\nexport const App = () => _.toUpper('hi');\n",
        code: 'import { lodash as __poly_lodash } from "poly:third-party";\n',
      },
    });

    jest.spyOn(api, 'listApplications').mockResolvedValue([]);
    const create = jest.spyOn(api, 'createApplication').mockResolvedValue({
      id: 'new-app-1',
      name: 'demo',
    });
    const mint = jest
      .spyOn(api, 'mintThirdPartyBundleUploadUrl')
      .mockResolvedValue({
        status: 'upload_required',
        key: 'thirdPartyBundles/demo-dev/h.js',
        uploadUrl: 'https://s3.example.test/put',
        method: 'PUT',
        headers: { 'Content-Type': 'application/javascript' },
      });
    const upload = jest
      .spyOn(api, 'uploadThirdPartyBundle')
      .mockResolvedValue(undefined);
    const update = jest.spyOn(api, 'updateApplication').mockResolvedValue({
      id: 'new-app-1',
      name: 'demo',
    });

    const saved = await addCanopyV2Application({
      name: 'demo',
      roots: { '/': { component: 'myapp.App' } },
      projectRoot: tmp,
    });

    expect(saved.updating).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledWith('new-app-1', saved.thirdPartyBundleHash);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('new-app-1', {
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: false,
        thirdPartyBundleHash: saved.thirdPartyBundleHash,
      },
    });
  });

  test('503 from mint upload-url fails update publish without sending PATCH when third-party packages are needed', async () => {
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
    });
    mockComponentGraph({
      'myapp.App': {
        id: 'comp-app',
        sourceCode: "import _ from 'lodash';\nexport const App = () => _.toUpper('hi');\n",
        code: 'import { lodash as __poly_lodash } from "poly:third-party";\n',
      },
    });

    jest.spyOn(api, 'listApplications').mockResolvedValue([
      { id: 'app-1', name: 'demo', version: 2, subdomain: 'demo' },
    ]);
    jest.spyOn(api, 'getApplication').mockResolvedValue({
      id: 'app-1',
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        publicAccess: false,
        roots: { '/': { component: 'myapp.App' } },
        thirdPartyBundleHash: 'existing-hash-503',
      },
    });
    jest.spyOn(http, 'post').mockRejectedValue(
      new http.AxiosError('Request failed with status code 503', 'ERR_BAD_RESPONSE', undefined, undefined, {
        status: 503,
        statusText: 'Service Unavailable',
        data: { message: 'S3 bucket missing' },
        headers: {},
      }),
    );
    const upload = jest.spyOn(api, 'uploadThirdPartyBundle');
    const update = jest.spyOn(api, 'updateApplication');

    await expect(
      addCanopyV2Application({
        name: 'demo',
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: false,
        projectRoot: tmp,
      }),
    ).rejects.toThrow(
      /Third-party bundle could not be uploaded[\s\S]*S3 is not configured[\s\S]*lodash[\s\S]*not updated/,
    );

    expect(upload).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  test('404 from mint upload-url fails update publish without sending PATCH when third-party packages are needed', async () => {
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
    });
    mockComponentGraph({
      'myapp.App': {
        id: 'comp-app',
        sourceCode: "import _ from 'lodash';\nexport const App = () => _.toUpper('hi');\n",
        code: 'import { lodash as __poly_lodash } from "poly:third-party";\n',
      },
    });

    jest.spyOn(api, 'listApplications').mockResolvedValue([
      { id: 'app-1', name: 'demo', version: 2, subdomain: 'demo' },
    ]);
    jest.spyOn(api, 'getApplication').mockResolvedValue({
      id: 'app-1',
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        publicAccess: false,
        roots: { '/': { component: 'myapp.App' } },
        thirdPartyBundleHash: 'existing-hash-404',
      },
    });
    jest.spyOn(http, 'post').mockRejectedValue(
      new http.AxiosError('Request failed with status code 404', 'ERR_BAD_REQUEST', undefined, undefined, {
        status: 404,
        statusText: 'Not Found',
        data: { message: 'Cannot POST /applications/app-1/third-party-bundle/upload-url' },
        headers: {},
      }),
    );
    const upload = jest.spyOn(api, 'uploadThirdPartyBundle');
    const update = jest.spyOn(api, 'updateApplication');

    await expect(
      addCanopyV2Application({
        name: 'demo',
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: false,
        projectRoot: tmp,
      }),
    ).rejects.toThrow(
      /Third-party bundle could not be uploaded[\s\S]*lodash[\s\S]*not updated/,
    );

    expect(upload).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  test('503 from mint upload-url on create fails with message that app was created without bundle and skips second PATCH', async () => {
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
    });
    mockComponentGraph({
      'myapp.App': {
        id: 'comp-app',
        sourceCode: "import _ from 'lodash';\nexport const App = () => _.toUpper('hi');\n",
        code: 'import { lodash as __poly_lodash } from "poly:third-party";\n',
      },
    });

    jest.spyOn(api, 'listApplications').mockResolvedValue([]);
    const create = jest.spyOn(api, 'createApplication').mockResolvedValue({
      id: 'new-app-503',
      name: 'demo',
    });
    jest.spyOn(http, 'post').mockRejectedValue(
      new http.AxiosError('Request failed with status code 503', 'ERR_BAD_RESPONSE', undefined, undefined, {
        status: 503,
        statusText: 'Service Unavailable',
        data: { message: 'S3 bucket missing' },
        headers: {},
      }),
    );
    const upload = jest.spyOn(api, 'uploadThirdPartyBundle');
    const update = jest.spyOn(api, 'updateApplication');

    await expect(
      addCanopyV2Application({
        name: 'demo',
        roots: { '/': { component: 'myapp.App' } },
        projectRoot: tmp,
      }),
    ).rejects.toThrow(
      /was created without its third-party bundle[\s\S]*S3 is not configured[\s\S]*lodash[\s\S]*Re-run the publish to update it/,
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  test('clears a previously stored thirdPartyBundleHash when reachable components have no third-party imports', async () => {
    mockComponentGraph({
      'myapp.App': {
        id: 'comp-app',
        sourceCode: "import React from 'react';\nexport const App = () => <div />;\n",
        code: 'import React from "react";\nexport const App = () => null;\n',
      },
    });

    jest.spyOn(api, 'listApplications').mockResolvedValue([
      { id: 'app-1', name: 'demo', version: 2, subdomain: 'demo' },
    ]);
    jest.spyOn(api, 'getApplication').mockResolvedValue({
      id: 'app-1',
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        publicAccess: false,
        roots: { '/': { component: 'myapp.App' } },
        thirdPartyBundleHash: 'stale-hash-to-clear',
      },
    });
    const mint = jest.spyOn(api, 'mintThirdPartyBundleUploadUrl');
    const upload = jest.spyOn(api, 'uploadThirdPartyBundle');
    const update = jest.spyOn(api, 'updateApplication').mockResolvedValue({
      id: 'app-1',
      name: 'demo',
    });

    const saved = await addCanopyV2Application({
      name: 'demo',
      roots: { '/': { component: 'myapp.App' } },
      publicAccess: false,
      projectRoot: tmp,
    });

    expect(saved.thirdPartyBundleHash).toBeUndefined();
    expect(mint).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('app-1', {
      name: 'demo',
      version: 2,
      subdomain: 'demo',
      config: {
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: false,
      },
    });
    expect(update.mock.calls[0][1].config).not.toHaveProperty(
      'thirdPartyBundleHash',
    );
  });

  test('401/403 from mint upload-url propagates AxiosError like other app APIs', async () => {
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
    });
    mockComponentGraph({
      'myapp.App': {
        id: 'comp-app',
        sourceCode: "import _ from 'lodash';\nexport const App = () => _.toUpper('hi');\n",
        code: 'import { lodash as __poly_lodash } from "poly:third-party";\n',
      },
    });

    jest.spyOn(api, 'listApplications').mockResolvedValue([
      { id: 'app-1', name: 'demo', version: 2, subdomain: 'demo' },
    ]);
    const forbidden = new http.AxiosError(
      'Request failed with status code 403',
      'ERR_BAD_REQUEST',
      undefined,
      undefined,
      {
        status: 403,
        statusText: 'Forbidden',
        data: { message: 'Forbidden resource' },
        headers: {},
      },
    );
    jest.spyOn(http, 'post').mockRejectedValue(forbidden);

    await expect(
      addCanopyV2Application({
        name: 'demo',
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: false,
        projectRoot: tmp,
      }),
    ).rejects.toBe(forbidden);
  });

  test('non-2xx from S3 PUT fails publish and does not patch thirdPartyBundleHash', async () => {
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
    });
    mockComponentGraph({
      'myapp.App': {
        id: 'comp-app',
        sourceCode: "import _ from 'lodash';\nexport const App = () => _.toUpper('hi');\n",
        code: 'import { lodash as __poly_lodash } from "poly:third-party";\n',
      },
    });

    jest.spyOn(api, 'listApplications').mockResolvedValue([
      { id: 'app-1', name: 'demo', version: 2, subdomain: 'demo' },
    ]);
    jest.spyOn(api, 'mintThirdPartyBundleUploadUrl').mockResolvedValue({
      status: 'upload_required',
      key: 'thirdPartyBundles/demo-dev/h.js',
      uploadUrl: 'https://s3.example.test/put',
      method: 'PUT',
      headers: { 'Content-Type': 'application/javascript' },
    });
    jest.spyOn(http, 'request').mockRejectedValue(
      new http.AxiosError('Request failed with status code 403', 'ERR_BAD_REQUEST', undefined, undefined, {
        status: 403,
        statusText: 'Forbidden',
        data: 'SignatureDoesNotMatch',
        headers: {},
      }),
    );
    const update = jest.spyOn(api, 'updateApplication');

    await expect(
      addCanopyV2Application({
        name: 'demo',
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: false,
        projectRoot: tmp,
      }),
    ).rejects.toThrow(/403/);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('thirdPartyBundle', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-third-party-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('walks cyclic component graphs and skips tree-shaken imports', async () => {
    mockComponentGraph({
      'myapp.A': {
        id: 'comp-a',
        sourceCode:
          "import React from 'react';\nimport unused from 'chalk';\nimport debounce from 'lodash/debounce';\nexport const A = () => debounce;\n",
        code:
          'import { react as __poly_react } from "poly:vendor";\nimport { lodashDebounce as __poly_lodashDebounce } from "poly:third-party";\n',
        deps: [{ path: 'myapp.B', id: 'comp-b' }],
      },
      'myapp.B': {
        id: 'comp-b',
        sourceCode:
          "import clsx from 'clsx';\nexport const B = () => clsx('x');\n",
        code:
          'import { clsx as __poly_clsx } from "poly:third-party";\n',
        deps: [{ path: 'myapp.A', id: 'comp-a' }],
      },
    });

    const specifiers = await collectThirdPartySpecifiersForRoots({
      '/': { component: 'myapp.A' },
    });

    expect(specifiers).toEqual(['clsx', 'lodash/debounce']);
  });

  test('externalizes react inside third-party packages as a bare import', async () => {
    writeFixturePkg(tmp, 'my-widget', {
      'index.js': "import React from 'react';\nexport const Widget = () => React.createElement('div', null, 'hi');\n",
    });

    const bundle = await buildThirdPartyBundle(['my-widget'], tmp);
    expect(bundle).not.toBeNull();
    expect(bundle!.packages).toEqual(['my-widget']);
    expect(bundle!.code).not.toContain('poly:vendor');
    expect(bundle!.code).toMatch(/from\s*["']react["']/);
    expect(bundle!.code).toContain('myWidget');
  });

  test('bundles nested node_modules, hoisted deps, and relative helpers', async () => {
    writeFixturePkg(tmp, 'outer-pkg', {
      'index.js':
        "import { nestedValue } from 'nested-dep';\nimport { hoisted } from 'hoisted-dep';\nimport helper from './lib/helper.js';\nexport const outer = () => helper() + nestedValue + hoisted;\n",
      'sub.js':
        "import { nestedValue } from 'nested-dep';\nexport default function sub() { return nestedValue; }\n",
      'lib/helper.js': 'export default function helper() { return "h"; }\n',
    });
    const nestedDir = path.join(
      tmp,
      'node_modules',
      'outer-pkg',
      'node_modules',
      'nested-dep',
    );
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(
      path.join(nestedDir, 'package.json'),
      JSON.stringify({ name: 'nested-dep', version: '1.0.0', main: 'index.js' }),
    );
    fs.writeFileSync(
      path.join(nestedDir, 'index.js'),
      'export const nestedValue = "nested";\n',
    );
    writeFixturePkg(tmp, 'hoisted-dep', {
      'index.js': 'export const hoisted = "hoisted";\n',
    });

    const bundle = await buildThirdPartyBundle(
      ['outer-pkg', 'outer-pkg/sub'],
      tmp,
    );
    expect(bundle).not.toBeNull();
    expect(bundle!.code).toContain('outerPkg');
    expect(bundle!.code).toContain('outerPkgSub');
    expect(bundle!.code).toContain('nested');
    expect(bundle!.code).toContain('hoisted');
    expect(bundle!.code).not.toMatch(/from\s*["']nested-dep["']/);
    expect(bundle!.code).not.toMatch(/from\s*["']hoisted-dep["']/);
  });

  test('rewrites CJS require("react") inside third-party packages to a bare ESM import without a dynamic require shim', async () => {
    writeFixturePkg(tmp, 'cjs-react-pkg', {
      'index.js':
        "const React = require('react');\nmodule.exports = { make: () => React.createElement('div') };\n",
    });

    const bundle = await buildThirdPartyBundle(['cjs-react-pkg'], tmp);
    expect(bundle).not.toBeNull();
    expect(bundle!.code).not.toContain('poly:vendor');
    expect(bundle!.code).toMatch(/from\s*["']react["']/);
    expect(bundle!.code).toContain('cjsReactPkg');
    expect(bundle!.code).not.toContain('Dynamic require of');
  });

  test('includes browser hint when a package depends on Node built-ins', async () => {
    writeFixturePkg(tmp, 'node-only-pkg', {
      'index.js':
        "const fs = require('fs');\nmodule.exports = { read: fs.readFileSync };\n",
    });

    await expect(
      buildThirdPartyBundle(['node-only-pkg'], tmp),
    ).rejects.toThrow(THIRD_PARTY_BUNDLE_BROWSER_HINT);
  });

  test('rejects unsupported react subpaths inside third-party packages', async () => {
    writeFixturePkg(tmp, 'bad-react-dep', {
      'index.js':
        "import { renderToString } from 'react-dom/server.node';\nexport const render = () => renderToString(null);\n",
    });

    await expect(
      buildThirdPartyBundle(['bad-react-dep'], tmp),
    ).rejects.toThrow(/react-dom\/server\.node[\s\S]*react-dom\/server\.browser/);
  });
});
