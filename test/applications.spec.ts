/// <reference types="jest" />
import fs from 'fs';
import os from 'os';
import path from 'path';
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
  readThirdPartyDependencies,
  sha256Hex,
} from '../src/component/thirdPartyBundle';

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
    fs.writeFileSync(path.join(pkgDir, file), contents);
  }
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

  test('only react and polyapi dependencies => no upload-url and no thirdPartyBundleHash', async () => {
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        dependencies: {
          react: '18.3.1',
          'react-dom': '18.3.1',
          polyapi: '0.28.9',
        },
        devDependencies: {
          lodash: '4.18.1',
        },
      }),
    );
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

  test('lodash in package.json dependencies => POST hash, PUT when upload_required without Authorization, PATCH thirdPartyBundleHash', async () => {
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        dependencies: {
          react: '18.3.1',
          'react-dom': '18.3.1',
          polyapi: '0.28.9',
          lodash: '1.0.0',
        },
      }),
    );
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\nexport default { toUpper };\n',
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
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        dependencies: {
          lodash: '1.0.0',
        },
      }),
    );
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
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

  test('creating a new application with third-party deps creates app first, uploads bundle, then patches thirdPartyBundleHash', async () => {
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({ dependencies: { lodash: '1.0.0' } }),
    );
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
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

  test('503 from mint upload-url fails with clear "S3 is not configured" error', async () => {
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({ dependencies: { lodash: '1.0.0' } }),
    );
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
    });

    jest.spyOn(api, 'listApplications').mockResolvedValue([
      { id: 'app-1', name: 'demo', version: 2, subdomain: 'demo' },
    ]);
    jest.spyOn(http, 'post').mockRejectedValue(
      new http.AxiosError('Request failed with status code 503', 'ERR_BAD_RESPONSE', undefined, undefined, {
        status: 503,
        statusText: 'Service Unavailable',
        data: { message: 'S3 bucket missing' },
        headers: {},
      }),
    );

    await expect(
      addCanopyV2Application({
        name: 'demo',
        roots: { '/': { component: 'myapp.App' } },
        publicAccess: false,
        projectRoot: tmp,
      }),
    ).rejects.toThrow('S3 is not configured');
  });

  test('401/403 from mint upload-url propagates AxiosError like other app APIs', async () => {
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({ dependencies: { lodash: '1.0.0' } }),
    );
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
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
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({ dependencies: { lodash: '1.0.0' } }),
    );
    writeFixturePkg(tmp, 'lodash', {
      'index.js': 'export const toUpper = (s) => String(s).toUpperCase();\n',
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
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('reads only dependencies and excludes react-family and polyapi', () => {
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        dependencies: {
          react: '18.3.1',
          'react-dom': '18.3.1',
          polyapi: '0.28.9',
          'date-fns': '3.0.0',
          lodash: '4.18.1',
        },
        devDependencies: {
          typescript: '5.0.0',
        },
      }),
    );

    expect(readThirdPartyDependencies(tmp)).toEqual(['date-fns', 'lodash']);
  });

  test('externalizes react inside third-party packages to poly:vendor', async () => {
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        dependencies: {
          react: '18.3.1',
          'my-widget': '1.0.0',
        },
      }),
    );
    writeFixturePkg(tmp, 'my-widget', {
      'index.js': "import React from 'react';\nexport const Widget = () => React.createElement('div', null, 'hi');\n",
    });

    const bundle = await buildThirdPartyBundle(tmp);
    expect(bundle).not.toBeNull();
    expect(bundle!.packages).toEqual(['my-widget']);
    expect(bundle!.code).toContain('poly:vendor');
    expect(bundle!.code).not.toMatch(/from\s*["']react["']/);
    expect(bundle!.code).toContain('myWidget');
  });
});
