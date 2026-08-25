import mysql from "mysql2/promise";

/**
 * MySQL 连接池单例（globalThis 持有，防 dev 模式 HMR 重复建池）。
 * 连接信息仅从环境变量读取，只允许服务端使用。
 */
const globalKey = "__lumina_flow_db__";
const g = globalThis as unknown as Record<
  string,
  mysql.Pool | undefined
>;

export function getDb(): mysql.Pool {
  if (!g[globalKey]) {
    const { MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE } =
      process.env;
    if (!MYSQL_HOST || !MYSQL_USER || !MYSQL_DATABASE) {
      throw new Error(
        "缺少 MySQL 环境变量（MYSQL_HOST / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE）"
      );
    }
    g[globalKey] = mysql.createPool({
      host: MYSQL_HOST,
      port: Number(MYSQL_PORT) || 3306,
      user: MYSQL_USER,
      password: MYSQL_PASSWORD,
      database: MYSQL_DATABASE,
      connectionLimit: 10,
      charset: "utf8mb4",
    });
  }
  return g[globalKey]!;
}
