import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export class Logger {
  private logDir: string;

  constructor(logDir: string = 'logs') {
    this.logDir = logDir;
    if (!existsSync(logDir)) {
      mkdirSync(logDir, { recursive: true });
    }
  }

  access(entry: string): void {
    const file = join(this.logDir, 'access.log');
    appendFileSync(file, `${new Date().toISOString()} ${entry}\n`, 'utf-8');
  }

  error(entry: string): void {
    const file = join(this.logDir, 'error.log');
    appendFileSync(file, `${new Date().toISOString()} ${entry}\n`, 'utf-8');
  }
}
