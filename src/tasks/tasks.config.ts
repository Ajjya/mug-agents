import {
  ConfigError,
  formatModelRef,
  parseModelRef,
  type AppConfig,
} from '../config/env.schema.js';

/** What task extraction needs from the environment. No Gmail label is required: it reads what is stored. */
export interface TasksConfig {
  /** The organiser's own addresses (IMAP_USER), lower-cased: the broadcast gate. */
  ownAddresses: string[];
  /** The ladder rung extraction starts on: the same model triage starts on (TRIAGE_START_MODEL). */
  startRung: number;
  /** The most one message may take across the ladder (TRIAGE_MESSAGE_DEADLINE_MS). */
  deadlineMs: number;
  /** INBOX_MAX_OUTPUT_TOKENS: the safety net against a runaway answer. */
  maxOutputTokens: number;
  /** EVENT_TIME_ZONE: whose calendar days a due date is in. */
  timeZone: string;
}

export function tasksConfig(config: AppConfig): TasksConfig {
  const problems: string[] = [];
  const ownAddresses = (config.IMAP_USER ?? '')
    .split(',')
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);
  if (ownAddresses.length === 0) {
    problems.push('IMAP_USER: required for tasks (a message that does not name it is a broadcast)');
  }
  const start = parseModelRef(config.TRIAGE_START_MODEL);
  let startRung = 0;
  if (typeof start === 'string') problems.push(`TRIAGE_START_MODEL: ${start}`);
  else {
    startRung = config.LLM_MODEL_LADDER.findIndex(
      (r) => formatModelRef(r) === formatModelRef(start),
    );
    if (startRung === -1) {
      problems.push(`TRIAGE_START_MODEL: ${formatModelRef(start)} is not in LLM_MODEL_LADDER`);
    }
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return {
    ownAddresses,
    startRung,
    deadlineMs: config.TRIAGE_MESSAGE_DEADLINE_MS,
    maxOutputTokens: config.INBOX_MAX_OUTPUT_TOKENS,
    timeZone: config.EVENT_TIME_ZONE,
  };
}
