/// <reference types="jest" />
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as api from '../src/api';
import { addOrUpdateCustomFunction } from '../src/commands/function';
import * as config from '../src/config';
import * as http from '../src/http';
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
    jest.spyOn(config, 'loadConfig').mockReturnValue(undefined);
    jest.spyOn(api, 'getSpecs').mockResolvedValue([]);
    jest.spyOn(shell, 'echo').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test.each([
    { executionMode: 'continuous', continuousInvocation: true },
    { executionMode: 'continuous', continuousInvocation: false },
    { executionMode: 'request', continuousInvocation: false },
    {},
  ] as const)('sends compiled server code and the supplied settings %j', async (settings) => {
    const post = jest.spyOn(http, 'post').mockResolvedValue({
      data: { id: 'fixture' },
      status: 200,
      statusText: 'OK',
      headers: {},
    });

    await addOrUpdateCustomFunction(
      directory,
      'fixtures',
      'fixture',
      null,
      file,
      false,
      true,
      undefined,
      undefined,
      executionApiKey,
      undefined,
      undefined,
      'ENVIRONMENT',
      true,
      true,
      settings,
    );

    expect(post).toHaveBeenCalledTimes(1);
    const payload = post.mock.calls[0][1];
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
