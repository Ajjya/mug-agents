import { type DynamicModule, Global, Module } from '@nestjs/common';
import { type AppConfig, type PartialEnv, parseEnv, readEnv } from './env.schema.js';

export const APP_CONFIG = Symbol('APP_CONFIG');
/** M7: the repository root: private/ lives under it. The working directory, unless a test gives another. */
export const APP_ROOT = Symbol('APP_ROOT');

/** The only place in the codebase that reads process.env. Called once, from main.ts. */
export function loadConfig(): AppConfig {
  return parseEnv(process.env);
}

/** For `npm run init` only, which reports on a .env that is not finished. */
export function loadUnfinishedConfig(): PartialEnv {
  return readEnv(process.env);
}

/**
 * Config is built once by the caller (main.ts, or a test) and handed to the container as a value,
 * so exactly one AppConfig instance exists.
 */
@Global()
@Module({})
export class ConfigModule {
  static forValue(config: AppConfig, root: string = process.cwd()): DynamicModule {
    return {
      module: ConfigModule,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: APP_ROOT, useValue: root },
      ],
      exports: [APP_CONFIG, APP_ROOT],
    };
  }
}
