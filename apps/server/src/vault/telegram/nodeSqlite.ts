// @effect-diagnostics nodeBuiltinImport:off - mtcute's storage driver is synchronous and takes a database handle.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import {
  BaseSqliteStorage,
  BaseSqliteStorageDriver,
  type ISqliteDatabase,
  type ISqliteStatement,
} from "@mtcute/core";

/** mtcute's SQLite interface over `node:sqlite`; its repositories never bind `undefined`. */
export const openDatabase = (filename: string): ISqliteDatabase => {
  const db = new NodeSqlite.DatabaseSync(filename);
  db.exec("pragma journal_mode = WAL");
  let depth = 0;
  return {
    prepare: <P extends unknown[]>(sql: string): ISqliteStatement<P> => {
      const statement = db.prepare(sql);
      return {
        run: (...params) => void statement.run(...(params as NodeSqlite.SQLInputValue[])),
        get: (...params) => statement.get(...(params as NodeSqlite.SQLInputValue[])),
        all: (...params) => statement.all(...(params as NodeSqlite.SQLInputValue[])),
      };
    },
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
    transaction: (fn) =>
      ((...args: unknown[]) => {
        const name = `mt${depth}`;
        db.exec(depth === 0 ? "begin" : `savepoint ${name}`);
        depth += 1;
        try {
          const result: unknown = fn(...args);
          depth -= 1;
          db.exec(depth === 0 ? "commit" : `release ${name}`);
          return result;
        } catch (error) {
          depth -= 1;
          db.exec(depth === 0 ? "rollback" : `rollback to ${name}; release ${name}`);
          throw error;
        }
      }) as typeof fn,
  };
};

class NodeSqliteDriver extends BaseSqliteStorageDriver {
  readonly filename: string;
  constructor(filename: string) {
    super();
    this.filename = filename;
  }
  _createDatabase() {
    return openDatabase(this.filename);
  }
}

/**
 * One account's session: the auth key, which is the whole account, and mtcute's peer cache. The
 * file is made 0600 before SQLite opens it; SQLite gives `-wal` and `-shm` the same mode.
 */
export const sessionStorage = (filename: string) => {
  NodeFS.closeSync(NodeFS.openSync(filename, "a", 0o600));
  NodeFS.chmodSync(filename, 0o600);
  return new BaseSqliteStorage(new NodeSqliteDriver(filename));
};
