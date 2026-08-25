import mysql from "mysql2/promise";
import { getConfig } from "@/lib/config";

/**
 * MySQL 连接池单例（globalThis 持有，防 dev 模式 HMR 重复建池）。
 * 连接信息从 luminaflow.config.json 读取，只允许服务端使用。
 */
const globalKey = "__lumina_flow_db__";
const g = globalThis as unknown as Record<
  string,
  mysql.Pool | undefined
>;

export function getDb(): mysql.Pool {
  if (!g[globalKey]) {
    const { host, port, user, password, database } = getConfig().mysql;
    if (!host || !user || !database) {
      throw new Error(
        "配置缺失：mysql.host / user / password / database（luminaflow.config.json）"
      );
    }
    g[globalKey] = mysql.createPool({
      host,
      port: port || 3306,
      user,
      password,
      database,
      connectionLimit: 10,
      charset: "utf8mb4",
    });
  }
  return g[globalKey]!;
}
