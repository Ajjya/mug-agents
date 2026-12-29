import 'reflect-metadata';
import type { INestApplicationContext, ModuleMetadata } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module.js';
import { loadConfig } from '../src/config/config.module.js';
import { ConfigError, type AppConfig } from '../src/config/env.schema.js';
import { AppLogger } from '../src/logging/logger.module.js';
import { declareWrite, typedCommand } from '../src/record/provenance.js';

/**
 * M9: boots the application context (config, Mongo, indexes), runs `fn`, closes, and RETURNS its code; every error,
 * a config error and a refused Mongo connection included, is thrown to the caller. The daily run needs this: what it
 * does when the app cannot even boot is the point.
 */
export async function bootApp(
  fn: (app: INestApplicationContext, config: AppConfig) => Promise<number>,
  extraImports: NonNullable<ModuleMetadata['imports']> = [],
): Promise<number> {
  const config = loadConfig();
  const logger = new AppLogger(config);
  const app = await NestFactory.createApplicationContext(
    AppModule.register(config, logger, extraImports),
    { logger, abortOnError: false },
  );
  try {
    return await fn(app, config);
  } finally {
    await app.close();
  }
}

/** Boots the application context (config, Mongo, indexes), runs `fn`, closes, sets the exit code. */
export function runCli(
  fn: (app: INestApplicationContext, config: AppConfig) => Promise<number>,
  onError: (err: unknown) => number | undefined = () => undefined,
  /** Modules only this command loads (e.g. the inbox). A module that fails to boot fails the command. */
  extraImports: NonNullable<ModuleMetadata['imports']> = [],
  /**
   * M7: a hand-run command's record writes are declared as typed by the organiser, with the command line as typed.
   * Paths inside it that know better (an import, a mail suggestion, a note) declare their own source, which wins.
   * `false` for a long-running process that is not one typed command (the Telegram bot): its writes declare
   * themselves, or are refused.
   */
  typed = true,
): void {
  const main = async (): Promise<number> => {
    let config: AppConfig;
    try {
      config = loadConfig();
    } catch (err) {
      if (err instanceof ConfigError) {
        console.error(err.message);
        return 1;
      }
      throw err;
    }
    const logger = new AppLogger(config);
    const app = await NestFactory.createApplicationContext(
      AppModule.register(config, logger, extraImports),
      {
        logger,
        abortOnError: false,
      },
    );
    try {
      const run = (): Promise<number> => fn(app, config);
      return typed
        ? await declareWrite(
            { via: 'typed', source: { kind: 'typed', command: typedCommand() } },
            run,
          )
        : await run();
    } catch (err) {
      const code = onError(err);
      if (code !== undefined) return code;
      throw err;
    } finally {
      await app.close();
    }
  };
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    },
  );
}
