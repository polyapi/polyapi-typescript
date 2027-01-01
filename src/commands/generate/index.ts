import fs, { PathOrFileDescriptor } from 'fs';
import crypto from 'crypto';
import handlebars from 'handlebars';
import chalk from 'chalk';
import shell from 'shelljs';
import { EOL } from 'os';

import {
  AiFunctionSpecification,
  ApiFunctionSpecification,
  AuthFunctionSpecification,
  CustomFunctionSpecification,
  GraphQLSubscriptionSpecification,
  LockSpecification,
  QueueSpecification,
  ServerFunctionSpecification,
  ServerVariableSpecification,
  Specification,
  TableSpecification,
  WebhookHandleSpecification,
} from '../../types';
import { getSpecs } from '../../api';
import { loadConfig, addOrUpdateConfig } from '../../config';
import {
  writeCachedSpecs,
  getCachedSpecs,
  getPolyLibPath,
  showErrGettingSpecs,
  getStringPaths,
  loadTemplate,
  GenerationError,
  echoGenerationError,
  isPlainObjectPredicate,
  getContextData,
  templateUrl,
} from '../../utils';
import { DEFAULT_POLY_PATH } from '../../constants';
import {
  generateFunctionsTSDeclarationFile,
  generateVariablesTSDeclarationFile,
  getGenerationErrors,
  setGenerationErrors,
} from './types';
import {
  countLinkableFunctions,
  discoverLocalSources,
  LocalLinkStats,
  LocalSourceDiscovery,
  LocalSourceScan,
  localSourceScanFromConfig,
} from './localSources';
import { generateSchemaTSDeclarationFiles } from './schemaTypes';
import { generateTableTSDeclarationFiles } from './table';
import { generateQueueTSDeclarationFiles } from './queue';
import { generateLockTSDeclarationFiles } from './lock';
import { ws } from './shared';

// Register the eq helper for equality comparison
handlebars.registerHelper('eq', (a, b) => a === b);

const fsWriteAsync = (file: PathOrFileDescriptor, data: string) =>
  new Promise<void>((resolve, reject) => {
    fs.writeFile(file, data, (err) => (err ? reject(err) : resolve()));
  });

const getApiBaseUrl = () =>
  process.env.POLY_API_BASE_URL || 'http://localhost:8000';

const getApiKey = () => process.env.POLY_API_KEY;

const prepareDir = async (polyPath: string, temp = false) => {
  let libPath = getPolyLibPath(polyPath);
  if (temp) libPath = libPath.replace('/lib', '/temp');

  fs.rmSync(libPath, { recursive: true, force: true });
  fs.mkdirSync(libPath, { recursive: true });
  fs.mkdirSync(`${libPath}/api`);
  fs.mkdirSync(`${libPath}/client`);
  fs.mkdirSync(`${libPath}/components`);
  fs.mkdirSync(`${libPath}/auth`);
  fs.mkdirSync(`${libPath}/webhooks`);
  fs.mkdirSync(`${libPath}/subscriptions`);
  fs.mkdirSync(`${libPath}/server`);
  fs.mkdirSync(`${libPath}/ai`);
  fs.mkdirSync(`${libPath}/vari`);
  fs.mkdirSync(`${libPath}/tabi`);
  fs.mkdirSync(`${libPath}/schemas`);
  fs.mkdirSync(`${libPath}/que`);
  fs.mkdirSync(`${libPath}/loxi`);

  if (polyPath !== DEFAULT_POLY_PATH) {
    try {
      await generateRedirectIndexFiles(polyPath);
    } catch (err) {
      shell.echo(
        chalk.red(
          `Could not generate redirect index files: ${err instanceof Error ? err.message : 'unexpected error'}, continuing...`,
        ),
      );
    }
  }
};

const getExecutionConfig = () => ({
  directExecute: process.env.API_FUNCTION_DIRECT_EXECUTE === 'true',
  mtls: {
    certPath: process.env.MTLS_CERT_PATH,
    keyPath: process.env.MTLS_KEY_PATH,
    caPath: process.env.MTLS_CA_PATH,
    rejectUnauthorized: process.env.NODE_ENV !== 'development',
  },
});

const generateRedirectIndexFiles = async (polyPath: string) => {
  const defaultPolyLib = getPolyLibPath(DEFAULT_POLY_PATH);

  polyPath = polyPath.startsWith('/') ? polyPath : `../../../${polyPath}`;

  fs.rmSync(defaultPolyLib, { recursive: true, force: true });
  fs.mkdirSync(defaultPolyLib, { recursive: true });

  await Promise.all([
    fsWriteAsync(
      `${defaultPolyLib}/index.js`,
      [
        'module.exports = {',
        `  ...require('${polyPath}/lib/index.js'),`,
        '}',
      ].join(EOL)
    ),
    fsWriteAsync(
      `${defaultPolyLib}/index.d.ts`,
      [
        `export {default} from '${polyPath}/lib';`,
        `export * from '${polyPath}/lib';`
      ].join(EOL)
    ),
  ]);
};

const generateJSFiles = async (
  libPath: string,
  specs: Specification[],
): Promise<GenerationError[]> => {
  const apiFunctions = specs.filter(
    (spec) => spec.type === 'apiFunction',
  ) as ApiFunctionSpecification[];
  const customFunctions = specs
    .filter((spec) => spec.type === 'customFunction')
    .filter(
      (spec) => (spec as CustomFunctionSpecification).language === 'javascript',
    ) as CustomFunctionSpecification[];
  const webhookHandles = specs.filter(
    (spec) => spec.type === 'webhookHandle',
  ) as WebhookHandleSpecification[];
  const authFunctions = specs.filter(
    (spec) => spec.type === 'authFunction',
  ) as AuthFunctionSpecification[];
  const serverFunctions = specs.filter(
    (spec) => spec.type === 'serverFunction',
  ) as ServerFunctionSpecification[];
  const aiFunctions = specs.filter(
    (spec) => spec.type === 'aiFunction',
  ) as AiFunctionSpecification[];
  const serverVariables = specs.filter(
    (spec) => spec.type === 'serverVariable',
  ) as ServerVariableSpecification[];
  const tables = specs.filter(
    (spec) => spec.type === 'table',
  ) as TableSpecification[];
  const gqlSubscriptions = specs.filter(
    (spec) => spec.type === 'graphqlSubscription',
  ) as GraphQLSubscriptionSpecification[];
  const queues = specs.filter(
    (spec) => spec.type === 'queue',
  ) as QueueSpecification[];
  const locks = specs.filter(
    (spec) => spec.type === 'lock',
  ) as LockSpecification[];

  await generateIndexJSFile(libPath);
  await generatePolyCustomJSFile(libPath);
  await generateHttpJSFile(libPath);
  await generateErrorHandlerFile(libPath);
  await tryAsync(
    generateApiFunctionJSFiles(libPath, apiFunctions),
    'api functions',
  );
  const customFnCodeGenerationErrors = await tryAsync(
    generateCustomFunctionJSFiles(libPath, customFunctions),
    'custom functions',
  );
  await tryAsync(generateWebhooksJSFiles(libPath, webhookHandles), 'webhooks');
  await tryAsync(
    generateGraphQLSubscriptionJSFiles(libPath, gqlSubscriptions),
    'GraphQL subscriptions',
  );
  await tryAsync(
    generateAuthFunctionJSFiles(libPath, authFunctions),
    'auth functions',
  );
  await tryAsync(
    generateServerFunctionJSFiles(libPath, serverFunctions),
    'server functions',
  );
  await tryAsync(
    generateAiFunctionJSFiles(libPath, aiFunctions),
    'ai functions',
  );
  await tryAsync(
    generateServerVariableJSFiles(libPath, serverVariables),
    'variables',
  );
  await tryAsync(generateTableJSFiles(libPath, tables), 'tables');

  fs.copyFileSync(templateUrl('qnats.js'), `${libPath}/qnats.js`);
  await tryAsync(generateQueueJSFiles(libPath, queues), 'queues');
  await tryAsync(generateLockJSFiles(libPath, locks), 'locks');

  return customFnCodeGenerationErrors;
};

const generateIndexJSFile = async (libPath: string) => {
  fs.writeFileSync(
    `${libPath}/constants.js`,
    ['module.exports = {',
      `  CLIENT_ID: '${crypto.randomUUID()}',`,
      `  API_KEY: '${getApiKey()}',`,
      `  API_BASE_URL: '${getApiBaseUrl()}',`,
      '};',
    ].join(EOL)
  );
  fs.copyFileSync(templateUrl('index.js'), `${libPath}/index.js`);
};

const generatePolyCustomJSFile = async (libPath: string) => {
  fs.writeFileSync(
    `${libPath}/poly-custom.js`,
    [
      'const polyCustom = {',
      '  executionId: null,',
      '  executionApiKey: null,',
      '  responseStatusCode: 200,',
      '  responseContentType: null,',
      '  responseHeaders: {},',
      '  authData: {},',
      '};',
    ].join(EOL),
  );
};

const generateHttpJSFile = async (libPath: string) => {
  const compiledHttpPath = `${__dirname}/../../http.js`;
  if (!fs.existsSync(compiledHttpPath)) {
    throw new Error(
      `Compiled HTTP client not found at ${compiledHttpPath}. Build the package before generating.`,
    );
  }
  const source = fs
    .readFileSync(compiledHttpPath, 'utf8')
    .replace(/\r?\n\/\/# sourceMappingURL=.*\s*$/, '\n');
  fs.writeFileSync(`${libPath}/http.js`, source);
};

const generateErrorHandlerFile = async (libPath: string) => {
  fs.copyFileSync(
    templateUrl('error-handler.js'),
    `${libPath}/error-handler.js`,
  );
};

const generateApiFunctionJSFiles = async (
  libPath: string,
  specifications: ApiFunctionSpecification[],
) => {
  const template = handlebars.compile(loadTemplate('api-functions.js.hbs'));
  fs.writeFileSync(
    `${libPath}/api/functions.js`,
    template({
      specifications,
      executionConfig: getExecutionConfig(),
    }),
  );
  fs.copyFileSync(templateUrl('api-index.js'), `${libPath}/api/index.js`);
};

const generateCustomFunctionJSFiles = async (
  libPath: string,
  specifications: CustomFunctionSpecification[],
): Promise<GenerationError[]> => {
  const codeGenerationErrors: Record<string, GenerationError> = {};

  if (specifications.length) {
    const customFunctionJSTemplate = handlebars.compile(
      loadTemplate('custom-function.js.hbs'),
    );

    await Promise.all(
      specifications.map((spec) =>
        fsWriteAsync(
          `${libPath}/client/${spec.context ? `${spec.context}-` : ''}${spec.name
          }.js`,
          customFunctionJSTemplate(spec),
        ).catch((error) => {
          codeGenerationErrors[spec.id] = {
            stack: (error as Error).stack,
            specification: spec,
          };
        }),
      ),
    );
  }
  const customIndexJSTemplate = handlebars.compile(
    loadTemplate('custom-index.js.hbs'),
  );
  fs.writeFileSync(
    `${libPath}/client/index.js`,
    customIndexJSTemplate({
      specifications: specifications.filter(
        (spec) => !codeGenerationErrors[spec.id],
      ),
    }),
  );

  return Array.from(Object.values(codeGenerationErrors));
};

const generateWebhooksJSFiles = async (
  libPath: string,
  specifications: WebhookHandleSpecification[],
) => {
  const template = handlebars.compile(loadTemplate('webhook-handles.js.hbs'));
  fs.writeFileSync(
    `${libPath}/webhooks/handles.js`,
    template({
      specifications,
      apiKey: getApiKey(),
    }),
  );
  fs.copyFileSync(
    templateUrl('webhooks-index.js'),
    `${libPath}/webhooks/index.js`,
  );
};

const generateGraphQLSubscriptionJSFiles = async (
  libPath: string,
  specifications: GraphQLSubscriptionSpecification[],
) => {
  fs.writeFileSync(
    `${libPath}/subscriptions/subscriptions.js`,
    ['module.exports = {',
      `  subscriptions: [`,

      specifications
        .map(s => `    ['${s.contextName}', '${s.id}']`)
        .join(`,${EOL}`),

      `  ]`,
      '};'
    ].join(EOL)
  );
  fs.copyFileSync(
    templateUrl('graphql-subscriptions-index.js'),
    `${libPath}/subscriptions/index.js`,
  );
};

export const generateServerFunctionJSFiles = async (
  libPath: string,
  specifications: ServerFunctionSpecification[],
) => {
  fs.writeFileSync(
    `${libPath}/server/functions.js`,
    ['module.exports = {',
      `  functions: [`,

      specifications
        .map(s => `    ${JSON.stringify([
          s.contextName,
          s.id,
          !(s.executionMode === 'continuous' && s.continuousInvocation === true),
          ...s.function.arguments.map(a => a.name),
        ])}`)
        .join(`,${EOL}`),

      `  ]`,
      '};'
    ].join(EOL)
  );
  fs.copyFileSync(templateUrl('server-index.js'), `${libPath}/server/index.js`);
};

const generateAiFunctionJSFiles = async (
  libPath: string,
  specifications: AiFunctionSpecification[],
) => {
  fs.writeFileSync(
    `${libPath}/ai/functions.js`,
    ['module.exports = {',
      `  functions: [`,

      specifications
        .map(s => `    ['${s.contextName}', '${s.id}', ${s.function.arguments.map(a => `'${a.name}'`).join(', ')}]`)
        .join(`,${EOL}`),

      `  ]`,
      '};'
    ].join(EOL)
  );
  fs.copyFileSync(templateUrl('ai-index.js'), `${libPath}/ai/index.js`);
};

const generateServerVariableJSFiles = async (
  libPath: string,
  specifications: ServerVariableSpecification[],
) => {
  const contextData = getContextData(specifications);
  const contextPaths = getContextPaths(contextData);
  const template = handlebars.compile(loadTemplate('vari/index.js.hbs'));

  const arrPaths = [];

  for (const specification of specifications) {
    if (
      isPlainObjectPredicate(specification.variable.value) ||
      Array.isArray(specification.variable.value)
    ) {
      arrPaths.push({
        context: specification.context || '',
        paths: getStringPaths(specification.variable.value),
      });
    }
  }

  fs.writeFileSync(
    `${libPath}/vari/index.js`,
    template({
      specifications,
      contextPaths,
      apiKey: getApiKey(),
      arrPaths: JSON.stringify(arrPaths),
    }),
  );
};

const generateTableJSFiles = async (
  libPath: string,
  specifications: TableSpecification[],
) => {
  fs.writeFileSync(
    `${libPath}/tabi/tables.js`,
    ['module.exports = {',
      `  tables: [`,

      specifications
        .map(s => `    ['${s.contextName}', '${s.id}']`)
        .join(`,${EOL}`),

      `  ]`,
      '};'
    ].join(EOL)
  );
  fs.copyFileSync(templateUrl('tabi/index.js'), `${libPath}/tabi/index.js`);
};

const generateQueueJSFiles = async (
  libPath: string,
  specifications: QueueSpecification[],
) => {
  fs.writeFileSync(
    `${libPath}/que/queues.js`,
    ['module.exports = {',
      `  queues: [`,

      specifications
        .map(s => `    ['${s.contextName}', '${s.id}', '${s.streamId}', '${s.queueId}', ${s.ordered}, ${s.compress}, ${s.checksum}, '${s.durability}', ${s.serverFunctionId ? `'${s.serverFunctionId}'` : 'null'}]`)
        .join(`,${EOL}`),

      `  ]`,
      '};'
    ].join(EOL)
  );
  fs.copyFileSync(templateUrl('que/index.js'), `${libPath}/que/index.js`);
};

const generateLockJSFiles = async (
  libPath: string,
  specifications: LockSpecification[],
) => {
  fs.writeFileSync(
    `${libPath}/loxi/locks.js`,
    ['module.exports = {',
      `  locks: [`,

      specifications
        .map(s => `    ['${s.contextName}', '${s.id}', '${s.streamId}', '${s.lockId}', ${s.holdTimeout}, ${s.renewable}, ${s.capacity}]`)
        .join(`,${EOL}`),

      `  ]`,
      '};'
    ].join(EOL)
  );
  fs.copyFileSync(templateUrl('loxi/index.js'), `${libPath}/loxi/index.js`);
};

const generateAuthFunctionJSFiles = async (
  libPath: string,
  specifications: AuthFunctionSpecification[],
): Promise<GenerationError[]> => {
  const apiBaseUrl = getApiBaseUrl();
  const apiKey = getApiKey();

  const authIndexJSTemplate = handlebars.compile(
    loadTemplate('auth-index.js.hbs'),
  );
  fs.writeFileSync(
    `${libPath}/auth/index.js`,
    authIndexJSTemplate({
      getTokenFunctions: specifications.filter(
        (spec) => spec.name === 'getToken',
      ),
      subResourceFunctions: specifications.filter((spec) => spec.subResource),
      apiBaseUrl,
      apiKey,
    }),
  );

  const specsToGenerate = specifications.filter((spec) => !spec.subResource);
  if (specsToGenerate.length === 0) return [];

  const authFunctionJSTemplate = handlebars.compile(
    loadTemplate('auth-function.js.hbs'),
  );

  const codeGenerationErrors: Record<string, GenerationError> = {};

  await Promise.all(
    specifications.map((spec) =>
      fsWriteAsync(
        `${libPath}/auth/${spec.context ? `${spec.context}-` : ''}${spec.name
        }.js`,
        authFunctionJSTemplate({
          ...spec,
          audienceRequired: spec.function.arguments.some(
            (arg) => arg.name === 'audience',
          ),
          apiBaseUrl,
          apiKey,
        }),
      ).catch((error) => {
        codeGenerationErrors[spec.id] = {
          stack: (error as Error).stack,
          specification: spec,
        };
      }),
    ),
  );

  return Array.from(Object.values(codeGenerationErrors));
};

const getContextPaths = (contextData: Record<string, any>) => {
  const paths: string[] = [];
  const traverseAndAddPath = (data, path = '') => {
    for (const key of Object.keys(data)) {
      if (typeof data[key].context === 'string') {
        continue;
      }
      const currentPath = path ? `${path}.${key}` : key;
      paths.push(currentPath);
      traverseAndAddPath(data[key], currentPath);
    }
  };

  traverseAndAddPath(contextData);

  return paths;
};

const showErrGeneratingFiles = (error: any) => {
  shell.echo(chalk.red('ERROR'));
  shell.echo(
    'Error while generating code files. Make sure the version of library/server is up to date.',
  );
  shell.echo(chalk.red(error.message));
  shell.echo(chalk.red(error.stack));
  shell.exit(2);
};

const generateSingleCustomFunction = async (
  polyPath: string,
  functionId: string,
  updated: boolean,
  noTypes = false,
) => {
  shell.echo(
    '-n',
    updated ? 'Regenerating TypeScript SDK...' : 'Generating TypeScript SDK...',
  );

  let libPath = getPolyLibPath(polyPath);
  let prevSpecs: Specification[] = [];

  try {
    prevSpecs = getCachedSpecs(libPath);
  } catch (error) {
    shell.echo(chalk.red('ERROR'));
    shell.echo('Error while fetching local context data.');
    if (error instanceof Error) {
      shell.echo(chalk.red(error.message));
      shell.echo(chalk.red(error.stack));
    } else {
      shell.echo(chalk.red(error));
    }
    return;
  }

  let specs: Specification[] = [];

  try {
    specs = await getSpecs([], [], [functionId], noTypes);
  } catch (error) {
    showErrGettingSpecs(error);
    return;
  }

  const [customFunction] = specs;

  if (!customFunction) {
    shell.echo(chalk.yellow('Function spec not found; skipping regenerate.'));
    return;
  }

  if (prevSpecs.some((prevSpec) => prevSpec.id === customFunction.id)) {
    specs = prevSpecs.map((prevSpec) => {
      if (prevSpec.id === customFunction.id) {
        return customFunction;
      }
      return prevSpec;
    });
  } else {
    prevSpecs.push(customFunction);
    specs = prevSpecs;
  }

  await prepareDir(polyPath, true);
  libPath = getPolyLibPath(polyPath);
  const tempPath = libPath.replace('/lib', '/temp');

  writeCachedSpecs(tempPath, specs);

  setGenerationErrors(false);

  const linkStats = await generateSpecs(
    tempPath,
    specs,
    noTypes,
    localSourceScanFromConfig(loadConfig(polyPath)),
  );
  // Now remove old lib and rename temp directory to force a switchover in typescript
  fs.rmSync(libPath, { recursive: true, force: true });
  fs.renameSync(tempPath, libPath);

  echoGenerateFinished(linkStats);
};

const updateLocalConfig = (
  polyPath: string,
  contexts?: string[],
  names?: string[],
  functionIds?: string[],
  noTypes?: boolean,
) => {
  addOrUpdateConfig(
    polyPath,
    'LAST_GENERATE_CONTEXTS_USED',
    contexts ? contexts.join(',') : '',
  );

  addOrUpdateConfig(
    polyPath,
    'LAST_GENERATE_NAMES_USED',
    names ? names.join(',') : '',
  );

  addOrUpdateConfig(
    polyPath,
    'LAST_GENERATE_FUNCTION_IDS_USED',
    functionIds ? functionIds.join(',') : '',
  );

  addOrUpdateConfig(
    polyPath,
    'LAST_GENERATE_NO_TYPES_USED',
    noTypes ? 'YES' : 'NO',
  );
};

const generate = async ({
  polyPath,
  contexts,
  names,
  ids,
  noTypes,
}: {
  polyPath: string;
  contexts?: string[];
  names?: string[];
  ids?: string[];
  noTypes: boolean;
}) => {
  let specs: Specification[] = [];

  const generateMsg = contexts
    ? `Generating Poly TypeScript SDK for contexts "${contexts}"...`
    : 'Generating Poly TypeScript SDK...';
  shell.echo('-n', generateMsg);

  await prepareDir(polyPath, true);
  const polyConfig = loadConfig(polyPath);

  const libPath = getPolyLibPath(polyPath);
  const tempPath = libPath.replace('/lib', '/temp');

  try {
    specs = await getSpecs(contexts, names, ids, noTypes);
    writeCachedSpecs(tempPath, specs);
    updateLocalConfig(polyPath, contexts, names, ids, noTypes);
  } catch (error) {
    showErrGettingSpecs(error);
    return;
  }

  setGenerationErrors(false);
  const linkStats = await generateSpecs(
    tempPath,
    specs,
    noTypes,
    localSourceScanFromConfig(polyConfig),
  );
  // Now remove old lib and rename temp directory to force a switchover in typescript
  fs.rmSync(libPath, { recursive: true, force: true });
  fs.renameSync(tempPath, libPath);

  echoGenerateFinished(linkStats);
};

const tryAsync = async <R = unknown>(
  promise: Promise<R>,
  generatingName: string,
): Promise<R> => {
  try {
    return await promise;
  } catch (err) {
    shell.echo(
      chalk.red(
        `\nUnexpected error encountered while generating ${generatingName}: ${err}`,
      ),
    );
  }
};

const echoGenerateFinished = (linkStats?: LocalLinkStats) => {
  if (getGenerationErrors()) {
    shell.echo(
      chalk.yellow(
        'Generate DONE with errors. Please investigate the errors and contact support@polyapi.io for assistance.',
      ),
    );
  } else {
    shell.echo(chalk.green('DONE'));
  }
  if (!linkStats) return;
  if (linkStats.indexError) {
    shell.echo(
      chalk.yellow(`Local source indexing failed: ${linkStats.indexError}`),
    );
  }
};

export const generateSpecs = async (
  libPath: string,
  specs: Specification[],
  noTypes: boolean,
  scan: LocalSourceScan = localSourceScanFromConfig(),
): Promise<LocalLinkStats | undefined> => {
  let linkStats: LocalLinkStats | undefined;
  try {
    let missingNames: Specification[] = [];
    [missingNames, specs] = specs.reduce(
      (acc, s) => {
        acc[s.name.trim() ? 1 : 0].push(s);
        return acc;
      },
      [[], []],
    );
    const jsFilesCodeGenerationErrors = await generateJSFiles(libPath, specs);

    const filteredSpecs = specs.filter(
      (spec) =>
        !jsFilesCodeGenerationErrors.find(
          (codeGenerationError) =>
            codeGenerationError.specification.id === spec.id,
        ),
    );

    if (!noTypes) {
      const total = countLinkableFunctions(filteredSpecs);
      let discovery: LocalSourceDiscovery | undefined;
      let indexError: string | undefined;
      if (total > 0) {
        try {
          discovery = await discoverLocalSources(undefined, scan);
        } catch (error) {
          indexError = error instanceof Error ? error.message : String(error);
        }
      }
      const functionTypes = await tryAsync(
        generateFunctionsTSDeclarationFile(libPath, filteredSpecs, discovery),
        'function types',
      );
      linkStats = {
        linked: functionTypes?.linked ?? 0,
        total,
        indexError,
      };
      await tryAsync(
        generateVariablesTSDeclarationFile(libPath, filteredSpecs),
        'variable types',
      );
      await tryAsync(
        generateSchemaTSDeclarationFiles(
          libPath,
          filteredSpecs.filter((s) => s.type === 'schema') as any[],
        ),
        'schemas',
      );
      await tryAsync(
        generateTableTSDeclarationFiles(
          libPath,
          filteredSpecs.filter(
            (s) => s.type === 'table',
          ) as TableSpecification[],
        ),
        'table types',
      );
      await tryAsync(
        generateQueueTSDeclarationFiles(
          libPath,
          filteredSpecs.filter(
            (s) => s.type === 'queue',
          ) as QueueSpecification[],
        ),
        'queue types',
      );
      await tryAsync(
        generateLockTSDeclarationFiles(
          libPath,
          filteredSpecs.filter(
            (s) => s.type === 'lock',
          ) as LockSpecification[],
        ),
        'lock types',
      );
    }

    if (missingNames.length) {
      setGenerationErrors(true);
      missingNames.map((s) => echoGenerationError(s));
    }
    if (jsFilesCodeGenerationErrors.length) {
      setGenerationErrors(true);
      jsFilesCodeGenerationErrors.forEach((error) => {
        echoGenerationError(error.specification);
      });
    }
  } catch (error) {
    showErrGeneratingFiles(error);
  }
  return linkStats;
};

export { generate, generateSingleCustomFunction };
