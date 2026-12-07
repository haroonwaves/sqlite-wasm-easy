import type { WorkerMessage, WorkerResponse, SQLiteWASMConfig, SqlParams } from '../types/index';

let sqlite3InitModule: any = null;
let sqlite3: any = null;
let PoolUtil: any = null;
let db: any = null;
let currentConfig: SQLiteWASMConfig | null = null;
let restoreConsoleFns: (() => void) | null = null;

const PRAGMA_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const PRAGMA_STRING_VALUE_RE = /^[a-zA-Z0-9_-]+$/;

function normalizePoolPath(filename: string): string {
	return new URL(filename, 'file://localhost/').pathname;
}

function isSqlTraceMessage(message: string): boolean {
	return message.includes('SQL TRACE') || message.includes('TRACE #');
}

function formatPragmaValue(key: string, value: string | number | boolean): string {
	if (typeof value === 'boolean') return value ? 'ON' : 'OFF';
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) throw new Error(`Invalid PRAGMA number value for ${key}`);
		return String(value);
	}
	if (typeof value === 'string' && PRAGMA_STRING_VALUE_RE.test(value)) {
		return value;
	}
	throw new Error(`Invalid PRAGMA value for ${key}`);
}

function validateSqliteBytes(data: Uint8Array): void {
	if (!(data instanceof Uint8Array)) {
		throw new Error('Import data must be a Uint8Array');
	}
	if (data.byteLength < 512 || data.byteLength % 512 !== 0) {
		throw new Error('Invalid SQLite database size');
	}
	const magic = 'SQLite format 3';
	for (let i = 0; i < magic.length; i++) {
		if (data[i] !== magic.charCodeAt(i)) {
			throw new Error('Input does not contain a valid SQLite database header');
		}
	}
}

async function removeOpfsFile(filename: string): Promise<void> {
	if (!navigator?.storage?.getDirectory) return;
	const parts = normalizePoolPath(filename).split('/').filter(Boolean);
	const baseName = parts.pop();
	if (!baseName) return;

	let dir = await navigator.storage.getDirectory();
	for (const part of parts) {
		try {
			dir = await dir.getDirectoryHandle(part);
		} catch {
			return;
		}
	}

	const suffixes = ['', '-wal', '-shm', '-journal'];
	await Promise.all(
		suffixes.map((suffix) => dir.removeEntry(`${baseName}${suffix}`).catch(() => {}))
	);
}

async function initDatabase(config: SQLiteWASMConfig, forwardLogs = false) {
	currentConfig = config;

	// Restore any prior console wrapper before re-initializing
	restoreConsoleFns?.();
	restoreConsoleFns = null;

	// Import SQLite WASM
	sqlite3InitModule = await import('@sqlite.org/sqlite-wasm');

	// eslint-disable-next-line no-console
	const originalLog = console.log;
	const originalWarn = console.warn;
	const originalError = console.error;
	const filterSqlTrace = Boolean(config.logging?.filterSqlTrace);

	const emitLog = (level: 'log' | 'error', args: unknown[], isWarn = false) => {
		const message = args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' ');
		if (filterSqlTrace && isSqlTraceMessage(message)) return;

		if (forwardLogs) {
			self.postMessage({ id: '__log__', status: 'log', level, message } satisfies WorkerResponse);
		} else if (isWarn) {
			originalWarn(...args);
		} else if (level === 'error') {
			originalError(...args);
		} else {
			originalLog(...args);
		}
	};

	if (filterSqlTrace || forwardLogs) {
		// eslint-disable-next-line no-console
		console.log = (...args: unknown[]) => emitLog('log', args);
		console.warn = (...args: unknown[]) => emitLog('error', args, true);
		console.error = (...args: unknown[]) => emitLog('error', args);
		restoreConsoleFns = () => {
			// eslint-disable-next-line no-console
			console.log = originalLog;
			console.warn = originalWarn;
			console.error = originalError;
		};
	}

	// Initialize SQLite3
	sqlite3 = await sqlite3InitModule.default({
		print: (msg: string) => emitLog('log', [msg]),
		printErr: (msg: string) => emitLog('error', [msg]),
	});

	// Setup VFS based on configuration
	const vfsType = config.vfs?.type || 'opfs';

	if (vfsType === 'opfs-sahpool') {
		PoolUtil = await sqlite3.installOpfsSAHPoolVfs({
			initialCapacity: config.vfs?.poolConfig?.initialCapacity || 3,
			clearOnInit: config.vfs?.poolConfig?.clearOnInit || false,
			name: config.vfs?.poolConfig?.name || 'sqlite-wasm-pool',
		});
	} else if (vfsType === 'opfs') {
		// Direct OPFS VFS (if available)
		PoolUtil = sqlite3.opfs || null;
	} else if (vfsType === 'memory') {
		// In-memory database
		PoolUtil = null;
	} else {
		throw new Error(`Unsupported VFS type: ${vfsType}`);
	}
}

async function applyPragmas(pragmaConfig: SQLiteWASMConfig['pragma']): Promise<void> {
	if (!pragmaConfig) return;

	const vfsType = currentConfig?.vfs?.type || 'opfs';
	const effectivePragmas: Record<string, string | number | boolean | undefined> = {
		...pragmaConfig,
	};

	// Browser OPFS VFSes require EXCLUSIVE locking_mode for WAL to take effect
	if (
		vfsType !== 'memory' &&
		typeof effectivePragmas.journal_mode === 'string' &&
		effectivePragmas.journal_mode.toUpperCase() === 'WAL' &&
		effectivePragmas.locking_mode === undefined
	) {
		effectivePragmas.locking_mode = 'EXCLUSIVE';
	}

	const pragmaOrder = (key: string): number => {
		if (key === 'page_size') return 0;
		if (key === 'locking_mode') return 1;
		return 2;
	};

	// Apply page_size and locking_mode before other PRAGMAs such as journal_mode
	const entries = Object.entries(effectivePragmas).sort(
		([a], [b]) => pragmaOrder(a) - pragmaOrder(b)
	);

	for (const [key, value] of entries) {
		if (value === undefined) continue;
		if (!PRAGMA_KEY_RE.test(key)) {
			throw new Error(`Invalid PRAGMA key: ${key}`);
		}
		const formatted = formatPragmaValue(key, value);
		await execSQL(`PRAGMA ${key} = ${formatted}`);
	}
}

async function openDatabase(filename: string) {
	if (db) throw new Error('Database already opened');

	const vfsType = currentConfig?.vfs?.type || 'opfs';

	if (vfsType === 'opfs-sahpool' && PoolUtil) {
		db = new PoolUtil.OpfsSAHPoolDb({
			filename,
			flags: 'create',
			vfs: 'opfs-sahpool',
		});
	} else if (vfsType === 'memory') {
		db = new sqlite3.oo1.DB(':memory:', 'c');
	} else {
		// Check if OpfsDb is available (requires COOP/COEP headers)
		if (typeof sqlite3.oo1.OpfsDb !== 'function') {
			throw new Error(
				'OPFS VFS is not available. This usually means your server is not configured with ' +
					'the required COOP/COEP headers (Cross-Origin-Opener-Policy: same-origin, ' +
					"Cross-Origin-Embedder-Policy: require-corp). Consider using 'opfs-sahpool' instead, " +
					'which does not require these headers.'
			);
		}
		db = new sqlite3.oo1.OpfsDb(filename, 'c');
	}

	await applyPragmas(currentConfig?.pragma);
}

function resetWorkerState(): void {
	restoreConsoleFns?.();
	restoreConsoleFns = null;
	db = null;
	PoolUtil = null;
	sqlite3 = null;
	sqlite3InitModule = null;
	currentConfig = null;
}

async function closeDatabase() {
	if (!db) throw new Error('Database not opened');
	await db.close();
	resetWorkerState();
}

async function execSQL(sql: string, params?: SqlParams): Promise<void> {
	if (!db) throw new Error('Database not opened');

	await db.exec({
		sql,
		bind: params,
		rowMode: 'array',
	});
}

async function querySQL<T = any>(sql: string, params?: SqlParams): Promise<T[]> {
	if (!db) throw new Error('Database not opened');

	const autoParseJson = Boolean(currentConfig?.autoParseJson);
	const results: T[] = [];
	await db.exec({
		sql,
		bind: params,
		rowMode: 'array',
		callback: (row: any[], statement: any) => {
			const columns = statement.getColumnNames();
			const rowObject: any = {};

			for (let i = 0; i < columns.length; i++) {
				const value = row[i];
				if (
					autoParseJson &&
					typeof value === 'string' &&
					(value.startsWith('{') || value.startsWith('['))
				) {
					try {
						rowObject[columns[i]] = JSON.parse(value);
					} catch {
						rowObject[columns[i]] = value;
					}
				} else {
					rowObject[columns[i]] = value;
				}
			}

			results.push(rowObject);
		},
	});

	return results;
}

async function runSQL(
	sql: string,
	params?: SqlParams
): Promise<{ lastInsertRowId?: number; changes?: number }> {
	if (!db) throw new Error('Database not opened');

	await db.exec({
		sql,
		bind: params,
		rowMode: 'array',
	});

	// Get last insert row ID and changes - explicitly convert to primitives
	// to ensure serializability via postMessage
	const changesCount = Number(db.changes()) || 0;
	const lastInsertRowId =
		changesCount > 0 ? Number(db.selectValue('SELECT last_insert_rowid()')) : undefined;

	return { lastInsertRowId, changes: changesCount };
}

async function exportDatabase(): Promise<Uint8Array> {
	if (!db || !sqlite3) throw new Error('Database not opened');
	return sqlite3.capi.sqlite3_js_db_export(db.pointer);
}

async function importDatabase(filename: string, data: Uint8Array): Promise<void> {
	if (!sqlite3) throw new Error('SQLite not initialized');
	validateSqliteBytes(data);

	const vfsType = currentConfig?.vfs?.type || 'opfs';

	if (vfsType === 'memory') {
		if (!db) throw new Error('Database not opened');
		const pMem = sqlite3.wasm.allocFromTypedArray(data);
		const flags =
			sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE | sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE;
		const rc = sqlite3.capi.sqlite3_deserialize(
			db.pointer,
			'main',
			pMem,
			data.byteLength,
			data.byteLength,
			flags
		);
		if (rc) {
			sqlite3.wasm.dealloc(pMem);
			throw new Error(`Failed to import database: ${sqlite3.capi.sqlite3_js_rc_str(rc)}`);
		}
		await applyPragmas(currentConfig?.pragma);
		return;
	}

	if (db) {
		await db.close();
		db = null;
	}

	if (vfsType === 'opfs-sahpool') {
		if (!PoolUtil?.importDb) {
			throw new Error('OPFS SAH Pool VFS is not initialized');
		}
		const poolPath = normalizePoolPath(filename);
		await PoolUtil.importDb(poolPath, data);
	} else if (vfsType === 'opfs') {
		if (typeof sqlite3.oo1?.OpfsDb?.importDb !== 'function') {
			throw new Error('OPFS VFS is not available for import');
		}
		await sqlite3.oo1.OpfsDb.importDb(filename, data);
	} else {
		throw new Error(`Import not supported for VFS type: ${vfsType}`);
	}

	if (currentConfig) {
		currentConfig.filename = filename;
	}
	await openDatabase(filename);
}

async function deleteDatabase(): Promise<void> {
	const vfsType = currentConfig?.vfs?.type || 'opfs';
	const targetFilename = currentConfig?.filename;

	if (db) {
		await db.close();
		db = null;
	}

	if (targetFilename) {
		if (vfsType === 'opfs-sahpool' && PoolUtil?.unlink) {
			const poolPath = normalizePoolPath(targetFilename);
			PoolUtil.unlink(poolPath);
			PoolUtil.unlink(`${poolPath}-wal`);
			PoolUtil.unlink(`${poolPath}-shm`);
			PoolUtil.unlink(`${poolPath}-journal`);
		} else if (vfsType === 'opfs') {
			await removeOpfsFile(targetFilename);
		}
	}

	resetWorkerState();
}

async function handleDatabaseOperation(message: WorkerMessage): Promise<WorkerResponse> {
	const { id, operation, sql, params, config, forwardLogs, filename, data } = message;

	try {
		switch (operation) {
			case 'init': {
				if (!config) throw new Error('Configuration required for init');
				await initDatabase(config, forwardLogs);
				return { id, status: 'ready' };
			}

			case 'open': {
				if (!filename) throw new Error('Filename required for open');
				await openDatabase(filename);
				return { id, status: 'success' };
			}

			case 'close': {
				await closeDatabase();
				return { id, status: 'success' };
			}

			case 'exec': {
				if (!sql) throw new Error('SQL required for exec');
				await execSQL(sql, params);
				return { id, status: 'success' };
			}

			case 'query': {
				if (!sql) throw new Error('SQL required for query');
				const results = await querySQL(sql, params);
				return { id, status: 'success', results };
			}

			case 'run': {
				if (!sql) throw new Error('SQL required for run');
				const results = await runSQL(sql, params);
				return { id, status: 'success', results };
			}

			case 'export': {
				const results = await exportDatabase();
				return { id, status: 'success', results };
			}

			case 'import': {
				if (!filename || !data) throw new Error('Filename and data required for import');
				await importDatabase(filename, data);
				return { id, status: 'success' };
			}

			case 'delete': {
				await deleteDatabase();
				return { id, status: 'success' };
			}

			default: {
				throw new Error(`Unknown operation: ${operation}`);
			}
		}
	} catch (error: unknown) {
		return { id, status: 'error', error: error instanceof Error ? error.message : 'Unknown error' };
	}
}

// Worker message handler
self.addEventListener('message', async (event: MessageEvent<WorkerMessage>) => {
	const message = event.data;

	// Security: Check message origin
	if (self.origin && event.origin && event.origin !== self.origin) {
		return self.postMessage({ id: message.id, status: 'error', error: 'Invalid message origin' });
	}

	const response = await handleDatabaseOperation(message);
	if (response.status === 'success' && response.results instanceof Uint8Array) {
		self.postMessage(response, [response.results.buffer]);
	} else {
		self.postMessage(response);
	}
});
