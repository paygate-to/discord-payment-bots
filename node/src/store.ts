import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Payment } from './types.js';

/**
 * Where payments are kept between the moment they are created and the callback that pays them.
 * Implement it on your database (Redis, Postgres, Mongo…) for production; methods may be async.
 */
export interface PaymentStore {
  get(id: string): Payment | undefined | Promise<Payment | undefined>;
  set(payment: Payment): void | Promise<void>;
}

/** Keeps payments in memory: they are lost when the bot restarts. Good for trying things out. */
export class MemoryStore implements PaymentStore {
  private readonly payments = new Map<string, Payment>();

  get(id: string): Payment | undefined {
    const payment = this.payments.get(id);
    return payment === undefined ? undefined : structuredClone(payment);
  }

  set(payment: Payment): void {
    this.payments.set(payment.id, structuredClone(payment));
  }
}

/**
 * Keeps payments in one JSON file, rewritten atomically on every change. Fine for a small bot on
 * one server; use a database when several processes share the payments.
 */
export class JsonFileStore implements PaymentStore {
  private payments: Record<string, Payment> | undefined;

  constructor(readonly path: string) {}

  get(id: string): Payment | undefined {
    const payment = this.load()[id];
    return payment === undefined ? undefined : structuredClone(payment);
  }

  set(payment: Payment): void {
    const all = this.load();
    all[payment.id] = structuredClone(payment);
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, this.path);
  }

  private load(): Record<string, Payment> {
    if (this.payments === undefined) {
      try {
        this.payments = JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, Payment>;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
        this.payments = {};
      }
    }
    return this.payments;
  }
}
