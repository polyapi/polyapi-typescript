/// <reference types="jest" />
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as api from '../src/api';
import { createCli } from '../src/cli';
import * as config from '../src/config';
import * as http from '../src/http';
import * as permissions from '../src/permissions';
import type { FunctionDetailsDto } from '../src/types/functions';
import shell from 'shelljs';

describe('function add deployment payload', () => {
  const source = `export async function fixture(): Promise<number> { return 1; }`;
  const executionApiKey = '00000000-0000-4000-8000-000000000001';
  let directory: string;
  let file: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-function-add-'));
    file = path.join(directory, 'fixture.ts');
    fs.writeFileSync(file, source);
    jest.replaceProperty(process, 'env', { POLY_API_KEY: executionApiKey });
    jest.spyOn(permissions, 'ensurePermissions').mockResolvedValue(true);
    jest.spyOn(config, 'loadConfig').mockReturnValue(undefined);
    jest.spyOn(api, 'getSpecs').mockResolvedValue([]);
    jest.spyOn(http, 'post').mockResolvedValue({
      data: { id: 'fixture' },
      status: 200,
      statusText: 'OK',
      headers: {},
    });
    jest.spyOn(shell, 'echo').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const add = async (...options: string[]) =>
    createCli([
      'function',
      'add',
      'fixture',
      file,
      '--skip-generate',
      ...options,
    ])
      .exitProcess(false)
      .parseAsync();

  test('rejects unknown execution modes', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      add('--server', '--execution-mode', 'invalid'),
    ).rejects.toThrow(/Invalid values/);
    expect(http.post).not.toHaveBeenCalled();
  });

  test('rejects subprocess mode for client functions', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await add('--client', '--execution-mode', 'subprocess');
    expect(shell.echo).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('only for server functions'),
    );
    expect(http.post).not.toHaveBeenCalled();
  });

  test.each<Pick<FunctionDetailsDto, 'executionMode' | 'continuousInvocation'>>(
    [
      { executionMode: 'continuous', continuousInvocation: true },
      { executionMode: 'continuous', continuousInvocation: false },
      { executionMode: 'request', continuousInvocation: false },
      { executionMode: 'subprocess' },
      { executionMode: 'subprocess', continuousInvocation: false },
      { continuousInvocation: false },
      {},
    ],
  )('sends compiled server code and settings %j', async (settings) => {
    const options = [
      '--server',
      '--context',
      'fixtures',
      '--execution-api-key',
      executionApiKey,
    ];
    if (settings.executionMode)
      options.push('--execution-mode', settings.executionMode);
    if (settings.continuousInvocation !== undefined) {
      options.push(
        '--continuous-invocation',
        String(settings.continuousInvocation),
      );
    }
    await add(...options);

    expect(http.post).toHaveBeenCalledTimes(1);
    const payload = jest.mocked(http.post).mock.calls[0][1];
    expect(payload).toMatchObject({
      context: 'fixtures',
      sourceCode: source,
      code: expect.stringContaining('async function fixture()'),
      arguments: [],
      returnType: 'Promise<number>',
      synchronous: false,
      executionApiKey,
      ...settings,
    });
    for (const field of ['executionMode', 'continuousInvocation'] as const) {
      if (!(field in settings)) expect(payload).not.toHaveProperty(field);
    }
  });
});
