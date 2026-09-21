// zip 流单元测试：CRC32 对照已知值 + 生成字节流的结构断言。
// 结构断言等价于 `unzip -t` 的校验路径：本地头（flag bit3+bit11）→ 文件字节 →
// data descriptor（CRC/尺寸后置）→ 中央目录 → EOCD；任一字段错都会在这里暴露。

import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { OssClient } from "../src/deps";
import { createZipStream, crc32Update } from "../src/lib/zipStream";

test("crc32Update 对照已知值（hello world → 0x0d4a1185）", () => {
  const crc = crc32Update(0, Buffer.from("hello world", "utf8"));
  assert.equal(crc, 0x0d4a1185);
  // 增量计算与一次性计算一致
  const half = crc32Update(0, Buffer.from("hello ", "utf8"));
  assert.equal(crc32Update(half, Buffer.from("world", "utf8")), crc);
});

/** fake OSS：key → 固定内容流（UTF-8 文件名验证编码路径） */
function fakeOss(files: Record<string, Buffer>): OssClient {
  return {
    getStream: async (key: string) => {
      const content = files[key];
      if (!content) throw new Error(`NoSuchKey: ${key}`);
      return { stream: Readable.from([content]), res: { headers: {} } };
    },
  } as unknown as OssClient;
}

async function collect(gen: AsyncGenerator<Buffer, void>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of gen) chunks.push(c);
  return Buffer.concat(chunks);
}

test("zip 字节流结构：本地头 / data descriptor（CRC+尺寸）/ 中央目录 / EOCD", async () => {
  const key = "assets/images/7/测试.txt";
  const content = Buffer.from("zip 内容 hello world", "utf8");
  const zip = await collect(createZipStream(fakeOss({ [key]: content }))([key]));

  // local file header：签名 + flag bit3(data descriptor)+bit11(UTF-8) + store 模式
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt16LE(6), 0x0808);
  assert.equal(zip.readUInt16LE(8), 0);

  // 文件名：UTF-8 编码紧跟在 30 字节本地头后
  const nameBuf = Buffer.from("测试.txt", "utf8");
  assert.equal(zip.readUInt16LE(26), nameBuf.length);
  assert.deepEqual(
    zip.subarray(30, 30 + nameBuf.length),
    nameBuf
  );

  // 文件字节之后是 data descriptor：签名 + CRC32 + 压缩尺寸 + 原始尺寸（store 模式两尺寸相等）
  const dataStart = 30 + nameBuf.length;
  assert.deepEqual(zip.subarray(dataStart, dataStart + content.length), content);
  const descStart = dataStart + content.length;
  assert.equal(zip.readUInt32LE(descStart), 0x08074b50);
  assert.equal(zip.readUInt32LE(descStart + 4), crc32Update(0, content));
  assert.equal(zip.readUInt32LE(descStart + 8), content.length);
  assert.equal(zip.readUInt32LE(descStart + 12), content.length);

  // 中央目录：签名 + 与 descriptor 一致的 CRC/尺寸 + 本地头偏移 0
  const cdStart = descStart + 16;
  assert.equal(zip.readUInt32LE(cdStart), 0x02014b50);
  assert.equal(zip.readUInt32LE(cdStart + 16), crc32Update(0, content));
  assert.equal(zip.readUInt32LE(cdStart + 20), content.length);
  assert.equal(zip.readUInt32LE(cdStart + 24), content.length);
  assert.equal(zip.readUInt32LE(cdStart + 42), 0);
  const cdNameLen = zip.readUInt16LE(cdStart + 28);
  assert.deepEqual(zip.subarray(cdStart + 46, cdStart + 46 + cdNameLen), nameBuf);

  // EOCD：1 个 entry，中央目录尺寸/偏移正确
  const eocdStart = cdStart + 46 + cdNameLen;
  assert.equal(zip.readUInt32LE(eocdStart), 0x06054b50);
  assert.equal(zip.readUInt16LE(eocdStart + 8), 1);
  assert.equal(zip.readUInt32LE(eocdStart + 12), 46 + cdNameLen); // cdSize
  assert.equal(zip.readUInt32LE(eocdStart + 16), cdStart); // cdOffset
  assert.equal(eocdStart + 22, zip.length); // EOCD 是最后 22 字节
});

test("同名 entry 自动加 -1 后缀；坏对象跳过不毁整包", async () => {
  const a = Buffer.from("aaa");
  const b = Buffer.from("bbb");
  const oss = fakeOss({
    "assets/images/7/dup.txt": a,
    "assets/videos/7/dup.txt": b, // 末段同名 → 第二个 entry 应改名 dup-1.txt
  });
  const zip = await collect(
    createZipStream(oss)([
      "assets/images/7/dup.txt",
      "assets/images/7/missing.txt", // 拉取失败 → 跳过
      "assets/videos/7/dup.txt",
    ])
  );
  assert.ok(zip.includes(Buffer.from("dup.txt", "utf8")));
  assert.ok(zip.includes(Buffer.from("dup-1.txt", "utf8")));
  assert.ok(zip.includes(a));
  assert.ok(zip.includes(b));
  // EOCD entry 数 = 2（坏对象被跳过）
  const eocd = zip.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.equal(zip.readUInt16LE(eocd + 8), 2);
});
