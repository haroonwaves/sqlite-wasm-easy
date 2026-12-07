/**
 * Valid SQL bind parameter values
 */
export type SqlValue = string | number | boolean | bigint | Uint8Array | null | undefined;

/**
 * Valid SQL bind parameters (positional array or named object)
 */
export type SqlParams = SqlValue[] | Record<string, SqlValue>;

/**
 * VFS (Virtual File System) type options
 */
export type VFSType = 'opfs-sahpool' | 'opfs' | 'memory';

/**
 * PRAGMA journal_mode options
 */
export type JournalMode = 'DELETE' | 'TRUNCATE' | 'PERSIST' | 'MEMORY' | 'WAL' | 'OFF';

/**
 * PRAGMA synchronous options
 */
export type SynchronousMode = 'OFF' | 'NORMAL' | 'FULL' | 'EXTRA';

/**
 * PRAGMA temp_store options
 */
export type TempStoreMode = 'DEFAULT' | 'FILE' | 'MEMORY';

/**
 * PRAGMA locking_mode options
 */
export type LockingMode = 'NORMAL' | 'EXCLUSIVE';

/**
 * Configuration for OPFS SAH Pool VFS
 */
export interface PoolConfig {
	initialCapacity?: number;
	clearOnInit?: boolean;
	name?: string;
}

/**
 * VFS configuration
 */
export interface VFSConfig {
	type?: VFSType;
	poolConfig?: PoolConfig;
}

/**
 * PRAGMA configuration
 */
export interface PragmaConfig {
	journal_mode?: JournalMode;
	synchronous?: SynchronousMode;
	temp_store?: TempStoreMode;
	locking_mode?: LockingMode;
	cache_size?: number;
	page_size?: number;
	foreign_keys?: 'ON' | 'OFF';
	[key: string]: string | number | boolean | undefined;
}

/**
 * Logging configuration
 */
export interface LoggingConfig {
	filterSqlTrace?: boolean;
	print?: (message: string) => void;
	printErr?: (message: string) => void;
}

/**
 * Worker configuration
 */
export interface WorkerConfig {
	path?: string;
}

/**
 * Main configuration for SQLiteWASM
 */
export interface SQLiteWASMConfig {
	filename: string;
	vfs?: VFSConfig;
	pragma?: PragmaConfig;
	worker?: WorkerConfig;
	logging?: LoggingConfig;
	/**
	 * Automatically JSON.parse() string query results starting with '{' or '['.
	 * Defaults to false so TEXT columns always return strings as stored.
	 */
	autoParseJson?: boolean;
}

/**
 * Result of a run() operation
 */
export interface RunResult {
	lastInsertRowId?: number;
	changes?: number;
}

/**
 * Transaction interface
 */
export interface Transaction<Schema = any> {
	exec(sql: string, params?: SqlParams): Promise<void>;
	query<T = any>(sql: string, params?: SqlParams): Promise<T[]>;
	run(sql: string, params?: SqlParams): Promise<RunResult>;
	table<K extends keyof Schema>(tableName: K): TypedTable<Schema[K]>;
}

/**
 * Typed table interface (for type hints only)
 */
export interface TypedTable<T> {
	query<R = T>(sql: string, params?: SqlParams): Promise<R[]>;
	exec(sql: string, params?: SqlParams): Promise<void>;
	run(sql: string, params?: SqlParams): Promise<RunResult>;
}

/**
 * Worker message types
 */
export type WorkerOperation =
	| 'init'
	| 'open'
	| 'close'
	| 'exec'
	| 'query'
	| 'run'
	| 'export'
	| 'import'
	| 'delete';

export interface WorkerMessage {
	id: string;
	operation: WorkerOperation;
	sql?: string;
	params?: SqlParams;
	config?: SQLiteWASMConfig;
	forwardLogs?: boolean;
	filename?: string;
	data?: Uint8Array;
	baseUrl?: string; // Base URL for resolving module imports in worker
}

export interface WorkerResponse {
	id: string;
	status: 'success' | 'error' | 'ready' | 'log';
	results?: any;
	error?: string;
	level?: 'log' | 'error';
	message?: string;
}
