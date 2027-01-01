import { type DynamicModule, Module, type ModuleMetadata } from '@nestjs/common';
import { RetrievalModule } from './retrieval/retrieval.module.js';
import { SpeakersModule } from './agents/speakers/speakers.module.js';
import { ApprovalsModule } from './approvals/approvals.module.js';
import { ConfigModule } from './config/config.module.js';
import type { AppConfig } from './config/env.schema.js';
import { HealthModule } from './health/health.module.js';
import { IntakeModule } from './intake/intake.module.js';
import { WebModule } from './web/web.module.js';
import type { AppLogger } from './logging/logger.module.js';
import { LoggerModule } from './logging/logger.module.js';
import { LlmModule } from './llm/llm.module.js';
import { MongoModule } from './mongo/mongo.module.js';
import { RepositoriesModule } from './repositories/repositories.module.js';

@Module({})
export class AppModule {
  /** Config and logger are built once (main.ts) and shared with the container as values. */
  static register(
    config: AppConfig,
    logger: AppLogger,
    /** Modules only some entry points load (the inbox CLI): nothing else boots them. */
    extraImports: NonNullable<ModuleMetadata['imports']> = [],
    /** The repository root (private/ lives under it): the working directory, unless a test gives another. */
    root: string = process.cwd(),
  ): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forValue(config, root),
        LoggerModule.forValue(logger),
        LlmModule.register(),
        MongoModule,
        RepositoriesModule,
        ApprovalsModule,
        SpeakersModule,
        RetrievalModule,
        HealthModule,
        // M7: the intake service (Telegram and the page), and the page itself.
        IntakeModule,
        WebModule,
        ...extraImports,
      ],
    };
  }
}
