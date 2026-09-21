// MySQL 连接池工厂（移植自旧 src/lib/db.ts，globalThis 单例改显式工厂）。
// 无单例：API / Worker 各自创建并管理自己的池。

import mysql from "mysql2/promise";
import type { AppConfig } from "./config";

export type DbPool = mysql.Pool;

export function createDbPool(config: AppConfig): DbPool {
  return mysql.createPool({
    host: config.mysql.host,
    port: config.mysql.port,
    user: config.mysql.user,
    password: config.mysql.password,
    database: config.mysql.database,
    connectionLimit: 10,
    charset: "utf8mb4",
  });
}

export async function closeDbPool(pool: DbPool): Promise<void> {
  await pool.end();
}
