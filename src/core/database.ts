import type {
	SQLiteWASMConfig,
	SqlParams,
	Transaction,
	TypedTable,
	RunResult,
	WorkerMessage,
	WorkerResponse,
} from '../types/index';
import { DEFAULT_LOGGING_CONFIG, mergeConfig } from './defaults';
import SqliteWorker from '../worker/sqliteWorker?worker&inline';

const IDENT_CHAR_RE = /[A-Za-z0-9_$]/;

interface SqlRunner {
	query<T = any>(sql: string, params?: SqlParams): Promise<T[]>;
	exec(sql: string, params?: SqlParams): Promise<void>;
	run(sql: string, params?: SqlParams): Promise<RunResult>;
}

/**
 * Replace standalone `$` table placeholders without mutating string literals,
 * quoted identifiers, comments, or `$1` / `$name` bind parameters.
 */
function replaceTablePlaceholder(sql: string, tableName: string): string {
	let out = '';
	let i = 0;

	while (i < sql.length) {
		const ch = sql[i];
		const next = sql[i + 1];

		// Single-quoted string or double-quoted / backtick identifier
		if (ch === "'" || ch === '"' || ch === '`') {
			const start = i++;
			while (i < sql.length) {
				if (sql[i] === ch) {
					if (sql[i + 1] === ch) {
						i += 2;
						continue;
					}
					i++;
					break;
				}
				i++;
			}
			out += sql.slice(start, i);
			continue;
		}

		// Bracket-quoted identifier [...]
		if (ch === '[') {
			const start = i++;
			while (i < sql.length && sql[i] !== ']') i++;
			if (i < sql.length) i++;
			out += sql.slice(start, i);
			continue;
		}

		// Line comment --...
		if (ch === '-' && next === '-') {
			const start = i;
			i += 2;
			while (i < sql.length && sql[i] !== '\n') i++;
			out += sql.slice(start, i);
			continue;
		}

		// Block comment /*...*/
		if (ch === '/' && next === '*') {
			const start = i;
			i += 2;
			while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
			if (i < sql.length) i += 2;
			out += sql.slice(start, i);
			continue;
		}

		// Standalone '$' placeholder
		if (ch === '$') {
			const prevChar = i > 0 ? sql[i - 1] : '';
			const nextChar = next ?? '';
			const isStandalone = !IDENT_CHAR_RE.test(prevChar) && !IDENT_CHAR_RE.test(nextChar);
			out += isStandalone ? tableName : '$';
			i++;
			continue;
		}

		out += ch;
		i++;
	}

	return out;
}

function createTableAccessor<Row>(runner: SqlRunner, tableName: string): TypedTable<Row> {
	return {
		query: async <R = Row>(sql: string, params?: SqlParams) => {
			return runner.query<R>(replaceTablePlaceholder(sql, tableName), params);
		},
		exec: async (sql: string, params?: SqlParams) => {
			return runner.exec(replaceTablePlaceholder(sql, tableName), params);
		},
		run: async (sql: string, params?: SqlParams) => {
			return runner.run(replaceTablePlaceholder(sql, tableName), params);
		},
	};
}

/**
 * Main SQLiteWASM class - provides a simple interface to SQLite WASM
 */
export class SQLiteWASM<Schema = any> {
	private config: Required<SQLiteWASMConfig>;
	private worker: Worker | null = null;
	private messageId = 0;
	private pendingRequests = new Map<
		string,
		{ resolve: (value: any) => void; reject: (error: Error) => void }
	>();
	private isReady = false;
	private readyPromise: Promise<void> | null = null;
	private txQueue: Promise<void> = Promise.resolve();
	private txPendingCount = 0;

	constructor(config: SQLiteWASMConfig) {
		this.config = mergeConfig(config);
	}

	/**
	 * Initialize the database and wait for it to be ready
	 */
	async ready(): Promise<void> {
		if (this.isReady) return;
		if (this.readyPromise) return this.readyPromise;

		this.readyPromise = this.initialize().then(
			() => {
				this.isReady = true;
			},
			(error) => {
				const err = error instanceof Error ? error : new Error(String(error));
				this.cleanupWorker(err);
				throw err;
			}
		);

		return this.readyPromise;
	}

	private async initialize(): Promise<void> {
		// Create worker (use custom path if provided, otherwise inlined worker)
		this.worker = this.config.worker?.path
			? new Worker(this.config.worker.path, { type: 'module' })
			: new SqliteWorker();

		// Setup message and error handlers
		this.worker.addEventListener('message', this.handleWorkerMessage.bind(this));
		this.worker.addEventListener('error', (event: ErrorEvent) => {
			const message = event.message || 'SQLite worker failed to load or threw an error';
			this.cleanupWorker(new Error(message));
		});
		this.worker.addEventListener('messageerror', () => {
			this.cleanupWorker(new Error('Failed to deserialize message from SQLite worker'));
		});

		const forwardLogs =
			this.config.logging.print !== DEFAULT_LOGGING_CONFIG.print ||
			this.config.logging.printErr !== DEFAULT_LOGGING_CONFIG.printErr;

		// Create serializable config (remove functions that can't be cloned)
		const serializableConfig: SQLiteWASMConfig = {
			filename: this.config.filename,
			vfs: this.config.vfs,
			pragma: this.config.pragma,
			worker: this.config.worker,
			autoParseJson: this.config.autoParseJson,
			logging: {
				filterSqlTrace: this.config.logging.filterSqlTrace,
			},
		};

		// Initialize SQLite3
		await this.sendMessage({ operation: 'init', config: serializableConfig, forwardLogs });

		// Open database
		await this.sendMessage({ operation: 'open', filename: this.config.filename });
	}

	private cleanupWorker(reason?: Error): void {
		const err = reason ?? new Error('Database connection closed');
		for (const pending of this.pendingRequests.values()) {
			pending.reject(err);
		}
		this.pendingRequests.clear();
		this.worker?.terminate();
		this.worker = null;
		this.isReady = false;
		this.readyPromise = null;
	}

	private handleWorkerMessage(event: MessageEvent<WorkerResponse>) {
		const response = event.data;

		if (response.status === 'log') {
			const msg = response.message ?? '';
			if (response.level === 'error') {
				this.config.logging.printErr?.(msg);
			} else {
				this.config.logging.print?.(msg);
			}
			return;
		}

		const pending = this.pendingRequests.get(response.id);
		if (!pending) return;

		this.pendingRequests.delete(response.id);

		if (response.status === 'error') pending.reject(new Error(response.error || 'Unknown error'));
		else pending.resolve(response.results);
	}

	private sendMessage(message: Omit<WorkerMessage, 'id'>): Promise<any> {
		return new Promise((resolve, reject) => {
			if (!this.worker) return reject(new Error('Worker not initialized'));

			const id = `msg_${++this.messageId}`;
			this.pendingRequests.set(id, { resolve, reject });

			try {
				this.worker.postMessage({ ...message, id });
			} catch (error) {
				this.pendingRequests.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	private async waitForTransactions(): Promise<void> {
		while (this.txPendingCount > 0) {
			await this.txQueue;
		}
	}

	/**
	 * Execute SQL without returning results (INSERT, UPDATE, DELETE, CREATE, etc.)
	 */
	async exec(sql: string, params?: SqlParams): Promise<void> {
		if (!this.isReady) await this.ready();
		await this.waitForTransactions();
		return this.sendMessage({ operation: 'exec', sql, params });
	}

	/**
	 * Execute SQL and return results (SELECT)
	 */
	async query<T = any>(sql: string, params?: SqlParams): Promise<T[]> {
		if (!this.isReady) await this.ready();
		await this.waitForTransactions();
		return this.sendMessage({ operation: 'query', sql, params });
	}

	/**
	 * Execute SQL and return run results (lastInsertRowId, changes)
	 */
	async run(sql: string, params?: SqlParams): Promise<RunResult> {
		if (!this.isReady) await this.ready();
		await this.waitForTransactions();
		return this.sendMessage({ operation: 'run', sql, params });
	}

	/**
	 * Execute multiple operations in an exclusive, serialized transaction
	 */
	async transaction<T = void>(callback: (_tx: Transaction<Schema>) => Promise<T>): Promise<T> {
		if (!this.isReady) await this.ready();

		this.txPendingCount++;
		const prevTx = this.txQueue;
		let release!: () => void;
		const currentTx = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.txQueue = currentTx;

		try {
			await prevTx;

			const runner: SqlRunner = {
				exec: async (sql: string, params?: SqlParams) => {
					return this.sendMessage({ operation: 'exec', sql, params });
				},
				query: async <R = any>(sql: string, params?: SqlParams) => {
					return this.sendMessage({ operation: 'query', sql, params }) as Promise<R[]>;
				},
				run: async (sql: string, params?: SqlParams) => {
					return this.sendMessage({ operation: 'run', sql, params });
				},
			};

			const tx: Transaction<Schema> = {
				...runner,
				table: <K extends keyof Schema>(tableName: K) => {
					return createTableAccessor<Schema[K]>(runner, String(tableName));
				},
			};

			await this.sendMessage({ operation: 'exec', sql: 'BEGIN IMMEDIATE' });
			try {
				const result = await callback(tx);
				await this.sendMessage({ operation: 'exec', sql: 'COMMIT' });
				return result;
			} catch (error) {
				try {
					await this.sendMessage({ operation: 'exec', sql: 'ROLLBACK' });
				} catch {
					// Ignore rollback failure (e.g., ON CONFLICT ROLLBACK already rolled back)
				}
				throw error;
			}
		} finally {
			this.txPendingCount--;
			release();
		}
	}

	/**
	 * Get a typed table accessor (for type hints only)
	 * Replaces standalone '$' tokens in the SQL with the table name
	 */
	table<K extends keyof Schema>(tableName: K): TypedTable<Schema[K]> {
		return createTableAccessor<Schema[K]>(this, String(tableName));
	}

	/**
	 * Export the database as a Uint8Array
	 */
	async export(): Promise<Uint8Array> {
		if (!this.isReady) await this.ready();
		await this.waitForTransactions();
		return this.sendMessage({ operation: 'export' });
	}

	/**
	 * Import a database from a Uint8Array
	 */
	async import(filename: string, data: Uint8Array): Promise<void> {
		if (!this.isReady) await this.ready();
		await this.waitForTransactions();
		return this.sendMessage({ operation: 'import', filename, data });
	}

	/**
	 * Close the database connection
	 */
	async close(): Promise<void> {
		if (this.readyPromise && !this.isReady) {
			await this.readyPromise.catch(() => {});
		}
		if (!this.worker) {
			this.isReady = false;
			this.readyPromise = null;
			return;
		}

		try {
			if (this.isReady) {
				await this.sendMessage({ operation: 'close' });
			}
		} finally {
			this.cleanupWorker(new Error('Database closed'));
		}
	}

	/**
	 * Delete the database
	 */
	async delete(): Promise<void> {
		if (!this.isReady) await this.ready();

		try {
			await this.sendMessage({ operation: 'delete' });
		} finally {
			this.cleanupWorker(new Error('Database deleted'));
		}
	}
}
