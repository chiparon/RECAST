export interface KylinRuntimeConfig {
  version: 1;
  environment: Record<string, string>;
  pathEntries: string[];
}
export function kylinRuntimeConfigPath(home?: string): string;
export function createKylinRuntimeConfig(environment: NodeJS.ProcessEnv, pathEntries: string[]): KylinRuntimeConfig;
export function validateKylinRuntimeConfig(config: unknown): KylinRuntimeConfig;
