import chalk from 'chalk';
import shell from 'shelljs';
import {
  getAuthData,
  createApplication,
  getApplication,
  listApplications,
  mintThirdPartyBundleUploadUrl,
  S3_NOT_CONFIGURED_ERROR,
  updateApplication,
  uploadThirdPartyBundle,
} from '../api';
import { isAxiosError } from '../http';
import {
  ApplicationDto,
  APPLICATION_SUBDOMAIN_PATTERN,
  CANOPY_V2_VERSION,
  CanopyV2ApplicationConfig,
  CanopyV2RootConfig,
  CreateCanopyV2ApplicationDto,
  JOINED_SUBDOMAIN_PATTERN,
} from '../types';
import {
  buildThirdPartyBundle,
  collectThirdPartySpecifiersForRoots,
} from './thirdPartyBundle';

export const assertApplicationSubdomain = (subdomain: string) => {
  if (!APPLICATION_SUBDOMAIN_PATTERN.test(subdomain)) {
    throw new Error(
      `Application subdomain "${subdomain}" must be 1–32 characters: lowercase letters, digits, and interior hyphens.`,
    );
  }
};

export const assertJoinedOriginLabel = (
  applicationSubdomain: string,
  environmentSubdomain: string,
) => {
  const joined = `${applicationSubdomain}-${environmentSubdomain}`;
  if (!JOINED_SUBDOMAIN_PATTERN.test(joined)) {
    throw new Error(
      `'${joined}' is not a valid DNS label. Origin is {subdomain}-{environment.subdomain} and must be 1–63 characters, not starting or ending with a hyphen.`,
    );
  }
};

export const getCurrentEnvironmentSubdomain = async () => {
  const baseUrl = process.env.POLY_API_BASE_URL || '';
  const apiKey = process.env.POLY_API_KEY || '';
  if (!baseUrl || !apiKey) {
    throw new Error(
      'Poly is not configured. Run `poly setup` so the environment subdomain can be read from GET /auth.',
    );
  }
  const auth = await getAuthData(baseUrl, apiKey);
  const subdomain = auth?.environment?.subdomain?.trim();
  if (!subdomain) {
    throw new Error(
      'GET /auth did not include environment.subdomain. Cannot build the canopy-v2 origin.',
    );
  }
  return subdomain;
};

const ROOT_EXAMPLE = '--root /:myapp.App';

export const parseApplicationRoots = (
  values: string[],
): Record<string, CanopyV2RootConfig> => {
  const roots: Record<string, CanopyV2RootConfig> = {};
  for (const value of values) {
    const raw = value.trim();
    const colon = raw.indexOf(':');
    if (colon <= 0 || colon === raw.length - 1) {
      throw new Error(
        `Root "${value}" must be <path>:<context.name>, for example ${ROOT_EXAMPLE}.`,
      );
    }
    const path = raw.slice(0, colon).trim();
    const component = raw.slice(colon + 1).trim();
    if (!path.startsWith('/')) {
      throw new Error(`Root path "${path}" must start with "/".`);
    }
    if (!component) {
      throw new Error(
        `Root "${value}" must include a context.name after the colon.`,
      );
    }
    if (roots[path]) {
      throw new Error(`Root path "${path}" was given more than once.`);
    }
    roots[path] = { component };
  }
  if (!roots['/']) {
    throw new Error(`Roots must include "/". Example: ${ROOT_EXAMPLE}`);
  }
  return roots;
};

export const rootsFromApplicationConfig = (
  config: ApplicationDto['config'],
): Record<string, CanopyV2RootConfig> | undefined => {
  const stored = config?.roots;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return undefined;
  }
  const roots: Record<string, CanopyV2RootConfig> = {};
  for (const [path, entry] of Object.entries(stored)) {
    const component = entry?.component?.trim();
    if (!path || !component) continue;
    roots[path] = { component };
  }
  return Object.keys(roots).length ? roots : undefined;
};

export const resolveCanopyV2WriteConfig = (input: {
  creating: boolean;
  roots?: Record<string, CanopyV2RootConfig>;
  publicAccess?: boolean;
  thirdPartyImports?: Record<string, string> | null;
  existingConfig?: ApplicationDto['config'];
}): CanopyV2ApplicationConfig | undefined => {
  if (input.creating) {
    if (!input.roots?.['/']) {
      throw new Error(`A root at "/" is required. Example: ${ROOT_EXAMPLE}`);
    }
    const config: CanopyV2ApplicationConfig = {
      roots: input.roots,
      publicAccess: input.publicAccess ?? false,
    };
    if (input.thirdPartyImports !== undefined) {
      config.thirdPartyImports = input.thirdPartyImports;
    }
    return config;
  }
  if (
    !input.roots &&
    input.publicAccess === undefined &&
    input.thirdPartyImports === undefined
  ) {
    return undefined;
  }
  const roots = input.roots ?? rootsFromApplicationConfig(input.existingConfig);
  if (!roots?.['/']) {
    throw new Error(
      `The application has no "/" root to keep. Pass ${ROOT_EXAMPLE}.`,
    );
  }
  const publicAccess =
    input.publicAccess !== undefined
      ? input.publicAccess
      : input.existingConfig?.publicAccess ?? false;
  const config: CanopyV2ApplicationConfig = { roots, publicAccess };
  if (input.thirdPartyImports !== undefined) {
    config.thirdPartyImports = input.thirdPartyImports;
  }
  return config;
};

export const buildCanopyV2ApplicationBody = (input: {
  name: string;
  subdomain: string;
  environmentSubdomain: string;
  config?: CanopyV2ApplicationConfig;
}): CreateCanopyV2ApplicationDto => {
  const subdomain = input.subdomain.trim();
  assertApplicationSubdomain(subdomain);
  assertJoinedOriginLabel(subdomain, input.environmentSubdomain.trim());
  if (input.config && !input.config.roots['/']) {
    throw new Error('config.roots must include "/".');
  }
  const body: CreateCanopyV2ApplicationDto = {
    name: input.name,
    version: CANOPY_V2_VERSION,
    subdomain,
  };
  if (input.config) {
    body.config = {
      roots: input.config.roots,
      publicAccess: input.config.publicAccess,
    };
    if (input.config.thirdPartyImports !== undefined) {
      body.config.thirdPartyImports = input.config.thirdPartyImports;
    }
  }
  return body;
};

export type CanopyV2ApplicationInput = {
  name: string;
  subdomain?: string;
  roots?: Record<string, CanopyV2RootConfig>;
  publicAccess?: boolean;
  projectRoot?: string;
};

export type CanopyV2WriteResult = {
  application: ApplicationDto;
  subdomain: string;
  environmentSubdomain: string;
  updating: boolean;
  thirdPartyImports?: Record<string, string>;
};

const findApplicationBySubdomain = (
  applications: ApplicationDto[],
  subdomain: string,
) => {
  const needle = subdomain.trim().toLowerCase();
  return applications.filter(
    (application) =>
      application.version === CANOPY_V2_VERSION &&
      application.subdomain?.toLowerCase() === needle,
  );
};

type SyncThirdPartyBundleResult =
  | { status: 'uploaded'; imports: Record<string, string> }
  | { status: 'empty' }
  | { status: 'skipped'; reason: string; packages: string[] };

const isS3NotConfiguredError = (error: unknown): error is Error =>
  error instanceof Error &&
  (error.message === S3_NOT_CONFIGURED_ERROR ||
    error.message.startsWith(`${S3_NOT_CONFIGURED_ERROR} (`));

type PreparedThirdPartyBundle =
  | { status: 'ready'; bundle: NonNullable<Awaited<ReturnType<typeof buildThirdPartyBundle>>> }
  | { status: 'empty' }
  | { status: 'skipped'; reason: string };

const prepareThirdPartyBundle = async (
  roots: Record<string, CanopyV2RootConfig>,
  projectRoot: string,
): Promise<PreparedThirdPartyBundle> => {
  let specifiers: string[];
  try {
    specifiers = await collectThirdPartySpecifiersForRoots(roots);
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 404) {
      const reason =
        'This Poly instance does not support third-party bundles.';
      shell.echo(
        chalk.yellow('WARNING:'),
        `${reason} Skipping third-party bundle upload.`,
      );
      return { status: 'skipped', reason };
    }
    throw error;
  }

  const bundle = await buildThirdPartyBundle(specifiers, projectRoot);
  if (!bundle) return { status: 'empty' };
  return { status: 'ready', bundle };
};

const uploadPreparedThirdPartyBundle = async (
  applicationId: string,
  bundle: NonNullable<Awaited<ReturnType<typeof buildThirdPartyBundle>>>,
): Promise<SyncThirdPartyBundleResult> => {
  let mint;
  try {
    mint = await mintThirdPartyBundleUploadUrl(
      applicationId,
      bundle.files.map((file) => ({ name: file.name, sha256: file.sha256 })),
    );
  } catch (error) {
    if (isS3NotConfiguredError(error)) {
      return {
        status: 'skipped',
        reason: error.message,
        packages: bundle.packages,
      };
    }
    if (isAxiosError(error) && error.response?.status === 404) {
      return {
        status: 'skipped',
        reason: 'This Poly instance does not support third-party bundles',
        packages: bundle.packages,
      };
    }
    throw error;
  }

  const fileByName = new Map(bundle.files.map((file) => [file.name, file]));
  for (const fileResp of mint.files ?? []) {
    if (fileResp.status !== 'upload_required') continue;
    const file = fileByName.get(fileResp.name);
    if (!file) {
      throw new Error(
        `Server requested upload for unknown third-party bundle file "${fileResp.name}".`,
      );
    }
    if (!fileResp.uploadUrl) {
      throw new Error(
        `Third-party bundle upload URL was not returned by the server for "${fileResp.name}".`,
      );
    }
    await uploadThirdPartyBundle(
      fileResp.uploadUrl,
      file.bytes,
      fileResp.headers,
      fileResp.method,
    );
  }

  return {
    status: 'uploaded',
    imports: bundle.imports,
  };
};

const syncThirdPartyBundle = async (
  applicationId: string,
  roots: Record<string, CanopyV2RootConfig>,
  projectRoot: string,
): Promise<SyncThirdPartyBundleResult> => {
  const prepared = await prepareThirdPartyBundle(roots, projectRoot);
  if (prepared.status === 'empty') return { status: 'empty' };
  if (prepared.status === 'skipped') {
    return { status: 'skipped', reason: prepared.reason, packages: [] };
  }
  return uploadPreparedThirdPartyBundle(applicationId, prepared.bundle);
};

export const addCanopyV2Application = async (
  input: CanopyV2ApplicationInput,
  report?: (updating: boolean) => void,
): Promise<CanopyV2WriteResult> => {
  const subdomain = (input.subdomain ?? input.name).trim();
  assertApplicationSubdomain(subdomain);
  const environmentSubdomain = await getCurrentEnvironmentSubdomain();
  const projectRoot = input.projectRoot ?? process.cwd();
  const matches = findApplicationBySubdomain(
    await listApplications(),
    subdomain,
  );
  if (matches.length > 1) {
    throw new Error(
      `More than one canopy-v2 application matches subdomain "${subdomain}".`,
    );
  }
  const existing = matches[0];
  const creating = !existing;

  if (creating) {
    const initialConfig = resolveCanopyV2WriteConfig({
      creating: true,
      roots: input.roots,
      publicAccess: input.publicAccess,
    })!;
    // Validate and build the third-party bundle before creating the application
    // so bundling errors never leave behind a partially created app.
    const prepared = await prepareThirdPartyBundle(
      initialConfig.roots,
      projectRoot,
    );
    const initialBody = buildCanopyV2ApplicationBody({
      name: input.name,
      subdomain,
      environmentSubdomain,
      config: initialConfig,
    });
    report?.(false);
    let application = await createApplication(initialBody);
    const bundleSync: SyncThirdPartyBundleResult =
      prepared.status === 'ready'
        ? await uploadPreparedThirdPartyBundle(application.id, prepared.bundle)
        : prepared.status === 'empty'
        ? { status: 'empty' }
        : { status: 'skipped', reason: prepared.reason, packages: [] };
    if (bundleSync.status === 'skipped' && bundleSync.packages.length > 0) {
      throw new Error(
        `Application "${application.name}" (${application.id}) was created without its third-party bundle (${bundleSync.reason}). Packages needed: ${bundleSync.packages.join(
          ', ',
        )}. Re-run the publish to update it.`,
      );
    }
    const thirdPartyImports =
      bundleSync.status === 'uploaded' ? bundleSync.imports : undefined;
    if (thirdPartyImports) {
      const updatedConfig = resolveCanopyV2WriteConfig({
        creating: true,
        roots: input.roots,
        publicAccess: input.publicAccess,
        thirdPartyImports,
      });
      const updatedBody = buildCanopyV2ApplicationBody({
        name: input.name,
        subdomain,
        environmentSubdomain,
        config: updatedConfig,
      });
      application = await updateApplication(application.id, updatedBody);
    }
    return {
      application,
      subdomain,
      environmentSubdomain,
      updating: false,
      ...(thirdPartyImports ? { thirdPartyImports } : {}),
    };
  }

  // PATCH replaces the whole config, and the list response omits it.
  // Always load the existing application when updating config so stored roots,
  // publicAccess, and thirdPartyImports are available.
  const updatingConfig =
    Boolean(input.roots) || input.publicAccess !== undefined;
  const existingConfig = updatingConfig
    ? (await getApplication(existing.id)).config
    : undefined;
  const baseConfig = resolveCanopyV2WriteConfig({
    creating: false,
    roots: input.roots,
    publicAccess: input.publicAccess,
    existingConfig,
  });
  let thirdPartyImports: Record<string, string> | undefined;
  if (baseConfig) {
    const bundleSync = await syncThirdPartyBundle(
      existing.id,
      baseConfig.roots,
      projectRoot,
    );
    if (bundleSync.status === 'uploaded') {
      thirdPartyImports = bundleSync.imports;
    } else if (bundleSync.status === 'skipped') {
      if (bundleSync.packages.length > 0) {
        throw new Error(
          `Third-party bundle could not be uploaded (${bundleSync.reason}). Packages needed: ${bundleSync.packages.join(
            ', ',
          )}. The application was not updated.`,
        );
      }
      thirdPartyImports = existingConfig?.thirdPartyImports ?? undefined;
    }
    // When status === 'empty', omit thirdPartyImports to clear stale bundle metadata.
  }
  const config =
    baseConfig && thirdPartyImports !== undefined
      ? { ...baseConfig, thirdPartyImports }
      : baseConfig;
  const body = buildCanopyV2ApplicationBody({
    name: input.name,
    subdomain,
    environmentSubdomain,
    config,
  });
  report?.(true);
  const application = await updateApplication(existing.id, body);
  return {
    application,
    subdomain,
    environmentSubdomain,
    updating: true,
    ...(thirdPartyImports ? { thirdPartyImports } : {}),
  };
};
