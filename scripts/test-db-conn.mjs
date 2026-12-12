// 诊断 MySQL 连接：TCP 连通性 + mysql2 直连（不打印密码等敏感值）
import 'dotenv/config';
import net from 'node:net';
import mysql from 'mysql2/promise';

const host = process.env.MYSQL_HOST;
const port = Number(process.env.MYSQL_PORT || 3306);
console.log(`目标: ${host}:${port}`);

// 1) TCP 连通性
await new Promise((resolve) => {
  const s = net.connect({ host, port, timeout: 8000 });
  s.on('connect', () => { console.log('[TCP] 连接成功'); s.end(); resolve(); });
  s.on('timeout', () => { console.log('[TCP] 连接超时（8s）'); s.destroy(); resolve(); });
  s.on('error', (e) => { console.log(`[TCP] 连接失败: ${e.code || e.message}`); resolve(); });
});

// 2) mysql2 直连（不带 SSL）
try {
  const conn = await mysql.createConnection({
    host, port,
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE,
    connectTimeout: 8000,
  });
  const [rows] = await conn.query('SELECT VERSION() AS v, DATABASE() AS db, CURRENT_USER() AS u');
  console.log('[MySQL 无SSL] 连接成功:', JSON.stringify(rows[0]));
  await conn.end();
} catch (e) {
  console.log(`[MySQL 无SSL] 失败: code=${e.code} errno=${e.errno} sqlState=${e.sqlState} msg=${e.message}`);
}

// 3) mysql2 带 SSL
try {
  const conn = await mysql.createConnection({
    host, port,
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE,
    connectTimeout: 8000,
    ssl: { rejectUnauthorized: false },
  });
  const [rows] = await conn.query('SELECT VERSION() AS v');
  console.log('[MySQL SSL] 连接成功:', JSON.stringify(rows[0]));
  await conn.end();
} catch (e) {
  console.log(`[MySQL SSL] 失败: code=${e.code} errno=${e.errno} sqlState=${e.sqlState} msg=${e.message}`);
}
