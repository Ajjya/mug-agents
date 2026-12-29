import { Logger, Module } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/env.schema.js';
import { STRUCTURED_CALL } from '../llm/llm.module.js';
import type { StructuredCall } from '../llm/structured.js';
import { MongoModule } from '../mongo/mongo.module.js';
import { EVENTS_REPOSITORY, type EventsRepository } from '../repositories/events.repository.js';
import { RepositoriesModule } from '../repositories/repositories.module.js';
import { TASKS_REPOSITORY, type TasksRepository } from '../repositories/tasks.repository.js';
import { TaskExtractor } from './extract.js';
import { TASK_MAIL, TASK_MAIL_PROVIDERS, type TaskMail } from './task-mail.js';
import { tasksConfig } from './tasks.config.js';
import { TasksService } from './tasks.service.js';

/**
 * M4c, tasks from mail. Imported only by the tasks CLI and by tests. It does not boot the inbox module (no Gmail
 * label or connection is needed): it reads what the inbox stored, through the inbox's own repository.
 */
@Module({
  imports: [MongoModule, RepositoriesModule],
  providers: [
    ...TASK_MAIL_PROVIDERS,
    {
      provide: TasksService,
      inject: [APP_CONFIG, STRUCTURED_CALL, TASKS_REPOSITORY, EVENTS_REPOSITORY, TASK_MAIL],
      useFactory: (
        c: AppConfig,
        call: StructuredCall,
        tasks: TasksRepository,
        events: EventsRepository,
        mail: TaskMail,
      ) => {
        const config = tasksConfig(c);
        const logger = new Logger('Tasks');
        return new TasksService({
          tasks,
          events,
          mail,
          extractor: new TaskExtractor({
            call,
            startAt: config.startRung,
            deadlineMs: config.deadlineMs,
            maxOutputTokens: config.maxOutputTokens,
          }),
          timeZone: config.timeZone,
          log: (message, fields) => {
            logger.log(message, fields ?? {});
          },
        });
      },
    },
  ],
  exports: [TasksService],
})
export class TasksModule {}
