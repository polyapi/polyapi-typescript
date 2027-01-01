import fs from 'fs';
import chalk from 'chalk';
import shell from 'shelljs';
import {
  CreateServerCustomFunctionResponseDto,
  FunctionDetailsDto,
} from '../types';
import {
  createOrUpdateClientFunction,
  createOrUpdateServerFunction,
  getSpecs,
} from '../api';
import { loadConfig } from '../config';
import { generateSingleCustomFunction } from './generate';
import {
  functionDeployFields,
  getDependencies,
  getTSBaseUrl,
  transpileFunction,
} from '../transpiler';
import { publishComponents } from '../component/publish';

export const addOrUpdateComponentFunction = async (
  polyPath: string,
  context: string,
  name: string,
  file: string,
  visibility?: string,
  skipGenerate?: boolean,
) => {
  loadConfig(polyPath);

  try {
    shell.echo('-n', 'Publishing component function...');
    const published = await publishComponents({
      context,
      name,
      file,
      visibility,
    });
    shell.echo(chalk.green('DONE'));
    for (const result of published.components) {
      const polyPathName = result.context
        ? `${result.context}.${result.name}`
        : result.name;
      shell.echo(`Component ${polyPathName} ID: ${result.id}`);
    }

    if (skipGenerate) {
      shell.echo('Flag --skip-generate received. Skipping generate step.');
    } else {
      for (const result of published.components) {
        await generateSingleCustomFunction(polyPath, result.id, true);
      }
    }
  } catch (e) {
    shell.echo(chalk.redBright('ERROR\n'));
    const err = e as any;
    const details = err?.response?.data?.message
      ? `:\n    ${chalk.red.italic(err.response.data.message)}`
      : '';
    shell.echo(
      `${chalk.redBright.bold(err?.message ?? 'Unexpected error.')}${details}`,
    );
    process.exit(1);
  }
};

export const addOrUpdateCustomFunction = async (
  polyPath: string,
  context: string | null,
  name: string,
  description: string | null,
  file: string,
  client: boolean | undefined,
  server: boolean | undefined,
  logsEnabled: boolean | undefined,
  generateContexts: string | undefined,
  executionApiKey: string | null | undefined,
  cachePolyLibrary: boolean | undefined,
  image: string | undefined,
  visibility: string | undefined,
  ignoreDependencies: boolean | undefined,
  skipGenerate: boolean | undefined,
  { executionMode, continuousInvocation }: Pick<
    FunctionDetailsDto,
    'executionMode' | 'continuousInvocation'
  > = {},
) => {
  loadConfig(polyPath);

  let code = '';
  try {
    code = fs.readFileSync(file, 'utf8');
  } catch (err) {
    // Handle various file-system related issues, or silly errors like the file not existing
    shell.echo(chalk.redBright('ERROR:'), err);
    return;
  }

  const tsConfigBaseUrl = getTSBaseUrl();

  try {
    let customFunction: FunctionDetailsDto;

    const specs = await getSpecs([context], [name]);
    const functionSpec = specs.find(
      (spec) => spec.name === name && spec.context === context,
    );
    const updating = !!functionSpec;
    if (updating) {
      const isConflictingType =
        (client === true && functionSpec.type === 'serverFunction') ||
        (server === true && functionSpec.type === 'customFunction');

      if (isConflictingType) {
        const existingType =
          functionSpec.type === 'serverFunction' ? 'server' : 'client';
        const targetType = existingType === 'server' ? 'client' : 'server';

        shell.echo(
          chalk.redBright(
            `ERROR: Function already exists as a ${existingType} function.`,
          ) +
            '\n' +
            chalk.red(
              `Please delete it before deploying as a ${targetType} function.`,
            ),
        );
        return;
      }
    }

    const [externalDependencies, internalDependencies, schemaRefs] =
      await getDependencies(code, file, tsConfigBaseUrl, ignoreDependencies);
    const referencedSchemas = Object.keys(schemaRefs).length
      ? schemaRefs
      : null;
    const deployed = functionDeployFields(
      transpileFunction(file, name, referencedSchemas),
      context,
    );
    code = deployed.code;
    const deployedContext = deployed.context;
    const functionPayload = deployed.payload;

    if (server) {
      shell.echo(
        '-n',
        `${updating ? 'Updating' : 'Adding'} custom server side function...`,
      );

      if (externalDependencies) {
        shell.echo(
          chalk.yellow(
            'Please note that deploying your functions will take a few minutes because it makes use of libraries other than polyapi.',
          ),
        );
      }

      const other: Record<string, any> = { ...functionPayload };
      if (generateContexts) {
        other.generateContexts = generateContexts.split(',');
      }
      if (logsEnabled !== undefined) other.logsEnabled = logsEnabled;
      if (cachePolyLibrary !== undefined)
        other.cachePolyLibrary = cachePolyLibrary;
      if (image) other.image = image;
      if (executionMode !== undefined) other.executionMode = executionMode;
      if (continuousInvocation !== undefined)
        other.continuousInvocation = continuousInvocation;
      customFunction = await createOrUpdateServerFunction(
        deployedContext,
        name,
        description,
        code,
        visibility,
        externalDependencies || null,
        ignoreDependencies ? null : internalDependencies || null,
        other,
        executionApiKey,
      );

      const traceId: string | undefined = (
        customFunction as CreateServerCustomFunctionResponseDto
      ).traceId;

      if (traceId) {
        shell.echo(
          chalk.yellow('\nWarning:'),
          'Failed to generate descriptions while deploying the server function, trace id:',
          chalk.bold(traceId),
        );
      }

      shell.echo(chalk.green('DEPLOYED'));

      shell.echo(`Function ID: ${customFunction.id}`);
    }

    if (client) {
      shell.echo(
        '-n',
        `${
          updating ? 'Updating' : 'Adding'
        } Client Function to PolyAPI Catalog...`,
      );
      customFunction = await createOrUpdateClientFunction(
        deployedContext,
        name,
        description,
        code,
        visibility,
        externalDependencies || null,
        ignoreDependencies ? null : internalDependencies || null,
        functionPayload,
      );
      shell.echo(chalk.green('DONE'));
      shell.echo(`Client Function ID: ${customFunction.id}`);
    }

    if (skipGenerate) {
      shell.echo('Flag --skip-generate received. Skipping generate step.');
    } else {
      await generateSingleCustomFunction(polyPath, customFunction.id, updating);
    }
  } catch (e) {
    shell.echo(chalk.redBright('ERROR\n'));

    const message = (e as any)?.message ?? 'Unexpected error.';
    const apiMessage = (e as any)?.response?.data?.message;
    if (apiMessage) {
      shell.echo(
        `${chalk.redBright.bold(message)}:\n    ${chalk.red.italic(apiMessage)}`,
      );
    } else {
      shell.echo(chalk.redBright.bold(message));
    }
  }
};
